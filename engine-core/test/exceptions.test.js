const { test } = require('node:test');
const assert = require('node:assert/strict');
const { price, hoistExceptions } = require('..');

const prov = { source: 'HUMAN', authoredBy: 't', authoredAt: '2026-01-01T00:00:00Z' };
const base = {
  region: 'X', salesOrg: '*', version: '1', status: 'ACTIVE', validFrom: '2026-01-01', resolution: [], rounding: { mode: 'HALF_UP', decimalPlaces: 2 }, provenance: prov,
  buildUp: [{ id: 'BASE_COST', type: 'BASE' }, { id: 'MARKUP', type: 'FACTOR', basis: ['BASE_COST'], rate: '0.10' }],
};
const exceptions = {
  fixedPriceUnit: 1,
  steps: [{ id: 'SPECIAL', type: 'FACTOR', basis: ['BASE_COST'], rate: '0.05' }],
  marginRules: [{ id: 'M', marginPct: '20' }],
};
const request = { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity: 1 }] };
const facts = { costs: { P: { default: 'C', candidates: [{ value: '100', currency: 'EUR', confidence: 'EXACT', source: { key: 'C' } }] } }, elements: { P: {} } };

test('hoistExceptions appends steps, lists and single options, leaves the input alone, and is harmless twice', () => {
  const cfg = { ...base, exceptions };
  const once = hoistExceptions(cfg);
  assert.deepEqual(once.buildUp.map((e) => e.id), ['BASE_COST', 'MARKUP', 'SPECIAL']);
  assert.equal(once.fixedPriceUnit, 1);
  assert.equal(once.marginRules.length, 1);
  assert.equal(once.exceptions, undefined);
  assert.deepEqual(cfg.buildUp.map((e) => e.id), ['BASE_COST', 'MARKUP'], 'the input is not changed');
  assert.deepEqual(hoistExceptions(once).buildUp.map((e) => e.id), ['BASE_COST', 'MARKUP', 'SPECIAL'], 'a second pass adds nothing');
  assert.equal(hoistExceptions(base), base, 'a region without exceptions is returned as is');
});

test('price() gives the same answer for a region with exceptions as for the same region declared flat', () => {
  const grouped = price({ request, facts, config: { ...base, exceptions } });
  const flat = price({ request, facts, config: { ...base, buildUp: [...base.buildUp, ...exceptions.steps], fixedPriceUnit: 1, marginRules: exceptions.marginRules } });
  assert.equal(grouped.items[0].status, 'PRICED');
  assert.equal(grouped.items[0].result.unitPrice, '115'); // 100 + 10 + 5
  assert.equal(grouped.items[0].result.sellingPrice, flat.items[0].result.sellingPrice);
  assert.equal(grouped.items[0].result.marginPct, '20');   // the predefined margin from the exceptions
});
