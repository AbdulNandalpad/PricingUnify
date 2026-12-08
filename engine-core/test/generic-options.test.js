const { test } = require('node:test');
const assert = require('node:assert/strict');
const { price } = require('../src/index');

/** Four generic options, all OFF unless a region declares them: charges after margin, supplier minimum order value on the
 *  cost, quoted lead time, and the margin on the final price. Numbers are hand-verified. */
const BUILD_UP = [
  { id: 'BASE_COST', type: 'BASE' },
  { id: 'SCM', type: 'FACTOR', basis: ['BASE_COST'], rate: '0.043' },
  { id: 'FREIGHT_DUTY', type: 'FACTOR', basis: ['BASE_COST'], rate: '0.019' },
  { id: 'PACKAGING', type: 'ADDER', amount: '0.25', afterMargin: true },
  { id: 'CARRIAGE', type: 'PER_LINE', amount: '10', afterMargin: true },
  { id: 'PICK', type: 'PER_LINE', amount: '30', afterMargin: true },
];
const cfg = (extra = {}) => ({ region: 'T', version: 'v1', buildUp: BUILD_UP, rounding: { mode: 'HALF_UP', decimalPlaces: 2 }, ...extra });
const run = (config, item, elements = {}, cost = '10') => price({
  request: { context: { purpose: 'INDICATIVE' }, items: [{ partNumber: 'P', quantity: 100, ...item }] },
  facts: { costs: { P: { default: 'C', candidates: [{ value: cost, currency: 'EUR', confidence: 'EXACT', source: { key: 'C' } }] } }, elements: { P: elements } },
  config,
}).items[0];

test('charges flagged afterMargin are not landed cost; they are added to the selling price after the margin', () => {
  const l = run(cfg(), { margin: { marginPct: '60' } });
  assert.equal(l.status, 'PRICED');
  assert.equal(l.result.unitPrice, '10.62');                 // 10 + 4.3 % + 1.9 %, nothing else
  assert.equal(l.result.afterMarginCharges, '0.65');          // 0.25 + 10/100 + 30/100
  assert.equal(l.result.sellingPrice, '27.2');                // 10.62 / 0.4 = 26.55, + 0.65
  assert.equal(l.result.marginPct, '60');                     // the margin as entered
  assert.equal(l.result.effectiveMarginPct, '58.57');         // (27.2 - 10.62 - 0.65) / 27.2
  const pick = l.trace.steps.find((s) => s.id === 'PICK');
  assert.equal(pick.note.afterMargin, true);
  assert.equal(pick.runningTotal, l.trace.steps.find((s) => s.id === 'FREIGHT_DUTY').runningTotal); // running total untouched
});

test('a typed price implies the margin on the cost WITHOUT the after-margin charges (typing it back reproduces the price)', () => {
  const l = run(cfg(), { manualPrice: '27.2' });
  assert.equal(l.result.marginPct, '60');
  assert.equal(l.result.effectiveMarginPct, '58.57');
  assert.equal(run(cfg(), { manualPrice: '0.5' }).missing.reason, 'MANUAL_PRICE_BELOW_CHARGES');
});

test('without a margin or price the charges are reported but no selling price exists; without the flag nothing changes', () => {
  const l = run(cfg(), {});
  assert.equal(l.result.sellingPrice, undefined);
  assert.equal(l.result.afterMarginCharges, '0.65');
  const plain = run(cfg({ buildUp: BUILD_UP.map(({ afterMargin, ...el }) => el) }), { margin: { marginPct: '60' } });
  assert.equal(plain.result.afterMarginCharges, undefined);
  assert.equal(plain.result.effectiveMarginPct, undefined);
  assert.equal(plain.result.unitPrice, '11.27');              // 10.62 + 0.25 + 0.1 + 0.3 as ordinary landed cost
});

test('price/cost unit scales the after-margin charges with the rest', () => {
  const l = run(cfg(), { margin: { marginPct: '60' }, priceUnit: 100 });
  assert.equal(l.result.unitPrice, '1062');
  assert.equal(l.result.afterMarginCharges, '65');
  assert.equal(l.result.sellingPrice, '2720');
});

test('supplier minimum order value raises the COST per piece before anything else, in the cost currency', () => {
  const config = cfg({ costMinimum: { minRef: 'mov' } });
  const low = run(config, { quantity: 10 }, { mov: '100' }, '1');           // 1 x 10 = 10 < 100 -> 10 per piece
  assert.equal(low.trace.steps[0].note.mov.applied, true);
  assert.equal(low.trace.steps[0].note.mov.to, '10');
  assert.equal(low.result.unitPrice, '10.62');                               // 10 + 4.3 % + 1.9 % (after-margin charges excluded)
  const ok = run(config, { quantity: 200 }, { mov: '100' }, '1');          // 200 >= 100: nothing to raise
  assert.equal(ok.trace.steps[0].note.mov.applied, false);
  assert.equal(ok.result.unitPrice, '1.06');
});

