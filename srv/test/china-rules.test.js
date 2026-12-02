const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/**
 * The owner's "China Pricing Scenarios — Stock Class Based" (2026-12-02), scenario by scenario, hand-computed from the document
 * (base cost 100 CNY, LCS 3.7 %, LCE 6 %). The rules live in the CHINA region config as RULES TABLES, not in code.
 */
const PORT = 4963;
const BASE = `http://127.0.0.1:${PORT}`;
let child;
const auth = `Basic ${Buffer.from('alice:x').toString('base64')}`;
const price = async (item) => {
  const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ payload: { region: 'CHINA', salesOrg: '*', items: [{ quantity: 1, ...item }] } }) });
  return (await r.json()).items[0];
};
before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: hermeticEnv({ PORT: String(PORT) }), stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up */ } await new Promise((r) => setTimeout(r, 300)); }
  throw new Error('srv did not start');
});
after(() => child.kill('SIGKILL'));

// CN-P001 / CN-T100 are MTS parts, CN-P003 is Non-MTS (all cost 100.00 CNY).
const cases = [
  ['1.1/1.2 MTS in JDE China (or China supplier): cost x 1.037',                 { partNumber: 'CN-T100', ood: 'CN' }, '103.7'],
  ['1.2 MTS, JDE China, China supplier: no extra freight & duty',                { partNumber: 'CN-T100', ood: 'CN', supplierCountry: 'CN' }, '103.7'],
  ['2.1 Non-MTS in JDE China, China: 1.00 x 1.037',                              { partNumber: 'CN-P003', ood: 'CN', supplierCountry: 'CN' }, '103.7'],
  ['2.3 Non-MTS, JDE China, US: 1.32 x 1.037',                                   { partNumber: 'CN-P003', ood: 'CN', supplierCountry: 'US' }, '136.88'],
  ['2.4 Non-MTS, JDE China, Vietnam: 1.10 x 1.037',                              { partNumber: 'CN-P003', ood: 'CN', supplierCountry: 'VN' }, '114.07'],
  ['2.5 Non-MTS, JDE China, other country: 1.21 x 1.037',                        { partNumber: 'CN-P003', ood: 'CN', supplierCountry: 'IT' }, '125.48'],
  ['1.3 MTS via SAP, US: 1.32 x 1.037 x 1.06',                                   { partNumber: 'CN-T100', ood: 'SAP', supplierCountry: 'US' }, '145.1'],
  ['1.4 MTS via SAP, Vietnam: 1.10 x 1.037 x 1.06',                              { partNumber: 'CN-T100', ood: 'SAP', supplierCountry: 'VN' }, '120.91'],
  ['1.5 MTS via SAP, other: 1.21 x 1.037 x 1.06',                                { partNumber: 'CN-T100', ood: 'SAP', supplierCountry: 'IT' }, '133.01'],
  ['3   Non-MTS via SAP, US: same chain, step price',                            { partNumber: 'CN-P003', ood: 'SAP', supplierCountry: 'US' }, '145.1'],
  ['3   Supplier 88058 (LCE) even in JDE China: SAP fallback rules',             { partNumber: 'CN-T100', ood: 'CN', supplier: '88058', supplierCountry: 'US' }, '145.1'],
];
for (const [name, item, expected] of cases) {
  test(`China scenario ${name} = ${expected}`, async () => {
    const line = await price(item);
    assert.equal(line.status, 'PRICED', JSON.stringify(line.missing));
    assert.equal(line.result.unitPrice, expected);
  });
}

test('the trace names the table row that decided each step (so the user can see why)', async () => {
  const line = await price({ partNumber: 'CN-P003', ood: 'SAP', supplierCountry: 'VN' });
  const fd = line.trace.steps.find((s) => s.id === 'FREIGHT_DUTY');
  assert.equal(fd.note.rule.id, 'FD_VN');
  const lce = line.trace.steps.find((s) => s.id === 'LCE_MARKUP');
  assert.equal(lce.note.rule.id, 'LCE_SAP');
  const jde = await price({ partNumber: 'CN-T100', ood: 'CN' });
  assert.equal(jde.trace.steps.find((s) => s.id === 'FREIGHT_DUTY').note.rule.id, 'FD_JDE_MTS');
  assert.equal(jde.trace.steps.find((s) => s.id === 'LCE_MARKUP').note.noRuleMatched, true); // JDE China: no LCE row holds
});

test('an unknown stock class on a China line is MISSING, never silently priced (stock type now decides freight & duty)', async () => {
  const line = await price({ partNumber: 'CN-K002-BAD', ood: 'CN' });
  assert.equal(line.status, 'MISSING');
});

test('Additional Cost 0 hands the cost back 1:1 (no rule row applies)', async () => {
  const line = await price({ partNumber: 'CN-T100', ood: 'SAP', supplierCountry: 'US', additionalCost: '0' });
  assert.equal(line.result.unitPrice, '100');
});

test('SAP route with a EUR cost: the whole chain, then the exchange rate (demo rate 7.8): 100 x 1.21 x 1.037 x 1.06 x 7.8 = 1037.44 CNY', async () => {
  const line = await price({ partNumber: 'CN-P008', ood: 'SAP', supplierCountry: 'IT' });
  assert.equal(line.status, 'PRICED', JSON.stringify(line.missing));
  assert.equal(line.result.currency, 'CNY');
  assert.equal(line.result.unitPrice, '1037.44');
  const fx = line.trace.steps.find((s) => s.id === 'FX_CONVERSION');
  assert.equal(fx.note.rate, '7.8');
});
