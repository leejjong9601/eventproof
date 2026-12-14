import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { chromium, Browser, Page } from 'playwright-core';
import {
  Adapter, BlockedStep, CapturedRequest, DecodeError, InfraError,
  NormalizedEvent, Scenario, ScenarioRun, Spec, StepResult,
} from '../core/types';
import { ga4Adapter } from '../adapters/ga4';
import { amplitudeAdapter, makeCustomAdapter, mixpanelAdapter } from '../adapters/others';

export function adapterFor(spec: Spec): Adapter {
  switch (spec.provider) {
    case 'ga4': return ga4Adapter;
    case 'amplitude': return amplitudeAdapter;
    case 'mixpanel': return mixpanelAdapter;
    case 'custom': return makeCustomAdapter(spec.custom!);
  }
}

export function findChromium(): string | undefined {
  if (process.env.EVENTPROOF_CHROMIUM) return process.env.EVENTPROOF_CHROMIUM;
  const roots = [
    path.join(os.homedir(), '.cache', 'ms-playwright'),
    path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'),
  ];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    for (const dir of fs.readdirSync(root).sort().reverse()) {
      if (!dir.startsWith('chromium')) continue;
      const candidates = [
        path.join(root, dir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
        path.join(root, dir, 'chrome-linux', 'chrome'),
        path.join(root, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      ];
      for (const c of candidates) if (fs.existsSync(c)) return c;
    }
  }
  return undefined; // playwright-core 기본 경로 시도
}

export interface RunOutput {
  runs: ScenarioRun[];
  events: NormalizedEvent[];
  decodeErrors: DecodeError[];
  requests: CapturedRequest[];
}

const MASK_KEYS = ['uid', 'email', 'phone', 'user_id', 'distinct_id'];
export function maskPreview(s: string): string {
  let out = s;
  for (const k of MASK_KEYS) out = out.replace(new RegExp(`(${k}=)[^&\\s"]+`, 'gi'), '$1***');
  return out.slice(0, 500);
}

export async function runAll(spec: Spec, opts: { scenarioIds?: string[]; tags?: string[]; screenshotDir?: string } = {}): Promise<RunOutput> {
  const adapter = adapterFor(spec);
  let browser: Browser;
  try {
    browser = await chromium.launch({ executablePath: findChromium(), args: ['--no-sandbox'] });
  } catch (e: any) {
    throw new InfraError(`브라우저 기동 실패: ${e.message}. 'npx playwright install chromium' 또는 EVENTPROOF_CHROMIUM 환경변수로 경로를 지정하세요`);
  }
  const runs: ScenarioRun[] = [];
  const events: NormalizedEvent[] = [];
  const decodeErrors: DecodeError[] = [];
  const requests: CapturedRequest[] = [];
  let reqSeq = 0;

  const scenarios = spec.scenarios.filter((s) =>
    !s.skip &&
    (!opts.scenarioIds?.length || opts.scenarioIds.includes(s.id)) &&
    (!opts.tags?.length || (s.tags ?? []).some((t) => opts.tags!.includes(t))));

  try {
    for (const scenario of scenarios) {
      const run: ScenarioRun = { id: scenario.id, spec: scenario, startedAt: Date.now(), endedAt: 0, steps: [], blocked: [] };
      const context = await browser.newContext({
        viewport: spec.viewport, locale: spec.locale, timezoneId: spec.timezone,
      });
      const page = await context.newPage();
      let currentStep = -1;

      // M1(route)과 M2(hook)는 같은 요청을 각각 본다. 반대쪽 소스의 동일 요청과 짝지어 한 번만 센다.
      // (진짜 더블파이어는 hook+route 쌍이 2세트 오므로 2건으로 남는다)
      const unmatched = new Map<string, number>();
      const capture = (req: CapturedRequest) => {
        if (requests.length >= spec.capture.max_events) return;
        if (adapter.matches(req)) {
          const key = `${req.url}|${req.body?.toString('utf8') ?? ''}`;
          const opposite = `${req.source === 'hook' ? 'route' : 'hook'}|${key}`;
          if ((unmatched.get(opposite) ?? 0) > 0) { unmatched.set(opposite, unmatched.get(opposite)! - 1); return; }
          const mine = `${req.source}|${key}`;
          unmatched.set(mine, (unmatched.get(mine) ?? 0) + 1);
          setTimeout(() => unmatched.set(mine, Math.max(0, (unmatched.get(mine) ?? 1) - 1)), 1500).unref?.();
        }
        requests.push(req);
        if (!adapter.matches(req)) return;
        const decoded = adapter.decode(req);
        if (decoded.length === 0) {
          const reason = adapter.decodeError?.(req);
          if (reason) decodeErrors.push({ requestId: req.id, url: req.url, reason, scenarioId: scenario.id });
          return;
        }
        decoded.forEach((d, i) => {
          const properties = { ...d.properties };
          // property_aliases: revenue -> value 등 이름만 정규화
          for (const [canonical, aliases] of Object.entries(spec.property_aliases)) {
            if (!(canonical in properties)) {
              for (const a of aliases) if (a in properties) { properties[canonical] = properties[a]; delete properties[a]; break; }
            }
          }
          events.push({
            ...d, properties, provider: spec.provider, requestId: req.id, eventIndex: i,
            ts: req.ts, scenarioId: scenario.id, stepIndex: req.stepIndex,
            rawUrl: req.url,
            rawPreview: maskPreview(req.body?.toString('utf8') || new URL(req.url).search.slice(1)),
          });
        });
      };

      // M1 intercept: provider 요청은 가로채 204로 응답(실 벤더 오염 방지), 나머지는 통과
      await context.route('**/*', async (route) => {
        const r = route.request();
        const probe: CapturedRequest = {
          id: `req_${++reqSeq}`, url: r.url(), method: r.method(),
          headers: r.headers(), body: r.postDataBuffer(), ts: Date.now(),
          source: 'route', scenarioId: scenario.id, stepIndex: currentStep,
        };
        if (adapter.matches(probe)) {
          capture(probe);
          await route.fulfill({ status: 204, body: '' }).catch(() => {});
        } else {
          await route.continue().catch(() => {});
        }
      });

      // M2 hook: sendBeacon/fetch 복사본을 Node로 전송 (unload 시점 비콘 대비).
      // M1과 중복되면 같은 URL+본문+1초 내 요청은 한 번만 센다.
      await page.exposeBinding('__eventproofCapture', (_src, payload: { url: string; method: string; body: string }) => {
        const url = new URL(payload.url, spec.base_url).toString();
        capture({
          id: `req_${++reqSeq}`, url, method: payload.method, headers: {},
          body: payload.body ? Buffer.from(payload.body) : null, ts: Date.now(),
          source: 'hook', scenarioId: scenario.id, stepIndex: currentStep,
        });
      }).catch(() => {});
      await page.addInitScript(() => {
        const send = (url: string, method: string, body: string) => {
          try { (window as any).__eventproofCapture({ url, method, body }); } catch { /* */ }
        };
        const origBeacon = navigator.sendBeacon?.bind(navigator);
        if (origBeacon) {
          navigator.sendBeacon = (url: string, data?: BodyInit | null) => {
            const body = typeof data === 'string' ? data : data instanceof URLSearchParams ? data.toString() : '';
            if (data instanceof Blob) data.text().then((t) => send(String(url), 'POST', t)).catch(() => {});
            else send(String(url), 'POST', body);
            return origBeacon(url, data);
          };
        }
        const origFetch = window.fetch.bind(window);
        window.fetch = (input: any, init?: any) => {
          try {
            const url = typeof input === 'string' ? input : input.url;
            const body = typeof init?.body === 'string' ? init.body : init?.body instanceof URLSearchParams ? init.body.toString() : '';
            if (body || String(url).includes('collect') || String(url).includes('track')) send(String(url), init?.method ?? 'GET', body);
          } catch { /* */ }
          return origFetch(input, init);
        };
      }).catch(() => {});

      try {
        const url = spec.base_url + scenario.path;
        const resp = await page.goto(url, { timeout: 15000, waitUntil: 'domcontentloaded' }).catch((e: any) => {
          throw new InfraError(`대상 접속 실패 (${url}): ${e.message.split('\n')[0]}`);
        });
        if (resp && resp.status() >= 500) throw new InfraError(`대상 서버 ${resp.status()} (${url})`);
        await page.waitForTimeout(300); // 페이지 로드 이벤트 수집

        for (let i = 0; i < scenario.steps.length; i++) {
          currentStep = i;
          const step = scenario.steps[i]!;
          const result: StepResult = { index: i, action: step.action, selector: step.selector, status: 'ok', startedAt: Date.now(), endedAt: 0 };
          try {
            if (step.action === 'click' && step.selector) {
              const blocked = await detectBlocked(page, step.selector, opts.screenshotDir, scenario.id, i);
              if (blocked) {
                run.blocked.push(blocked);
                result.status = 'blocked';
                result.detail = `${blocked.covering}에 가려 클릭 불가 (약 ${blocked.coveragePct}%)`;
                result.endedAt = Date.now();
                run.steps.push(result);
                break; // 이후 스텝은 의미 없음
              }
              await page.click(step.selector, { timeout: step.timeout_ms ?? 5000 });
            } else if (step.action === 'fill' && step.selector) {
              await page.fill(step.selector, step.value ?? '', { timeout: step.timeout_ms ?? 5000 });
            } else if (step.action === 'press' && step.selector) {
              await page.press(step.selector, step.key ?? 'Enter');
            } else if (step.action === 'select' && step.selector) {
              await page.selectOption(step.selector, step.value ?? '');
            } else if (step.action === 'hover' && step.selector) {
              await page.hover(step.selector, { timeout: step.timeout_ms ?? 5000 });
            } else if (step.action === 'wait_for' && step.selector) {
              await page.waitForSelector(step.selector, { timeout: step.timeout_ms ?? 5000 });
            } else if (step.action === 'wait_ms') {
              await page.waitForTimeout(step.ms ?? 500);
            } else if (step.action === 'goto' && step.path) {
              await page.goto(spec.base_url + step.path, { waitUntil: 'domcontentloaded' });
            } else if (step.action === 'assert_text' && step.selector) {
              const text = await page.textContent(step.selector, { timeout: step.timeout_ms ?? 5000 });
              if (!text?.includes(step.text ?? '')) throw new Error(`assert_text 실패: '${step.text}' 없음 (실제: '${text?.slice(0, 80)}')`);
            }
          } catch (e: any) {
            if (step.optional) { result.status = 'skipped'; result.detail = e.message.split('\n')[0]; }
            else {
              result.status = 'infra_error';
              result.detail = e.message.split('\n')[0];
              run.infraError = `스텝 ${i}(${step.action} ${step.selector ?? ''}) 실패: ${result.detail}`;
              result.endedAt = Date.now();
              run.steps.push(result);
              break;
            }
          }
          result.endedAt = Date.now();
          run.steps.push(result);
          await page.waitForTimeout(150);
        }
        // flush: 배치·비콘 도착 대기 (성공은 빠르게 — 기대 이벤트가 다 왔으면 짧게)
        const expectedNames = scenario.expect_events.map((e) => e.name);
        const deadline = Date.now() + Math.min(spec.capture.flush_timeout_ms, 3000);
        while (Date.now() < deadline) {
          const got = new Set(events.filter((e) => e.scenarioId === scenario.id).map((e) => e.name));
          if (expectedNames.every((n) => got.has(n)) && run.blocked.length === 0) break;
          await page.waitForTimeout(100);
        }
        await page.waitForTimeout(200);
      } catch (e: any) {
        run.infraError = e instanceof InfraError ? e.message : `실행 실패: ${e.message.split('\n')[0]}`;
      } finally {
        run.endedAt = Date.now();
        await context.close().catch(() => {});
      }
      runs.push(run);
    }
  } finally {
    await browser.close().catch(() => {});
  }
  return { runs, events, decodeErrors, requests };
}

/** 클릭 전 가려짐 검사: 중심점 elementFromPoint + 9점 샘플로 가려진 비율 추정. force 클릭은 하지 않는다. */
async function detectBlocked(page: Page, selector: string, screenshotDir: string | undefined, scenarioId: string, stepIndex: number): Promise<BlockedStep | null> {
  const el = await page.$(selector);
  if (!el) return null; // 미출현은 click 타임아웃 → INFRA로 처리
  await el.scrollIntoViewIfNeeded().catch(() => {});
  const info = await page.evaluate((sel) => {
    const target = document.querySelector(sel) as HTMLElement | null;
    if (!target) return null;
    const r = target.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    const describe = (e: Element) => {
      const cls = (e as HTMLElement).className && typeof (e as HTMLElement).className === 'string'
        ? '.' + (e as HTMLElement).className.trim().split(/\s+/).join('.') : '';
      const id = e.id ? `#${e.id}` : '';
      return `${e.tagName.toLowerCase()}${id}${cls}`;
    };
    let blockedPts = 0;
    let covering = '';
    const total = 9;
    for (let ix = 0; ix < 3; ix++) for (let iy = 0; iy < 3; iy++) {
      const x = r.left + (r.width * (ix + 0.5)) / 3;
      const y = r.top + (r.height * (iy + 0.5)) / 3;
      const top = document.elementFromPoint(x, y);
      if (top && top !== target && !target.contains(top)) { blockedPts++; covering = describe(top); }
    }
    const center = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const centerBlocked = !!center && center !== target && !target.contains(center);
    return { centerBlocked, covering: centerBlocked ? describe(center!) : covering, pct: Math.round((blockedPts / total) * 100) };
  }, selector).catch(() => null);
  if (!info?.centerBlocked) return null;

  let screenshotPath: string | undefined;
  let screenshotDataUrl: string | undefined;
  try {
    const buf = await page.screenshot({ type: 'png' });
    screenshotDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
    if (screenshotDir) {
      fs.mkdirSync(screenshotDir, { recursive: true });
      screenshotPath = path.join(screenshotDir, `${scenarioId}-step${stepIndex}-blocked.png`);
      fs.writeFileSync(screenshotPath, buf);
    }
  } catch { /* 스크린샷 실패가 판정을 막지 않는다 */ }
  return { stepIndex, selector, covering: info.covering, coveragePct: Math.max(info.pct, 1), screenshotPath, screenshotDataUrl };
}
