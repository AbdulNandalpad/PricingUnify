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

const zeros = (v) => String(v || '').trim().replace(/^0+(?=\d)/, '').toUpperCase();

/**
 * FALLBACK TO ANOTHER ORIGIN (all in config, no region code): a source row carries an Origin of Data (`ERP` = SAP). When a line
 * whose own Origin of Data is different (China buying from SAP because JDE China has no cost) reaches such a row, the question is
 * asked with that origin's default warehouse, never with the line's own (which that ERP does not know). If the source answers:
 *   - the part is classified again at the new origin (`origin.classify`: that origin's stock-class rules / raw class);
 *   - the cost is kept only if the new class would list this source in its own order (SAP says MTO and the MTS order is what
 *     brought us here -> the SAP cost does not apply, the line carries on down its order);
 *   - kept: the line itself is moved (Origin of Data, warehouse, stock type) so the rules table, supplier terms and stock
 *     rules all see the new origin; `item.repointed` records from / to / which source / whether the class was checked.
 * Without `origin` (or without a source Origin of Data) nothing moves, exactly as before.
 *
 * `priceCall(lines)` answers a source row of type PRICE_CALL (the older getPriceList call standing in for a service API6 has not
 * delivered yet): same answer shape as `api6.fetchSourceCosts`, so the walk treats it like any other source.
 *
 * @param {{ warehouseFor: (ood: string) => (string|null), classify: (lines: object[]) => Promise<Map> }} [origin]
 * @returns {Promise<{ found: Set, routing: Map, moved: Set }>} found = lines that got a cost candidate here;
 *   routing = per line that was asked at least once, the trace entry [{ sequence, calls[] }]; moved = lines re-pointed.
 */
async function applySourceCosts({ facts, items, config, api6, context, origin, priceCall }) {
  const sources = api6.costSources || {};
  const found = new Set();
  const routing = new Map();
  const moved = new Set();
  const state = [];

  for (const item of items) {
    const sequence = resolveAccessSequence(config.costAccessSequence, item.stockClass);
    if (!Array.isArray(sequence)) continue;
    // A source row may be for one stock type only (`appliesTo`): a source for MTS lines is not asked for a Non-MTS line, even when
    // that line's order lists it (an MTS item-cost service would answer an MTS cost for a Non-MTS part). The trace says it was skipped.
    const skipped = [];
    const configured = sequence.filter((s) => {
      if (!sources[s]) return false;
      const only = sources[s].appliesTo;
      if (only && item.stockClass !== only) { skipped.push({ system: s, found: false, skipped: true, note: `not asked: ${s} is for ${only === 'MTS' ? 'MTS' : 'Non-MTS'} lines only${item.stockClass ? ` (this line is ${item.stockClass})` : ' (this line has no stock type)'}` }); return false; }
      return true;
    });
    if (!configured.length) continue;
    const entry = { item, configured, pos: 0, calls: [...skipped], sequence, done: false };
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
      const rowOod = sources[name].originOfData ? String(sources[name].originOfData) : '';
      // A line from another origin is asked at THIS origin: its own warehouse would mean nothing to that ERP.
      const views = members.map((m) => {
        if (!origin || !rowOod || !zeros(m.item.ood) || zeros(m.item.ood) === zeros(rowOod)) return { ...m.item, spec: m.item.spec };
        m.move = { ood: rowOod, warehouse: (origin.warehouseFor && origin.warehouseFor(rowOod, m.item)) || '' };
        return { ...m.item, ood: m.move.ood, warehouse: m.move.warehouse, spec: m.item.spec };
      });
      const answer = sources[name].kind === 'PRICE_CALL' && priceCall
        ? await priceCall(views)
        : await api6.fetchSourceCosts({ name, lines: views, ctx: context });
      // Lines that moved and found a cost: classify the part at the new origin (one lookup for the group).
      const classes = new Map();
      const movedFound = members.filter((m, k) => m.move && answer.results && answer.results[k] && answer.results[k].found);
      if (movedFound.length && origin && origin.classify) {
        const res = await origin.classify(movedFound.map((m) => ({ partNumber: m.item.partNumber, ood: m.move.ood, warehouse: m.move.warehouse })));
        movedFound.forEach((m) => classes.set(m, (res && res.get && res.get(m.item.partNumber)) || { note: 'NOT_CHECKED:no answer' }));
      }
      members.forEach((m, k) => {
        const r = (answer.results && answer.results[k]) || { found: false, note: 'no result' };
        const note = { system: name, endpoint: answer.endpoint || null, found: Boolean(r.found) };
        if (!r.found) note.note = r.note || answer.status;
        if (r.sent || r.answered) note.payload = { request: r.sent || null, answer: r.answered || null };
        m.calls.push(note);
        const move = m.move;
        m.move = null;
        if (move) note.askedAt = { ood: move.ood, warehouse: move.warehouse || null, was: { ood: m.item.ood, warehouse: m.item.warehouse || null } };

        let keep = Boolean(r.found);
        let newClass = null;
        if (keep && move) {
          const cls = classes.get(m) || {};
          newClass = cls.stockClass || null;
          if (newClass) {
            const seq = resolveAccessSequence(config.costAccessSequence, newClass);
            if (!(Array.isArray(seq) && seq.includes(name))) {
              keep = false;
              note.found = false;
              note.note = `${move.ood} classifies the part as ${newClass}${cls.by ? ` (${cls.by})` : ''}; ${name} is not in the cost source order of ${newClass}, so this cost does not apply`;
            }
          }
          if (keep) {
            m.item.repointed = {
              source: name,
              from: { ood: m.item.ood || null, warehouse: m.item.warehouse || null, stockClass: m.item.stockClass || null },
              to: { ood: move.ood, warehouse: move.warehouse || null, stockClass: newClass || m.item.stockClass || null },
              stockClassCheck: newClass ? `CHECKED${cls.by ? `:${cls.by}` : ''}` : `NOT_CHECKED${cls.note ? `:${String(cls.note).replace(/^NOT_CHECKED:?/, '')}` : ''}`,
            };
            note.repointed = m.item.repointed;
            m.item.ood = move.ood;
            m.item.warehouse = move.warehouse || m.item.warehouse;
            if (newClass) m.item.stockClass = newClass;
            moved.add(m.item);
          }
        }
        if (keep) {
          const key = `SRC_${name}_${m.item.partNumber}_${k}_${step}`;
          const fid = factsKeyOf(m.item);
          const existing = facts.costs[fid] || { default: null, candidates: [] };
          facts.costs[fid] = {
            ...existing,
            candidates: [...existing.candidates, {
              value: r.value, currency: r.currency, basis: r.basis,
              source: { system: name, table: answer.endpoint, field: answer.kind, key },
              confidence: r.confidence || 'EXACT',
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
  return { found, routing, moved };
}

module.exports = { applySourceCosts };
