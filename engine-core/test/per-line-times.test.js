const { test } = require('node:test');
const assert = require('node:assert/strict');
const { price } = require('../src/index');

/** A per-order charge (the pick) can be multiplied by an item field named in config: 21 EUR x number of picks. */
const cfg = (extra) => ({
  region: 'T', version: 'v1',
  buildUp: [{ id: 'BASE_COST', type: 'BASE' }, { id: 'PICK', type: 'PER_LINE', amount: '21', ...extra }],
  rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
});
const run = (config, item = {}) => price({
  request: { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity: 10, ...item }] },
  facts: { costs: { P: { default: 'C', candidates: [{ value: '100', currency: 'EUR', confidence: 'EXACT', source: { key: 'C' } }] } } },
  config,
}).items[0];

test('the pick is charged once per pick: 21 x 2 picks spread over 10 pcs', () => {
  const l = run(cfg({ timesItemField: 'picks', timesDefault: 1 }), { picks: 2 });
  assert.equal(l.result.unitPrice, '104.2');
  assert.equal(l.trace.steps[1].note.times, '2');
});

test('0 picks is a real answer: no pick charge', () => {
  assert.equal(run(cfg({ timesItemField: 'picks', timesDefault: 1 }), { picks: 0 }).result.unitPrice, '100');
});

test('a blank field takes the declared default; without a default the line is typed MISSING', () => {
  assert.equal(run(cfg({ timesItemField: 'picks', timesDefault: 1 })).result.unitPrice, '102.1');
  const l = run(cfg({ timesItemField: 'picks' }));
  assert.equal(l.status, 'MISSING');
  assert.equal(l.missing.reason, 'MULTIPLIER_MISSING');
});

test('a non-numeric or negative number of picks is a typed MISSING, not a thrown error', () => {
  assert.equal(run(cfg({ timesItemField: 'picks', timesDefault: 1 }), { picks: 'abc' }).status, 'MISSING');
  assert.equal(run(cfg({ timesItemField: 'picks', timesDefault: 1 }), { picks: -1 }).status, 'MISSING');
});

test('a charge without timesItemField is unchanged (picks on the item are ignored)', () => {
  assert.equal(run(cfg({}), { picks: 5 }).result.unitPrice, '102.1');
});
