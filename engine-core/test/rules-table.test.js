const { test } = require('node:test');
const assert = require('node:assert/strict');
const { price } = require('../src/index');
const { CONFIDENCE, PURPOSE } = require('../src/cost');

/** A FACTOR may carry a RULES TABLE: rows top to bottom, the FIRST row whose conditions hold supplies the rate; none holds = step skipped. */
const CONFIG = {
  region: 'T', version: 'v1',
  buildUp: [
    { id: 'BASE_COST', type: 'BASE' },
    { id: 'FD', type: 'FACTOR', basis: ['BASE_COST'], rules: [
      { id: 'R_US', when: "item.country === 'US'", rate: '0.32' },
      { id: 'R_SPECIAL', when: ["item.ood === 'CN'", "item.country === 'XX' || item.country === 'YY'"], rate: '0.5' },
      { id: 'R_REST', rate: '0.21' },
    ] },
    { id: 'ONLY_CN', type: 'FACTOR', basis: ['BASE_COST', 'FD'], rules: [{ id: 'R_CN', when: "item.ood === 'CN'", rate: '0.1' }] },
  ],
  constraints: [], rounding: { mode: 'HALF_UP', decimalPlaces: 4 },
};
const run = (item) => price({
  request: { context: { purpose: PURPOSE.INDICATIVE }, items: [{ partNumber: 'P', quantity: 1, ...item }] },
  facts: { costs: { P: { default: 'C', candidates: [{ value: '100', currency: 'CNY', confidence: CONFIDENCE.EXACT, source: { key: 'C' } }] } }, elements: {} },
  config: CONFIG,
}).items[0];
const step = (r, id) => r.trace.steps.find((s) => s.id === id);

test('the first matching row decides the rate and the trace names it', () => {
  const r = run({ country: 'US', ood: 'SAP' });
  assert.equal(r.result.unitPrice, '132');
  assert.equal(step(r, 'FD').note.rule.id, 'R_US');
  assert.equal(run({ country: 'IT', ood: 'SAP' }).result.unitPrice, '121'); // catch-all row
});

test('rows are ordered: an earlier row wins over a later one that would also hold', () => {
  assert.equal(step(run({ country: 'XX', ood: 'CN' }), 'FD').note.rule.id, 'R_SPECIAL'); // either/or inside a row
  assert.equal(step(run({ country: 'XX', ood: 'SAP' }), 'FD').note.rule.id, 'R_REST');
});

test('no row holding = the step does not apply (0, recorded as skipped), later steps still work', () => {
  const r = run({ country: 'US', ood: 'SAP' });
  assert.equal(step(r, 'ONLY_CN').note.noRuleMatched, true);
  assert.equal(run({ country: 'US', ood: 'CN' }).result.unitPrice, '145.2'); // (100+32) + 10 % of 132 = 145.2
});
