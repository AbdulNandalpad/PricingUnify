const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/**
 * Owner 2026-12-02: Europe converts from the COST currency to the line's PRICE currency (not the document currency), up front, and
 * then calculates. EU-USD01 = a USD cost of 100 (recorded demo rates USD/EUR 0.9, EUR/USD 1.1), Non-MTS, freight 10 %, duty 5 %, qty 10.
 */
const PORT = 4967;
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

const price = async (item) => {
  const r = await fetch(`${BASE}/rest/pricing/price`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify({ payload: { region: 'EUROPE', items: [item] } }) });
  return (await r.json()).items[0];
};
const P = { partNumber: 'EU-USD01', quantity: 10, picks: 1 };

test('price currency EUR: 100 USD x 0.9 = 90, then markup, freight, duty, 6 % and the EUR pick — all in EUR', async () => {
  const l = await price({ ...P, priceCurrency: 'EUR' });
  assert.equal(l.status, 'PRICED');
  assert.equal(l.result.currency, 'EUR');
  assert.equal(l.result.unitPrice, '117.08'); // 90 + 4.32 = 94.32; + 9.432 + 4.716 = 108.468; x 1.06 = 114.97608; + 2.10
  const base = l.trace.steps.find((s) => s.id === 'BASE_COST');
  assert.equal(base.note.fx.from, 'USD');
  assert.equal(base.note.fx.to, 'EUR');
});

test('price currency USD: the cost stays, the 21 EUR pick is converted to USD (x 1.1)', async () => {
  const l = await price({ ...P, priceCurrency: 'USD' });
  assert.equal(l.result.currency, 'USD');
  assert.equal(l.result.unitPrice, '130.06'); // 127.7512 + 23.10 / 10
});

test('a line without a price currency is not converted (cost currency stays, as before)', async () => {
  const l = await price(P);
  assert.equal(l.result.currency, 'USD');
  assert.equal(l.result.unitPrice, '129.85');
});

test('the document currency plays no part: only the cost currency and the line\'s price currency', async () => {
  const l = await price({ ...P, priceCurrency: 'EUR', documentCurrency: 'GBP' });
  assert.equal(l.result.currency, 'EUR');
});
