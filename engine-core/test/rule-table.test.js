const { test } = require('node:test');
const assert = require('node:assert/strict');
const { price, matchRuleTable } = require('../src/index');

/** Rule table: one row = one scenario; the first active row that fits gives markup / freight & duty / extra factor / pick. */
const ROWS = [
  { no: 15, description: 'JDE China, MTS', when: { ood: 'CN', stockClass: 'MTS' }, result: { landedCostPct: 0, markupPct: 3.7 } },
  { no: 17, description: 'SAP, Vietnam', when: { ood: 'SAP', supplierCountry: 'VN' }, result: { landedCostPct: 21, markupPct: 3.7, extraFactorPct: 6, extraFactorLabel: 'LCE Markup' } },
  { no: 18, description: 'SAP, US', when: { ood: 'SAP', supplierCountry: 'US' }, result: { landedCostPct: 32, markupPct: 3.7, extraFactorPct: 6 } },
  { no: 19, description: 'SAP, any other', when: { ood: 'SAP' }, result: { landedCostPct: 21, markupPct: 3.7, extraFactorPct: 6 } },
  { no: 21, description: 'switched off', active: false, when: {}, result: { markupPct: 99 } },
  { no: 30, description: 'not CN, not SAP', when: { ood: '!CN,SAP' }, result: { markupPct: 1, pick: true } },
];
const config = (extra = {}) => ({
  region: 'T', version: 'v1',
  ruleTable: { rows: ROWS },
  buildUp: [
    { id: 'BASE_COST', type: 'BASE' },
    { id: 'FD', type: 'FACTOR', basis: ['BASE_COST'], ruleField: 'landedCostPct' },
    { id: 'MARKUP', type: 'FACTOR', basis: ['BASE_COST', 'FD'], ruleField: 'markupPct' },
    { id: 'EXTRA', type: 'FACTOR', basis: ['BASE_COST', 'FD', 'MARKUP'], ruleField: 'extraFactorPct' },
    { id: 'PICK', type: 'PER_LINE', amount: '10', when: 'rule.pick === true' },
  ],
  rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
  ...extra,
});
const run = (cfg, item) => price({
  request: { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity: 10, ...item }] },
  facts: { costs: { P: { default: 'C', candidates: [{ value: '100', currency: 'EUR', confidence: 'EXACT', source: { key: 'C' } }] } } },
  config: cfg,
}).items[0];

test('the first row that fits decides all percentages; the trace names it', () => {
  const l = run(config(), { ood: 'SAP', supplierCountry: 'US' });
  // 100 + 32 % = 132; + 3.7 % of 132 = 136.884; + 6 % of that = 145.1
  assert.equal(l.status, 'PRICED');
  assert.equal(l.result.unitPrice, '145.1');
  assert.deepEqual(l.trace.rule, { no: 18, id: null, description: 'SAP, US' });
  assert.equal(l.trace.steps[1].note.rule.no, 18);
});

test('blank in a condition column means any; row order matters (Vietnam before the catch-all)', () => {
  assert.equal(run(config(), { ood: 'SAP', supplierCountry: 'VN' }).trace.rule.no, 17);
  assert.equal(run(config(), { ood: 'SAP', supplierCountry: 'KR' }).trace.rule.no, 19);
  assert.equal(run(config(), { ood: 'SAP' }).trace.rule.no, 19);
});

test('a blank result cell skips the step (contributes 0) and says so', () => {
  const l = run(config(), { ood: 'CN', stockClass: 'MTS' });
  assert.equal(l.result.unitPrice, '103.7'); // 100 + 0 % + 3.7 %, no extra factor
  const extra = l.trace.steps.find((s) => s.id === 'EXTRA');
  assert.equal(extra.note.skipped, true);
  assert.equal(extra.note.noRuleValue, 'extraFactorPct');
});

test('an inactive row is never used; "!" means none of; the pick switch gates a step through when', () => {
  const l = run(config(), { ood: 'SMA' });
  assert.equal(l.trace.rule.no, 30);
  assert.equal(l.result.unitPrice, '102'); // 100 + 1 % = 101, + pick 10 per order / 10 pcs = 1
  assert.equal(run(config(), { ood: 'SAP', supplierCountry: 'US' }).trace.steps.find((s) => s.id === 'PICK').note.skipped, true);
});

test('a line no row fits is a typed MISSING that names what was tested — never priced without a rule', () => {
  const l = run(config(), { ood: 'CN', stockClass: 'NonMTS' });
  assert.equal(l.status, 'MISSING');
  assert.equal(l.missing.reason, 'NO_RULE_MATCHED');
  assert.match(l.missing.detail, /ood = CN/);
  assert.match(l.missing.detail, /stockClass = NonMTS/);
});

test('an unknown value never satisfies a filled cell, negated or not', () => {
  assert.equal(matchRuleTable({ rows: [{ no: 1, when: { ood: '!CN' }, result: {} }] }, {}), null);
  assert.equal(matchRuleTable({ rows: [{ no: 1, when: { ood: 'CN' }, result: {} }] }, { ood: '' }), null);
  assert.equal(matchRuleTable({ rows: [{ no: 1, when: {}, result: {} }] }, {}).row.no, 1);
});

test('a step that reads a rule column in a region without a rule table is a config error (the engine refuses to run)', () => {
  const cfg = config();
  delete cfg.ruleTable;
  assert.throws(() => run(cfg, { ood: 'SAP' }), /no ruleTable/);
});

test('a region without ruleField steps and without a table prices exactly as before', () => {
  const l = run({ region: 'T', version: 'v', buildUp: [{ id: 'BASE_COST', type: 'BASE' }, { id: 'M', type: 'FACTOR', basis: ['BASE_COST'], rate: '0.1' }], rounding: { mode: 'HALF_UP', decimalPlaces: 2 } }, {});
  assert.equal(l.result.unitPrice, '110');
  assert.equal(l.trace.rule, null);
});

test('business segment and sales org are condition columns like any other', () => {
  const rows = [
    { no: 1, when: { segment: 'AUT', salesOrg: 'TSSDE' }, result: { markupPct: 10 } },
    { no: 2, when: { salesOrg: '!TSSDE' }, result: { markupPct: 5 } },
  ];
  assert.equal(matchRuleTable({ rows }, { segment: 'AUT', salesOrg: 'TSSDE' }).row.no, 1);
  assert.equal(matchRuleTable({ rows }, { segment: 'IND', salesOrg: 'TSSDE' }), null);
  assert.equal(matchRuleTable({ rows }, { segment: 'IND', salesOrg: 'TSSUS' }).row.no, 2);
  assert.equal(matchRuleTable({ rows }, { segment: 'AUT' }), null); // an unknown sales org never satisfies a filled cell
});
