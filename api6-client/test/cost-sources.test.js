const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApi6Client } = require('../src');

/** The real answers of the three services in docs/api/API6_COST_SERVICES_REQUEST.xlsx (shapes copied from it). */
const itemCosts = (rows) => ({ status: { statusCode: 'SUCCESS', faultMessage: [] }, itemCostList: { itemCost: rows } });
const row = (article, cost, qty, code = 'EUR') => ({ tssArticleNumber: article, cost: { cost, freight: 0, duty: 0, obselence: 0, currency: { code } }, quantity: qty });
const fake = (calls, answer) => async (url, init) => {
  calls.push({ url, body: JSON.parse(init.body) });
  return { ok: true, status: 200, statusText: 'OK', json: async () => (typeof answer === 'function' ? answer(JSON.parse(init.body)) : answer) };
};
const live = (costSources, fetchImpl) => createApi6Client({ mode: 'live', baseUrl: 'https://api6.example', costSources, fetchImpl });
const SAP = { ERP: { kind: 'ITEM_COSTS', endpoint: '/core/item/rest/v1/getListItemCosts', originOfData: 'SAP' } };

test('ITEM_COSTS: one batch call in the real request shape; answers matched by article and quantity; cost + currency come from the answer', async () => {
  const calls = [];
  const c = live(SAP, fake(calls, itemCosts([row('B', '2.5', 100), row('A', '0.0219', 1)])));
  const res = await c.fetchSourceCosts({ name: 'ERP', lines: [
    { partNumber: 'A', quantity: 1, warehouse: '1020', ood: 'SAP' },
    { partNumber: 'B', quantity: 100, warehouse: '1020', ood: 'SAP' },
  ] });
  assert.equal(calls.length, 1, 'both lines go out in ONE call');
  assert.equal(calls[0].url, 'https://api6.example/core/item/rest/v1/getListItemCosts');
  assert.deepEqual(calls[0].body, {
    itemWarehouseList: { itemWarehouse: [
      { tssArticleNumber: 'A', warehouseCode: '1020', quantity: '1' },
      { tssArticleNumber: 'B', warehouseCode: '1020', quantity: '100' },
    ] },
    originOfData: 'SAP', requestorId: 'FS',
  });
  assert.deepEqual(res.results.map((r) => [r.found, r.value, r.currency]), [[true, '0.0219', 'EUR'], [true, '2.5', 'EUR']]);
});

test('ITEM_COSTS: the same service answers for another Origin of Data — the row says which, a blank row uses each line\'s own (one call per Origin of Data)', async () => {
  const calls = [];
  const c = live({ JDE_E1: { kind: 'ITEM_COSTS', endpoint: '/core/item/rest/v1/getListItemCosts' } }, fake(calls, (b) => itemCosts(b.itemWarehouseList.itemWarehouse.map((w) => row(w.tssArticleNumber, '1', Number(w.quantity), 'USD')))));
  await c.fetchSourceCosts({ name: 'JDE_E1', lines: [
    { partNumber: 'A', quantity: 1, warehouse: 'LG01', ood: 'SMA' },
    { partNumber: 'B', quantity: 1, warehouse: 'CNSHF1', ood: 'CN' },
  ] });
  assert.deepEqual(calls.map((x) => x.body.originOfData).sort(), ['CN', 'SMA']);
});

test('ITEM_COSTS: a line is never asked with a made-up value — no warehouse / no Origin of Data = "not asked", with the reason; zero cost = not found', async () => {
  const calls = [];
  const c = live({ ERP: { kind: 'ITEM_COSTS', endpoint: '/x' } }, fake(calls, itemCosts([row('C', 0, 1)])));
  const res = await c.fetchSourceCosts({ name: 'ERP', lines: [
    { partNumber: 'A', quantity: 1, ood: 'SAP' },                        // no warehouse
    { partNumber: 'B', quantity: 1, warehouse: '1020' },                 // no Origin of Data anywhere
    { partNumber: 'C', quantity: 1, warehouse: '1020', ood: 'SAP' },     // asked, cost 0
  ] });
  assert.equal(res.results[0].asked, false); assert.match(res.results[0].note, /warehouse/);
  assert.equal(res.results[1].asked, false); assert.match(res.results[1].note, /Origin of Data/);
  assert.equal(res.results[2].asked, true); assert.equal(res.results[2].found, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.itemWarehouseList.itemWarehouse.length, 1);
});

