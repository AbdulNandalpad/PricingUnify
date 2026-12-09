const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/**
 * The in-house rules sheet (AAA_Rules.xlsx), loaded as one RULE TABLE per region (owner 2026-12-03). Each region's rows are
 * checked top to bottom; the first active row that fits decides markup / freight & duty / extra factor / pick.
 */
const PORT = 4969;
const BASE = `http://127.0.0.1:${PORT}`;
let child;
const auth = `Basic ${Buffer.from('alice:x').toString('base64')}`;
const price = async (region, item, extra = {}) => {
  const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ payload: { region, salesOrg: '*', ...extra, items: [{ quantity: 10, ...item }] } }) });
  return (await r.json()).items[0];
};
before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: hermeticEnv({ PORT: String(PORT) }), stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up */ } await new Promise((r) => setTimeout(r, 300)); }
  throw new Error('srv did not start');
});
after(() => child.kill('SIGKILL'));

// US-P001 is an MTS part at 100.00 USD: 100 + markup + pick 34 / 10 pcs.
test('Americas rules 14 / 13 (71 / 51 in the in-house sheet): 6.7 % markup and the pick — 100 + 6.7 + 3.4 = 110.1', async () => {
  const l = await price('AMERICAS', { partNumber: 'US-P001' });
  assert.equal(l.result.unitPrice, '110.1');
  assert.equal(l.trace.rule.no, 14);
  assert.equal((await price('AMERICAS', { partNumber: 'US-P001', ood: 'SMA' })).trace.rule.no, 13);
});

test('Americas rule 8 (50 in the in-house sheet): customers in the Mexico sales territory get 10.5 % markup — 100 + 10.5 + 3.4 = 113.9 (also when the territory comes from the customer master)', async () => {
  const typed = await price('AMERICAS', { partNumber: 'US-P001', salesTerritory: 'MX' });
  assert.equal(typed.result.unitPrice, '113.9');
  assert.equal(typed.trace.rule.no, 8);
  const fromCustomer = await price('AMERICAS', { partNumber: 'US-P001' }, { customer: { salesTerritory: 'MX' } });
  assert.equal(fromCustomer.result.unitPrice, '113.9');
});

test('Americas rules 9-12 (57-60 in the in-house sheet): direct-ship warehouses AV01 / FW01 / LI01 / SJ01 carry no markup and no pick — the raw cost, 100', async () => {
  for (const [warehouse, no] of [['AV01', 9], ['FW01', 10], ['LI01', 11], ['SJ01', 12]]) {
    const l = await price('AMERICAS', { partNumber: 'US-P001', warehouse, ood: 'SMA' });
    assert.equal(l.result.unitPrice, '100', warehouse);
    assert.equal(l.trace.rule.no, no);
  }
});

test('India rules 1 and 2: local = the India warehouse; any other warehouse = +40 % transport cost, no pick', async () => {
  assert.equal((await price('INDIA', { partNumber: 'IN-T100', ood: 'IN' })).trace.rule.no, 1);
  const nonLocal = await price('INDIA', { partNumber: 'IN-T100', ood: 'SAP', supplierCountry: 'IN' }); // an Indian supplier does not make it local any more
  assert.equal(nonLocal.trace.rule.no, 2);
  assert.equal(nonLocal.result.unitPrice, '140');
  assert.equal(nonLocal.trace.steps.find((s) => s.id === 'OVERSEAS_MARKUP').note.rule.no, 2);
});

test('China: rules 5 and 11 (the else cases) are in the table but switched off; every other row is active', async () => {
  const r = await fetch(`${BASE}/rest/config/getEffectiveConfig?region=CHINA&salesOrg=*`, { headers: { Authorization: `Basic ${Buffer.from('bob:x').toString('base64')}` } });
  const cfg = await r.json();
  const off = cfg.ruleTable.rows.filter((row) => row.active === false).map((row) => row.no);
  assert.deepEqual(off, [5, 11]);
  assert.deepEqual(cfg.ruleTable.rows.map((row) => row.no), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test('Europe: all four rules (5, 6, 7, 8 for MTS lines) give the 4.8 % markup and the pick; the anticipated cost increase is 8 % for an Indian supplier, 6 % otherwise', async () => {
  const eu = { partNumber: 'P-10023' }; // MTS, no freight / duty
  const outside = await price('EUROPE', { ...eu, ood: 'CN' });
  assert.equal(outside.trace.rule.no, 8);
  assert.equal(outside.result.unitPrice, '113.19');
  assert.equal((await price('EUROPE', { ...eu, ood: 'SAP' })).trace.rule.no, 6);
  assert.equal((await price('EUROPE', { ...eu, ood: 'SAP', supplierCountry: 'IN' })).trace.rule.no, 5);
  assert.equal((await price('EUROPE', { ...eu, ood: 'CN', supplierCountry: 'IN' })).trace.rule.no, 7);
});
