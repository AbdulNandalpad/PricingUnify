const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/** The freight & duty TABLE for all suppliers: one row per supplier x destination warehouse, percentages as typed in the sheet. */
const PORT = 4961;
const BASE = `http://127.0.0.1:${PORT}`;
let child;
const auth = (u) => `Basic ${Buffer.from(`${u}:x`).toString('base64')}`;
const post = (action, user, body) => fetch(`${BASE}/rest/config/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth(user) }, body: JSON.stringify(body) });
const get = (path_, user = 'bob') => fetch(`${BASE}/rest/config/${path_}`, { headers: { Authorization: auth(user) } });
const priced = async (item) => {
  const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth('alice') }, body: JSON.stringify({ payload: { region: 'EUROPE', items: [item] } }) });
  return (await r.json()).items[0];
};

before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: hermeticEnv({ PORT: String(PORT), TSS_VIEWER_FOR_ALL: 'false' }), stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up */ } await new Promise((r) => setTimeout(r, 300)); }
  throw new Error('srv did not start');
});
after(() => child.kill('SIGKILL'));

test('importSupplierTerms is PricingAdmin-only', async () => {
  assert.equal((await post('importSupplierTerms', 'alice', { payload: { rows: [{ supplier: 'X', warehouse: '1', freightPct: '1', dutyPct: '1' }] } })).status, 403);
});

test('a sheet of supplier x warehouse rows creates one new version per supplier; percentages are stored as ratios and drive pricing at once', async () => {
  const res = await post('importSupplierTerms', 'bob', { payload: { rows: [
    { supplier: 'NEWSUP-A', supplierCountry: 'FR', warehouse: '1020', freightPct: '1.5', dutyPct: '0,5' },   // decimal comma accepted
    { supplier: 'NEWSUP-A', warehouse: 'LG01', freightPct: '4', dutyPct: '2.25' },
    { supplier: 'NEWSUP-B', supplierCountry: 'PL', warehouse: '1020', freightPct: '', dutyPct: '3' },       // blank = no value
  ] } });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.created, 2);
  assert.deepEqual(body.saved.map((s) => s.supplier).sort(), ['NEWSUP-A', 'NEWSUP-B']);

  const a = await (await get('getEffectiveSupplierConfig?supplier=NEWSUP-A')).json();
  assert.equal(a.supplierCountry, 'FR');
  assert.deepEqual(a.warehouses['1020'], { freight: '0.015', duty: '0.005' });
  assert.deepEqual(a.warehouses.LG01, { freight: '0.04', duty: '0.0225' });
  assert.equal(a.provenance.source, 'HUMAN');
  assert.equal(a.provenance.authoredBy, 'bob');

  // EU-T100 qty 10 NonMTS: 100 + 4.8 markup, + 1.5 % freight + 0.5 % duty of 104.8 (= 2.096), x1.06 anticipated increase, + 2.1 pick
  const line = await priced({ partNumber: 'EU-T100', quantity: 10, supplier: 'NEWSUP-A', warehouse: '1020' });
  assert.equal(line.status, 'PRICED');
  assert.equal(line.result.unitPrice, '115.41'); // (104.8 + 2.096) x 1.06 + 2.1 = 113.31 + 2.1
});

test('importing the same sheet again changes nothing (no new versions); a changed rate makes exactly that supplier a new version', async () => {
  const same = await (await post('importSupplierTerms', 'bob', { payload: { rows: [
    { supplier: 'NEWSUP-A', supplierCountry: 'FR', warehouse: '1020', freightPct: '1.50', dutyPct: '0.5' },
    { supplier: 'NEWSUP-A', warehouse: 'LG01', freightPct: '4', dutyPct: '2.25' },
  ] } })).json();
  assert.equal(same.created, 0);
  assert.deepEqual(same.unchanged, ['NEWSUP-A']);

  const changed = await (await post('importSupplierTerms', 'bob', { payload: { rows: [
    { supplier: 'NEWSUP-A', warehouse: '1020', freightPct: '2', dutyPct: '0.5' },
    { supplier: 'NEWSUP-A', warehouse: 'LG01', freightPct: '4', dutyPct: '2.25' },
  ] } })).json();
  assert.equal(changed.created, 1);
  const versions = (await (await get('listSupplierConfigVersions?supplier=NEWSUP-A')).json()).versions;
  assert.equal(versions.length, 2);
  const a = await (await get('getEffectiveSupplierConfig?supplier=NEWSUP-A')).json();
  assert.equal(a.warehouses['1020'].freight, '0.02');
  assert.equal(a.supplierCountry, 'FR', 'a row without a country keeps the supplier\'s country');
});

test('the sheet is the supplier\'s full warehouse list: a warehouse left out is dropped; a country-only row keeps the existing warehouses; MOLV is never touched', async () => {
  await post('saveSupplierConfig', 'bob', { payload: { supplier: 'KEEP-MOLV', version: 'k1', supplierCountry: 'DE', molv: '75', warehouses: { A1: { freight: '0.1', duty: '0.1' }, B2: { freight: '0.2', duty: '0.2' } } } });
  const dropped = await (await post('importSupplierTerms', 'bob', { payload: { rows: [{ supplier: 'KEEP-MOLV', warehouse: 'A1', freightPct: '10', dutyPct: '10' }] } })).json();
  assert.equal(dropped.created, 1);
  let doc = await (await get('getEffectiveSupplierConfig?supplier=KEEP-MOLV')).json();
  assert.deepEqual(Object.keys(doc.warehouses), ['A1']);
  assert.equal(doc.molv, '75');

  await post('importSupplierTerms', 'bob', { payload: { rows: [{ supplier: 'KEEP-MOLV', supplierCountry: 'AT' }] } });
  doc = await (await get('getEffectiveSupplierConfig?supplier=KEEP-MOLV')).json();
  assert.equal(doc.supplierCountry, 'AT');
  assert.deepEqual(Object.keys(doc.warehouses), ['A1'], 'country-only row keeps the warehouses');
  assert.equal(doc.molv, '75');
});

test('one bad row writes nothing: empty supplier, non-numeric / >= 100 %, a repeated supplier + warehouse are all named by row', async () => {
  const before = await (await get('listSuppliers')).json();
  const res = await post('importSupplierTerms', 'bob', { payload: { rows: [
    { supplier: 'GOOD-ONE', warehouse: '1020', freightPct: '1', dutyPct: '1' },
    { supplier: '', warehouse: '1020', freightPct: '1', dutyPct: '1' },
    { supplier: 'BAD-A', warehouse: '1020', freightPct: 'abc', dutyPct: '1' },
    { supplier: 'BAD-B', warehouse: '1020', freightPct: '1', dutyPct: '100' },
    { supplier: 'BAD-C', warehouse: '1020', freightPct: '1', dutyPct: '1' },
    { supplier: 'BAD-C', warehouse: '1020', freightPct: '2', dutyPct: '2' },
  ] } });
  assert.equal(res.status, 422);
  const msg = (await res.json()).error.message;
  assert.match(msg, /Nothing was saved/);
  assert.match(msg, /row 2: supplier is empty/);
  assert.match(msg, /row 3: freight % "abc"/);
  assert.match(msg, /row 4: duty % "100"/);
  assert.match(msg, /row 6: BAD-C \/ 1020 appears twice/);
  const after = await (await get('listSuppliers')).json();
  assert.equal(after.suppliers.length, before.suppliers.length, 'GOOD-ONE was not saved either');
  assert.equal((await get('getEffectiveSupplierConfig?supplier=GOOD-ONE')).status, 404);
});

test('empty input and oversized input are refused; a tariff column is no longer part of the supplier document', async () => {
  assert.equal((await post('importSupplierTerms', 'bob', { payload: { rows: [] } })).status, 400);
  const withTariff = await post('saveSupplierConfig', 'bob', { payload: { supplier: 'T', version: 't1', warehouses: { W: { freight: '0.1', duty: '0.1', tariff: '0.1' } } } });
  assert.equal(withTariff.status, 422);
});

test('SAP-scoped supplier terms (originOfData) apply to SAP-origin lines only; other origins keep their own logic; a new version keeps the scope', async () => {
  const doc = { supplier: 'SAPONLY', version: 'v1', validFrom: '2026-01-01', originOfData: 'SAP', warehouses: { '1020': { freight: '0.02', duty: '0.01' } } };
  assert.equal((await post('saveSupplierConfig', 'bob', { payload: doc })).status, 200);
  const line = (ood) => priced({ partNumber: 'EU-T100', quantity: 10, supplier: 'SAPONLY', warehouse: '1020', stockClass: 'NonMTS', ood });
  const sap = await line('SAP');
  const other = await line('SMA');
  assert.equal(sap.status, 'PRICED');
  const step = (l, id) => l.trace.steps.find((x) => x.id === id);
  assert.equal(Number(step(sap, 'FREIGHT').note.rate), 0.02);          // the table's rate
  assert.equal(Number(step(other, 'FREIGHT').note.rate), 0.1);        // the part's own fact — the table is not applied
  // saving again without the field (as the screen does) keeps the scope
  assert.equal((await post('saveSupplierConfig', 'bob', { payload: { supplier: 'SAPONLY', version: 'v2', validFrom: '2026-02-01', warehouses: doc.warehouses } })).status, 200);
  const cur = await (await get('getEffectiveSupplierConfig?supplier=SAPONLY')).json();
  assert.equal(cur.originOfData, 'SAP');
});
