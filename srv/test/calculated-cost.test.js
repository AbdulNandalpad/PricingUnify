// Owner 2026-12-15, Americas until the landed-cost service exists: for Non-MTS lines the older getPriceList call does the WHOLE calculation
// (it pulls the add-on components from ERP E1 itself). Its answer is the line's cost; our engine adds no charges of its own.
// Live mode against a stand-in gateway.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

const PORT = 4991;
const GW_PORT = 4990;
const BASE = `http://127.0.0.1:${PORT}`;
const auth = { Authorization: `Basic ${Buffer.from('bob:x').toString('base64')}`, 'Content-Type': 'application/json' };
let child; let gateway; const priceCalls = []; let answer = '137.25';

before(async () => {
  gateway = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const b = JSON.parse(body || '{}');
      res.setHeader('Content-Type', 'application/json');
      if (req.url.includes('getPriceList')) {
        priceCalls.push(b);
        return res.end(JSON.stringify({ status: { statusCode: 'SUCCESS' }, calculatedPriceList: (b.item || []).map((it) => (answer === null
          ? { lineId: it.lineId, costPlusUnitAmt: '0', costCurrencyCode: 'USD', ccpMsg: 'no cost' }
          : { lineId: it.lineId, costPlusUnitAmt: answer, costCurrencyCode: 'USD', costFechedFrom: 'Cost was provided by E1.', explainCostDesc: '.1 USD (Unit Cost) x 1.067 (SCM Markup) + freight + duty from E1' }
        )) }));
      }
      res.end(JSON.stringify({ status: { statusCode: 'SUCCESS' }, itemCostList: { itemCost: [] } }));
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
    body: JSON.stringify({ payload: { api6: { mode: 'live', baseUrl: `http://127.0.0.1:${GW_PORT}`, legacyPriceCall: false, costSources: {} } } }),
  });
  assert.equal(save.status, 200, await save.clone().text());
});
after(() => { child.kill('SIGKILL'); gateway.close(); });

const price = async (item) => {
  const res = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: auth, body: JSON.stringify({ payload: { region: 'AMERICAS', purpose: 'INDICATIVE', items: [item] } }) });
  assert.equal(res.status, 200);
  return (await res.json()).items[0];
};
const NON = { partNumber: 'AM-1', quantity: 10, ood: 'SAP', warehouse: '1020', stockClass: 'NonMTS', supplier: 'P_BRW', priceUnit: 1 };

test('Americas Non-MTS: the getPriceList answer is the landed cost - sent with the line\'s own Additional Cost option and picks, nothing added by our steps', async () => {
  answer = '137.25'; priceCalls.length = 0;
  const line = await price({ ...NON, picks: 2, additionalCost: '1' });
  assert.equal(line.status, 'PRICED', JSON.stringify(line.missing));
  assert.equal(line.result.unitPrice, '137.25'); // exactly the gateway's calculated cost: no markup / freight / duty / tariff / pick of ours
  const sent = priceCalls[0].item[0];
  assert.equal(sent.useCostPlusFlag, '1');
  assert.equal(sent.c4cPickCount, 2);
  assert.equal(sent.stockClassGroupCode, 'MTO');
  assert.equal(line.trace.calculatedCost.source, 'PRICE_CALL');
  assert.equal(line.trace.calculatedCost.optionSent, '1');
  assert.equal(line.trace.costCandidate.source.system, 'BI_CALCULATED');
  assert.equal(line.trace.landedCostRates, undefined); // the landed-cost service is not asked for this line
  assert.match(line.explanation.cost, /Calculated by the price service \(getPriceList, 2 picks\).*freight \+ duty from E1.*= 137\.25 USD/);
});

test('option 0 goes out as 0 (cost handed back), option 3 as 0 with no picks, a line with no option as C4C\'s default 1 with 1 pick', async () => {
  answer = '100'; priceCalls.length = 0;
  await price({ ...NON, additionalCost: '0' });
  await price({ ...NON, additionalCost: '3', picks: 4 });
  await price({ ...NON });
  const [zero, three, none] = priceCalls.map((c) => c.item[0]);
  assert.deepEqual([zero.useCostPlusFlag, zero.c4cPickCount], ['0', 1]);
  assert.deepEqual([three.useCostPlusFlag, three.c4cPickCount], ['0', 0]);
  assert.deepEqual([none.useCostPlusFlag, none.c4cPickCount], ['1', 1]);
});

test('a margin is applied on top of the calculated cost; a typed C4C cost is sent as the cost to add the components on', async () => {
  answer = '120'; priceCalls.length = 0;
  const line = await price({ ...NON, margin: { marginPct: 20 }, hostCost: { value: '100', currency: 'USD' } });
  assert.equal(line.status, 'PRICED');
  assert.equal(line.result.unitPrice, '120');
  assert.equal(line.result.sellingPrice, '150'); // 120 / (1 - 0.20)
  assert.equal(priceCalls[0].item[0].c4cUnitCostAmt, 100);
  assert.equal(priceCalls[0].item[0].costCurrencyCode, 'USD');
});

test('MTS lines and lines the call finds no cost for are NOT taken from it', async () => {
  answer = '120'; priceCalls.length = 0;
  const mts = await price({ ...NON, stockClass: 'MTS' });
  assert.equal(priceCalls.length, 0); // not in scope: the normal cost sources and our own steps
  assert.equal(mts.trace.calculatedCost, undefined);
  answer = null;
  const none = await price({ ...NON });
  assert.equal(none.status, 'MISSING'); // no cost from the call, none from any other source
  assert.equal(none.trace.calculatedCost, undefined);
});
