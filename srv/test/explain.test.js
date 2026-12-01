const { test } = require('node:test');
const assert = require('node:assert/strict');
const { describeLine } = require('../lib/explain');
const { createC4cClient: createRawClient } = require('../lib/c4c-client');
const { batchAware } = require('./batch-aware');
const createC4cClient = (opts = {}) => createRawClient(opts.fetchImpl ? { ...opts, fetchImpl: batchAware(opts.fetchImpl) } : opts);

// Shape taken from a real EUROPE run (BI-SAMPLE-0219, qty 21, supplier X_SIL -> 1020, margin 20 %).
const LINE = {
  quantity: 21, priceUnit: 100, additionalCost: '1',
  result: { unitPrice: '102.46', currency: 'EUR', quantity: 21, priceUnit: '100', sellingPrice: '128.08', marginPct: '20', priceBy: 'MARGIN' },
  trace: {
    configVersion: '2026.08.0',
    costCandidate: { value: '0.0219', currency: 'EUR', source: { system: 'CCD' }, selectedBy: 'ACCESS_SEQUENCE:CCD' },
    steps: [
      { id: 'BASE_COST', type: 'BASE', delta: '0.0219' },
      { id: 'SCM_MARKUP', type: 'FACTOR', delta: '0.00105', note: { rate: '0.048' } },
      { id: 'FREIGHT', type: 'FACTOR', delta: '0.000132', note: { rate: '0.006' } },
      { id: 'TARIFF', type: 'FACTOR', delta: '0', note: { rate: '0' } },
      { id: 'PICK_CHARGE', type: 'PER_LINE', delta: '1', note: { perQuantity: 21 } },
      { id: 'LANDED_ADDER', type: 'ADDER', delta: '0', note: { skipped: true, when: 'item.stockClass === "NonMTS"' } },
    ],
  },
};

test('cost text: base cost, each applied step, the spread pick, unit, qty, skipped steps, config version + stamp', () => {
  const d = describeLine(LINE, { kind: 'QUOTE', max: 255, stamp: 'alice 2026-12-01' });
  assert.equal(d.cost, '[AddCost 1] 0.0219 EUR (Unit Cost) + 4.8% (SCM_MARKUP) + 0.6% (FREIGHT) + 21 EUR per order ÷ 21 pcs (PICK_CHARGE) = 102.46 EUR per 100 pcs; qty 21; not applied: LANDED_ADDER [config 2026.08.0, alice 2026-12-01]');
  assert.equal(d.source, 'Cost from CCD (cost source order → CCD)');
  assert.equal(d.price, 'Price = landed cost 102.46 ÷ (1 − 20%) = 128.08 EUR per 100 pcs (margin entered by the user)');
  assert.equal(d.margin, 'Margin 20% of the selling price (entered by the user)');
});

test('typed price and predefined margin are described as such; no selling price -> no price/margin text; opportunity never gets them', () => {
  const manual = describeLine({ ...LINE, result: { ...LINE.result, priceBy: 'MANUAL', marginPct: '31.5' } }, { kind: 'QUOTE' });
  assert.match(manual.price, /^Price entered by the user: 128.08 EUR per 100 pcs; margin derived from the landed cost 102.46/);
  assert.match(manual.margin, /derived from the typed price/);
  const rule = describeLine({ ...LINE, result: { ...LINE.result, priceBy: 'DEFAULT_RULE', marginRule: 'TSSB-A' } }, { kind: 'QUOTE' });
  assert.match(rule.price, /predefined margin TSSB-A/);
  const none = describeLine({ ...LINE, result: { unitPrice: '102.46', currency: 'EUR', priceUnit: '100' } }, { kind: 'QUOTE' });
  assert.equal(none.price, '');
  assert.equal(none.margin, '');
  const opp = describeLine({ ...LINE, result: { landedCost: '102.46', currency: 'EUR', priceUnit: '100' }, additionalCost: '0' }, { kind: 'OPPORTUNITY' });
  assert.equal(opp.price, '');
  assert.equal(opp.margin, '');
  assert.match(opp.cost, /= 102.46 EUR per 100 pcs/);
  assert.ok(!opp.cost.startsWith('[AddCost'), 'flag 0 is not announced');
});

