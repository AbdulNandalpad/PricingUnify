/** Trace builder — every priced result explains itself: each step, rates + basis,
 *  cost candidate chosen (and by whom), provenance, config version IDs, constraint passes.
 *  No wall-clock or random data is generated here — determinism (§5.3) requires every
 *  value in the trace to trace back to the input (facts/config), never to "now". */

function step(id, type, { delta, runningTotal, note, missing } = {}) {
  return {
    id,
    type,
    delta: delta === undefined || delta === null ? null : delta.toString(),
    runningTotal: runningTotal === undefined || runningTotal === null ? null : runningTotal.toString(),
    note: note || null,
    missing: missing || null,
  };
}

function costCandidateEntry(cost, selectedBy) {
  if (!cost) return null;
  return {
    value: cost.value != null ? String(cost.value) : null,
    currency: cost.currency,
    basis: cost.basis,
    confidence: cost.confidence,
    source: cost.source,
    validFrom: cost.validFrom,
    retrievedAt: cost.retrievedAt,
    selectedBy: selectedBy || 'DEFAULT',
  };
}

function build({ region, configVersion, costCandidate, selectedBy, steps, constraintPasses, constraintSkipped, stockClass, rule }) {
  return {
    region,
    configVersion,
    costCandidate: costCandidateEntry(costCandidate, selectedBy),
    stockClass: stockClass || null,
    // The rule-table row that decided the line's percentages ({no, id, description}); null when the region has no rule table.
    rule: rule || null,
    steps,
    constraintPasses: constraintPasses || [],
    // Order rules that could not be checked (e.g. a MOLV on the sell price when no selling price is known) — never silent.
    constraintSkipped: constraintSkipped || [],
  };
}

module.exports = { step, costCandidateEntry, build };
