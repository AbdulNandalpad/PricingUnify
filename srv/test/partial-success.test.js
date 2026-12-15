// Live mode against a stand-in gateway. (1) An unresolved CUSTOM_PROD line is never sent to a cost service (it is no article they know).
// (2) When API6 answers PARTIAL_SUCCESS because one article of the batch is unknown, the lines it DID answer are priced - the one bad
// article does not take the whole call down (owner screenshot 2026-12-15: every line had no cost, the request listed CUSTOM_PROD).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

const PORT = 4981;
const GW_PORT = 4980;
const BASE = `http://127.0.0.1:${PORT}`;
const auth = { Authorization: `Basic ${Buffer.from('bob:x').toString('base64')}`, 'Content-Type': 'application/json' };
let child; let gateway; const asked = [];

before(async () => {
  gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const b = JSON.parse(body || '{}');
      res.setHeader('Content-Type', 'application/json');
      const wanted = (b.itemWarehouseList && b.itemWarehouseList.itemWarehouse) || [];
      asked.push(wanted.map((w) => w.tssArticleNumber));
      const known = wanted.filter((w) => w.tssArticleNumber !== 'CUSTOM_PROD');
      const rows = known.map((w) => ({ tssArticleNumber: w.tssArticleNumber, quantity: w.quantity, cost: { cost: '100', currency: { code: 'EUR' } } }));
      const partial = known.length < wanted.length;
      res.end(JSON.stringify({ status: { statusCode: partial ? 'PARTIAL_SUCCESS' : 'SUCCESS', faultMessage: partial ? [{ faultMessage: 'CUSTOM_PROD: article not found' }] : [] }, itemCostList: { itemCost: rows } }));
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
      ERP: { kind: 'ITEM_COSTS', endpoint: '/core/item/rest/v1/getListItemCosts', originOfData: 'SAP' },
    } } } }),
  });
  assert.equal(save.status, 200, await save.clone().text());
});
after(() => { child.kill('SIGKILL'); gateway.close(); });

const REAL = { partNumber: 'REAL-1', quantity: 10, ood: 'SAP', warehouse: '1020', stockClass: 'MTS' };
const price = async (items) => {
  const res = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: auth, body: JSON.stringify({ payload: { region: 'EUROPE', purpose: 'INDICATIVE', items } }) });
  assert.equal(res.status, 200);
  return (await res.json()).items;
};

test('an unresolved CUSTOM_PROD line is not sent to the cost service; the real line is', async () => {
  asked.length = 0;
  const lines = await price([{ ...REAL, partNumber: 'CUSTOM_PROD', unresolvedCustom: true }, REAL]);
  assert.deepEqual(asked, [['REAL-1']]);
  assert.equal(lines[1].status, 'PRICED', JSON.stringify(lines[1].missing));
  assert.equal(lines[0].status, 'MISSING'); // no cost of its own: the user types it
});

test('PARTIAL_SUCCESS: the real line is still priced when a CUSTOM_PROD slipped into the batch, and the unanswered line says what API6 said', async () => {
  asked.length = 0;
  const lines = await price([{ ...REAL, partNumber: 'CUSTOM_PROD' }, REAL]);
  assert.deepEqual(asked, [['CUSTOM_PROD', 'REAL-1']]);
  assert.equal(lines[1].status, 'PRICED', JSON.stringify(lines[1].missing));
  const note = lines[0].trace.costRouting.calls.find((c) => c.system === 'ERP').note;
  assert.match(note, /PARTIAL_SUCCESS: CUSTOM_PROD: article not found/);
});
