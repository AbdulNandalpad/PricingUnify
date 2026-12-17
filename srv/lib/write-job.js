'use strict';
// Background write-back (owner 2026-12-17: "can we not handle the batch processing write back separately without the user being
// on that screen?"). The browser used to drive the chunked write itself, so leaving the C4C tab stopped it. Now the screen hands the
// whole write to the server once; the server writes it chunk by chunk (same rules as the screen had) and the screen only polls.
//
//  - requests of 50 "units" (a new item 5, an update 2), one after the other (C4C refuses parallel creates on one quote);
//  - a line that points at another line of the write (price break / alternative) goes after it;
//  - a refused request is retried line by line: accepted lines are written, every refused line is listed with C4C's own reason;
//  - C4C conflict / locked / not set up stop the run (nothing is guessed).
// Jobs live in memory of this instance (config is code, there is no database): a restart loses a RUNNING job; what C4C already
// accepted stays written and pressing Write Back again continues.

const crypto = require('crypto');

const UNITS_PER_REQUEST = 50, UNITS_CREATE = 5, UNITS_UPDATE = 2;
const SECONDS_CREATE = 3.6, SECONDS_UPDATE = 0.7, SECONDS_PER_REQUEST = 2; // fixed estimate shown to the user (measured on QUA)
const KEEP_MS = 2 * 60 * 60 * 1000;
const MAX_JOBS = 50;

const jobs = new Map();

const isCreate = (it) => it.create !== false;
const weight = (it) => (isCreate(it) ? UNITS_CREATE : UNITS_UPDATE);

function estimateSeconds(items) {
  return chunkItems(orderItems(items)).length * SECONDS_PER_REQUEST + items.reduce((s, it) => s + (isCreate(it) ? SECONDS_CREATE : SECONDS_UPDATE), 0);
}

/** A line that points at another line of this write goes after it; otherwise the given order is kept. */
function orderItems(items) {
  const byNo = new Map(items.map((it) => [String(it.lineNo), it]));
  const out = [], seen = new Set();
  const place = (it, depth) => {
    if (seen.has(it)) return;
    seen.add(it);
    const target = it.alternativeToLine ? byNo.get(String(it.alternativeToLine)) : null;
    if (target && target !== it && depth < 100) place(target, depth + 1);
    out.push(it);
  };
  items.forEach((it) => place(it, 0));
  return out;
}

function chunkItems(items) {
  const chunks = [];
  let cur = [], w = 0;
  items.forEach((it) => {
    cur.push(it);
    w += weight(it);
    if (w >= UNITS_PER_REQUEST) { chunks.push(cur); cur = []; w = 0; }
  });
  if (cur.length) chunks.push(cur);
  return chunks;
}

const reasonOf = (res) => String((res && (res.reason || res.message)) || '').replace(/^Line\s+\d+:\s*/i, '').trim();
const normReason = (r) => r.replace(/"[^"]*"/g, '?').replace(/\d+/g, '#');

