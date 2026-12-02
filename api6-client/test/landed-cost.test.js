const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApi6Client } = require('../src/index');

const liveClient = (answer, calls) => createApi6Client({
  mode: 'live', baseUrl: 'https://api6.example',
  fetchImpl: async (url, init) => { calls.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 200, json: async () => answer, text: async () => JSON.stringify(answer) }; },
});

test('fetchLandedCostRates: one request for the distinct supplier x plant pairs; SAP percent -> fraction; no record -> null; a calculation type we do not apply is reported, not applied', async () => {
  const calls = [];
  const client = liveClient({
    status: { statusCode: 'SUCCESS', faultMessage: [] },
    landedCostList: [
      { supplierCode: 'X_SIL', plant: 'LG01', freight: { conditionType: 'ZFR1', calculationType: 'PERCENT', value: '0.60', validFrom: '2026-01-01', validTo: '9999-12-31' }, duty: null, tariff: { conditionType: 'ZTAR', calculationType: 'FIXED', value: '3', currency: 'USD' } },
    ],
  }, calls);
  const res = await client.fetchLandedCostRates({
    region: 'AMERICAS', validOn: '2026-12-02',
    items: [{ supplier: 'X_SIL', warehouse: 'LG01', partNumber: 'A' }, { supplier: 'X_SIL', warehouse: 'LG01', partNumber: 'B' }, { partNumber: 'C' }],
  });
  assert.equal(res.status, 'OK');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].body.items, [{ supplierCode: 'X_SIL', plant: 'LG01' }]); // one pair, no line without supplier / plant
  assert.match(calls[0].url, /getLandedCostRates$/);
  assert.equal(res.results[0].freight.rate, '0.006'); // 0.60 % as SAP holds it
  assert.equal(res.results[0].freight.conditionType, 'ZFR1');
  assert.equal(res.results[0].duty, null);
  assert.deepEqual(res.results[0].tariff, { unsupported: 'FIXED', conditionType: 'ZTAR' });
  assert.equal(res.results[1].freight.rate, '0.006');
  assert.deepEqual(res.results[2], { freight: null, duty: null, tariff: null }); // nothing to ask for a line without supplier / plant
});

test('fetchLandedCostRates: a failing answer is a typed FAILED, never a throw; with no supplier / plant on any line nothing is called', async () => {
  const calls = [];
  const failing = liveClient({ status: { statusCode: 'FAILED', faultMessage: ['vendor unknown'] } }, calls);
  const res = await failing.fetchLandedCostRates({ region: 'AMERICAS', items: [{ supplier: 'S', warehouse: 'W', partNumber: 'A' }] });
  assert.equal(res.status, 'FAILED');
  assert.match(res.message, /vendor unknown/);
  const none = await failing.fetchLandedCostRates({ region: 'AMERICAS', items: [{ partNumber: 'A' }] });
  assert.equal(none.status, 'OK');
  assert.equal(calls.length, 1);
  const broken = createApi6Client({ mode: 'live', baseUrl: 'https://api6.example', fetchImpl: async () => { throw new Error('ECONNRESET'); } });
  assert.equal((await broken.fetchLandedCostRates({ region: 'AMERICAS', items: [{ supplier: 'S', warehouse: 'W' }] })).status, 'FAILED');
});
