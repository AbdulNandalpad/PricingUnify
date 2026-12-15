const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/**
 * Owner 2026-12-02: the pick charge is PER PICK (21 EUR x the line's number of picks), in every region that has a pick (China has
 * none); and the anticipated cost increase in Europe is 6 % for every supplier, 8 % for a supplier in India. Hand-computed:
 *   EU-T100 qty 10, ACME -> EU01 (18 % freight, 9.5 % duty): 100 + 4.8 + 18.864 + 9.956 = 133.62; x 1.06 = 141.6372
 */
const PORT = 4966;
const BASE = `http://127.0.0.1:${PORT}`;
let child;
const auth = `Basic ${Buffer.from('alice:x').toString('base64')}`;
before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: hermeticEnv({ PORT: String(PORT) }), stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up */ } await new Promise((r) => setTimeout(r, 300)); }
  throw new Error('srv did not start');
});
after(() => child.kill('SIGKILL'));

const price = async (region, item) => {
  const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ payload: { region, items: [item] } }) });
  return (await r.json()).items[0];
};
const EU = { partNumber: 'EU-T100', quantity: 10, supplier: 'ACME', warehouse: 'EU01' };

test('Europe: the pick is 21 EUR x the number of picks, spread over the quantity', async () => {
  assert.equal((await price('EUROPE', { ...EU, picks: 1 })).result.unitPrice, '143.74'); // 141.6372 + 21/10
  assert.equal((await price('EUROPE', { ...EU, picks: 2 })).result.unitPrice, '145.84'); // 141.6372 + 42/10
  assert.equal((await price('EUROPE', { ...EU, picks: 0 })).result.unitPrice, '141.64'); // no pick, no charge
});

test('Europe: a caller that sends no picks gets the declared default of 1 pick (config, not code)', async () => {
  assert.equal((await price('EUROPE', EU)).result.unitPrice, '143.74');
});

test('Europe: a non-numeric number of picks is a typed MISSING for that line', async () => {
  const l = await price('EUROPE', { ...EU, picks: 'abc' });
  assert.equal(l.status, 'MISSING');
});

test('Europe: anticipated cost increase is 6 % for every supplier, 8 % for a supplier in India', async () => {
  const other = await price('EUROPE', { ...EU, supplierCountry: 'DE' });
  const india = await price('EUROPE', { ...EU, supplierCountry: 'IN' });
  assert.equal(other.result.unitPrice, '143.74');
  assert.equal(india.result.unitPrice, '146.41'); // 133.62 x 1.08 = 144.3096 + 2.10
  const aci = india.trace.steps.find((s) => s.id === 'ANTICIPATED_COST_INCREASE');
  assert.equal(aci.note.rule.no, 3); // the trace names the rule that decided: rule 3 = the Non-MTS twin of rule 7 (warehouse outside Europe, supplier India)
  assert.equal(india.trace.rule.no, 3);
  assert.equal((await price('EUROPE', { ...EU, ood: 'SAP', supplierCountry: 'IN' })).trace.rule.no, 1); // European warehouse: rule 1 (the Non-MTS twin of rule 5)
});

test('Europe: the 8 % India row also applies to MTS lines (the 6 % is for all, the 8 % for India)', async () => {
  const mts = await price('EUROPE', { partNumber: 'P-10023', quantity: 10, supplierCountry: 'IN' });
  assert.equal(mts.result.unitPrice, '115.28'); // 104.8 x 1.08 = 113.184 + 2.10 = 115.284
});

test('Americas: the 34 USD pick is per pick too', async () => {
  const one = await price('AMERICAS', { partNumber: 'US-T100', quantity: 10, picks: 1 });
  const two = await price('AMERICAS', { partNumber: 'US-T100', quantity: 10, picks: 2 });
  assert.equal((Number(two.result.unitPrice) - Number(one.result.unitPrice)).toFixed(2), '3.40'); // one more pick = 34 / 10
});

