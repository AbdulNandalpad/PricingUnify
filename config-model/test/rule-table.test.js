const { test } = require('node:test');
const assert = require('node:assert/strict');
const { validateRegionConfig } = require('../src/validate');
const { europeConfig, HUMAN_PROVENANCE } = require('./fixtures');

const withTable = (rows, buildUp) => europeConfig({
  ruleTable: { rows },
  buildUp: buildUp || [
    { id: 'BASE_COST', type: 'BASE', provenance: HUMAN_PROVENANCE },
    { id: 'MARKUP', type: 'FACTOR', basis: ['BASE_COST'], ruleField: 'markupPct', provenance: HUMAN_PROVENANCE },
  ],
  constraints: [],
});
const ok = { no: 1, description: 'any', result: { markupPct: 4.8 } };

test('a rule table with a step that reads its column validates', () => {
  assert.equal(validateRegionConfig(withTable([ok, { no: 2, description: 'US', when: { supplierCountry: 'US', ood: '!CN,SAP' }, result: { markupPct: '6.7', pick: true } }])), true);
});

test('a condition column the table does not know is refused', () => {
  assert.throws(() => validateRegionConfig(withTable([{ ...ok, when: { colour: 'red' } }])), /validation failed/);
});

test('two rows with the same rule number, or a negative percentage, are refused', () => {
  assert.throws(() => validateRegionConfig(withTable([ok, { ...ok, description: 'again' }])), (e) => /business-rule/.test(e.message) && /used twice/.test(JSON.stringify(e.details)));
  assert.throws(() => validateRegionConfig(withTable([{ ...ok, result: { markupPct: -1 } }])), /validation|business-rule/);
});

test('a step that reads a rule column needs the table, and cannot also carry its own rate', () => {
  const noTable = europeConfig({ buildUp: [{ id: 'BASE_COST', type: 'BASE', provenance: HUMAN_PROVENANCE }, { id: 'M', type: 'FACTOR', basis: ['BASE_COST'], ruleField: 'markupPct', provenance: HUMAN_PROVENANCE }], constraints: [] });
  assert.throws(() => validateRegionConfig(noTable), (e) => /no rule table/.test(JSON.stringify(e.details)));
  const both = withTable([ok], [{ id: 'BASE_COST', type: 'BASE', provenance: HUMAN_PROVENANCE }, { id: 'M', type: 'FACTOR', basis: ['BASE_COST'], ruleField: 'markupPct', rate: 0.1, provenance: HUMAN_PROVENANCE }]);
  assert.throws(() => validateRegionConfig(both), (e) => /cannot be combined/.test(JSON.stringify(e.details)));
});

test('a step may gate on the pick switch of the matched rule', () => {
  assert.equal(validateRegionConfig(withTable([ok], [
    { id: 'BASE_COST', type: 'BASE', provenance: HUMAN_PROVENANCE },
    { id: 'PICK', type: 'PER_LINE', amount: 21, when: 'rule.pick === true', provenance: HUMAN_PROVENANCE },
  ])), true);
});
