const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/**
 * An AEROSPACE-shaped region (separate from the four industrial regions, supplied through the PRIVATE config folder) with SYNTHETIC
 * numbers — the real aerospace values are confidential and are never in the repository. It exercises the region's own supplier terms,
 * the supplier minimum on the cost, charges after the margin, the minimum line value on the selling price, the fixed price unit,
 * tooling lines and the lead time, end to end through the HTTP API. All figures are hand-computed in the comments.
 */
const PORT = 4968;
const BASE = `http://127.0.0.1:${PORT}`;
const auth = `Basic ${Buffer.from('alice:x').toString('base64')}`;
let child;
let privateDir;
const prov = { source: 'IMPORTED', authoredBy: 'test', authoredAt: '2026-12-04T00:00:00Z' };
const withProv = (el) => ({ ...el, provenance: prov });
const notTooling = "item.itemType !== 'ZTOL'";
// Same shape as every other region: the common charge steps + a rules table. Only what aerospace alone needs sits in `exceptions`.
const common = (id, type, extra) => withProv({ id, type, ...extra });
const doc = {
  region: 'AEROSPACE', salesOrg: '*', version: 'test.1', status: 'ACTIVE', validFrom: '2026-01-01', validTo: null, supersedes: null,
  rounding: { mode: 'HALF_UP', decimalPlaces: 2 }, resolution: [],
  fx: { targetItemField: 'priceCurrency', convertAt: 'BASE' },
  buildUp: [
    common('BASE_COST', 'BASE'),
    common('MARKUP', 'FACTOR', { basis: ['BASE_COST'], ruleField: 'markupPct' }),
    common('FREIGHT_DUTY', 'FACTOR', { basis: ['BASE_COST'], composite: true, allocatable: false, ruleField: 'landedCostPct' }),
    common('FREIGHT', 'FACTOR', { basis: ['BASE_COST'], rateRef: 'freight', when: ['rule.freight === true'] }),
    common('DUTY', 'FACTOR', { basis: ['BASE_COST'], rateRef: 'duty', when: ['rule.duty === true'] }),
    common('TARIFF', 'FACTOR', { basis: ['BASE_COST'], rateRef: 'tariff', when: ['rule.tariff === true'] }),
    common('ANTICIPATED_COST_INCREASE', 'FACTOR', { basis: ['BASE_COST', 'MARKUP'], ruleField: 'extraFactorPct' }),
    common('PICK_CHARGE', 'PER_LINE', { amount: '30', currency: 'EUR', afterMargin: true, timesItemField: 'picks', timesDefault: '1', when: ['rule.pick === true'] }),
  ],
  ruleTable: { rows: [
    { no: 1, description: 'Tooling / NRC lines: no pick', when: { itemType: 'ZTOL' }, result: { markupPct: '4', pick: false, freight: false, duty: false, tariff: false } },
    { no: 2, description: 'Every other line', when: {}, result: { markupPct: '4', pick: true, freight: false, duty: false, tariff: false } },
  ] },
  exceptions: {
    fixedPriceUnit: 1,
    costMinimum: { minRef: 'mov' },
    marginRules: [withProv({ id: 'NRC', when: "item.itemType === 'ZTOL'", marginPct: '25' })],
    leadTime: { baseField: 'leadTimeWeeks', roundUp: true, addWeeks: [
      { label: 'Buffer', weeksRef: 'leadBuffer', when: notTooling }, { label: 'NRC buffer', weeks: '1', when: "item.itemType === 'ZTOL'" }] },
    steps: [
      common('SUPPLIER_FREIGHT_DUTY', 'FACTOR', { basis: ['BASE_COST'], rateRef: 'freightDuty' }),
      common('PACKAGING', 'ADDER', { amount: '0.30', currency: 'GBP', afterMargin: true, when: [notTooling] }),
      common('CARRIAGE', 'PER_LINE', { amount: '12', currency: 'GBP', afterMargin: true, when: [notTooling, 'item.incoterm in DAP,DDP'] }),
    ],
    constraints: [withProv({ id: 'MLV', type: 'CONSTRAINT', kind: 'FLOOR', mode: 'PRICE', on: 'SELL_PRICE', minRef: 'mlv' })],
    supplierTerms: [{ supplier: 'Testsup - 11', aliases: ['Testsup', '11'], terms: { mov: '200', freightDuty: '0.02', leadBuffer: '4', mlv: { GBP: '1000', USD: '1250' } } }],
  },
  provenance: prov,
};
const price = async (item, extra = {}) => {
  const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth },
    body: JSON.stringify({ payload: { region: 'AEROSPACE', ...extra, items: [{ partNumber: 'AERO-T100', quantity: 100, supplier: 'Testsup - 11', priceCurrency: 'GBP', ...item }] } }) });
  const j = await r.json();
  return { line: j.items[0], body: j };
};
before(async () => {
  privateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tss-private-'));
  fs.writeFileSync(path.join(privateDir, 'region-config.json'), JSON.stringify([doc]));
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: hermeticEnv({ PORT: String(PORT), TSS_CONFIG_DIR_PRIVATE: privateDir }), stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up */ } await new Promise((r) => setTimeout(r, 300)); }
  throw new Error('srv did not start');
});
after(() => { child.kill('SIGKILL'); fs.rmSync(privateDir, { recursive: true, force: true }); });