test('texts are cut to the configured length but the config/date stamp always survives', () => {
  const d = describeLine(LINE, { kind: 'QUOTE', max: 120, stamp: 'alice 2026-12-01' });
  assert.ok(d.cost.length <= 120, String(d.cost.length));
  assert.ok(d.cost.endsWith('[config 2026.08.0, alice 2026-12-01]'));
  assert.ok(d.cost.includes('…'));
});

test('a line without a trace or result yields empty texts, never placeholders', () => {
  assert.deepEqual(describeLine({}, { kind: 'QUOTE' }), { cost: '', price: '', margin: '', source: '' });
});

function fakeC4c() {
  const calls = [];
  const res = (body, status = 200) => ({ ok: status < 300, status, headers: { get: (k) => (k.toLowerCase() === 'x-csrf-token' ? 'tok' : null) }, json: async () => body });
  return {
    calls,
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      if (init.method === 'PATCH') return res({}, 204);
      if (url.includes('CollectionX')) return res({});
      if (/SalesQuoteItemCollection|OpportunityItemCollection/.test(url)) return res({ d: { results: [{ ObjectID: 'I1', ItemID: '10', ID: '10', ProductInternalID: 'BI-SAMPLE-0219', ProductID: 'BI-SAMPLE-0219', __metadata: { etag: 'e' } }] } });
      if (/SalesQuoteCollection|OpportunityCollection/.test(url)) return res({ d: { results: [{ ObjectID: 'H1', __metadata: { etag: 'h' } }] } });
      return res({});
    },
  };
}
const DEST = { name: 'C4C_ODATA', url: 'https://c4c.example', username: 'u', password: 'p' };

test('write-back records the calculation in C4C\'s own description fields; an opportunity gets only cost + source text', async () => {
  const now = () => new Date('2026-12-01T10:00:00Z');
  const q = fakeC4c();
  const quote = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: q.fetchImpl, now }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ partNumber: 'BI-SAMPLE-0219', itemId: '10', ...LINE, landedCost: '102.46', price: '128.08', marginPct: '20' }],
  });
  assert.equal(quote.status, 'OK');
  const body = q.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body;
  assert.match(body.Cdesc_SDK, /^\[AddCost 1\] 0\.0219 EUR \(Unit Cost\)/);
  assert.match(body.Cdesc_SDK, /\[config 2026\.08\.0, alice 2026-12-01\]$/);
  assert.equal(body.sDesc_SDK, 'Cost from CCD (cost source order → CCD)');
  assert.match(body.Pdesc_SDK, /^Price = landed cost 102\.46/);
  assert.match(body.Mdesc_SDK, /^Margin 20%/);

  const o = fakeC4c();
  await createC4cClient({ resolveDestination: () => DEST, fetchImpl: o.fetchImpl, now }).writeBack({
    objectType: 'OPPORTUNITY', objectId: 'O-1', user: 'alice',
    items: [{ partNumber: 'BI-SAMPLE-0219', itemId: '10', ...LINE, result: { ...LINE.result, sellingPrice: undefined } , landedCost: '102.46', price: '128.08' }],
  });
  const ob = o.calls.find((c) => c.method === 'PATCH' && c.url.includes('OpportunityItemCollection')).body;
  assert.equal(ob.Cdesc_SDK, undefined, 'an opportunity item has no calculation-text fields (none exist in its entity)');
  assert.equal(ob.sDesc_SDK, undefined);
  assert.equal(ob.Pdesc_SDK, undefined);
  assert.equal(ob.Mdesc_SDK, undefined);
  assert.equal(ob.MainPrice, undefined);

  const off = fakeC4c();
  await createC4cClient({ resolveDestination: () => DEST, fetchImpl: off.fetchImpl, fieldMap: { costDesc: '', priceDesc: '', marginDesc: '', sourceDesc: '' } }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'BI-SAMPLE-0219', itemId: '10', ...LINE, landedCost: '102.46' }],
  });
  const fb = off.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body;
  assert.equal(fb.Cdesc_SDK, undefined); // a blank name switches the text off
});
