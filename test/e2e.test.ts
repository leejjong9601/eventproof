import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn, ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { loadSpec, parseSpec } from '../src/core/spec';
import { exitCodeFor, judge } from '../src/core/judge';
import { runAll } from '../src/runner/runner';

const PORT = 4187;
let server: ChildProcess;

before(async () => {
  server = spawn('node', [path.join(__dirname, '..', '..', 'demo-shop', 'server.js'), String(PORT)], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/`); if (r.ok) return; } catch { /* */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('demo-shop 서버 기동 실패');
});
after(() => { server?.kill(); });

test('E2E: demo-shop 버그 5종이 각각 의도한 코드로 검출된다 (B1=E010)', { timeout: 60000 }, async () => {
  const spec = loadSpec(path.join(__dirname, '..', '..', 'examples', 'demo-shop.eventproof.yaml'));
  spec.base_url = `http://127.0.0.1:${PORT}`;
  const { runs, events, decodeErrors } = await runAll(spec);
  const { findings, coverage } = judge(spec, runs, events, decodeErrors);
  const byCode = findings.map((f) => f.code).sort();
  assert.deepEqual(byCode, ['E010', 'E200', 'E201', 'E300', 'W400'], JSON.stringify(findings, null, 2));
  const e010 = findings.find((f) => f.code === 'E010')!;
  assert.match(e010.evidence!.covering!, /cookie-banner/);
  assert.ok(e010.evidence!.screenshotDataUrl?.startsWith('data:image/png'), 'E010 스크린샷 첨부');
  assert.equal(findings.some((f) => f.code === 'E100'), false, 'B1이 E100으로 뭉뚱그려지면 안 됨');
  // 데이터 결함이 있으므로 exit 1 (E010 단독이면 3)
  assert.equal(exitCodeFor(spec, findings, runs), 1);
  assert.equal(coverage.missing.includes('refund_requested'), true);
});

test('E2E 회귀: 버그를 끄면 결함 0건 (하나 고치면 그 결함만 사라진다)', { timeout: 60000 }, async () => {
  const spec = parseSpec(`
version: 1
base_url: "http://127.0.0.1:${PORT}"
provider: ga4
measurement_ids: ["G-DEMO12345"]
scenarios:
  - id: checkout-clean
    path: "/checkout"
    steps:
      - { action: click, selector: "[data-testid=pay-button]" }
      - { action: wait_for, selector: "[data-testid=done]" }
    expect_events: [purchase]
  - id: cart-clean
    path: "/cart"
    steps: [{ action: wait_for, selector: "[data-testid=cart-list]" }]
    expect_events: [cart_view]
events:
  purchase:
    max_fires: 1
    required:
      transaction_id: { type: string, non_empty: true }
      value: { type: number, min: 0 }
      currency: { type: string, enum: [KRW, USD] }
      items: { type: array, min_items: 1 }
  cart_view:
    max_fires: 1
    required: { items: { type: array, min_items: 0 } }
`);
  const { runs, events, decodeErrors } = await runAll(spec);
  const { findings } = judge(spec, runs, events, decodeErrors);
  assert.deepEqual(findings, [], JSON.stringify(findings, null, 2));
  assert.equal(exitCodeFor(spec, findings, runs), 0);
});
