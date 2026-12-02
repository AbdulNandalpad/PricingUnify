const { test } = require('node:test');
const assert = require('node:assert/strict');
const { evaluateWhen } = require('../src/when');

// An id typed as a number in config must still match the string C4C sends ("88058"), and the other way round.
test('=== / !== / in treat a number and its numeric string as the same id; everything else stays strict', () => {
  assert.equal(evaluateWhen('item.supplier === 88058', { item: { supplier: '88058' } }), true);
  assert.equal(evaluateWhen("item.supplier === '88058'", { item: { supplier: 88058 } }), true);
  assert.equal(evaluateWhen('item.supplier !== 88058', { item: { supplier: '88058' } }), false);
  assert.equal(evaluateWhen('item.productCategory in 10,20', { item: { productCategory: '20' } }), true);
  assert.equal(evaluateWhen('item.supplier === 88058', { item: { supplier: '88059' } }), false);
  assert.equal(evaluateWhen('item.supplier === 88058', { item: {} }), false); // a missing value is not equal to anything
  assert.equal(evaluateWhen('item.flag === true', { item: { flag: 'true' } }), false); // booleans are not relaxed
});
