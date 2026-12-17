const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { hermeticEnv } = require('./hermetic-env');

/** Background write-back over HTTP: the write is a server job, readable by its starter (and PricingAdmin) only. In the test
 *  environment C4C has no credentials, so the job ends at once with the typed outcome — enough to prove the plumbing. */
async function boot(port) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env: hermeticEnv({ PORT: String(port) }), stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) { try { if ((await fetch(`${base}/health`)).ok) return { child, base }; } catch { /* not up */ } await new Promise((r) => setTimeout(r, 300)); }
  child.kill('SIGKILL');
  throw new Error('srv did not start');
}
const auth = (u) => `Basic ${Buffer.from(`${u}:x`).toString('base64')}`;
let s;
before(async () => { s = await boot(4983); });
after(() => s.child.kill('SIGKILL'));
const post = (action, user, payload) => fetch(`${s.base}/rest/pricing/${action}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth(user) }, body: JSON.stringify({ payload }) });
const item = { lineNo: '10', partNumber: 'EU-T100', quantity: 1, create: true };

test('startWriteBack validates, returns a job at once, and the job is read back by id and by object', async () => {
  assert.equal((await post('startWriteBack', 'alice', { objectType: 'QUOTE', items: [item] })).status, 400); // no objectId
  assert.equal((await post('startWriteBack', 'alice', { objectType: 'QUOTE', objectId: 'Q-API', items: [] })).status, 400);
  const started = await (await post('startWriteBack', 'alice', { objectType: 'QUOTE', objectId: 'Q-API', items: [item] })).json();
  assert.ok(started.id);
  assert.equal(started.total, 1);
  let job;
  for (let i = 0; i < 50; i++) { job = await (await post('getWriteBackJob', 'alice', { jobId: started.id })).json(); if (job.finishedAt) break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(job.status, 'STOPPED');
  assert.equal(job.stop.status, 'C4C_CREDENTIALS_MISSING'); // nothing is faked
  assert.equal(job.user, undefined); // the starter's id is not echoed
  const found = await (await post('findWriteBackJob', 'alice', { objectType: 'QUOTE', objectId: 'Q-API' })).json();
  assert.equal(found.id, started.id);
});

test('another user cannot read the job; PricingAdmin can; an unknown job says so', async () => {
  const started = await (await post('startWriteBack', 'alice', { objectType: 'QUOTE', objectId: 'Q-API2', items: [item] })).json();
  assert.equal((await post('getWriteBackJob', 'carol', { jobId: started.id })).status, 403);
  assert.equal((await (await post('findWriteBackJob', 'carol', { objectType: 'QUOTE', objectId: 'Q-API2' })).json()).status, 'NONE');
  assert.equal((await post('getWriteBackJob', 'bob', { jobId: started.id })).status, 200);
  const unknown = await (await post('getWriteBackJob', 'alice', { jobId: 'nope' })).json();
  assert.equal(unknown.status, 'UNKNOWN');
});
