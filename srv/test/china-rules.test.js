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
  ['1.4 MTS via SAP, Vietnam: 1.21 x 1.037 x 1.06 (rule 17 of the in-house sheet: 21 % on the SAP route)', { partNumber: 'CN-T100', ood: 'SAP', supplierCountry: 'VN' }, '133.01'],
  ['1.5 MTS via SAP, other: 1.21 x 1.037 x 1.06',                                { partNumber: 'CN-T100', ood: 'SAP', supplierCountry: 'IT' }, '133.01'],
  ['3   Non-MTS via SAP, US: same chain, step price',                            { partNumber: 'CN-P003', ood: 'SAP', supplierCountry: 'US' }, '145.1'],
  ['3   Non-MTS via SAP, Vietnam: MTS and Non-MTS alike (rules 17-19)',          { partNumber: 'CN-P003', ood: 'SAP', supplierCountry: 'VN' }, '133.01'],
  ['3   Non-MTS via SAP, China supplier: 21 % + LCE (rule 19)',                   { partNumber: 'CN-P003', ood: 'SAP', supplierCountry: 'CN' }, '133.01'],
  ['2.6 Non-MTS, JDE China, Korea: 1.05 x 1.037 (rule 25)',                      { partNumber: 'CN-P003', ood: 'CN', supplierCountry: 'KR' }, '108.89'],
];
for (const [name, item, expected] of cases) {
  test(`China scenario ${name} = ${expected}`, async () => {
    const line = await price(item);
    assert.equal(line.status, 'PRICED', JSON.stringify(line.missing));
    assert.equal(line.result.unitPrice, expected);
  });
}

test('the trace names the rule that decided the line (so the user can see why)', async () => {
  const line = await price({ partNumber: 'CN-P003', ood: 'SAP', supplierCountry: 'VN' });
  assert.equal(line.trace.rule.no, 17);
  assert.equal(line.trace.steps.find((s) => s.id === 'FREIGHT_DUTY').note.rule.no, 17);
  assert.equal(line.trace.steps.find((s) => s.id === 'LCE_MARKUP').note.rule.no, 17);
  const jde = await price({ partNumber: 'CN-T100', ood: 'CN' });
  assert.equal(jde.trace.rule.no, 15);
  assert.equal(jde.trace.steps.find((s) => s.id === 'LCE_MARKUP').note.noRuleValue, 'extraFactorPct'); // JDE China: no LCE factor in that row
});

test('a line no ACTIVE rule fits is MISSING(NO_RULE_MATCHED): Non-MTS from another origin, and the switched-off else cases 21 and 34', async () => {
  const nonMtsSma = await price({ partNumber: 'CN-P003', ood: 'SMA', supplierCountry: 'US' });
  assert.equal(nonMtsSma.status, 'MISSING');
  assert.equal(nonMtsSma.missing.reason, 'NO_RULE_MATCHED');
  const mtsSma = await price({ partNumber: 'CN-T100', ood: 'SMA' }); // rule 21 (else case MTS) exists but is switched off
  assert.equal(mtsSma.missing.reason, 'NO_RULE_MATCHED');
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

// ---- MOLV values from the owner's BI338_XL_PM_MOLV_IN.xlsm (PCN = China purchasing, MTO/MTC = Non-MTS) ----
// CN-P007 is a Non-MTS part at 100.00 CNY: landed 125.477 per piece (x1.21 x1.037); demo rates EUR 7.8, USD 7.2, GBP 9.2.
const molvQty = async (extra) => (await price({ partNumber: 'CN-P007', ood: 'CN', ...extra })).result.quantity;

test('China MOLV table: S_MRC 250 USD -> 1800 CNY: ceil(1800 / 125.477) = 15', async () => { assert.equal(await molvQty({ supplier: 'S_MRC' }), 15); });
test('China MOLV table: S_SHA 797.3 CNY (price currency, no conversion): ceil(797.3 / 125.477) = 7', async () => { assert.equal(await molvQty({ supplier: 'S_SHA' }), 7); });
test('China MOLV table: P_RTH 115 GBP -> 1058 CNY: ceil(1058 / 125.477) = 9', async () => { assert.equal(await molvQty({ supplier: 'P_RTH' }), 9); });
test('China MOLV table: E_MLT only has a row for item category TW (400 EUR -> 3120 CNY -> 25); other categories fall back to the supplier terms (500 -> 4)', async () => {
  assert.equal(await molvQty({ supplier: 'E_MLT', productCategory: 'TW' }), 25);
  assert.equal(await molvQty({ supplier: 'E_MLT', productCategory: 'XX' }), 4);
  assert.equal((await price({ partNumber: 'CN-P007', ood: 'CN', supplier: 'E_MLT', productCategory: 'TW' })).trace.constraintPasses[0].rule, 'PCN_41');
});
test('China MOLV table: a supplier without a row keeps the supplier-terms MOLV (500 -> 4); the MTS customer rule is untouched', async () => {
  assert.equal(await molvQty({ supplier: 'NOT_IN_TABLE' }), 4);
  const mts = await price({ partNumber: 'CN-P006', ood: 'CN', supplier: 'S_MRC', margin: { marginPct: 0 } }); // MTS: checked on the SELL price with the part's molv 500, not the purchase table
  assert.equal(mts.result.quantity, 5);
});

test('India: customer MOLV for MTS articles = 2000 INR on the SELL price (rule 58): 100 INR sell -> quantity 20; the predefined 58 % margin sells at 238.10 -> 9', async () => {
  const call = async (item) => {
    const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ payload: { region: 'INDIA', salesOrg: '*', items: [{ quantity: 1, partNumber: 'IN-T100', ood: 'IN', ...item }] } }) });
    return (await r.json()).items[0];
  };
  const withMargin = await call({ margin: { marginPct: 0 } });
  assert.equal(withMargin.result.quantity, 20);
  assert.equal(withMargin.trace.constraintPasses[0].rule, 'IN_CUST_MTS');
  // no margin typed: India's predefined default margin (58 %) supplies the sell price: 100 / 0.42 = 238.10 -> ceil(2000 / 238.095) = 9
  const predefined = await call({});
  assert.equal(predefined.result.quantity, 9);
  assert.equal(predefined.result.priceBy, 'DEFAULT_RULE');
  assert.deepEqual(predefined.trace.constraintSkipped, []);
});

