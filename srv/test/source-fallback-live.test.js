// End to end, live mode against a stand-in gateway: China MTS line, JDE China has no cost -> SAP is asked (with SAP's own default
// warehouse, never the line's CNSHS1), the line is moved to SAP, and the SAP route of China's rules table prices it.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

const PORT = 4987;
const GW_PORT = 4986;
const BASE = `http://127.0.0.1:${PORT}`;
const auth = { Authorization: `Basic ${Buffer.from('bob:x').toString('base64')}`, 'Content-Type': 'application/json' };
let child; let gateway; const asked = []; const priceCalls = [];

before(async () => {
  gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const b = JSON.parse(body || '{}');
      if (req.url.includes('getPriceList')) { // the older price call: answers a CCD cost (message code M1) for every line
        priceCalls.push(b);
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ status: { statusCode: 'SUCCESS' }, calculatedPriceList: (b.item || []).map((it) => ({
          lineId: it.lineId, costPlusUnitAmt: '50', costCurrencyCode: 'EUR', costFechedFrom: 'Cost was taken from Central Cost Database', messageCode: 'M1' })) }));
      }
      const wanted = (b.itemWarehouseList && b.itemWarehouseList.itemWarehouse) || [];
      asked.push({ ood: b.originOfData, items: wanted });
      // JDE China (CN) has no cost; SAP answers 100 CNY for every article
      const rows = b.originOfData === 'SAP' ? wanted.map((w) => ({ tssArticleNumber: w.tssArticleNumber, quantity: w.quantity, cost: { cost: '100', currency: { code: 'CNY' } } })) : [];
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: { statusCode: 'SUCCESS' }, itemCostList: { itemCost: rows } }));
    });
  });
  await new Promise((r) => gateway.listen(GW_PORT, '127.0.0.1', r));
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: hermeticEnv({ PORT: String(PORT) }), stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  for (;;) {
    try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('srv did not become healthy');
    await new Promise((r) => setTimeout(r, 300));
  }
  const save = await fetch(`${BASE}/rest/config/saveConnections`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ payload: { api6: { mode: 'live', baseUrl: `http://127.0.0.1:${GW_PORT}`, legacyPriceCall: false, costSources: {
      JDE_CHINA: { kind: 'ITEM_COSTS', endpoint: '/core/item/rest/v1/getListItemCosts', originOfData: 'CN' },
      ERP: { kind: 'ITEM_COSTS', endpoint: '/core/item/rest/v1/getListItemCosts', originOfData: 'SAP' },
      CCD: { kind: 'PRICE_CALL' }, // Non-MTS: the old price call stands in for the CCD service API6 has not delivered yet
    } } } }),
  });
  assert.equal(save.status, 200, await save.clone().text());
});
after(() => { child.kill('SIGKILL'); gateway.close(); });

test('China MTS: no cost in JDE China -> SAP is asked at warehouse 1020, the line moves to SAP and prices on the SAP route', async () => {
  const res = await fetch(`${BASE}/rest/pricing/price`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ payload: { region: 'CHINA', purpose: 'INDICATIVE', items: [{ partNumber: 'FB-1', quantity: 10, ood: 'CN', warehouse: 'CNSHS1', stockClass: 'MTS', supplierCountry: 'US' }] } }),
  });
  assert.equal(res.status, 200);
  const line = (await res.json()).items[0];
  assert.equal(line.status, 'PRICED', JSON.stringify(line.missing));
  // JDE China was asked as the line is; SAP with SAP's default warehouse, never CNSHS1
  assert.deepEqual(asked.map((a) => [a.ood, a.items[0].warehouseCode]), [['CN', 'CNSHS1'], ['SAP', '1020']]);
  assert.equal(line.trace.costCandidate.source.system, 'ERP');
  assert.equal(line.trace.repointed.to.ood, 'SAP');
  assert.equal(line.trace.repointed.to.warehouse, '1020');
  assert.equal(line.trace.repointed.from.ood, 'CN');
  const calls = line.trace.costRouting.calls;
  assert.deepEqual(calls.map((c) => [c.system, c.found]), [['JDE_CHINA', false], ['ERP', true]]);
  // the SAP route of China's rules applied (origin is no longer CN): not the JDE-China row
  assert.ok(Number(line.result.unitPrice) > 103.7, `SAP route carries freight & duty + LCE markup: ${line.result.unitPrice}`);
});

test('Non-MTS: a CCD row of type PRICE_CALL is answered by the old price call, in its place in the order, and the trace says CCD answered', async () => {
  const before = asked.length;
  const res = await fetch(`${BASE}/rest/pricing/price`, {
    method: 'POST', headers: auth,
    body: JSON.stringify({ payload: { region: 'EUROPE', purpose: 'INDICATIVE', items: [{ partNumber: 'NM-1', quantity: 10, ood: 'SAP', warehouse: 'EU01', stockClass: 'NonMTS', supplier: 'ACME', supplierCountry: 'DE' }] } }),
  });
  const line = (await res.json()).items[0];
  assert.equal(line.status, 'PRICED', JSON.stringify(line.missing));
  assert.equal(asked.length, before, 'the item-cost service (MTS) was not asked for a Non-MTS line');
  assert.equal(priceCalls.length, 1, 'the old price call was made once, not a second time as the general fallback');
  assert.equal(line.trace.costCandidate.source.system, 'CCD');
  assert.equal(line.trace.costCandidate.selectedBy, 'ACCESS_SEQUENCE:CCD');
  assert.deepEqual(line.trace.costRouting.calls.map((c) => [c.system, c.found]), [['CCD', true]]);
});
