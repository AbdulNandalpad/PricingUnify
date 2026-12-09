const test = require('node:test');
const assert = require('node:assert/strict');
const { applySourceCosts } = require('../lib/source-costs');
const { resolveCandidate } = require('../../engine-core/src/cost');

/** A stand-in for the api6 proxy: answers per source name from a table, recording every call. */
function fakeApi6(costSources, answers) {
  const calls = [];
  return {
    calls, costSources,
    async fetchSourceCosts({ name, lines }) {
      calls.push({ name, lines: lines.map((l) => l.partNumber) });
      const table = answers[name] || {};
      return { status: 'OK', name, endpoint: costSources[name].endpoint, kind: costSources[name].kind, results: lines.map((l, index) => {
        const hit = table[l.partNumber];
        return hit ? { index, asked: true, found: true, value: hit.value, currency: hit.currency, basis: 'MOVING_AVG', sent: { p: l.partNumber }, answered: hit }
          : { index, asked: true, found: false, note: 'no cost on file', sent: { p: l.partNumber }, answered: null };
      }) };
    },
  };
}
const SOURCES = {
  ERP: { kind: 'ITEM_COSTS', endpoint: '/core/item/rest/v1/getListItemCosts', originOfData: 'SAP' },
  CCP: { kind: 'CCP', endpoint: '/backend/costcalculator/v1' },
};
const config = { costAccessSequence: { MTS: ['C4C', 'ERP', 'CCP', 'PRICE_LIST'], NonMTS: ['C4C', 'CCD', 'CCP', 'PRICE_LIST'] } };
const line = (partNumber, stockClass) => ({ partNumber, quantity: 1, stockClass, factsKey: partNumber });

test('a line walks ITS OWN order over the configured sources only: first source with a cost wins, the next is not asked, unlisted names are skipped', async () => {
  const api6 = fakeApi6(SOURCES, { ERP: { A: { value: '2', currency: 'EUR' } }, CCP: { B: { value: '3', currency: 'EUR' } } });
  const facts = { costs: {} };
  const items = [line('A', 'MTS'), line('B', 'MTS')];
  const { found, routing } = await applySourceCosts({ facts, items, config, api6, context: {} });
  assert.equal(found.size, 2);
  // A: ERP has it -> CCP never asked for A.  B: ERP none -> CCP.
  assert.deepEqual(api6.calls.map((c) => [c.name, c.lines.join(',')]), [['ERP', 'A,B'], ['CCP', 'B']]);
  assert.equal(facts.costs.A.candidates[0].source.system, 'ERP');
  assert.equal(facts.costs.B.candidates[0].source.system, 'CCP');
  // the trace shows the walk: the sequence and every call, found or why not
  const walkB = routing.get(items[1])[0];
  assert.deepEqual(walkB.sequence, ['C4C', 'ERP', 'CCP', 'PRICE_LIST']);
  assert.deepEqual(walkB.calls.map((c) => [c.system, c.found]), [['ERP', false], ['CCP', true]]);
  assert.equal(walkB.calls[0].note, 'no cost on file');
  // the engine's own order walk picks the candidate by source name
  const picked = resolveCandidate(facts.costs.B, null, ['C4C', 'ERP', 'CCP']);
  assert.equal(picked.chosen.source.system, 'CCP');
});

test('the stock class decides which order a line follows: only sources in ITS order are asked', async () => {
  const api6 = fakeApi6(SOURCES, { ERP: { A: { value: '2', currency: 'EUR' } } });
  const items = [line('A', 'NonMTS')]; // C4C, CCD, CCP, PRICE_LIST -> only CCP is listed; ERP is not in this order
  const { found } = await applySourceCosts({ facts: { costs: {} }, items, config, api6, context: {} });
  assert.deepEqual(api6.calls.map((c) => c.name), ['CCP']);
  assert.equal(found.size, 0); // CCP has nothing for A -> the line is NOT found, so it can still go to the older price call
  const none = await applySourceCosts({ facts: { costs: {} }, items: [line('Z', 'MTS')], config: { costAccessSequence: { MTS: ['C4C', 'CCD'] } }, api6, context: {} });
  assert.equal(none.found.size, 0);
  assert.equal(none.routing.size, 0); // nothing listed in its order: nothing asked, nothing to show
});