test('the private config folder is applied on top and the region prices; the price unit is fixed at 1 whatever the screen sent', async () => {
  // cost 10 GBP, qty 100: SCM 0.40 + F&D 0.20 -> landed 10.60; margin 50 % -> 21.20;
  // after margin: packaging 0.30 + carriage 12 / 100 = 0.12 + pick 30 EUR x 0.8 = 24 / 100 = 0.24 -> 0.66; selling 21.86
  const { line, body } = await price({ margin: { marginPct: 50 }, incoterm: 'DAP', priceUnit: 100, leadTimeWeeks: '6' });
  assert.equal(line.status, 'PRICED');
  assert.equal(line.result.unitPrice, '10.6');
  assert.equal(line.result.afterMarginCharges, '0.66');
  assert.equal(line.result.sellingPrice, '21.86');
  assert.equal(line.result.priceUnit, undefined);
  assert.equal(body.config.fixedPriceUnit, 1);
  assert.equal(line.result.leadTime.weeks, '10');                 // 6 + the supplier buffer 4
  assert.match(line.explanation.price, /0\.66 charges added after the margin/);
});

test('a supplier is found by its full name or by an alias; one that is not on file is a typed MISSING, never a silent 0', async () => {
  assert.equal((await price({ margin: { marginPct: 50 }, supplier: 'Testsup' })).line.status, 'PRICED');
  assert.equal((await price({ margin: { marginPct: 50 }, supplier: '11' })).line.status, 'PRICED');
  const none = (await price({ margin: { marginPct: 50 }, supplier: 'Nobody' })).line;
  assert.equal(none.status, 'MISSING');
  assert.equal(none.missing.reason, 'RATE_MISSING');
  assert.equal(none.missing.elementId, 'SUPPLIER_FREIGHT_DUTY');
});

test('carriage follows the incoterm (none given = no carriage)', async () => {
  assert.equal((await price({ margin: { marginPct: 50 } })).line.result.afterMarginCharges, '0.54');   // 0.30 + 0.24
  assert.equal((await price({ margin: { marginPct: 50 }, incoterm: 'EXW' })).line.result.afterMarginCharges, '0.54');
  assert.equal((await price({ margin: { marginPct: 50 }, incoterm: 'DDP' })).line.result.afterMarginCharges, '0.66');
});

test('below the supplier minimum order value the COST per piece is raised, and the minimum line value then raises the selling price', async () => {
  // qty 10: 10 x 10 = 100 < MOV 200 -> cost per piece 20; SCM 0.80 + F&D 0.40 -> landed 21.20; margin 50 % -> 42.40;
  // after margin: 0.30 + 12/10 + 24/10 = 3.90 -> 46.30; line value 463 < MLV 1000 -> selling price 100.00
  const { line } = await price({ quantity: 10, margin: { marginPct: 50 }, incoterm: 'DAP' });
  assert.equal(line.result.unitPrice, '21.2');
  assert.equal(line.trace.steps[0].note.mov.applied, true);
  assert.equal(line.result.sellingPrice, '100');
  assert.equal(line.result.priceFloorRaised, true);
  assert.equal(line.result.marginPct, '77.94');                   // (100 - 3.90 - 21.20) / (100 - 3.90)
  assert.equal(line.trace.constraintPasses.find((p) => p.id === 'MLV').raisedFrom, '46.3');
});

test('the minimum line value is taken in the quote currency of the line (no value for that currency = not checked)', async () => {
  const usd = (await price({ quantity: 10, margin: { marginPct: 50 }, priceCurrency: 'USD' })).line;   // MLV 1250 USD: 125 per piece
  assert.equal(usd.status, 'PRICED');
  assert.equal(usd.result.priceFloorRaised, true);
  assert.equal(usd.result.sellingPrice, '125');
  const eur = (await price({ quantity: 10, margin: { marginPct: 50 }, priceCurrency: 'EUR' })).line;   // no EUR minimum on file
  assert.equal(eur.result.priceFloorRaised, undefined);
});

test('a tooling (NRC) line: predefined 25 % margin, no packaging / carriage / pick, lead time + 1 week', async () => {
  // landed 10.60 / 0.75 = 14.13 (rounded); nothing added after the margin
  const { line } = await price({ itemType: 'ZTOL', leadTimeWeeks: '6' });
  assert.equal(line.result.sellingPrice, '14.13');
  assert.equal(line.result.marginPct, '25');
  assert.equal(line.result.afterMarginCharges, undefined);
  assert.equal(line.result.leadTime.weeks, '7');
});
