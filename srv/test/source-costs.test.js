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
