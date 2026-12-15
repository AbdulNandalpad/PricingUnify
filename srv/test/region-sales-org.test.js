// The pricing region of a quote opened from C4C follows its SALES ORGANISATION (owner 2026-12-15: a TSS China quote is a China quote
// although China also buys parts from Europe); the Origin of Data of the lines is only a per-line attribute. A sales organisation that
// is not in the routing table falls back to the Origin of Data and says so. Against a stand-in C4C.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

const PORT = 4983;
const C4C_PORT = 4982;
const BASE = `http://127.0.0.1:${PORT}`;
const auth = { Authorization: `Basic ${Buffer.from('alice:x').toString('base64')}`, 'Content-Type': 'application/json' };
let child; let c4c;

const QUOTES = {
  CN1: { ObjectID: 'o1', ID: 'CN1', SalesOrganisationID: 'TSSCHINA', BuyerPartyID: '', CurrencyCode: 'CNY' },
  DE1: { ObjectID: 'o2', ID: 'DE1', SalesOrganisationID: 'TSSGERMANY', BuyerPartyID: '', CurrencyCode: 'EUR' },
  XX1: { ObjectID: 'o3', ID: 'XX1', SalesOrganisationID: 'TSSNOWHERE', BuyerPartyID: '', CurrencyCode: 'EUR' },
  NO1: { ObjectID: 'o4', ID: 'NO1', SalesOrganisationID: '', BuyerPartyID: '', CurrencyCode: 'EUR' },
};
const ITEM = { ObjectID: 'i1', ItemID: '10', ProductInternalID: 'P-1', Quantity: '1', OriginOfDataID: 'SAP' };

before(async () => {
  c4c = http.createServer((req, res) => {
    const decoded = decodeURIComponent(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (decoded.includes('SalesQuoteItemCollection')) return res.end(JSON.stringify({ d: { results: [ITEM] } }));
    const hit = Object.values(QUOTES).find((q) => decoded.includes(`'${q.ID}'`));
    res.end(JSON.stringify({ d: { results: hit ? [hit] : [] } }));
  });
  await new Promise((r) => c4c.listen(C4C_PORT, '127.0.0.1', r));
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: hermeticEnv({ PORT: String(PORT), C4C_URL: `http://127.0.0.1:${C4C_PORT}`, C4C_USERNAME: 'u', C4C_PASSWORD: 'p', C4C_LOOKUP_CACHE_SECONDS: '0' }), stdio: 'ignore',
  });
  const deadline = Date.now() + 20000;
  for (;;) {
    try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error('srv did not become healthy');
    await new Promise((r) => setTimeout(r, 300));
  }
});
after(() => { child.kill('SIGKILL'); c4c.close(); });

const open = (objectId) => fetch(`${BASE}/rest/pricing/fetchC4cObject`, {
  method: 'POST', headers: auth, body: JSON.stringify({ payload: { objectType: 'QUOTE', objectId, withCustomer: false } }),
}).then((r) => r.json());

test('a TSS China quote is a CHINA quote even though its line has Origin of Data SAP', async () => {
  const res = await open('CN1');
  assert.equal(res.status, 'OK', JSON.stringify(res));
  assert.equal(res.items[0].ood, 'SAP');
  assert.equal(res.region.value, 'CHINA');
  assert.equal(res.region.derivedBy, 'SALES_ORG:TSSCHINA');
});

test('a TSS Germany quote is EUROPE', async () => {
  const res = await open('DE1');
  assert.equal(res.region.value, 'EUROPE');
  assert.equal(res.region.derivedBy, 'SALES_ORG:TSSGERMANY');
});

test('a sales organisation that is not in the routing table falls back to the Origin of Data and says so; no sales organisation = same', async () => {
  const unknown = await open('XX1');
  assert.equal(unknown.region.value, 'EUROPE');
  assert.equal(unknown.region.derivedBy, 'ROUTE:SAP');
  assert.match(unknown.region.note, /TSSNOWHERE.*not in the routing table/);
  const none = await open('NO1');
  assert.equal(none.region.derivedBy, 'ROUTE:SAP');
  assert.equal(none.region.note, undefined);
});
