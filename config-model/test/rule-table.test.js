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

// ---- region options added for aerospace-style regions: own supplier terms, fixed price unit, minimum line value on the selling price ----
const prov2 = { source: 'HUMAN', authoredBy: 'test', authoredAt: '2026-12-04T00:00:00Z' };
const optionRegion = (extra = {}) => ({
  region: 'OPTIONTEST', salesOrg: '*', version: '1', status: 'ACTIVE', validFrom: '2026-12-01', validTo: null, supersedes: null,
  rounding: { mode: 'HALF_UP', decimalPlaces: 2 }, resolution: [], constraints: [], provenance: prov2,
  buildUp: [{ id: 'BASE_COST', type: 'BASE', provenance: prov2 }],
  ...extra,
});
const errorsOf = (cfg) => { try { new (require('../src/store').ConfigStore)().saveVersion(cfg); return ''; } catch (e) { return `${e.message} ${JSON.stringify(e.errors || e.details || '')}`; } };

test('a region with its own supplier terms, a fixed price unit and a selling-price minimum validates', () => {
  assert.equal(errorsOf(optionRegion({
    fixedPriceUnit: 1,
    supplierTerms: [{ supplier: 'Sup A - 1', aliases: ['Sup A', '1'], terms: { mov: '100', freightDuty: '0.02', mlv: { GBP: '200', USD: '300' } } }],
    constraints: [{ id: 'MLV', type: 'CONSTRAINT', kind: 'FLOOR', mode: 'PRICE', on: 'SELL_PRICE', minRef: 'mlv', provenance: prov2 }],
  })), '');
});

test('two suppliers may not share a name or alias (the line would be ambiguous), and a selling-price minimum needs a FLOOR', () => {
  assert.match(errorsOf(optionRegion({ supplierTerms: [
    { supplier: 'A', aliases: ['x'], terms: { mov: '1' } }, { supplier: 'B', aliases: ['X'], terms: { mov: '2' } }] })), /names two different suppliers/);
  assert.match(errorsOf(optionRegion({ constraints: [{ id: 'S', type: 'CONSTRAINT', kind: 'STEP', step: '1', on: 'SELL_PRICE', provenance: prov2 }] })), /on SELL_PRICE/);
});

test('exceptions: a region keeps its special items in ONE group, and they are validated like the rest', () => {
  const { validateRegionConfig } = require('..');
  const prov = { source: 'HUMAN', authoredBy: 't', authoredAt: '2026-01-01T00:00:00Z' };
  const doc = (exceptions) => ({ region: 'X', salesOrg: '*', version: '1', status: 'ACTIVE', validFrom: '2026-01-01', resolution: [], provenance: prov,
    buildUp: [{ id: 'BASE_COST', type: 'BASE', provenance: prov }], exceptions });
  assert.equal(validateRegionConfig(doc({ steps: [{ id: 'PACKAGING', type: 'ADDER', amount: '1', afterMargin: true, provenance: prov }], fixedPriceUnit: 1 })), true);
  assert.throws(() => validateRegionConfig(doc({ steps: [{ id: 'BAD', type: 'FACTOR', provenance: prov }] })), (e) => e.name === 'ConfigValidationError'); // a FACTOR still needs its basis
  assert.throws(() => validateRegionConfig(doc({ steps: [{ id: 'BASE_COST', type: 'ADDER', amount: '1', provenance: prov }] })), (e) => JSON.stringify(e.details).includes('Duplicate')); // ids stay unique across the group
  assert.throws(() => validateRegionConfig(doc({ somethingElse: 1 })), (e) => e.name === 'ConfigValidationError');
});