test('a line with no cost anywhere is reported with every call and the reason, found = false', async () => {
  const api6 = fakeApi6(SOURCES, {});
  const items = [line('A', 'MTS')];
  const { found, routing } = await applySourceCosts({ facts: { costs: {} }, items, config, api6, context: {} });
  assert.equal(found.has(items[0]), false);
  assert.deepEqual(routing.get(items[0])[0].calls.map((c) => c.found), [false, false]);
});

// ---- fallback to another origin (China / Americas / India -> SAP) ----------------------------------------------------------
function fakeApi6Asked(costSources, answers) {
  const api6 = fakeApi6(costSources, answers);
  const inner = api6.fetchSourceCosts;
  api6.asked = [];
  api6.fetchSourceCosts = async (args) => { api6.asked.push(args.lines.map((l) => ({ name: args.name, part: l.partNumber, ood: l.ood, warehouse: l.warehouse }))); return inner(args); };
  return api6;
}
const FB_SOURCES = {
  JDE_CHINA: { kind: 'ITEM_COSTS', endpoint: '/items', originOfData: 'CN' },
  ERP: { kind: 'ITEM_COSTS', endpoint: '/items', originOfData: 'SAP' },
  CCP: { kind: 'CCP', endpoint: '/ccp' },
};
const FB_CONFIG = { costAccessSequence: { MTS: ['C4C', 'JDE_CHINA', 'ERP', 'CCP'], NonMTS: ['C4C', 'CCD', 'CCP'] } };
const WH = { SAP: '1020', CN: 'CNSHS1' };
const hooks = (classes) => ({
  warehouseFor: (ood) => WH[ood] || null,
  classify: async (lines) => new Map(lines.map((l) => [l.partNumber, classes[l.partNumber] || { note: 'NOT_CHECKED:no record' }])),
});
const cnLine = (partNumber) => ({ partNumber, quantity: 1, stockClass: 'MTS', ood: 'CN', warehouse: 'CNSHS1', factsKey: partNumber });

test('fallback: no cost in JDE China -> the line is asked at SAP with SAP\'s default warehouse, then moved to SAP (origin, warehouse, stock type) and says so', async () => {
  const api6 = fakeApi6Asked(FB_SOURCES, { ERP: { A: { value: '5', currency: 'EUR' } } });
  const facts = { costs: {} };
  const items = [cnLine('A')];
  const { found, moved, routing } = await applySourceCosts({ facts, items, config: FB_CONFIG, api6, context: {}, origin: hooks({ A: { stockClass: 'MTS', by: 'RULE:SAP/Z4' } }) });
  // JDE China is asked with the line's own origin/warehouse; ERP (SAP) with SAP and 1020 — never with CNSHS1
  assert.deepEqual(api6.asked.map((a) => [a[0].name, a[0].ood, a[0].warehouse]), [['JDE_CHINA', 'CN', 'CNSHS1'], ['ERP', 'SAP', '1020']]);
  assert.equal(found.has(items[0]), true);
  assert.equal(moved.has(items[0]), true);
  assert.deepEqual([items[0].ood, items[0].warehouse, items[0].stockClass], ['SAP', '1020', 'MTS']);
  assert.deepEqual(items[0].repointed, { source: 'ERP', from: { ood: 'CN', warehouse: 'CNSHS1', stockClass: 'MTS' }, to: { ood: 'SAP', warehouse: '1020', stockClass: 'MTS' }, stockClassCheck: 'CHECKED:RULE:SAP/Z4' });
  assert.equal(facts.costs.A.candidates[0].source.system, 'ERP');
  const calls = routing.get(items[0])[0].calls;
  assert.equal(calls[1].repointed.to.ood, 'SAP');
  assert.deepEqual(calls[1].askedAt, { ood: 'SAP', warehouse: '1020', was: { ood: 'CN', warehouse: 'CNSHS1' } });
});

