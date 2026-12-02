'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const { shortSupplierId, resolveSupplierId } = require('../lib/supplier-id');

test('C4C holds the first 5 characters of a supplier code', () => {
  assert.strictEqual(shortSupplierId('A_CDH_CX'), 'A_CDH');
  assert.strictEqual(shortSupplierId(' E_MLT_AC '), 'E_MLT');
  assert.strictEqual(shortSupplierId('S_BNG'), 'S_BNG');
  assert.strictEqual(shortSupplierId(null), '');
});

test('a long id that is itself on file is kept, otherwise it is shortened', () => {
  const onFile = new Set(['US-ACME']);
  assert.strictEqual(resolveSupplierId('US-ACME', (id) => onFile.has(id)), 'US-ACME');
  assert.strictEqual(resolveSupplierId('A_CDH_CX', (id) => onFile.has(id)), 'A_CDH');
  assert.strictEqual(resolveSupplierId('ACME', () => false), 'ACME');
});
