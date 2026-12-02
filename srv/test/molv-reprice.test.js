const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/** MOLV in QUANTITY mode with repriceAtNewQuantity: the line is priced AGAIN at the raised quantity (cost at the new
 *  quantity break, pick spread over more pieces) until the quantity stops changing. */
const PORT = 4962;
const BASE = `http://127.0.0.1:${PORT}`;
let child;
const auth = (u) => `Basic ${Buffer.from(`${u}:x`).toString('base64')}`;
const post = (action, user, body) => fetch(`${BASE}/rest/config/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth(user) }, body: JSON.stringify(body) });
const priced = async (salesOrg, item) => {
  const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth('alice') }, body: JSON.stringify({ payload: { region: 'EUROPE', salesOrg, items: [item] } }) });
  return (await r.json()).items[0];
};

before(async () => {
  child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: hermeticEnv({ PORT: String(PORT), TSS_VIEWER_FOR_ALL: 'false' }), stdio: 'ignore' });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* not up */ } await new Promise((r) => setTimeout(r, 300)); }
  const cur = await (await fetch(`${BASE}/rest/config/getEffectiveConfig?region=EUROPE&salesOrg=*`, { headers: { Authorization: auth('bob') } })).json();
  const base = { ...cur, status: 'ACTIVE', validFrom: '2026-01-01' };
  delete base.validTo;
  // two sales orgs: the same rule with and without re-pricing, so one process shows the difference
  const rule = (extra) => [{ id: 'MOLV', type: 'CONSTRAINT', kind: 'FLOOR', mode: 'QUANTITY', min: '600', ...extra }];
  assert.equal((await post('saveRegionConfig', 'bob', { payload: { ...base, salesOrg: 'RP1', version: 'rp-on', constraints: rule({ repriceAtNewQuantity: true }) } })).status, 200);
  assert.equal((await post('saveRegionConfig', 'bob', { payload: { ...base, salesOrg: 'RP0', version: 'rp-off', constraints: rule({}) } })).status, 200);
});
after(() => child.kill('SIGKILL'));

const LINE = { partNumber: 'P-90600', quantity: 10 }; // quantity-break cost table: 10 -> 18.49, 25 -> 15.41, 50 -> 12.84 ...

test('without repriceAtNewQuantity the raised quantity keeps the cost and pick of the ORIGINAL quantity', async () => {
  const l = await priced('RP0', LINE);
  assert.equal(l.status, 'PRICED');
  assert.equal(l.result.unitPrice, '22.64');      // (18.49 x 1.048 x 1.06) + 21 / 10
  assert.equal(l.result.quantity, 27);             // ceil(600 / 22.64)
  assert.equal(l.trace.repricing, undefined);
});

test('with repriceAtNewQuantity the line is priced again at the new quantity (cheaper cost tier, pick spread wider) until it settles', async () => {
  const l = await priced('RP1', LINE);
  assert.equal(l.status, 'PRICED');
  assert.equal(l.result.quantity, 34);
  assert.equal(l.result.unitPrice, '17.74');      // 15.41 x 1.048 x 1.06 + 21 / 34 (the 25-piece cost break)
  assert.equal(l.trace.costCandidate.value, '15.41');
  const r = l.trace.repricing;
  assert.equal(r.requestedQuantity, 10);
  assert.equal(r.settled, true);
  assert.deepEqual(r.passes.map((p) => [p.quantity, p.resultQuantity]), [[27, 34], [34, 34]]);
  assert.ok(Number(l.result.unitPrice) * l.result.quantity >= 600, 'the minimum is reached at the final quantity');
});

test('a line that already meets the minimum is not priced again', async () => {
  const l = await priced('RP1', { partNumber: 'P-90600', quantity: 100 }); // 100 x ~10 = well above 600
  assert.equal(l.result.quantity, 100);
  assert.equal(l.trace.repricing, undefined);
});

test('repriceAtNewQuantity is refused on a rule that is not a QUANTITY-mode floor', async () => {
  const cur = await (await fetch(`${BASE}/rest/config/getEffectiveConfig?region=EUROPE&salesOrg=*`, { headers: { Authorization: auth('bob') } })).json();
  const r = await post('saveRegionConfig', 'bob', { payload: { ...cur, salesOrg: 'RP2', version: 'bad', validFrom: '2026-01-01', constraints: [{ id: 'MOLV', type: 'CONSTRAINT', kind: 'FLOOR', min: '600', repriceAtNewQuantity: true }] } });
  assert.equal(r.status, 422);
});