test('fallback: SAP classes the part differently (Non-MTS) and ERP is not in that order -> the SAP cost does not apply, the line stays as it was and carries on down its order', async () => {
  const api6 = fakeApi6Asked(FB_SOURCES, { ERP: { A: { value: '5', currency: 'EUR' } }, CCP: { A: { value: '7', currency: 'EUR' } } });
  const facts = { costs: {} };
  const items = [cnLine('A')];
  await applySourceCosts({ facts, items, config: FB_CONFIG, api6, context: {}, origin: hooks({ A: { stockClass: 'NonMTS', by: 'RULE:DEFAULT' } }) });
  assert.deepEqual([items[0].ood, items[0].warehouse, items[0].stockClass, items[0].repointed], ['CN', 'CNSHS1', 'MTS', undefined]);
  assert.deepEqual(facts.costs.A.candidates.map((c) => c.source.system), ['CCP']); // the SAP cost was dropped, CCP answered next
});

test('fallback: a line already at SAP is not moved; a source without an Origin of Data (CCP) moves nothing; no hooks = exactly the old behaviour', async () => {
  const api6 = fakeApi6Asked(FB_SOURCES, { ERP: { A: { value: '5', currency: 'EUR' } }, CCP: { B: { value: '7', currency: 'EUR' } } });
  const sap = { partNumber: 'A', quantity: 1, stockClass: 'MTS', ood: 'SAP', warehouse: '1020', factsKey: 'A' };
  const ccp = cnLine('B');
  const r = await applySourceCosts({ facts: { costs: {} }, items: [sap, ccp], config: FB_CONFIG, api6, context: {}, origin: hooks({ B: { stockClass: 'MTS' } }) });
  assert.equal(sap.repointed, undefined);
  assert.equal(ccp.repointed, undefined);
  assert.equal(ccp.ood, 'CN');
  assert.equal(r.moved.size, 0);
  // without hooks the ERP row is asked with the line's own warehouse, nothing moves
  const bare = fakeApi6Asked(FB_SOURCES, { ERP: { A: { value: '5', currency: 'EUR' } } });
  const item = cnLine('A');
  const r2 = await applySourceCosts({ facts: { costs: {} }, items: [item], config: FB_CONFIG, api6: bare, context: {} });
  assert.equal(r2.moved.size, 0);
  assert.deepEqual([item.ood, item.warehouse], ['CN', 'CNSHS1']);
});

test('fallback: the stock type at SAP could not be looked up -> the cost is kept, the line is moved, and the trace says "not checked" with the reason', async () => {
  const api6 = fakeApi6Asked(FB_SOURCES, { ERP: { A: { value: '5', currency: 'EUR' } } });
  const items = [cnLine('A')];
  await applySourceCosts({ facts: { costs: {} }, items, config: FB_CONFIG, api6, context: {}, origin: hooks({ A: { note: 'NOT_CHECKED:C4C_CREDENTIALS_MISSING' } }) });
  assert.equal(items[0].ood, 'SAP');
  assert.equal(items[0].stockClass, 'MTS'); // unchanged: nothing to base a change on
  assert.equal(items[0].repointed.stockClassCheck, 'NOT_CHECKED:C4C_CREDENTIALS_MISSING');
});

test('the real region rules: every region whose MTS lines buy from a local ERP lists ERP (SAP) after it as the fallback; SAP-origin Europe does not', () => {
  const { loadConfigFiles, configDir } = require('../lib/config-files');
  loadConfigFiles(configDir());
  const { store } = require('../lib/store');
  const mts = (region) => store.getEffectiveAsOf(region, '*', new Date().toISOString().slice(0, 10)).costAccessSequence.MTS;
  assert.deepEqual(mts('CHINA').filter((s) => s !== 'C4C').slice(0, 2), ['JDE_CHINA', 'ERP']);
  assert.deepEqual(mts('INDIA').filter((s) => s !== 'C4C').slice(0, 2), ['FS', 'ERP']);
  assert.deepEqual(mts('AMERICAS').filter((s) => s !== 'C4C').slice(0, 2), ['JDE_E1', 'ERP']);
  assert.equal(mts('EUROPE').indexOf('ERP') >= 0 && mts('EUROPE').filter((s) => ['JDE_E1', 'FS', 'JDE_CHINA'].includes(s)).length, 0); // SAP is the last ERP: nothing after it
});

