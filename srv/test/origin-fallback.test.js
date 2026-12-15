// End to end against a stand-in C4C Origin-of-Data service: a line ADDED to an Americas quote (blank origin -> SMA) whose part has
// no record at SMA moves to SAP, with SAP's warehouse and stock-type rule; parts that do have an SMA record, lines whose origin the
// user typed, and parts that exist nowhere stay as they are. The fallback list is config (region-config.originFallback).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

const PORT = 4985;
const C4C_PORT = 4984;
const BASE = `http://127.0.0.1:${PORT}`;
const auth = { Authorization: `Basic ${Buffer.from('alice:x').toString('base64')}`, 'Content-Type': 'application/json' };
let child; let c4c;

const SUPPLIERS = [
  { MaterialID: 'ONLY-SAP', OriginOfDataID: 'SAP', OriginOfDataID1: 'SAP', GlobalSupplierCode: 'A_NBO', ExternalID: '111', SupplierName: 'Nbo', DefaultSupplier: true },
  { MaterialID: 'HAS-SMA', OriginOfDataID: 'SMA', OriginOfDataID1: 'SMA', GlobalSupplierCode: 'X_TUI', ExternalID: '222', SupplierName: 'Tui', DefaultSupplier: true },
  { MaterialID: 'HAS-SMA', OriginOfDataID: 'SAP', OriginOfDataID1: 'SAP', GlobalSupplierCode: 'A_NBO', ExternalID: '111', SupplierName: 'Nbo', DefaultSupplier: true },
  { MaterialID: 'HAS-CN', OriginOfDataID: 'CN', OriginOfDataID1: 'CN', GlobalSupplierCode: 'C_SHA', ExternalID: '333', SupplierName: 'Sha', DefaultSupplier: true },
  { MaterialID: 'ONLY-SMA', OriginOfDataID: 'SMA', OriginOfDataID1: 'SMA', GlobalSupplierCode: 'X_TUI', ExternalID: '222', SupplierName: 'Tui', DefaultSupplier: true },
];
const WAREHOUSES = [
  { MaterialID: 'ONLY-SAP', OriginOfDataID: 'SAP', WarehouseID: '1020', StockClass: 'MTS', Strategy_code: 'Z4', PreferredWarehouse: false },
  { MaterialID: 'HAS-SMA', OriginOfDataID: 'SMA', WarehouseID: 'LG01', StockClass: 'MTS', Strategy_code: '2', PreferredWarehouse: true },
  { MaterialID: 'HAS-SMA', OriginOfDataID: 'SAP', WarehouseID: '1020', StockClass: 'MTS', Strategy_code: 'Z8', PreferredWarehouse: false },
  { MaterialID: 'HAS-CN', OriginOfDataID: 'CN', WarehouseID: 'CN77', StockClass: 'MTO', Strategy_code: '0', PreferredWarehouse: false },
  { MaterialID: 'ONLY-SMA', OriginOfDataID: 'SMA', WarehouseID: 'LG01', StockClass: 'MTS', Strategy_code: '2', PreferredWarehouse: true },
];