/** Runs one job to its end. `c4c.writeBack` is the adapter's own call; progress is written onto `job` as it goes. */
async function run(job, c4c, input) {
  const { objectType, objectId, user } = input;
  const items = orderItems(input.items.map((it) => ({ ...it, lineNo: String(it.lineNo) })));
  const failedNos = new Set();
  const renamed = {}; // original number -> number C4C answered (only differs if C4C renumbered)

  const send = (rows) => c4c.writeBack({ objectType, objectId, items: rows.map((r) => relink(r)), user });
  const relink = (r) => (r.alternativeToLine && renamed[String(r.alternativeToLine)] ? { ...r, alternativeToLine: renamed[String(r.alternativeToLine)] } : r);

  const accept = (rows, res) => {
    (res.items || []).forEach((w) => {
      if (w && w.lineNo !== undefined) {
        if (w.created && w.itemId && String(w.itemId) !== String(w.lineNo)) renamed[String(w.lineNo)] = String(w.itemId);
        job.outcomes[String(w.lineNo)] = { state: 'WRITTEN', itemId: String(w.itemId || w.lineNo), created: !!w.created };
      }
    });
    rows.forEach((r) => { if (!job.outcomes[r.lineNo]) job.outcomes[r.lineNo] = { state: 'WRITTEN', itemId: r.lineNo, created: isCreate(r) }; });
    job.done += rows.length; job.ok += rows.length;
    job.written += res.written || 0; job.created += res.created || 0;
    job.noCost += res.noCost || 0;
    if (res.warning && !job.warnings.includes(res.warning)) job.warnings.push(res.warning);
    if (res.noCostNote) job.noCostNote = res.noCostNote;
    if (res.writtenAs) job.writtenAs = res.writtenAs;
  };
  const refuse = (row, reason) => {
    failedNos.add(row.lineNo);
    job.outcomes[row.lineNo] = { state: 'REFUSED', reason };
    job.refused.push({ lineNo: row.lineNo, part: row.partNumber || '', reason });
    job.done += 1;
  };
  // a line that belongs to a refused line is not sent: C4C would only refuse it for that
  const orphan = (row) => {
    if (row.alternativeToLine && failedNos.has(String(row.alternativeToLine))) {
      job.outcomes[row.lineNo] = { state: 'REFUSED', reason: `Not written because line ${row.alternativeToLine}, which it belongs to, could not be written.` };
      failedNos.add(row.lineNo);
      job.refused.push({ lineNo: row.lineNo, part: row.partNumber || '', reason: job.outcomes[row.lineNo].reason });
      job.done += 1;
      return true;
    }
    return false;
  };
  const stopWith = (res) => { job.stop = { status: (res && res.status) || 'C4C_ERROR', message: (res && res.message) || 'No answer.' }; };

  const isolate = async (rows) => {
    const before = job.refused.length;
    for (const row of rows) {
      if (orphan(row)) continue;
      job.current = { from: job.done + 1, to: job.done + 1 };
      const res = await send([row]);
      if (res && res.status === 'OK') accept([row], res);
      else if (res && res.status === 'C4C_ERROR') refuse(row, reasonOf(res) || 'C4C refused the line without a reason.');
      else { stopWith(res); return true; }
    }
    // every line refused for the same reason (a wrong field name, a missing right ...) = not about the lines: stop
    const mine = job.refused.slice(before);
    if (rows.length >= 3 && mine.length === rows.length && mine.every((r) => normReason(r.reason) === normReason(mine[0].reason))) {
      job.stop = { status: 'C4C_ERROR', message: `C4C refused every line for the same reason, so the write was stopped: ${mine[0].reason}` };
      return true;
    }
    return false;
  };

  for (const chunk of chunkItems(items)) {
    const rows = chunk.filter((r) => !orphan(r));
    if (rows.length === 0) continue;
    job.current = { from: job.done + 1, to: job.done + rows.length };
    const res = await send(rows);
    if (res && res.status === 'OK') { accept(rows, res); continue; }
    if (res && res.status === 'C4C_ERROR') {
      if (rows.length === 1) { refuse(rows[0], reasonOf(res) || 'C4C refused the line without a reason.'); continue; }
      if (await isolate(rows)) return;
      continue;
    }
    stopWith(res);
    return;
  }
}

function prune() {
  const now = Date.now();
  for (const [id, j] of jobs) if (j.finishedAt && now - j.finishedAt > KEEP_MS) jobs.delete(id);
  while (jobs.size > MAX_JOBS) jobs.delete(jobs.keys().next().value);
}

/** Starts a job and returns at once. One running job per object: a second start answers the running one. */
function start({ c4c, objectType, objectId, items, user }) {
  prune();
  for (const j of jobs.values()) {
    if (!j.finishedAt && j.objectType === objectType && j.objectId === objectId) return { job: view(j), alreadyRunning: true };
  }
  const job = {
    id: crypto.randomUUID(), objectType, objectId, user,
    status: 'RUNNING', total: items.length, done: 0, ok: 0, written: 0, created: 0, noCost: 0,
    warnings: [], refused: [], outcomes: {}, current: { from: 1, to: 1 }, stop: null,
    estimateSeconds: Math.round(estimateSeconds(items)), startedAt: Date.now(), finishedAt: null,
  };
  jobs.set(job.id, job);
  Promise.resolve()
    .then(() => run(job, c4c, { objectType, objectId, items, user }))
    .catch((e) => { job.stop = { status: 'C4C_ERROR', message: `The write stopped: ${(e && e.message) || e}` }; })
    .finally(() => { job.status = job.stop ? 'STOPPED' : 'DONE'; job.finishedAt = Date.now(); });
  return { job: view(job), alreadyRunning: false };
}

const view = (j) => ({ ...j, elapsedMs: (j.finishedAt || Date.now()) - j.startedAt });

const get = (id) => { const j = jobs.get(id); return j ? view(j) : null; };

/** The newest job of an object (running first) — lets a reopened screen find a write that went on without it. */
function find({ objectType, objectId }) {
  let best = null;
  for (const j of jobs.values()) {
    if (j.objectType !== objectType || j.objectId !== objectId) continue;
    if (!best || (!j.finishedAt && best.finishedAt) || (!!j.finishedAt === !!best.finishedAt && j.startedAt > best.startedAt)) best = j;
  }
  return best ? view(best) : null;
}

/** The object is locked while a write to it runs: every other write / delete on it is refused until the job ends. */
function running({ objectType, objectId }) {
  for (const j of jobs.values()) if (!j.finishedAt && j.objectType === objectType && j.objectId === objectId) return view(j);
  return null;
}

const _reset = () => jobs.clear();

module.exports = { start, get, find, running, estimateSeconds, orderItems, chunkItems, _reset };
