'use strict';
const { record } = require('./timing');

/**
 * Exchange rates from an ONLINE service (owner decision 2026-12-02: "exchange rates we need an online service for now").
 * Default provider: Frankfurter (ECB reference rates, published each working day, free, no key) —
 *   GET {FX_BASE_URL}/v1/latest?base=EUR&symbols=CNY  ->  { date: "2026-12-01", rates: { CNY: 7.2691 } }
 * Nothing here is a credential. The engine never calls it: srv asks for the rates a request needs and hands them to the engine as
 * facts.fx["EUR/CNY"] = { rate, asOf, source }; the trace shows rate, date and source on the FX_CONVERSION step.
 * A failed lookup is a typed entry { error } that the engine turns into MISSING(FX_RATE_MISSING) — never a guessed or silently
 * stale rate (only a rate that was fetched successfully within the cache window is reused, and the trace still names its date).
 */
const DEFAULT_BASE_URL = 'https://api.frankfurter.dev';
const cache = new Map(); // "EUR/CNY" -> { at, entry }

function settings() {
  return {
    live: String(process.env.FX_MODE || '').toLowerCase() === 'live',
    explicitMode: Boolean(process.env.FX_MODE),
    baseUrl: String(process.env.FX_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, ''),
    ttlMs: (Number(process.env.FX_CACHE_SECONDS) >= 0 ? Number(process.env.FX_CACHE_SECONDS) : 3600) * 1000,
    timeoutMs: Number(process.env.FX_TIMEOUT_MS) > 0 ? Number(process.env.FX_TIMEOUT_MS) : 5000,
  };
}

/** Rates for pairs like "EUR/CNY" -> { "EUR/CNY": { rate, asOf, source } | { error } }. Never throws. */
async function fetchRates(pairs, { fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  const cfg = settings();
  const out = {};
  const byBase = new Map();
  for (const pair of pairs) {
    const hit = cache.get(pair);
    if (hit && now() - hit.at < cfg.ttlMs) { out[pair] = hit.entry; continue; }
    const [base, quote] = pair.split('/');
    if (!byBase.has(base)) byBase.set(base, new Set());
    byBase.get(base).add(quote);
  }
  await Promise.all([...byBase].map(async ([base, quotes]) => {
    const url = `${cfg.baseUrl}/v1/latest?base=${encodeURIComponent(base)}&symbols=${[...quotes].map(encodeURIComponent).join(',')}`;
    let body = null;
    let error = null;
    try {
      body = await record('GET fx-rates', async () => {
        const res = await fetchImpl(url, { headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(cfg.timeoutMs) });
        if (!res.ok) throw new Error(`the exchange-rate service answered HTTP ${res.status}`);
        return res.json();
      });
    } catch (e) { error = `exchange-rate service not reachable (${e.name === 'TimeoutError' ? 'timed out' : e.message})`; }
    for (const quote of quotes) {
      const pair = `${base}/${quote}`;
      const rate = body && body.rates && body.rates[quote];
      if (rate !== undefined && rate !== null && Number(rate) > 0) {
        const entry = { rate: String(rate), asOf: body.date || null, source: `${cfg.baseUrl.replace(/^https?:\/\//, '')} (online)` };
        cache.set(pair, { at: now(), entry });
        out[pair] = entry;
      } else {
        out[pair] = { error: error || `no ${pair} rate in the exchange-rate answer` };
      }
    }
  }));
  return out;
}

/** Ask for every "FROM/TO" a region needs, where FROM is the currency of any cost candidate of the given parts. Mutates facts.fx. */
async function applyFxRates(facts, config, { api6Mode, fetchImpl, items } = {}) {
  const fx = (config && config.fx) || {};
  const fixedTarget = fx.targetCurrency || '';
  // Targets: the region's fixed currency, and/or the currency each line is priced in (targetItemField, e.g. "priceCurrency").
  const targets = new Set();
  if (fixedTarget) targets.add(fixedTarget);
  if (fx.targetItemField) for (const it of items || []) { const t = it && it[fx.targetItemField] ? String(it[fx.targetItemField]).trim().toUpperCase() : ''; if (/^[A-Z]{3}$/.test(t)) targets.add(t); }
  // A region that does NOT convert (India: "use the currency extracted from SAP, don't convert to INR") still has MOLV minimums in a
  // fixed currency (2000 INR): the line stays in its cost currency, so the MINIMUM is converted into that currency instead.
  const ruleCurrencies = new Set();
  for (const c of (config && config.constraints) || []) for (const r of (c.rules || [])) if (r.currency) ruleCurrencies.add(r.currency);
  if (!targets.size && !ruleCurrencies.size) return;
  const cfg = settings();
  const live = cfg.explicitMode ? cfg.live : api6Mode === 'live';
  if (!live) return; // recorded mode: the recorded facts carry their own demo rates
  const pairs = new Set();
  const add = (from, to) => { if (from && to && from !== to) pairs.add(`${from}/${to}`); };
  for (const cost of Object.values(facts.costs || {})) {
    for (const c of (cost && cost.candidates) || []) for (const t of targets) add(c && c.currency, t);
  }
  for (const c of (config.constraints || [])) for (const r of (c.rules || [])) for (const t of targets) add(r.currency, t);
  if (!targets.size) {
    for (const cost of Object.values(facts.costs || {})) for (const c of (cost && cost.candidates) || []) for (const rc of ruleCurrencies) add(rc, c && c.currency);
  }
  // a charge with its own currency (the 21 EUR pick) is converted to the price currency too
  for (const el of (config.buildUp || [])) if (el.currency) for (const t of targets) add(el.currency, t);
  if (!pairs.size) return;
  facts.fx = { ...(facts.fx || {}), ...(await fetchRates([...pairs], { fetchImpl })) };
}

function clearCache() { cache.clear(); }

module.exports = { applyFxRates, fetchRates, clearCache, DEFAULT_BASE_URL };
