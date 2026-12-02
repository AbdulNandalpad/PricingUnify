const { test } = require('node:test');
const assert = require('node:assert/strict');
const { price } = require('../src/index');

/** The engine only MARKS a quantity-raising rule that asked for re-pricing; the caller (srv) does the second pass
 *  (it needs the cost at the new quantity, which the pure kernel cannot fetch). */
const mk = (extra) => ({
  region: 'T', version: 'v1',
  buildUp: [{ id: 'BASE_COST', type: 'BASE' }],
  constraints: [{ id: 'MOLV', type: 'CONSTRAINT', kind: 'FLOOR', mode: 'QUANTITY', min: '1000', ...extra }],
  rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
});
const run = (config, quantity = 1) => price({
  request: { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity }] },
  facts: { costs: { P: { default: 'C', candidates: [{ value: '100', currency: 'EUR', confidence: 'EXACT', source: { key: 'C' } }] } } },
  config,
}).items[0];

test('a quantity-raising rule with repriceAtNewQuantity is marked reprice in the trace', () => {
  const l = run(mk({ repriceAtNewQuantity: true }));
  assert.equal(l.result.quantity, 10);
  assert.equal(l.trace.constraintPasses[0].reprice, true);
});

test('without the flag the trace carries no reprice mark', () => {
  assert.equal(run(mk({})).trace.constraintPasses[0].reprice, undefined);
});

test('a line that already meets the minimum raises nothing and is not marked', () => {
  const l = run(mk({ repriceAtNewQuantity: true }), 50);
  assert.equal(l.result.quantity, 50);
  assert.deepEqual(l.trace.constraintPasses, []);
});