test('a non-SUCCESS answer or an HTTP failure marks the lines not found with the reason; never throws', async () => {
  const bad = { status: { statusCode: 'FAILURE', faultMessage: [{ faultMessage: 'ERP down', faultCode: '5' }] } };
  const c1 = live(SAP, fake([], bad));
  const r1 = await c1.fetchSourceCosts({ name: 'ERP', lines: [{ partNumber: 'A', quantity: 1, warehouse: '1020', ood: 'SAP' }] });
  assert.equal(r1.results[0].found, false); assert.match(r1.results[0].note, /FAILURE: ERP down/);
  const c2 = live(SAP, async () => ({ ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({}) }));
  const r2 = await c2.fetchSourceCosts({ name: 'ERP', lines: [{ partNumber: 'A', quantity: 1, warehouse: '1020', ood: 'SAP' }] });
  assert.equal(r2.results[0].found, false); assert.match(r2.results[0].note, /503/);
});

test('CCP: one call for all lines with the dimensions; the answer\'s currency SYMBOL is read as a code only when it is unambiguous, else the row\'s Currency is used', async () => {
  const calls = [];
  const answer = { status: 'Success', data: { lineItemCosts: [
    { lineItemNumber: '1', perUnitCost: 16.7, currency: '₹', status: 'Success' },
    { lineItemNumber: '2', perUnitCost: 5, currency: '$', status: 'Success' },
  ] } };
  const c = live({ CCP: { kind: 'CCP', endpoint: '/backend/costcalculator/v1' } }, fake(calls, answer));
  const res = await c.fetchSourceCosts({ name: 'CCP', ctx: { customerId: 'C1', userId: 'bob', quoteId: '1001' }, lines: [
    { partNumber: 'ART', quantity: 10, supplier: 'S_BNG', spec: { insideDia: '10', outsideDia: '1', thickness: '2', matCode: 'NCT52' } },
    { partNumber: 'ART', quantity: 25, supplier: 'S_BNG' },
  ] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.customerId, 'C1');
  assert.equal(calls[0].body.quoteId, 1001);
  assert.equal(calls[0].body.lineItems[0].innerDiameter, 10);
  assert.equal(calls[0].body.lineItems[0].materialCode, 'NCT52');
  assert.equal(res.results[0].currency, 'INR');
  assert.equal(res.results[1].found, false); assert.match(res.results[1].note, /not a code/); // "$" is ambiguous
  const c2 = live({ CCP: { kind: 'CCP', endpoint: '/x', currency: 'USD' } }, fake([], answer));
  const r2 = await c2.fetchSourceCosts({ name: 'CCP', lines: [{ partNumber: 'A', quantity: 1, supplier: 'S' }, { partNumber: 'A', quantity: 1, supplier: 'S' }] });
  assert.equal(r2.results[1].currency, 'USD');
});

test('PRICE_LIST_DB: one call per line (supplier, article, quantity); unit_price is the cost; a line with no supplier is not asked', async () => {
  const calls = [];
  const c = live({ PRICE_LIST: { kind: 'PRICE_LIST_DB', endpoint: '/backend/supplier_price_list/v1/get_price' } }, fake(calls, [{ requested_qty: 5, proposed_qty: 7, unit_price: 6.07, amount: 42.49, currency: 'GBP', molv: 40 }]));
  const res = await c.fetchSourceCosts({ name: 'PRICE_LIST', lines: [
    { partNumber: 'ORAR00001ANFT81', quantity: 5, supplier: 'E_TWC' },
    { partNumber: 'X', quantity: 1 },
  ] });
  assert.deepEqual(calls[0].body, { p_mu_id: 'E_TWC', p_item: 'ORAR00001ANFT81', p_qty: 5 });
  assert.equal(res.results[0].value, '6.07'); assert.equal(res.results[0].currency, 'GBP');
  assert.deepEqual(res.results[0].fetched, { proposedQty: 7, molv: 40 });
  assert.equal(res.results[1].asked, false);
});

test('an unlisted source is NOT_CONFIGURED and recorded mode makes no call', async () => {
  const c = live(SAP, fake([], {}));
  assert.equal((await c.fetchSourceCosts({ name: 'CCD', lines: [{ partNumber: 'A' }] })).status, 'NOT_CONFIGURED');
  const rec = createApi6Client({ mode: 'recorded', costSources: SAP });
  assert.equal((await rec.fetchSourceCosts({ name: 'ERP', lines: [{ partNumber: 'A' }] })).status, 'RECORDED_MODE');
});

test('requestorId: blank = the default (FS); a fixed id is sent as is; {user} = the logged-in user; {user} with no user known is not asked and never falls back to FS', async () => {
  const ask = async (requestorId, ctx) => {
    const calls = [];
    const c = live({ ERP: { ...SAP.ERP, ...(requestorId ? { requestorId } : {}) } }, fake(calls, itemCosts([row('A', '1', 1)])));
    const res = await c.fetchSourceCosts({ name: 'ERP', lines: [{ partNumber: 'A', quantity: 1, warehouse: '1020', ood: 'SAP' }], ctx });
    return { calls, res };
  };
  assert.equal((await ask('', { userId: 'jane.doe' })).calls[0].body.requestorId, 'FS');
  assert.equal((await ask('SVC1', { userId: 'jane.doe' })).calls[0].body.requestorId, 'SVC1');
  assert.equal((await ask('{user}', { userId: 'jane.doe' })).calls[0].body.requestorId, 'jane.doe');
  assert.equal((await ask('{user}', { userId: 'jane.doe@tss.example.com' })).calls[0].body.requestorId, 'jane.doe'); // the e-mail domain is dropped
  const none = await ask('{user}', {});
  assert.equal(none.calls.length, 0);
  assert.match(none.res.results[0].note, /logged-in user/);
});

test('the trace shows what was sent in full: the line AND the origin and the requestor the question was asked as', async () => {
  const calls = [];
  const c = live({ ERP: { ...SAP.ERP, requestorId: '{user}' } }, fake(calls, itemCosts([row('A', '1', 1)])));
  const res = await c.fetchSourceCosts({ name: 'ERP', lines: [{ partNumber: 'A', quantity: 1, warehouse: '1020', ood: 'SAP' }], ctx: { userId: 'abdul.nandalpad@tss.example.com' } });
  assert.deepEqual(res.results[0].sent, { tssArticleNumber: 'A', warehouseCode: '1020', quantity: '1', originOfData: 'SAP', requestorId: 'abdul.nandalpad' });
});

test('PARTIAL_SUCCESS: the articles API6 answered are used, the ones it did not answer say what API6 said - one bad article does not fail the batch', async () => {
  const calls = [];
  const partial = { status: { statusCode: 'PARTIAL_SUCCESS', faultMessage: [{ faultMessage: 'CUSTOM_PROD: article not found' }] }, itemCostList: { itemCost: [row('A', '0.0219', 1)] } };
  const c = live(SAP, fake(calls, partial));
  const res = await c.fetchSourceCosts({ name: 'ERP', lines: [
    { partNumber: 'CUSTOM_PROD', quantity: 1, warehouse: '1020', ood: 'SAP' },
    { partNumber: 'A', quantity: 1, warehouse: '1020', ood: 'SAP' },
  ] });
  assert.equal(res.results[1].found, true);
  assert.equal(res.results[1].value, '0.0219');
  assert.equal(res.results[0].found, false);
  assert.match(res.results[0].note, /no row for this article.*PARTIAL_SUCCESS: CUSTOM_PROD: article not found/);
});

test('a real failure status (not SUCCESS / PARTIAL_SUCCESS) still fails every line of the call, with API6\'s own words', async () => {
  const c = live(SAP, fake([], { status: { statusCode: 'FAILED', faultMessage: [{ faultMessage: 'Not a valid user' }] } }));
  const res = await c.fetchSourceCosts({ name: 'ERP', lines: [{ partNumber: 'A', quantity: 1, warehouse: '1020', ood: 'SAP' }] });
  assert.equal(res.results[0].found, false);
  assert.match(res.results[0].note, /API6 answered FAILED: Not a valid user/);
});
