const { test } = require('node:test');
const assert = require('node:assert/strict');
const wj = require('../lib/write-job');

const wait = async (id) => { for (let i = 0; i < 200; i++) { const j = wj.get(id); if (j.finishedAt) return j; await new Promise((r) => setTimeout(r, 5)); } throw new Error('job did not finish'); };
const item = (no, extra = {}) => ({ lineNo: String(no), partNumber: 'P' + no, create: true, ...extra });
const okAnswer = (rows) => ({ status: 'OK', written: rows.length, created: rows.filter((r) => r.create).length, items: rows.map((r) => ({ lineNo: r.lineNo, itemId: r.lineNo, created: !!r.create })) });

test('the whole write runs on the server in requests of 50 units, in order, without the screen', async () => {
  wj._reset();
  const calls = [];
  const c4c = { writeBack: async ({ items }) => { calls.push(items.map((i) => i.lineNo)); return okAnswer(items); } };
  const items = []; for (let i = 1; i <= 25; i++) items.push(item(i * 10));
  const { job } = wj.start({ c4c, objectType: 'QUOTE', objectId: 'Q-1', items, user: 'u' });
  assert.equal(job.status, 'RUNNING');
  const end = await wait(job.id);
  assert.equal(end.status, 'DONE');
  assert.deepEqual(calls.map((c) => c.length), [10, 10, 5]);
  assert.equal(end.ok, 25); assert.equal(end.done, 25); assert.equal(end.refused.length, 0);
  assert.equal(end.outcomes['10'].state, 'WRITTEN');
});

test('updates weigh less: 25 updates are one request', async () => {
  wj._reset();
  const calls = [];
  const c4c = { writeBack: async ({ items }) => { calls.push(items.length); return okAnswer(items); } };
  const items = []; for (let i = 1; i <= 26; i++) items.push(item(i * 10, { create: false }));
  const end = await wait(wj.start({ c4c, objectType: 'QUOTE', objectId: 'Q-2', items, user: 'u' }).job.id);
  assert.deepEqual(calls, [25, 1]);
  assert.equal(end.status, 'DONE');
});

test('a refused request is retried line by line; good lines are written, the bad one is listed with C4C\'s reason', async () => {
  wj._reset();
  const calls = [];
  const c4c = { writeBack: async ({ items }) => {
    calls.push(items.map((i) => i.lineNo));
    if (items.some((i) => i.partNumber === 'BAD')) return { status: 'C4C_ERROR', message: 'x', reason: 'Line 30: Product BAD is protected for customer 1', written: 0, created: 0, items: [] };
    return okAnswer(items);
  } };
  const items = [item(10), item(20), item(30, { partNumber: 'BAD' }), item(40), item(50, { alternativeToLine: '30', priceBreak: true })];
  const end = await wait(wj.start({ c4c, objectType: 'QUOTE', objectId: 'Q-3', items, user: 'u' }).job.id);
  assert.equal(end.status, 'DONE');
  assert.equal(end.ok, 3);
  assert.equal(end.refused.length, 2);
  assert.equal(end.outcomes['30'].reason, 'Product BAD is protected for customer 1');
  assert.match(end.outcomes['50'].reason, /line 30/);
  assert.equal(end.outcomes['40'].state, 'WRITTEN');
  // the dependent line was never sent
  assert.ok(!calls.slice(1).some((c) => c.length === 1 && c[0] === '50'));
});

test('a refusal that hits every line the same way stops the run instead of asking N times', async () => {
  wj._reset();
  let n = 0;
  const c4c = { writeBack: async () => { n++; return { status: 'C4C_ERROR', message: 'm', reason: "Property 'Foo' not found", items: [] }; } };
  const items = [item(10), item(20), item(30), item(40)];
  const end = await wait(wj.start({ c4c, objectType: 'QUOTE', objectId: 'Q-4', items, user: 'u' }).job.id);
  assert.equal(end.status, 'STOPPED');
  assert.match(end.stop.message, /same reason/);
  assert.equal(n, 5); // the group + four single lines, then it stops
});

test('conflict / locked stop the run at once and keep what was written', async () => {
  wj._reset();
  let call = 0;
  const c4c = { writeBack: async ({ items }) => (++call === 1 ? okAnswer(items) : { status: 'C4C_LOCKED', message: 'The quote is open for editing in C4C.' }) };
  const items = []; for (let i = 1; i <= 15; i++) items.push(item(i * 10));
  const end = await wait(wj.start({ c4c, objectType: 'QUOTE', objectId: 'Q-5', items, user: 'u' }).job.id);
  assert.equal(end.status, 'STOPPED');
  assert.equal(end.stop.status, 'C4C_LOCKED');
  assert.equal(end.ok, 10);
});

test('one running job per object; a job can be found again by object', async () => {
  wj._reset();
  let release;
  const gate = new Promise((r) => { release = r; });
  const c4c = { writeBack: async ({ items }) => { await gate; return okAnswer(items); } };
  const a = wj.start({ c4c, objectType: 'QUOTE', objectId: 'Q-6', items: [item(10)], user: 'u' });
  const b = wj.start({ c4c, objectType: 'QUOTE', objectId: 'Q-6', items: [item(10)], user: 'u' });
  assert.equal(b.alreadyRunning, true);
  assert.equal(b.job.id, a.job.id);
  assert.equal(wj.find({ objectType: 'QUOTE', objectId: 'Q-6' }).id, a.job.id);
  release();
  await wait(a.job.id);
  assert.equal(wj.find({ objectType: 'QUOTE', objectId: 'Q-6' }).status, 'DONE');
  assert.equal(wj.find({ objectType: 'QUOTE', objectId: 'nope' }), null);
});

test('links follow the number C4C answered', async () => {
  wj._reset();
  const seen = [];
  const c4c = { writeBack: async ({ items }) => { seen.push(items.map((i) => ({ no: i.lineNo, alt: i.alternativeToLine }))); return { status: 'OK', written: items.length, created: items.length, items: items.map((i) => ({ lineNo: i.lineNo, itemId: i.lineNo === '10' ? '15' : i.lineNo, created: true })) }; } };
  const items = [item(10)]; for (let i = 2; i <= 11; i++) items.push(item(i * 10));
  items.push(item(120, { alternativeToLine: '10', priceBreak: true }));
  const end = await wait(wj.start({ c4c, objectType: 'QUOTE', objectId: 'Q-7', items, user: 'u' }).job.id);
  assert.equal(end.status, 'DONE');
  assert.equal(end.outcomes['10'].itemId, '15');
  const last = seen[seen.length - 1];
  assert.equal(last[last.length - 1].alt, '15');
});

test('the object is locked while its write runs', async () => {
  wj._reset();
  let release;
  const gate = new Promise((r) => { release = r; });
  const c4c = { writeBack: async ({ items }) => { await gate; return okAnswer(items); } };
  const a = wj.start({ c4c, objectType: 'QUOTE', objectId: 'Q-8', items: [item(10)], user: 'u' });
  assert.ok(wj.running({ objectType: 'QUOTE', objectId: 'Q-8' }));
  assert.equal(wj.running({ objectType: 'QUOTE', objectId: 'Q-9' }), null);
  release();
  await wait(a.job.id);
  assert.equal(wj.running({ objectType: 'QUOTE', objectId: 'Q-8' }), null);
});