test('India: no MOLV for supplier S_BNG (TSS Bengaluru) — the same MTS line is raised to 20 for any other supplier, left alone for S_BNG (owner 2026-12-02)', async () => {
  const call = async (item) => {
    const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ payload: { region: 'INDIA', salesOrg: '*', items: [{ quantity: 1, partNumber: 'IN-T100', ood: 'IN', margin: { marginPct: 0 }, ...item }] } }) });
    return (await r.json()).items[0];
  };
  assert.equal((await call({ supplier: 'OTHER' })).result.quantity, 20);
  const bng = await call({ supplier: 'S_BNG' });
  assert.equal(bng.status, 'PRICED');
  assert.equal(bng.result.quantity, 1); // no MOLV for Bengaluru
  assert.deepEqual(bng.trace.constraintPasses, []);
});

test('India cost source order (owner 2026-12-02): MTS = C4C > FS (Fourth Shift) > SAP ERP > CCP > supplier price list; Non-MTS = C4C > FS > CCD > CCP > supplier price list', async () => {
  const call = async (item) => {
    const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ payload: { region: 'INDIA', salesOrg: '*', items: [{ quantity: 1, partNumber: 'IN-T100', ood: 'IN', ...item }] } }) });
    return (await r.json()).items[0];
  };
  const mts = await call({});
  assert.equal(mts.trace.costCandidate.source.system, 'FS'); // India's own ERP wins when it has a cost
  assert.equal(mts.trace.costCandidate.selectedBy, 'ACCESS_SEQUENCE:FS');
  assert.deepEqual(mts.trace.costRouting.sequence, ['C4C', 'FS', 'ERP', 'CCP']); // the price list is looked up separately, not walked
  const nonMts = await call({ stockClass: 'NonMTS' });
  assert.deepEqual(nonMts.trace.costRouting.sequence, ['C4C', 'FS', 'CCD', 'CCP']);
});

test('China cost source order (owner 2026-12-02): MTS = C4C > JDE China > SAP ERP > CCP > price list; Non-MTS = C4C > CCD > CCP > price list', async () => {
  const call = async (partNumber, extra = {}) => {
    const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ payload: { region: 'CHINA', salesOrg: '*', items: [{ quantity: 1, partNumber, ood: 'CN', supplierCountry: 'CN', ...extra }] } }) });
    return (await r.json()).items[0];
  };
  // MTS in JDE China: JDE answers, the walk stops there
  const jde = await call('CN-P001');
  assert.equal(jde.trace.costCandidate.source.system, 'JDE_CHINA');
  assert.deepEqual(jde.trace.costRouting.sequence, ['C4C', 'JDE_CHINA', 'ERP', 'CCP']);
  // MTS with no JDE cost: JDE tried and empty, then the SAP ERP cost is used
  const sap = await call('CN-P002', { ood: 'SAP' });
  assert.equal(sap.trace.stockClass, 'MTS');
  assert.equal(sap.trace.costCandidate.selectedBy, 'ACCESS_SEQUENCE:ERP');
  assert.deepEqual(sap.trace.costRouting.calls.map((c) => [c.system, c.found]), [['C4C', 0], ['JDE_CHINA', 0], ['ERP', 1]]);
  // Non-MTS: the step cost (CCD); neither JDE nor the SAP ERP is in its order
  const non = await call('CN-P003', { ood: 'SAP' });
  assert.equal(non.trace.stockClass, 'NonMTS');
  assert.deepEqual(non.trace.costRouting.sequence, ['C4C', 'CCD', 'CCP']);
  assert.equal(non.trace.costCandidate.source.system, 'CCD');
});

test('pick is a common option: China carries the PICK_CHARGE step too, switched off by its rules (price unchanged)', async () => {
  const line = await price({ partNumber: 'CN-T100', ood: 'CN', picks: 3 });
  assert.equal(line.result.unitPrice, '103.7');
  const step = line.trace.steps.find((s) => s.id === 'PICK_CHARGE');
  assert.ok(step, 'the step exists in the China configuration');
  assert.equal(step.note.skipped, true);
});
