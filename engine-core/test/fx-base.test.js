const { test } = require('node:test');
const assert = require('node:assert/strict');
const { price } = require('../src/index');

/** Europe (owner 2026-12-02): convert from the COST currency to the line's PRICE currency, up front, then calculate. */
const config = {
  region: 'T', version: 'v1',
  fx: { targetItemField: 'priceCurrency', convertAt: 'BASE' },
  buildUp: [
    { id: 'BASE_COST', type: 'BASE' },
    { id: 'MARKUP', type: 'FACTOR', basis: ['BASE_COST'], rate: '0.1' },
    { id: 'PICK', type: 'PER_LINE', amount: '21', currency: 'EUR' },
  ],
  rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
};
const FX = { 'USD/EUR': { rate: '0.9', asOf: '2026-12-01', source: 'test' }, 'EUR/USD': { rate: '1.1', asOf: '2026-12-01', source: 'test' } };
const run = (item, fx = FX) => price({
  request: { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity: 10, ...item }] },
  facts: { costs: { P: { default: 'C', candidates: [{ value: '100', currency: 'USD', confidence: 'EXACT', source: { key: 'C' } }] } }, fx },
  config,
}).items[0];

test('cost in USD, price currency EUR: the base converts first, then the build-up and the EUR pick run in EUR', () => {
  const l = run({ priceCurrency: 'EUR' });
  assert.equal(l.status, 'PRICED');
  assert.equal(l.result.currency, 'EUR');
  assert.equal(l.result.unitPrice, '101.1'); // 100 x 0.9 = 90, +10 % = 99, + 21 / 10 = 2.1
  const base = l.trace.steps.find((s) => s.id === 'BASE_COST');
  assert.equal(base.note.fx.from, 'USD');
  assert.equal(base.note.fx.rate, '0.9');
  assert.equal(base.note.fx.original, '100');
});

test('cost already in the price currency: the base is left alone, only the pick (EUR) is converted into USD', () => {
  const l = run({ priceCurrency: 'USD' });
  assert.equal(l.result.currency, 'USD');
  assert.equal(l.result.unitPrice, '112.31'); // 100 + 10 + (21 x 1.1) / 10 = 2.31
  assert.equal(l.trace.steps.find((s) => s.id === 'PICK').note.fx.to, 'USD');
});

test('no price currency on the line: nothing is converted, the cost currency stays', () => {
  const l = run({});
  assert.equal(l.result.currency, 'USD');
  assert.equal(l.result.unitPrice, '112.1');
});

test('a missing exchange rate is a typed MISSING that names the pair, never a guess', () => {
  const l = run({ priceCurrency: 'EUR' }, {});
  assert.equal(l.status, 'MISSING');
  assert.equal(l.missing.reason, 'FX_RATE_MISSING');
  assert.equal(l.missing.pair, 'USD/EUR');
  const l2 = run({ priceCurrency: 'USD' }, {});
  assert.equal(l2.missing.reason, 'FX_RATE_MISSING');
  assert.equal(l2.missing.pair, 'EUR/USD'); // the pick's own currency
});
