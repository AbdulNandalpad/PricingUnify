const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ConfigStore } = require('@tss-pricing/config-model');
const { price } = require('@tss-pricing/engine-core');
require('./hermetic-env');

/** The four generic options through the config layer: a region sheet that declares them validates and prices; one that misuses them is refused at save. */
const prov = { source: 'HUMAN', authoredBy: 'test', authoredAt: '2026-12-04T00:00:00Z' };
const base = (extra = {}, buildUp) => ({
  region: 'AEROTEST', salesOrg: '*', version: '1', status: 'ACTIVE', validFrom: '2026-12-01', validTo: null, supersedes: null,
  rounding: { mode: 'HALF_UP', decimalPlaces: 2 }, resolution: [], constraints: [], provenance: prov,
  buildUp: buildUp || [
    { id: 'BASE_COST', type: 'BASE', provenance: prov },
    { id: 'SCM', type: 'FACTOR', basis: ['BASE_COST'], rate: '0.043', provenance: prov },
    { id: 'PACKAGING', type: 'ADDER', amount: '0.25', afterMargin: true, provenance: prov },
  ],
  ...extra,
});

test('a region sheet with all four options validates, saves and prices', () => {
  const store = new ConfigStore();
  const cfg = base({ costMinimum: { minRef: 'mov' }, leadTime: { addWeeks: [{ label: 'Buffer', weeks: '4' }] } });
  store.saveVersion(cfg);
  const config = store.getEffectiveAsOf('AEROTEST', '*', '2026-12-04');
  const out = price({
    request: { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity: 10, margin: { marginPct: '50' }, leadTimeWeeks: '6' }] },
    facts: { costs: { P: { default: 'C', candidates: [{ value: '1', currency: 'EUR', confidence: 'EXACT', source: { key: 'C' } }] } }, elements: { P: { mov: '100' } } },
    config,
  }).items[0];
  assert.equal(out.status, 'PRICED');
  assert.equal(out.result.unitPrice, '10.43');          // MOV 100 / 10 = 10 per piece, + 4.3 %
  assert.equal(out.result.sellingPrice, '21.11');       // 10.43 / 0.5 = 20.86 + 0.25 packaging after margin
  assert.equal(out.result.leadTime.weeks, '10');
});

test('misuse is refused at save: afterMargin on a FACTOR, a FACTOR based on an afterMargin charge, an unevaluable when', () => {
  const store = new ConfigStore();
  const bad = (cfg, re) => {
    let text = '';
    try { store.saveVersion(cfg); } catch (e) { text = `${e.message} ${JSON.stringify(e.errors || e.details || '')}`; }
    assert.match(text, re);
  };
  bad(base({}, [{ id: 'BASE_COST', type: 'BASE', provenance: prov }, { id: 'F', type: 'FACTOR', basis: ['BASE_COST'], rate: '0.1', afterMargin: true, provenance: prov }]), /afterMargin is only for ADDER/);
  bad(base({}, [{ id: 'BASE_COST', type: 'BASE', provenance: prov }, { id: 'PACK', type: 'ADDER', amount: '1', afterMargin: true, provenance: prov }, { id: 'F', type: 'FACTOR', basis: ['BASE_COST', 'PACK'], rate: '0.1', provenance: prov }]), /basis includes a charge flagged afterMargin/);
  bad(base({ costMinimum: { min: '10', when: 'this is not valid' } }), /costMinimum/);
  bad(base({ leadTime: { addWeeks: [{ weeks: '1', when: '??' }] } }), /leadTime addition 1/);
  bad(base({ costMinimum: {} }), /./);                   // needs min or minRef
});

test('the explanation texts and the opportunity strip know the new fields', () => {
  const { describeLine } = require('../lib/explain');
  const store = new ConfigStore();
  store.saveVersion(base({ costMinimum: { minRef: 'mov' } }));
  const config = store.getEffectiveAsOf('AEROTEST', '*', '2026-12-04');
  const line = price({
    request: { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity: 10, margin: { marginPct: '50' } }] },
    facts: { costs: { P: { default: 'C', candidates: [{ value: '1', currency: 'EUR', confidence: 'EXACT', source: { key: 'C' } }] } }, elements: { P: { mov: '100' } } },
    config,
  }).items[0];
  const text = describeLine({ trace: line.trace, result: line.result, quantity: 10 });
  assert.match(text.cost, /raised to the supplier minimum order value 100 ÷ 10 pcs = 10/);
  assert.doesNotMatch(text.cost, /PACKAGING/);                       // not landed cost
  assert.match(text.price, /0\.25 charges added after the margin/);
  assert.match(text.margin, /on the final price/);
});
