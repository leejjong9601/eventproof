import { test } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ga4Adapter } from '../src/adapters/ga4';
import { amplitudeAdapter, mixpanelAdapter } from '../src/adapters/others';
import { Adapter, CapturedRequest, DecodedEvent } from '../src/core/types';

/**
 * 실제 공식 SDK 패킷 픽스처 검증 (test/fixtures/sdk-packets.json).
 * 2026-12-14 캡처: gtag.js(버전 미공개) / @amplitude/analytics-browser 2.55.0 /
 * mixpanel-browser 2.87.0. 가짜 ID만 사용, 벤더 전송 0건(route 인터셉트).
 */
interface FixtureRequest { url: string; method: string; body: string | null }
interface Fixture { sdks: Record<string, { scenarios: { id: string; requests: FixtureRequest[] }[] }> }

const fixture = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', 'test', 'fixtures', 'sdk-packets.json'), 'utf8'),
) as Fixture;

function requests(sdk: string, scenarioId: string): CapturedRequest[] {
  const scenario = fixture.sdks[sdk]!.scenarios.find((s) => s.id === scenarioId);
  assert.ok(scenario, `${sdk}/${scenarioId} 시나리오가 픽스처에 있어야 함`);
  return scenario.requests.map((r, i) => ({
    id: `${sdk}-${i}`, url: r.url, method: r.method, headers: {},
    body: r.body ? Buffer.from(r.body) : null,
    ts: 0, source: 'route' as const, scenarioId, stepIndex: 0,
  }));
}

function decodeAll(adapter: Adapter, reqs: CapturedRequest[]): DecodedEvent[] {
  const out: DecodedEvent[] = [];
  for (const req of reqs) {
    if (!adapter.matches(req)) continue;
    assert.equal(adapter.decodeError?.(req) ?? null, null, `decodeError 없음: ${req.url}`);
    out.push(...adapter.decode(req));
  }
  return out;
}

test('실 SDK GA4: purchase 쿼리 패킷 (epn.value 숫자, cu→currency, pr1 items)', () => {
  const evs = decodeAll(ga4Adapter, requests('ga4', 'purchase-and-batch'));
  const purchase = evs.find((e) => e.name === 'purchase')!;
  assert.ok(purchase);
  assert.equal(purchase.properties.value, 24000);
  assert.equal(purchase.properties.currency, 'KRW');
  assert.equal(purchase.properties.transaction_id, 'T-FAKE-1');
  assert.deepEqual(purchase.properties.items, [
    { id: 'sku_9', name: 'Shoes', price: 12000, quantity: 2, brand: 'Acme', category: 'footwear' },
  ]);
  assert.equal(purchase.meta.tid, 'G-FAKE000000');
  assert.ok(!purchase.stringParams!.includes('value'), 'value는 epn(숫자 선언)이어야 함');
});

test('실 SDK GA4: 배치 본문 2줄 (cart_view epn, price_check 문자열 금액 ep)', () => {
  const evs = decodeAll(ga4Adapter, requests('ga4', 'purchase-and-batch'));
  assert.deepEqual(evs.map((e) => e.name), ['purchase', 'cart_view', 'price_check']);
  const cart = evs[1]!;
  assert.equal(cart.properties.item_count, 1);
  assert.equal(cart.properties.method, 'button');
  const priceCheck = evs[2]!;
  assert.equal(priceCheck.properties.value, '24,000원');
  assert.deepEqual(priceCheck.stringParams, ['value'], '문자열 금액은 ep.value로 나가야 함(E201 근거)');
});

test('실 SDK GA4: 기본 config page_view + sign_up', () => {
  const evs = decodeAll(ga4Adapter, requests('ga4', 'page-view-and-signup'));
  assert.deepEqual(evs.map((e) => e.name), ['page_view', 'sign_up']);
  assert.equal(evs[1]!.properties.method, 'email');
});

test('실 SDK Amplitude: 기본 배치 1건에 $identify+이벤트 2건, $identify 제외', () => {
  const reqs = requests('amplitude', 'identify-purchase-cart-batched');
  const configGets = reqs.filter((r) => r.url.includes('sr-client-cfg'));
  assert.ok(configGets.length > 0 && configGets.every((r) => !amplitudeAdapter.matches(r)),
    '원격 설정 GET은 어댑터에 매칭되면 안 됨');
  const evs = decodeAll(amplitudeAdapter, reqs);
  assert.deepEqual(evs.map((e) => e.name), ['Purchase Completed', 'Cart Viewed']);
  assert.equal(evs[0]!.properties.value, 24000);
  assert.equal(evs[0]!.properties.currency, 'KRW');
  assert.deepEqual(evs[0]!.properties.items, [{ id: 'sku_9', price: 12000 }]);
  assert.equal(evs[0]!.meta.user_id, 'fake-user-1');
});

test('실 SDK Mixpanel: /track/ + form data=JSON, $identify 제외, /engage 비매칭', () => {
  const reqs = requests('mixpanel', 'identify-purchase-cart-unbatched');
  const engage = reqs.filter((r) => r.url.includes('/engage'));
  assert.ok(engage.length > 0 && engage.every((r) => !mixpanelAdapter.matches(r)),
    'people.set /engage/는 이벤트 어댑터에 매칭되면 안 됨');
  const evs = decodeAll(mixpanelAdapter, reqs);
  assert.deepEqual(evs.map((e) => e.name), ['purchase', 'cart_view'], '$identify는 제외돼야 함');
  const purchase = evs[0]!;
  assert.equal(purchase.properties.value, 24000);
  assert.equal(purchase.properties.currency, 'KRW');
  assert.deepEqual(purchase.properties.items, [{ id: 'sku_9', price: 12000 }]);
  assert.equal(purchase.meta.transport, 'form-json');
  assert.equal(purchase.meta.distinct_id, 'fake-user-1');
  assert.equal(purchase.properties.mp_lib, undefined, 'mp_* 자동값은 meta로');
  assert.equal(purchase.properties.token, undefined);
});

test('실 SDK Mixpanel: 기본 배치 data=[...] 배열 1건 분해', () => {
  const evs = decodeAll(mixpanelAdapter, requests('mixpanel', 'purchase-cart-batched'));
  assert.deepEqual(evs.map((e) => e.name), ['purchase', 'cart_view']);
  assert.equal(evs[0]!.properties.value, 24000);
  assert.equal(evs[0]!.meta.transport, 'form-json');
});
