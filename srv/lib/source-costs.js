/**
 * Cost from the REAL per-system API6 services (live mode). The region's cost source order says WHICH systems to ask
 * and in what order (region-config.costAccessSequence, per stock class); the connection setting `costSources` says
 * HOW to reach each one (kind of service + endpoint + Origin of Data). A line walks its own order, asking each
 * configured source in turn, and stops at the first that has a cost; lines at the same step that ask the same source
 * go out together in ONE call. A source with no row in `costSources` is skipped (the trace shows the order and every
 * call made). A line that finds no cost from any listed source can still be handed to the older getPriceList call
 * (pricing-service, switchable) so nothing stops working while some endpoints are still missing.
 *
 * The answer becomes an ordinary cost candidate with source.system = the source's name, so the engine's own order
 * walk picks it (selectedBy = ACCESS_SEQUENCE:<name>) — nothing here selects or prices.
 */
const { resolveAccessSequence } = require('@tss-pricing/engine-core');
const { factsKeyOf } = require('./line-facts');

/**
 * @returns {Promise<{ found: Set, routing: Map }>} found = lines that got a cost candidate here;
 *   routing = per line that was asked at least once, the trace entry [{ sequence, calls[] }].
 */
async function applySourceCosts({ facts, items, config, api6, context }) {
  const sources = api6.costSources || {};
  const found = new Set();
  const routing = new Map();
  const state = [];

  for (const item of items) {
    const sequence = resolveAccessSequence(config.costAccessSequence, item.stockClass);
    if (!Array.isArray(sequence)) continue;
    const configured = sequence.filter((s) => sources[s]);
    if (!configured.length) continue;
    const entry = { item, configured, pos: 0, calls: [], sequence, done: false };
    state.push(entry);
    routing.set(item, [{ sequence, calls: entry.calls }]);
  }

  // Step k: every unfinished line asks its k-th configured source; same source = one call.
  for (let step = 0; state.some((s) => !s.done); step++) {
    const groups = new Map();
    for (const s of state) {
      if (s.done) continue;
      const name = s.configured[s.pos];
      if (!groups.has(name)) groups.set(name, []);
      groups.get(name).push(s);
    }
    await Promise.all([...groups].map(async ([name, members]) => {
      const lines = members.map((m) => ({ ...m.item, spec: m.item.spec }));
      const answer = await api6.fetchSourceCosts({ name, lines, ctx: context });
      members.forEach((m, k) => {
        const r = (answer.results && answer.results[k]) || { found: false, note: 'no result' };
        const note = { system: name, endpoint: answer.endpoint || null, found: Boolean(r.found) };
        if (!r.found) note.note = r.note || answer.status;
        if (r.sent || r.answered) note.payload = { request: r.sent || null, answer: r.answered || null };
        m.calls.push(note);
        if (r.found) {
          const key = `SRC_${name}_${m.item.partNumber}_${k}_${step}`;
          const fid = factsKeyOf(m.item);
          const existing = facts.costs[fid] || { default: null, candidates: [] };
          facts.costs[fid] = {
            ...existing,
            candidates: [...existing.candidates, {
              value: r.value, currency: r.currency, basis: r.basis,
              source: { system: name, table: answer.endpoint, field: answer.kind, key },
              confidence: 'EXACT',
              ...(r.fetched ? { fetched: r.fetched } : {}),
            }],
          };
          found.add(m.item);
          m.done = true;
        } else if (++m.pos >= m.configured.length) {
          m.done = true;
        }
      });
    }));
  }
  return { found, routing };
}

module.exports = { applySourceCosts };