before(async () => {
  c4c = http.createServer((req, res) => {
    const decoded = decodeURIComponent(req.url);
    const rows = decoded.includes('OriginOfDataSupplierCollection') ? SUPPLIERS : decoded.includes('OriginOfDataWarehouseCollection') ? WAREHOUSES : [];
    const wanted = rows.filter((r) => decoded.includes(`MaterialID eq '${r.MaterialID}'`));
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ d: { results: wanted } }));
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

const lookup = (region, items) => fetch(`${BASE}/rest/pricing/fetchC4cOriginOfData`, {
  method: 'POST', headers: auth, body: JSON.stringify({ payload: { region, salesOrg: '*', items } }),
}).then((r) => r.json());

test('Americas: a part with no SMA record moves to SAP (origin, warehouse and stock type), a part with an SMA record stays', async () => {
  const res = await lookup('AMERICAS', [{ partNumber: 'ONLY-SAP' }, { partNumber: 'HAS-SMA' }]);
  assert.equal(res.status, 'OK', JSON.stringify(res));
  const [moved, stays] = res.results;
  assert.equal(moved.ood, 'SAP');
  assert.deepEqual(moved.oodFallback, { from: 'SMA', to: 'SAP' });
  assert.equal(moved.warehouse, '1020'); // SAP's default warehouse (Europe's config), not Americas' LG01
  assert.equal(moved.supplier.id, 'A_NBO');
  assert.equal(moved.stockClass, 'MTS'); // SAP strategy group Z4 -> MTS by the SAP rule
  assert.equal(stays.ood, 'SMA');
  assert.equal(stays.oodFallback, undefined);
  assert.equal(stays.warehouse, 'LG01'); // its preferred SMA warehouse
  assert.equal(stays.supplier.id, 'X_TUI');
});

test('the origin a user typed is never moved, and a part that exists nowhere stays at its own origin with the usual note', async () => {
  const res = await lookup('AMERICAS', [{ partNumber: 'ONLY-SAP', ood: 'SMA' }, { partNumber: 'NOWHERE' }]);
  const [typed, nowhere] = res.results;
  assert.equal(typed.ood, 'SMA');
  assert.equal(typed.oodFallback, undefined);
  assert.equal(typed.supplierNote, 'NO_SUPPLIER_IN_C4C');
  assert.equal(nowhere.ood, 'SMA');
  assert.equal(nowhere.oodFallback, undefined);
  assert.equal(nowhere.supplierNote, 'NO_SUPPLIER_IN_C4C');
});

test('Europe has no fallback: its default origin is SAP already', async () => {
  const res = await lookup('EUROPE', [{ partNumber: 'ONLY-SAP' }]);
  assert.equal(res.results[0].ood, 'SAP');
  assert.equal(res.results[0].oodFallback, undefined);
});

test('the fallback list is configuration: AMERICAS, CHINA and INDIA carry ["SAP"], EUROPE and AEROSPACE none', async () => {
  const docs = require(path.join(__dirname, '..', '..', 'config', 'region-config.json'));
  for (const region of ['AMERICAS', 'CHINA', 'INDIA', 'EUROPE']) {
    const latest = docs.filter((d) => d.region === region).sort((a, b) => String(a.validFrom).localeCompare(String(b.validFrom)) || a.version.localeCompare(b.version, undefined, { numeric: true })).pop();
    assert.deepEqual(latest.originFallback, region === 'EUROPE' ? undefined : ['SAP'], region);
  }
});

test('a custom-product line takes the quoting region own origin and custom-product warehouse, is never moved to SAP, and reports no missing record', async () => {
  const expected = { AMERICAS: ['SMA', 'LG01'], EUROPE: ['SAP', '1020'], CHINA: ['CN', 'CNSHF1'], INDIA: ['IN', 'LCI'] };
  for (const [region, [ood, warehouse]] of Object.entries(expected)) {
    const res = await lookup(region, [{ partNumber: 'CUSTOM_PROD', custom: true }]);
    const r = res.results[0];
    assert.equal(r.ood, ood, region);
    assert.equal(r.warehouse, warehouse, region);
    assert.equal(r.warehouseBy, 'CUSTOM_PRODUCT', region);
    assert.equal(r.oodFallback, undefined, region);
    assert.equal(r.supplierNote, undefined, region);
    assert.equal(r.warehouseNote, undefined, region);
  }
});

test('custom product: a warehouse or origin the user already has is left alone', async () => {
  const res = await lookup('AMERICAS', [{ partNumber: 'CUSTOM_PROD', custom: true, ood: 'SAP', warehouse: '1030' }]);
  const r = res.results[0];
  assert.equal(r.ood, 'SAP');
  assert.equal(r.warehouse, undefined); // nothing sent back for a cell that already has a value
});

test('the custom-product warehouse is configuration on the latest version of every region', () => {
  const docs = require(path.join(__dirname, '..', '..', 'config', 'region-config.json'));
  const want = { EUROPE: '1020', AMERICAS: 'LG01', CHINA: 'CNSHF1', INDIA: 'LCI' };
  for (const [region, wh] of Object.entries(want)) {
    const latest = docs.filter((d) => d.region === region).sort((a, b) => String(a.validFrom).localeCompare(String(b.validFrom)) || a.version.localeCompare(b.version, undefined, { numeric: true })).pop();
    assert.equal(latest.customProductWarehouse, wh, region);
  }
});

test('China\'s general default warehouse is CNSHF1 on the latest version (owner 2026-12-15); the other regions keep theirs', () => {
  const docs = require(path.join(__dirname, '..', '..', 'config', 'region-config.json'));
  const want = { EUROPE: '1020', AMERICAS: 'LG01', CHINA: 'CNSHF1', INDIA: 'LCI' };
  for (const [region, wh] of Object.entries(want)) {
    const latest = docs.filter((d) => d.region === region).sort((a, b) => String(a.validFrom).localeCompare(String(b.validFrom)) || a.version.localeCompare(b.version, undefined, { numeric: true })).pop();
    assert.equal(latest.defaultWarehouse, wh, region);
  }
});

test('China quote: a new line looks at CN first (warehouse = CN default), and moves to SAP (origin + warehouse 1020) only when CN has no record', async () => {
  const res = await lookup('CHINA', [{ partNumber: 'HAS-CN' }, { partNumber: 'ONLY-SAP' }]);
  assert.equal(res.status, 'OK', JSON.stringify(res));
  const [cn, sap] = res.results;
  assert.equal(cn.ood, 'CN');
  assert.equal(cn.oodFallback, undefined);
  assert.equal(cn.warehouse, 'CNSHF1'); // no preferred warehouse at CN -> China's default
  assert.equal(cn.supplier.id, 'C_SHA');
  assert.equal(sap.ood, 'SAP');
  assert.deepEqual(sap.oodFallback, { from: 'CN', to: 'SAP' });
  assert.equal(sap.warehouse, '1020');
  assert.equal(sap.supplier.id, 'A_NBO');
});

test('China quote: a line that already holds an origin (e.g. SAP written by C4C) is not moved or re-checked', async () => {
  const res = await lookup('CHINA', [{ partNumber: 'HAS-CN', ood: 'SAP' }]);
  assert.equal(res.results[0].ood, 'SAP');
  assert.equal(res.results[0].oodFallback, undefined);
});

test('Where this part is sourced: all origins of ONE part with warehouses and suppliers, the line\'s own choice marked', async () => {
  const res = await fetch(`${BASE}/rest/pricing/fetchC4cPartSourcing`, {
    method: 'POST', headers: auth, body: JSON.stringify({ payload: { partNumber: 'HAS-SMA', ood: 'SAP', warehouse: '1020', supplier: 'A_NBO' } }),
  }).then((r) => r.json());
  assert.equal(res.status, 'OK', JSON.stringify(res));
  assert.deepEqual(res.origins.map((o) => o.ood).sort(), ['SAP', 'SMA']);
  const sap = res.origins.find((o) => o.ood === 'SAP');
  const sma = res.origins.find((o) => o.ood === 'SMA');
  assert.equal(sap.used, true);
  assert.equal(sma.used, false);
  assert.deepEqual(sap.warehouses.map((w) => [w.id, w.used, w.strategyCode]), [['1020', true, 'Z8']]);
  assert.deepEqual(sap.suppliers.map((x) => [x.id, x.used]), [['A_NBO', true]]);
  assert.deepEqual(sma.warehouses.map((w) => [w.id, w.preferred, w.used]), [['LG01', true, false]]);
  assert.deepEqual(sma.suppliers.map((x) => [x.id, x.used]), [['X_TUI', false]]);
});

test('Where this part is sourced: a part C4C holds nothing for answers an empty list; no part is a 400; unauthenticated is refused', async () => {
  const none = await fetch(`${BASE}/rest/pricing/fetchC4cPartSourcing`, { method: 'POST', headers: auth, body: JSON.stringify({ payload: { partNumber: 'NOWHERE' } }) }).then((r) => r.json());
  assert.equal(none.status, 'OK');
  assert.deepEqual(none.origins, []);
  const bad = await fetch(`${BASE}/rest/pricing/fetchC4cPartSourcing`, { method: 'POST', headers: auth, body: JSON.stringify({ payload: {} }) });
  assert.equal(bad.status, 400);
  const anon = await fetch(`${BASE}/rest/pricing/fetchC4cPartSourcing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payload: { partNumber: 'X' } }) });
  assert.equal(anon.status, 401);
});

test('Where this part is sourced is asked ONLY when the section is opened (on demand): the screen has exactly one caller, the expand handler', () => {
  const fs = require('node:fs');
  const ctl = fs.readFileSync(path.join(__dirname, '..', '..', 'app-c4c', 'webapp', 'controller', 'Pricing.controller.js'), 'utf8');
  assert.equal((ctl.match(/fetchC4cPartSourcing/g) || []).length, 1, 'only one place may call it');
  const at = ctl.indexOf('fetchC4cPartSourcing');
  assert.ok(ctl.lastIndexOf('onSourcingExpand: function', at) > ctl.lastIndexOf('onSourcingExpand: function', 0) - 1);
  const handlerStart = ctl.indexOf('onSourcingExpand: function');
  const handlerEnd = ctl.indexOf('onDetailsPrev: function');
  assert.ok(at > handlerStart && at < handlerEnd, 'the call sits inside onSourcingExpand');
  const view = fs.readFileSync(path.join(__dirname, '..', '..', 'app-c4c', 'webapp', 'view', 'LineDetails.fragment.xml'), 'utf8');
  assert.match(view, /expandable="true" expanded="false" expand="\.onSourcingExpand"/);
});

test('China quote: a part that exists only at SMA (no CN, no SAP record) is flagged noRecord with the origins tried and where it does exist', async () => {
  const res = await lookup('CHINA', [{ partNumber: 'ONLY-SMA' }, { partNumber: 'HAS-CN' }, { partNumber: 'NOWHERE' }]);
  assert.equal(res.status, 'OK', JSON.stringify(res));
  const [sma, ok, nowhere] = res.results;
  assert.equal(sma.noRecord, true);
  assert.deepEqual(sma.triedOods, ['CN', 'SAP']);
  assert.deepEqual(sma.otherOods, ['SMA']);
  assert.equal(sma.ood, 'CN'); // never moved to an origin the region does not allow
  assert.equal(ok.noRecord, undefined);
  assert.equal(nowhere.noRecord, true);
  assert.deepEqual(nowhere.otherOods, []);
});

test('a line that already holds an origin with no record there is flagged too (typed origin SAP, part exists only at CN)', async () => {
  const res = await lookup('CHINA', [{ partNumber: 'HAS-CN', ood: 'SAP' }]);
  assert.equal(res.results[0].noRecord, true);
  assert.deepEqual(res.results[0].triedOods, ['SAP']);
  assert.deepEqual(res.results[0].otherOods, ['CN']);
});
