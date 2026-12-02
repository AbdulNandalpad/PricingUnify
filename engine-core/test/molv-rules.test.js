const { test } = require('node:test');
const assert = require('node:assert/strict');
const { price } = require('../src/index');

/** An order-rule (MOLV) may carry a RULES TABLE: the first row whose conditions hold gives the minimum + currency. */
const CONFIG = {
  region: 'T', version: 'v1', fx: { targetCurrency: 'CNY' },
  buildUp: [{ id: 'BASE_COST', type: 'BASE' }],
  constraints: [{ id: 'MOLV', type: 'CONSTRAINT', kind: 'FLOOR', mode: 'QUANTITY', minRef: 'molv', rules: [
    { id: 'R_EUR', when: ["item.supplier === 'S1'", "item.productCategory === 'TW'"], min: 400, currency: 'EUR' },
    { id: 'R_S1', when: "item.supplier === 'S1'", min: 250, currency: 'USD' },
    { id: 'R_CNY', when: "item.supplier === 'S2'", min: 800, currency: 'CNY' },
  ] }],
  rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
};
const FX = { 'EUR/CNY': { rate: '8', asOf: '2026-12-01', source: 't' }, 'USD/CNY': { rate: '7', asOf: '2026-12-01', source: 't' } };
const run = (item, fx = FX, molv = '500') => price({
  request: { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity: 1, ...item }] },
  facts: { costs: { P: { default: 'C', candidates: [{ value: '100', currency: 'CNY', confidence: 'EXACT', source: { key: 'C' } }] } }, elements: { P: { molv } }, fx },
  config: CONFIG,
}).items[0];

test('the first matching row decides the minimum; its currency is converted at the supplied rate and the trace says so', () => {
  const a = run({ supplier: 'S1', productCategory: 'TW' });
  assert.equal(a.result.quantity, 32);                 // 400 EUR x 8 = 3200 CNY / 100 per piece
  assert.equal(a.trace.constraintPasses[0].rule, 'R_EUR');
  assert.equal(a.trace.constraintPasses[0].ruleMin, '400');
  assert.equal(a.trace.constraintPasses[0].rate, '8');
  assert.equal(run({ supplier: 'S1', productCategory: 'XX' }).result.quantity, 18);   // next row: 250 USD x 7 = 1750 -> 17.5 -> 18
});

test('a row in the price currency needs no rate; no row holding falls back to the supplier terms (minRef)', () => {
  assert.equal(run({ supplier: 'S2' }, {}).result.quantity, 8);          // 800 CNY, no fx needed
  const fallback = run({ supplier: 'S9' });
  assert.equal(fallback.result.quantity, 5);                              // the part's own molv fact 500
  assert.equal(fallback.trace.constraintPasses[0].rule, undefined);
});

test('a row in another currency without an exchange rate is reported as not checked — never guessed', () => {
  const l = run({ supplier: 'S1', productCategory: 'XX' }, {});
  assert.equal(l.status, 'PRICED');
  assert.equal(l.result.quantity, 1);
  assert.deepEqual(l.trace.constraintSkipped, [{ id: 'MOLV', reason: 'FX_RATE_MISSING', pair: 'USD/CNY', rule: 'R_S1' }]);
});