test('a supplier minimum that is not on file is not applied and says so (never a silent zero)', () => {
  const l = run(cfg({ costMinimum: { minRef: 'mov' } }), { quantity: 10 }, {}, '1');
  assert.equal(l.trace.steps[0].note.mov.reason, 'NOT_ON_FILE');
  assert.equal(l.status, 'PRICED');
  const lit = run(cfg({ costMinimum: { min: '50' } }), { quantity: 10 }, {}, '1');   // a literal minimum works too
  assert.equal(lit.trace.steps[0].note.mov.to, '5');
});

test('quoted lead time = supplier lead time + configured additions (literal, supplier fact, other item field), optionally rounded up', () => {
  const leadTime = { addWeeks: [{ label: 'Tooling', itemField: 'toolingLeadTimeWeeks' }, { label: 'Buffer', weeksRef: 'leadTimeBuffer' }, { label: 'Kitting', weeks: '1', when: "item.kit === true" }] };
  const l = run(cfg({ leadTime }), { leadTimeWeeks: '6', toolingLeadTimeWeeks: '2' }, { leadTimeBuffer: '4' });
  assert.equal(l.result.leadTime.weeks, '12');
  assert.deepEqual(l.result.leadTime.parts.map((p) => p.weeks), ['6', '2', '4']);
  const kit = run(cfg({ leadTime }), { leadTimeWeeks: '6', kit: true }, { leadTimeBuffer: '4' });
  assert.equal(kit.result.leadTime.weeks, '11');                              // tooling blank = 0 and said so, kitting +1
  assert.equal(kit.result.leadTime.parts[1].note, 'NOT_ON_FILE');
  assert.equal(run(cfg({ leadTime: { roundUp: true } }), { leadTimeWeeks: '2.2' }).result.leadTime.weeks, '3');
});

test('a missing or bad supplier lead time is reported, never invented; a region without leadTime has no field', () => {
  assert.equal(run(cfg({ leadTime: {} }), {}).result.leadTime.reason, 'SUPPLIER_LEAD_TIME_MISSING');
  assert.equal(run(cfg({ leadTime: {} }), { leadTimeWeeks: 'soon' }).result.leadTime.reason, 'SUPPLIER_LEAD_TIME_INVALID');
  assert.equal(run(cfg(), { leadTimeWeeks: '6' }).result.leadTime, undefined);
});

test('a minimum line value on the SELLING price (PRICE mode) raises the selling price after margin and charges, rounded up', () => {
  const floor = (min, extra = {}) => cfg({ constraints: [{ id: 'MLV', kind: 'FLOOR', on: 'SELL_PRICE', mode: 'PRICE', min, ...extra }] });
  // qty 100: selling 27.2 per piece = 2720 per line. A minimum of 3001 -> 30.01 per piece.
  const l = run(floor('3001'), { margin: { marginPct: '60' } });
  assert.equal(l.result.sellingPrice, '30.01');
  assert.equal(l.result.unitPrice, '10.62');                       // the landed cost is NOT touched
  assert.equal(l.result.priceFloorRaised, true);
  assert.equal(l.result.marginPct, '63.83');                       // (29.36 - 10.62) / 29.36, 29.36 = 30.01 - 0.65
  const pass = l.trace.constraintPasses.find((p) => p.id === 'MLV');
  assert.equal(pass.raisedFrom, '27.2');
  assert.equal(pass.raisedTo, '30.01');
  assert.equal(run(floor('3001.5'), { margin: { marginPct: '60' } }).result.sellingPrice, '30.02');  // CEIL: never under the minimum
  const ok = run(floor('1000'), { margin: { marginPct: '60' } });  // already above: untouched
  assert.equal(ok.result.sellingPrice, '27.2');
  assert.equal(ok.result.priceFloorRaised, undefined);
});

test('the selling-price minimum needs a selling price; a typed price is kept and the rule says so', () => {
  const config = cfg({ constraints: [{ id: 'MLV', kind: 'FLOOR', on: 'SELL_PRICE', mode: 'PRICE', min: '5000' }] });
  const none = run(config, {});
  assert.equal(none.trace.constraintSkipped[0].reason, 'NO_SELLING_PRICE');
  const typed = run(config, { manualPrice: '27.2' });
  assert.equal(typed.result.sellingPrice, '27.2');
  assert.equal(typed.trace.constraintSkipped.find((s) => s.id === 'MLV').reason, 'TYPED_PRICE_KEPT');
});

test('fixedPriceUnit makes a region always price per that unit, whatever the caller sent', () => {
  const l = run(cfg({ fixedPriceUnit: 1 }), { margin: { marginPct: '60' }, priceUnit: 100 });
  assert.equal(l.result.unitPrice, '10.62');
  assert.equal(l.result.priceUnit, undefined);
  assert.equal(l.result.sellingPrice, '27.2');
});
