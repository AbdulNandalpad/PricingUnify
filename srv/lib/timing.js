'use strict';

/**
 * Where does the time go? Every outbound call (C4C OData, API6 gateway) is timed, summed per kind of call, written to the
 * log as one line and returned to the screen in `timing`, so slowness can be measured instead of guessed. Only timings and
 * call labels (HTTP method + collection/endpoint name) are kept — never URLs with filters, ids, payloads or credentials.
 */

/** "GET https://x/sap/c4c/odata/v1/c4codataapi/SalesQuoteItemCollection?$filter=..." -> "GET SalesQuoteItemCollection". */
function labelOf(method, url) {
  let path = String(url || '').split('?')[0].split('#')[0];
  path = path.replace(/\('[^']*'\)$/, "('…')"); // SalesQuoteItemCollection('ID') -> keep the entity, drop the id
  const parts = path.split('/').filter(Boolean);
  let last = parts[parts.length - 1] || '/';
  if (/^\(/.test(last) && parts.length > 1) last = parts[parts.length - 2] + last; // a bare key segment
  return `${String(method || 'GET').toUpperCase()} ${last}`;
}

/** Summarise raw calls [{label, ms, status}] -> [{label, calls, ms, maxMs}] biggest total first. */
function summarize(calls) {
  const by = new Map();
  for (const c of calls) {
    const e = by.get(c.label) || { label: c.label, calls: 0, ms: 0, maxMs: 0, failed: 0 };
    e.calls += 1;
    e.ms += c.ms;
    e.maxMs = Math.max(e.maxMs, c.ms);
    if (c.error || (c.status && c.status >= 400)) e.failed += 1;
    by.set(c.label, e);
  }
  return [...by.values()].map((e) => ({ ...e, ms: Math.round(e.ms), maxMs: Math.round(e.maxMs) })).sort((a, b) => b.ms - a.ms);
}

/** One log line: "[timing] fetchC4cObject 812ms | GET SalesQuoteCollection 1x 301ms | ...". */
function logLine(action, timing, log = console.log) {
  if (!timing) return;
  const parts = (timing.calls || []).slice(0, 8).map((c) => `${c.label} ${c.calls}x ${c.ms}ms${c.failed ? ` (${c.failed} failed)` : ''}`);
  log(`[timing] ${action} ${timing.ms}ms${parts.length ? ' | ' + parts.join(' | ') : ''}`);
}

const { AsyncLocalStorage } = require('node:async_hooks');
const als = new AsyncLocalStorage();

/** Run fn with a collector: every record(...) made anywhere below it (e.g. inside the API6 client wrapper) is gathered.
 *  Returns { value, timing:{ms, calls} }. */
async function collect(fn) {
  const calls = [];
  const start = Date.now();
  const value = await als.run(calls, fn);
  return { value, timing: { ms: Date.now() - start, calls: summarize(calls) } };
}

/** Time one outbound call under the current collector (a no-op outside one). */
async function record(label, fn) {
  const calls = als.getStore();
  const t0 = Date.now();
  try {
    const out = await fn();
    if (calls) calls.push({ label, ms: Date.now() - t0 });
    return out;
  } catch (err) {
    if (calls) calls.push({ label, ms: Date.now() - t0, error: true });
    throw err;
  }
}

module.exports = { labelOf, summarize, logLine, collect, record };