test('a PRICE_CALL source (the old price call standing in for a service API6 has not delivered) is answered by priceCall and wins in its place in the order', async () => {
  const sources = { CCD: { kind: 'PRICE_CALL' }, CCP: { kind: 'CCP', endpoint: '/ccp' } };
  const api6 = fakeApi6(sources, { CCP: { A: { value: '9', currency: 'EUR' } } });
  const calls = [];
  const priceCall = async (lines) => { calls.push(lines.map((l) => l.partNumber)); return { status: 'OK', endpoint: '/price', kind: 'PRICE_CALL', results: lines.map((l, index) => (l.partNumber === 'A' ? { index, asked: true, found: true, value: '4', currency: 'EUR', basis: 'SUPPLIER_CATALOG', fetched: { answeredAs: 'CCD' } } : { index, asked: true, found: false, note: 'no cost returned' })) }; };
  const facts = { costs: {} };
  const items = [line('A', 'NonMTS'), line('B', 'NonMTS')];
  const { found } = await applySourceCosts({ facts, items, config, api6, context: {}, priceCall });
  assert.deepEqual(calls, [['A', 'B']]);                  // both Non-MTS lines in ONE call, CCD comes before CCP in their order
  assert.deepEqual(api6.calls.map((c) => [c.name, c.lines.join(',')]), [['CCP', 'B']]); // A found at CCD, only B goes on to CCP
  assert.equal(facts.costs.A.candidates[0].source.system, 'CCD');
  assert.equal(found.size, 1);
});

test('appliesTo: a source for MTS lines only is skipped for a Non-MTS line even when that line\'s order lists it, and the trace says why; a source for both is asked either way', async () => {
  const sources = { FS: { kind: 'ITEM_COSTS', endpoint: '/items', originOfData: 'IN', appliesTo: 'MTS' }, ERP: { kind: 'ITEM_COSTS', endpoint: '/items', originOfData: 'SAP' } };
  const cfg = { costAccessSequence: { MTS: ['C4C', 'FS', 'ERP'], NonMTS: ['C4C', 'FS', 'ERP'] } };
  const api6 = fakeApi6(sources, { FS: { A: { value: '1', currency: 'INR' } }, ERP: { A: { value: '2', currency: 'EUR' } } });
  const facts = { costs: {} };
  const mts = { partNumber: 'A', quantity: 1, stockClass: 'MTS', factsKey: 'A1' };
  const non = { partNumber: 'A', quantity: 1, stockClass: 'NonMTS', factsKey: 'A2' };
  const { routing } = await applySourceCosts({ facts, items: [mts, non], config: cfg, api6, context: {} });
  assert.equal(facts.costs.A1.candidates[0].source.system, 'FS');   // MTS line: FS answers
  assert.equal(facts.costs.A2.candidates[0].source.system, 'ERP');  // Non-MTS line: FS skipped, ERP (both) answers
  assert.deepEqual(api6.calls.map((c) => [c.name, c.lines.length]), [['FS', 1], ['ERP', 1]]);
  const calls = routing.get(non)[0].calls;
  assert.deepEqual(calls.map((c) => [c.system, c.found]), [['FS', false], ['ERP', true]]);
  assert.match(calls[0].note, /FS is for MTS lines only \(this line is NonMTS\)/);
});

test('the real connection settings: the MTS-only item-cost services (JDE E1, Fourth Shift, JDE China) are marked MTS, SAP ERP, CCP and the price list serve both', () => {
  const { loadConfigFiles, configDir } = require('../lib/config-files');
  loadConfigFiles(configDir());
  const { store } = require('../lib/store');
  const src = store.getEffectiveConnectionConfig(new Date().toISOString().slice(0, 10)).api6.costSources;
  for (const k of ['JDE_E1', 'FS', 'JDE_CHINA']) assert.equal(src[k].appliesTo, 'MTS', k);
  for (const k of ['ERP', 'CCP', 'PRICE_LIST', 'CCD']) assert.equal(src[k].appliesTo, undefined, k);
});

test('the real connection settings: every item-cost service (SAP, JDE E1, Fourth Shift, JDE China) is asked as the logged-in user', () => {
  const { loadConfigFiles, configDir } = require('../lib/config-files');
  loadConfigFiles(configDir());
  const { store } = require('../lib/store');
  const src = store.getEffectiveConnectionConfig(new Date().toISOString().slice(0, 10)).api6.costSources;
  for (const k of ['ERP', 'JDE_E1', 'FS', 'JDE_CHINA']) assert.equal(src[k].requestorId, '{user}', k);
});