test('Americas has the same MOLV rule as Europe (owner 2026-12-02): the supplier\'s minimum order line value raises the unit price; MOQ stays blank', async () => {
  const l = await price('AMERICAS', { partNumber: 'US-T100', quantity: 1, supplier: 'ACME', warehouse: 'EU01', picks: 1 });
  assert.equal(l.status, 'PRICED');
  assert.equal(l.trace.constraintPasses[0].id, 'MOLV');
  assert.equal(l.result.unitPrice, '300'); // ACME's molv 300 at quantity 1
  const none = await price('AMERICAS', { partNumber: 'US-T100', quantity: 1, picks: 1 }); // no supplier: no minimum on file
  assert.deepEqual(none.trace.constraintPasses, []);
});

test('Americas: freight, duty and tariff come from the SERVICE (owner 2026-12-02) — recorded here; the trace shows the condition each rate came from', async () => {
  const l = await price('AMERICAS', { partNumber: 'US-T200', quantity: 10, picks: 1 });
  assert.equal(l.status, 'PRICED');
  // 100 + 6.7 LCA = 106.7; freight 10 % = 10.67; duty 5 % = 5.335; tariff 8 % = 8.536 -> 131.241; + 34 / 10 pick = 134.641
  assert.equal(l.result.unitPrice, '134.64');
  assert.deepEqual(l.trace.landedCostRates.tariff, { rate: '0.08', conditionType: 'ZTAR', validFrom: '2026-01-01', validTo: '9999-12-31' });
  assert.equal(l.trace.landedCostRates.source, 'API6');
  // Additional Cost option 4 = landed cost and markup, NO tariff
  const noTariff = await price('AMERICAS', { partNumber: 'US-T200', quantity: 10, picks: 1, additionalCost: 4 });
  assert.equal(noTariff.result.unitPrice, '126.11'); // 106.7 + 10.67 + 5.335 = 122.705 + 3.4
});

test('Americas: a Non-MTS line the service has no record for is a typed MISSING at the freight step — never a silent 0, never the old table', async () => {
  const l = await price('AMERICAS', { partNumber: 'US-NOREC', quantity: 10, picks: 1, supplier: 'ACME', warehouse: 'EU01' }); // ACME's table terms must NOT be used
  assert.equal(l.status, 'MISSING');
  assert.equal(l.missing.reason, 'RATE_MISSING');
  assert.equal(l.missing.elementId, 'FREIGHT');
});

test('Americas: a SAP-sourced line (Origin of Data SAP) takes freight and duty from the supplier table with NO tariff; an SMA line still uses the service (owner 2026-12-15)', async () => {
  // SAP-origin, Non-MTS, ACME -> EU01 (18 % freight, 9.5 % duty): 100 + 6.7 = 106.7; freight 19.206; duty 10.1365; no tariff -> 136.0425; + 34 / 10 = 139.44
  const sap = await price('AMERICAS', { partNumber: 'US-T200', quantity: 10, picks: 1, ood: 'SAP', supplier: 'ACME', warehouse: 'EU01' });
  assert.equal(sap.status, 'PRICED');
  assert.equal(sap.result.unitPrice, '139.44');
  assert.equal(sap.trace.rule.no, 15);
  assert.equal(sap.trace.landedCostRates, undefined); // the service was not asked for this line
  // the same part at the Americas' own origin still takes the service's rates (+ tariff): unchanged 134.64
  const sma = await price('AMERICAS', { partNumber: 'US-T200', quantity: 10, picks: 1, ood: 'SMA' });
  assert.equal(sma.result.unitPrice, '134.64');
  assert.equal(sma.trace.landedCostRates.source, 'API6');
});

test('Americas cost source order (JDE E1 says MTS -> JDE cost; MTO / MTC -> the SAP cost): MTS = C4C > JDE E1 > SAP ERP (fallback) > CCP > price list; Non-MTS = C4C > SAP ERP > CCP > price list', async () => {
  const mts = await price('AMERICAS', { partNumber: 'US-P001', quantity: 10, picks: 1 });
  assert.equal(mts.trace.costCandidate.source.system, 'JDE_E1');
  assert.deepEqual(mts.trace.costRouting.sequence, ['C4C', 'JDE_E1', 'ERP', 'CCP']);
  const non = await price('AMERICAS', { partNumber: 'US-T200', quantity: 10, picks: 1 });
  assert.equal(non.trace.costCandidate.source.system, 'ERP');
  assert.deepEqual(non.trace.costRouting.sequence, ['C4C', 'ERP', 'CCP']);
});
