const { test } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateWhen, checkWhen } = require('../src/when');

test('"a || b" is either/or inside one condition; the list form stays AND', () => {
  const e = "item.ood !== 'CN' || item.supplier === '88058' || item.stockClass === 'NonMTS'";
  assert.equal(evaluateWhen(e, { item: { ood: 'CN', supplier: 'X', stockClass: 'MTS' } }), false);
  assert.equal(evaluateWhen(e, { item: { ood: 'SAP', supplier: 'X', stockClass: 'MTS' } }), true);
  assert.equal(evaluateWhen(e, { item: { ood: 'CN', supplier: 88058, stockClass: 'MTS' } }), true);
  assert.equal(evaluateWhen(e, { item: { ood: 'CN', supplier: 'X', stockClass: 'NonMTS' } }), true);
  assert.equal(evaluateWhen([e, "item.supplierCountry === 'US'"], { item: { ood: 'SAP', supplierCountry: 'DE' } }), false);
});

test('checkWhen validates every part of an either/or condition', () => {
  assert.equal(checkWhen("item.a === 1 || item.b === 2"), null);
  assert.match(checkWhen("item.a === 1 || nonsense"), /unsupported/);
});
