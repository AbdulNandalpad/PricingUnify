const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { fetchRates, applyFxRates, clearCache } = require('../lib/fx');
const { price } = require('@tss-pricing/engine-core');

beforeEach(() => { clearCache(); delete process.env.FX_MODE; });

const fakeFetch = (calls, body, status = 200) => async (url) => { calls.push(url); return { ok: status < 400, status, json: async () => body }; };

test('one request per base currency; the answer becomes rate + date + source; a second ask is served from the cache', async () => {
  const calls = [];
  const f = fakeFetch(calls, { date: '2026-12-01', rates: { CNY: 7.2691 } });
  const r = await fetchRates(['EUR/CNY'], { fetchImpl: f });
  assert.equal(r['EUR/CNY'].rate, '7.2691');
  assert.equal(r['EUR/CNY'].asOf, '2026-12-01');
  assert.match(r['EUR/CNY'].source, /frankfurter.*online/);
  assert.match(calls[0], /\/v1\/latest\?base=EUR&symbols=CNY$/);
  await fetchRates(['EUR/CNY'], { fetchImpl: f });
  assert.equal(calls.length, 1);
});

test('a failing service is a typed error entry, never a throw and never a made-up rate', async () => {
  const down = await fetchRates(['USD/CNY'], { fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  assert.match(down['USD/CNY'].error, /not reachable/);
  clearCache();
  const bad = await fetchRates(['USD/CNY'], { fetchImpl: fakeFetch([], {}, 503) });
  assert.match(bad['USD/CNY'].error, /HTTP 503/);
  clearCache();
  const none = await fetchRates(['USD/CNY'], { fetchImpl: fakeFetch([], { date: 'x', rates: {} }) });
  assert.match(none['USD/CNY'].error, /no USD\/CNY rate/);
});

test('applyFxRates asks only for currencies that differ from the region currency, and only in live mode', async () => {
  const config = { fx: { targetCurrency: 'CNY' } };
  const facts = { costs: { A: { candidates: [{ currency: 'CNY' }, { currency: 'EUR' }] }, B: { candidates: [{ currency: 'USD' }] } } };
  const calls = [];
  await applyFxRates(facts, config, { api6Mode: 'recorded', fetchImpl: fakeFetch(calls, { date: 'd', rates: { CNY: 7 } }) });
  assert.equal(calls.length, 0);
  assert.equal(facts.fx, undefined);
  await applyFxRates(facts, config, { api6Mode: 'live', fetchImpl: fakeFetch(calls, { date: 'd', rates: { CNY: 7 } }) });
  assert.equal(calls.length, 2); // EUR and USD, one request each
  assert.deepEqual(Object.keys(facts.fx).sort(), ['EUR/CNY', 'USD/CNY']);
  await applyFxRates({ costs: {} }, { /* no fx in this region */ }, { api6Mode: 'live', fetchImpl: fakeFetch(calls, {}) });
  assert.equal(calls.length, 2);
});

const CONFIG = {
  region: 'T', version: 'v1', fx: { targetCurrency: 'CNY' },
  buildUp: [{ id: 'BASE_COST', type: 'BASE' }, { id: 'M', type: 'FACTOR', basis: ['BASE_COST'], rate: '0.1' }],
  constraints: [], rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
};
const run = (cur, fx) => price({
  request: { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity: 1 }] },
  facts: { costs: { P: { default: 'C', candidates: [{ value: '100', currency: cur, confidence: 'EXACT', source: { key: 'C' } }] } }, elements: {}, fx },
  config: CONFIG,
}).items[0];

test('the engine converts the finished build-up at the supplied rate, in the region currency, and the trace says rate/date/source', () => {
  const l = run('EUR', { 'EUR/CNY': { rate: '7.5', asOf: '2026-12-01', source: 'test' } });
  assert.equal(l.status, 'PRICED');
  assert.equal(l.result.unitPrice, '825'); // 100 x 1.1 x 7.5
  assert.equal(l.result.currency, 'CNY');
  const s = l.trace.steps.find((x) => x.id === 'FX_CONVERSION');
  assert.deepEqual(s.note, { from: 'EUR', to: 'CNY', rate: '7.5', asOf: '2026-12-01', source: 'test' });
});

test('a cost already in the region currency is not converted; a missing/failed rate is MISSING(FX_RATE_MISSING) naming the pair', () => {
  const same = run('CNY', {});
  assert.equal(same.result.unitPrice, '110');
  assert.equal(same.trace.steps.find((x) => x.id === 'FX_CONVERSION'), undefined);
  const none = run('USD', {});
  assert.equal(none.status, 'MISSING');
  assert.equal(none.missing.reason, 'FX_RATE_MISSING');
  assert.equal(none.missing.pair, 'USD/CNY');
  const failed = run('USD', { 'USD/CNY': { error: 'exchange-rate service not reachable (timed out)' } });
  assert.equal(failed.missing.reason, 'FX_RATE_MISSING');
  assert.match(failed.missing.detail, /not reachable/);
});

test('a region that does not convert (India) still gets the rate for a MOLV minimum in another currency: INR minimum -> the cost currency', async () => {
  const config = { constraints: [{ id: 'MOLV_MTS', kind: 'FLOOR', rules: [{ id: 'IN_CUST_MTS', min: 2000, currency: 'INR' }] }] };
  const facts = { costs: { A: { candidates: [{ currency: 'EUR' }, { currency: 'INR' }] } } };
  const calls = [];
  await applyFxRates(facts, config, { api6Mode: 'live', fetchImpl: fakeFetch(calls, { date: 'd', rates: { EUR: 0.0105 } }) });
  assert.equal(calls.length, 1);
  assert.match(calls[0], /base=INR&symbols=EUR$/); // INR itself needs no rate
  assert.equal(facts.fx['INR/EUR'].rate, '0.0105');
});
