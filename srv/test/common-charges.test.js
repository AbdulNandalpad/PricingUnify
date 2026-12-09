const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/**
 * Every charge is a common option in every region (owner 2026-12-09: "config means config — switching it on and off where it is
 * needed and where it is not"): the same set of charge steps exists in all four regions and the region's rules table switches each
 * one on or off. Today most of them are off in most regions; switching one on is a configuration edit and nothing else.
 */
const PORT = 4979;
const BASE = `http://127.0.0.1:${PORT}`;
const REGIONS = ['EUROPE', 'AMERICAS', 'CHINA', 'INDIA'];
let child;
const as = (u) => `Basic ${Buffer.from(`${u}:x`).toString('base64')}`;
before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: hermeticEnv({ PORT: String(PORT) }), stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { try { if ((await fetch(`${BASE}/health`)).ok) return; } catch { /* not up */ } await new Promise((r) => setTimeout(r, 300)); }
  throw new Error('srv did not start');
});
after(() => child.kill('SIGKILL'));

const effective = async (region) => (await fetch(`${BASE}/rest/config/getEffectiveConfig?region=${region}&salesOrg=*`, { headers: { Authorization: as('bob') } })).json();
const price = async (region, item, extra = {}) => {
  const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: as('alice') }, body: JSON.stringify({ payload: { region, salesOrg: '*', ...extra, items: [{ quantity: 10, ...item }] } }) });
  return (await r.json()).items[0];
};
/** Saves a copy of the region's config as a far-future version (so it wins), after `edit(config)`; returns the date to price at. */
async function save(region, version, edit) {
  const cfg = await effective(region);
  edit(cfg);
  cfg.version = version; cfg.validFrom = '2099-01-01'; delete cfg.validTo; delete cfg.supersedes; cfg.status = 'ACTIVE';
  const r = await fetch(`${BASE}/rest/config/saveRegionConfig`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: as('bob') }, body: JSON.stringify({ payload: cfg }) });
  assert.equal(r.status, 200, JSON.stringify(await r.json()));
  return { priceDate: '2099-06-01' };
}
const turnOn = (cfg, ...flags) => cfg.ruleTable.rows.forEach((row) => flags.forEach((f) => { row.result[f] = true; }));
const step = (cfg, id) => cfg.buildUp.find((s) => s.id === id);

for (const region of REGIONS) {
  test(`${region}: carries every charge (markup, freight & duty %, freight, duty, tariff, extra factor, pick) and the rules switch them`, async () => {
    const cfg = await effective(region);
    const steps = cfg.buildUp;
    assert.ok(steps.some((s) => s.ruleField === 'markupPct'), 'a markup step');
    assert.ok(steps.some((s) => s.ruleField === 'landedCostPct'), 'a freight & duty (%) step');
    assert.ok(steps.some((s) => s.ruleField === 'extraFactorPct'), 'an extra-factor step');
    for (const [id, ref, flag] of [['FREIGHT', 'freight', 'freight'], ['DUTY', 'duty', 'duty'], ['TARIFF', 'tariff', 'tariff']]) {
      const s = step(cfg, id);
      assert.ok(s, `${id} step`);
      assert.equal(s.rateRef, ref);
      assert.ok(JSON.stringify(s.when).includes(`rule.${flag} === true`), `${id} is switched by the rule`);
    }
    assert.ok(JSON.stringify(step(cfg, 'PICK_CHARGE').when).includes('rule.pick === true'), 'pick is switched by the rule');
    for (const row of cfg.ruleTable.rows) for (const f of ['freight', 'duty', 'tariff', 'pick']) assert.equal(typeof row.result[f], 'boolean', `rule ${row.no} has a ${f} switch`);
  });
}

test('tomorrow we might have it: China pick switched on by configuration alone (21 per order, 10 pieces)', async () => {
  const off = await price('CHINA', { partNumber: 'CN-T100', ood: 'CN' });
  assert.equal(off.result.unitPrice, '103.7');
  const { priceDate } = await save('CHINA', 'T-PICK', (cfg) => { step(cfg, 'PICK_CHARGE').amount = 21; turnOn(cfg, 'pick'); });
  const on = await price('CHINA', { partNumber: 'CN-T100', ood: 'CN', picks: 1 }, { priceDate });
  assert.equal(on.status, 'PRICED', JSON.stringify(on.missing));
  assert.equal(on.result.unitPrice, '105.8'); // 100 x 1.037 + 21 / 10
});

