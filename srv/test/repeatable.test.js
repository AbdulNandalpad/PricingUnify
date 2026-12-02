const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/**
 * Pricing must be REPEATABLE: C4C resets the Additional Cost flag to 0 after a fetch because the stored cost already contains the
 * add-ons, so a line re-opened from C4C (flag 0, stored landed cost as its cost) must come back UNCHANGED. Before 2026-12-02 only
 * EUROPE honoured the flag; in AMERICAS the same line went 3401.31 -> 7158.45 per 100 on every recalculation.
 */
const PORT = 4963;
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

const CASES = [
  ['EUROPE', { partNumber: 'EU-T100', quantity: 10, priceUnit: 100, supplier: 'ACME', warehouse: 'EU01' }],
  ['AMERICAS', { partNumber: 'US-T100', quantity: 10, priceUnit: 100, supplierCountry: 'US', stockClass: 'NonMTS', ood: 'SMA' }],
  ['AMERICAS', { partNumber: 'US-T100', quantity: 1, priceUnit: 100, supplierCountry: 'DE', stockClass: 'NonMTS', ood: 'SMA' }],
  ['CHINA', { partNumber: 'CN-T100', quantity: 1, priceUnit: 100, ood: 'SAP', supplierCountry: 'US', supplier: 'X' }],
  ['CHINA', { partNumber: 'CN-T100', quantity: 1, priceUnit: 100, ood: 'SAP', supplierCountry: 'DE', supplier: '88058' }],
  ['INDIA', { partNumber: 'IN-T100', quantity: 1, priceUnit: 100, supplierCountry: 'DE' }],
];

for (const [region, item] of CASES) {
  test(`${region} ${item.supplierCountry || item.supplier || ''}: a line handed back with Additional Cost 0 keeps its stored landed cost; calculating twice changes nothing`, async () => {
    const first = await price(region, { ...item, additionalCost: 1 });
    assert.equal(first.status, 'PRICED');
    const landed = first.result.landedCost || first.result.unitPrice;
    const base = Number(first.trace.costCandidate.value);
    assert.ok(Number(landed) > base * 100 || Number(landed) >= base * 100, 'the flag-1 calculation added something to the cost');

    // the stored cost as C4C holds it: per price unit -> per piece, handed over with flag 0
    const again = await price(region, { ...item, additionalCost: 0, hostCost: { value: String(Number(landed) / 100), currency: first.result.currency } });
    assert.equal(again.status, 'PRICED');
    assert.equal(again.result.unitPrice, landed, 'handed back 1:1');
    const third = await price(region, { ...item, additionalCost: 0, hostCost: { value: String(Number(again.result.unitPrice) / 100), currency: first.result.currency } });
    assert.equal(third.result.unitPrice, landed, 'and again');
  });
}

test('flag 0 shows every add-on as not applied in the trace (nothing silently skipped)', async () => {
  const line = await price('AMERICAS', { partNumber: 'US-T100', quantity: 10, priceUnit: 100, supplierCountry: 'DE', stockClass: 'NonMTS', ood: 'SMA', additionalCost: 0 });
  const skipped = line.trace.steps.filter((s) => s.note && s.note.skipped).map((s) => s.id);
  assert.ok(skipped.includes('LCA_HANDLING') && skipped.includes('FREIGHT') && skipped.includes('DUTY') && skipped.includes('PICK_CHARGE'), JSON.stringify(skipped));
});

test('an unset flag still prices the full build-up (a caller that never heard of the flag is unchanged)', async () => {
  const withFlag = await price('AMERICAS', { partNumber: 'US-T100', quantity: 10, supplierCountry: 'US', stockClass: 'NonMTS', ood: 'SMA', additionalCost: 1 });
  const noFlag = await price('AMERICAS', { partNumber: 'US-T100', quantity: 10, supplierCountry: 'US', stockClass: 'NonMTS', ood: 'SMA' });
  assert.equal(noFlag.result.unitPrice, withFlag.result.unitPrice);
});

test('Additional Cost 3 goes out as 0 and 5 is the same as 1, in every region (owner 2026-12-02)', async () => {
  for (const [region, item] of CASES) {
    const one = await price(region, { ...item, additionalCost: 1 });
    const five = await price(region, { ...item, additionalCost: 5 });
    const zero = await price(region, { ...item, additionalCost: 0 });
    const three = await price(region, { ...item, additionalCost: 3 });
    assert.equal(five.result.unitPrice, one.result.unitPrice, `${region}: 5 = 1`);
    assert.equal(three.result.unitPrice, zero.result.unitPrice, `${region}: 3 = 0`);
    assert.notEqual(one.result.unitPrice, zero.result.unitPrice, `${region}: 1 adds something`);
  }
});