test('tomorrow we might have it: India markup switched on by configuration alone (rule 1, 10 %)', async () => {
  const off = await price('INDIA', { partNumber: 'IN-T100', ood: 'IN' });
  assert.equal(off.result.unitPrice, '100');
  const { priceDate } = await save('INDIA', 'T-MARKUP', (cfg) => { cfg.ruleTable.rows.find((r) => r.no === 1).result.markupPct = 10; });
  const on = await price('INDIA', { partNumber: 'IN-T100', ood: 'IN' }, { priceDate });
  assert.equal(on.status, 'PRICED', JSON.stringify(on.missing));
  assert.equal(on.result.unitPrice, '110');
});

test('tomorrow we might have it: China freight (supplier rate) switched on by the rule', async () => {
  const supplied = { partNumber: 'CN-T100', ood: 'CN', supplier: 'ACME', warehouse: 'EU01' }; // ACME -> EU01: freight 18 % (test fixture)
  assert.equal((await price('CHINA', supplied)).result.unitPrice, '103.7');
  const { priceDate } = await save('CHINA', 'T-FREIGHT', (cfg) => turnOn(cfg, 'freight'));
  const on = await price('CHINA', supplied, { priceDate });
  assert.equal(on.status, 'PRICED', JSON.stringify(on.missing));
  assert.equal(on.result.unitPrice, '122.37'); // 100 + 3.7 markup + 18 % of 103.7
});

test('a switched-on charge with no rate behind it is a typed MISSING, never a silent 0 (Europe tariff has no rate source)', async () => {
  const { priceDate } = await save('EUROPE', 'T-TARIFF', (cfg) => turnOn(cfg, 'tariff'));
  const line = await price('EUROPE', { partNumber: 'EU-T100', supplier: 'ACME', warehouse: 'EU01' }, { priceDate });
  assert.equal(line.status, 'MISSING');
  assert.equal(line.missing.reason, 'RATE_MISSING');
});

test('tariff has the same rate source as freight and duty in every region: the supplier terms (all three switched on by the rule alone)', async () => {
  // a supplier with all three rates to one warehouse (saved through the normal config action); the rule switches decide
  const doc = { supplier: 'ALLCHG', version: 'a1', validFrom: '2026-01-01', supplierCountry: 'DE', warehouses: { W9: { freight: '0.10', duty: '0.05', tariff: '0.08' } } };
  const saved = await fetch(`${BASE}/rest/config/saveSupplierConfig`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: as('bob') }, body: JSON.stringify({ payload: doc }) });
  assert.equal(saved.status, 200);
  const item = { supplier: 'ALLCHG', warehouse: 'W9' };
  // INDIA, local line (rule 1): markup none, freight + duty + tariff of 100 -> 100 x (1 + 0.10 + 0.05 + 0.08) = 123
  assert.equal((await price('INDIA', { partNumber: 'IN-T100', ood: 'IN', ...item })).result.unitPrice, '100');
  const { priceDate } = await save('INDIA', 'T-ALL', (cfg) => turnOn(cfg, 'freight', 'duty', 'tariff'));
  const on = await price('INDIA', { partNumber: 'IN-T100', ood: 'IN', ...item }, { priceDate });
  assert.equal(on.status, 'PRICED', JSON.stringify(on.missing));
  assert.equal(on.result.unitPrice, '123');
  const t = on.trace.steps.find((s) => s.id === 'TARIFF');
  assert.equal(t.delta, '8');
});

test('stock class is decided by the rules, not hard-coded in the step: Europe Non-MTS rules carry freight and duty, the MTS rules do not', async () => {
  const cfg = await effective('EUROPE');
  for (const id of ['FREIGHT', 'DUTY', 'TARIFF']) assert.ok(!JSON.stringify(step(cfg, id).when).includes('stockClass'), `${id} has no stock-class condition of its own`);
  const nonMts = cfg.ruleTable.rows.filter((r) => r.when && r.when.stockClass === 'NonMTS');
  assert.ok(nonMts.length > 0);
  for (const r of nonMts) { assert.equal(r.result.freight, true); assert.equal(r.result.duty, true); }
  for (const r of cfg.ruleTable.rows.filter((x) => !(x.when && x.when.stockClass))) { assert.equal(r.result.freight, false); assert.equal(r.result.duty, false); }
});
