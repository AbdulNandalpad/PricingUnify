/** Kernel: applies a region config (build-up of typed elements) to resolved facts.
 *  Signature: price({ request, facts, config }) -> { items: [{ partNumber, status, result?, missing?, trace }] }
 *  Pure: no I/O, no wall-clock, no randomness. Same input -> same output (requirements §5.3). */
const Decimal = require('decimal.js');
const { resolveCandidate, resolveAccessSequence, purposeAllows, PURPOSE } = require('./cost');
const { applyBase, applyFactor, applyAdder, applyPerLine, applyConstraint, readPath, resolveParam, InvalidValueError, toDecimal } = require('./elements');
const trace = require('./trace');
const { evaluateWhen } = require('./when');
const { matchRuleTable, describeForRuleTable } = require('./rule-table');
const { hoistExceptions } = require('./exceptions');

const ROUNDING_MODES = {
  HALF_UP: Decimal.ROUND_HALF_UP,
  HALF_EVEN: Decimal.ROUND_HALF_EVEN,
  UP: Decimal.ROUND_UP,
  DOWN: Decimal.ROUND_DOWN,
  CEIL: Decimal.ROUND_CEIL,
  FLOOR: Decimal.ROUND_FLOOR,
};

function roundTotal(total, rounding) {
  if (!rounding || rounding.decimalPlaces === undefined) return total;
  const mode = ROUNDING_MODES[rounding.mode] ?? Decimal.ROUND_HALF_UP;
  return total.toDecimalPlaces(rounding.decimalPlaces, mode);
}

/** Exchange rate FROM/TO out of facts.fx (an entry {rate, asOf, source} | {error} | a bare number). rate null = none usable. */
function fxRateOf(facts, pair) {
  const entry = facts && facts.fx && facts.fx[pair];
  const raw = entry && typeof entry === 'object' ? entry.rate : entry;
  let rate = null;
  try { if (raw !== undefined && raw !== null && raw !== '') { rate = new Decimal(String(raw)); if (!(rate.isFinite() && rate.gt(0))) rate = null; } } catch (e) { rate = null; }
  return { rate, entry };
}

function priceItem(item, request, facts, config) {
  // A quantity that is missing, non-numeric, zero or negative cannot be priced: typed MISSING for
  // this line (the rest of the batch is unaffected), never an exception and never a negative price.
  {
    let q = null;
    try { q = new Decimal(item.quantity); } catch (e) { q = null; }
    if (item.quantity === null || item.quantity === undefined || item.quantity === '' || q === null || !q.isFinite() || q.lte(0)) {
      return {
        partNumber: item.partNumber,
        status: 'MISSING',
        missing: { reason: 'QUANTITY_INVALID', detail: `quantity = ${JSON.stringify(item.quantity === undefined ? null : item.quantity)} (must be a number greater than 0)` },
        trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: null, steps: [] }),
      };
    }
  }

  // The caller (srv) resolves each region's raw ERP stock-class code (OMT, SMT, MTS-Z, ...)
  // into item.stockClass ('MTS'|'NonMTS') before engine-core ever sees the item — the kernel
  // stays ERP-agnostic and only ever branches on the clean value via `when`. If the caller
  // couldn't resolve it (region needs stock class but the code was missing or unrecognized),
  // it sets item.stockClassError instead — silently skipping the stockClass-conditioned
  // elements would risk under-pricing, so this is a typed MISSING, not a guess.
  if (item.stockClassError) {
    return {
      partNumber: item.partNumber,
      status: 'MISSING',
      missing: { reason: 'STOCK_CLASS_UNRESOLVED', detail: item.stockClassError },
      trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: null, steps: [] }),
    };
  }

  // Same pattern as stockClassError: the caller resolves item.additionalCost (a line-level
  // "which adders apply" flag) into item.include*/additionalCostError before engine-core ever
  // sees the item, via this region's additionalCostMap. An unrecognized flag value is a typed
  // MISSING, not a guess at which elements should apply.
  if (item.additionalCostError) {
    return {
      partNumber: item.partNumber,
      status: 'MISSING',
      missing: { reason: 'ADDITIONAL_COST_UNRESOLVED', detail: item.additionalCostError },
      trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: null, steps: [] }),
    };
  }

  // Supported pricing types are COST_PLUS and PRICE_LIST only (owner decision 2026-11-24).
  // The caller (srv) validates item.pricingType and sets pricingTypeError for anything else —
  // same resolved-before-the-kernel pattern as stockClassError/additionalCostError, so the
  // kernel itself stays free of pricing-type branching (PRICE_LIST only changes WHICH cost
  // candidate arrives, selected upstream; the build-up is identical either way).
  if (item.pricingTypeError) {
    return {
      partNumber: item.partNumber,
      status: 'MISSING',
      missing: { reason: 'PRICING_TYPE_UNSUPPORTED', detail: item.pricingTypeError },
      trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: null, steps: [] }),
    };
  }

  // A PRICE_LIST line whose price-list lookup (by supplier, then product category) found no
  // cost is a typed MISSING naming what was tried — never a silent fall-back to COST_PLUS,
  // since the user explicitly asked for the price list.
  if (item.priceListError) {
    return {
      partNumber: item.partNumber,
      status: 'MISSING',
      missing: { reason: 'PRICE_LIST_COST_NOT_FOUND', detail: item.priceListError },
      trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: null, steps: [], stockClass: item.stockClass }),
    };
  }

  // A region whose quotes are always per ONE piece (aerospace) declares `fixedPriceUnit`: it overrides whatever unit the caller sent.
  if (config.fixedPriceUnit !== undefined && config.fixedPriceUnit !== null) item = { ...item, priceUnit: config.fixedPriceUnit };
  if (item.priceUnit !== undefined && item.priceUnit !== null) {
    let valid = false;
    try { const u = new Decimal(item.priceUnit); valid = u.isFinite() && u.gt(0); } catch (e) { valid = false; }
    if (!valid) {
      return {
        partNumber: item.partNumber,
        status: 'MISSING',
        missing: { reason: 'PRICE_UNIT_INVALID', detail: String(item.priceUnit) },
        trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: null, steps: [], stockClass: item.stockClass }),
      };
    }
  }

  // Selling price: either a MARGIN (% of the selling price, gross margin) or a MANUAL price the
  // user typed — validated up front, never guessed. Both are optional; without either the line
  // is a pure cost (landed cost) result, exactly as before.
  const hasManualPrice = item.manualPrice !== undefined && item.manualPrice !== null && item.manualPrice !== '';
  let hasMargin = item.margin && item.margin.marginPct !== undefined && item.margin.marginPct !== null && item.margin.marginPct !== '';
  // Predefined margin (config: region-config.marginRules, first matching rule wins) — only when
  // the caller gave neither a margin nor a price: an explicit user/host margin always wins.
  let marginRule = null;
  if (!hasManualPrice && !hasMargin && Array.isArray(config.marginRules)) {
    for (const rule of config.marginRules) {
      let hit = false;
      try { hit = !rule.when || evaluateWhen(rule.when, { item }); } catch (e) { hit = false; }
      if (hit) { marginRule = rule; break; }
    }
    if (marginRule) { item = { ...item, margin: { marginPct: marginRule.marginPct } }; hasMargin = true; }
  }
  if (hasManualPrice || hasMargin) {
    let bad = null;
    try {
      if (hasManualPrice) { const p = new Decimal(item.manualPrice); if (!(p.isFinite() && p.gt(0))) bad = { reason: 'MANUAL_PRICE_INVALID', detail: String(item.manualPrice) }; }
      else { const m = new Decimal(item.margin.marginPct); if (!(m.isFinite() && m.gte(0) && m.lt(100))) bad = { reason: 'MARGIN_INVALID', detail: `${item.margin.marginPct} (must be >= 0 and < 100)` }; }
    } catch (e) { bad = { reason: hasManualPrice ? 'MANUAL_PRICE_INVALID' : 'MARGIN_INVALID', detail: String(hasManualPrice ? item.manualPrice : item.margin.marginPct) }; }
    if (bad) {
      return { partNumber: item.partNumber, status: 'MISSING', missing: bad,
        trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: null, steps: [], stockClass: item.stockClass }) };
    }
  }

  const purpose = (request.context && request.context.purpose) || PURPOSE.INDICATIVE;
  // Facts are looked up by the line's own key when the caller gave one (several lines of the same
  // part can then carry different facts), else by part number — unchanged for direct callers.
  const factsKey = item.factsKey !== undefined && item.factsKey !== null ? item.factsKey : item.partNumber;
  const costFacts = facts.costs && facts.costs[factsKey];
  const accessSequence = resolveAccessSequence(config.costAccessSequence, item.stockClass);
  const { chosen, reason, matchedStep, selectedMatched } = resolveCandidate(costFacts, item.selectedCostId, accessSequence);

  if (!chosen) {
    return {
      partNumber: item.partNumber,
      status: 'MISSING',
      missing: { reason: reason || 'COST_MISSING' },
      trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: null, steps: [], stockClass: item.stockClass }),
    };
  }

  // Which of the three ways this candidate was picked — never silent about it (requirements §5.2).
  const selectedBy = selectedMatched ? 'USER' : matchedStep ? `ACCESS_SEQUENCE:${matchedStep}` : 'DEFAULT';
  if (!purposeAllows(chosen.confidence, purpose, item.overrideStaleCost)) {
    return {
      partNumber: item.partNumber,
      status: 'BLOCKED',
      missing: { reason: 'CONFIDENCE_BLOCKED_BY_PURPOSE', confidence: chosen.confidence, purpose },
      trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: chosen, selectedBy, steps: [], stockClass: item.stockClass }),
    };
  }

  const itemFacts = { elements: (facts.elements && facts.elements[factsKey]) || {}, fx: facts.fx };
  const scope = { item, facts: itemFacts };
  let baseCost;
  try { baseCost = toDecimal(chosen.value, 'COST_VALUE_INVALID', `cost ${(chosen.source && chosen.source.key) || ''}`.trim()); }
  catch (e) {
    return { partNumber: item.partNumber, status: 'MISSING', missing: { reason: e.reason, detail: e.detail },
      trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: chosen, selectedBy, steps: [], stockClass: item.stockClass }) };
  }
  // SUPPLIER MINIMUM ORDER VALUE on the COST (region-config.costMinimum, off unless a region declares it): when cost x quantity is
  // below the supplier's minimum (in the cost's own currency), the cost per piece is raised to minimum / quantity BEFORE anything
  // else runs. Distinct from the price-side minimum line value (constraints), which raises the selling price or the quantity.
  // A minimum that is not on file for the supplier is not applied and says so in the trace — never a silent 0.
  let movNote = null;
  const cm = config.costMinimum;
  if (cm && (!cm.when || evaluateWhen(cm.when, scope))) {
    const { value: mov, source: movSource } = resolveParam({ id: 'costMinimum', min: cm.min, minRef: cm.minRef }, 'min', 'minRef', itemFacts);
    if (mov === null) {
      movNote = { applied: false, reason: 'NOT_ON_FILE', from: movSource };
    } else {
      const needed = mov.div(new Decimal(item.quantity));
      if (baseCost.lt(needed)) {
        movNote = { applied: true, min: mov.toString(), quantity: String(item.quantity), from: baseCost.toString(), to: needed.toString() };
        baseCost = needed;
      } else {
        movNote = { applied: false, min: mov.toString() };
      }
    }
  }
  // Currency conversion (region-config.fx). The TARGET is the region's fixed currency (`targetCurrency`, China) or a field of the
  // line (`targetItemField`, e.g. "priceCurrency": the currency the line is priced in — owner 2026-12-02: Europe converts from the
  // COST currency to the PRICE currency, not to the document currency). `convertAt: "BASE"` converts the base cost FIRST so the
  // whole build-up runs in the price currency (percentages unchanged; a charge with its own `currency`, like the 21 EUR pick,
  // is converted too); the default converts the finished running total after the build-up (China). No rate = typed MISSING.
  const fxCfg = config.fx || {};
  const fxItemTarget = fxCfg.targetItemField && item[fxCfg.targetItemField] ? String(item[fxCfg.targetItemField]).trim().toUpperCase() : '';
  const fxTarget = fxCfg.targetCurrency || fxItemTarget || '';
  const fxAtBase = fxCfg.convertAt === 'BASE';
  let baseFx = null;
  if (fxAtBase && fxTarget && chosen.currency && chosen.currency !== fxTarget) {
    const pair = `${chosen.currency}/${fxTarget}`;
    const { rate, entry } = fxRateOf(facts, pair);
    if (!rate) {
      const missing = { element: 'FX_CONVERSION', reason: 'FX_RATE_MISSING', pair, ...(entry && entry.error ? { detail: entry.error } : {}) };
      return { partNumber: item.partNumber, status: 'MISSING', missing: { ...missing, elementId: 'FX_CONVERSION' },
        trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: chosen, selectedBy, steps: [trace.step('FX_CONVERSION', 'FX', { missing })], stockClass: item.stockClass }) };
    }
    baseFx = { from: chosen.currency, to: fxTarget, rate: rate.toString(), asOf: (entry && entry.asOf) || null, source: (entry && entry.source) || null, original: baseCost.toString() };
    baseCost = baseCost.times(rate);
  }
  const ctx = { baseCost, quantity: item.quantity, facts: itemFacts, stepValues: {}, item,
    // charges that name their own currency (BASE mode only): convert to the target at the same facts.fx
    chargeTarget: fxAtBase && fxTarget ? fxTarget : '', fxRateOf: (pair) => fxRateOf(facts, pair) };

  // RULE TABLE (region-config.ruleTable): the first active row whose conditions hold decides the line's percentages and the pick
  // switch; the steps read them through `ruleField` / `rule.*`. A line no row fits is a typed MISSING — never priced without a rule.
  let matchedRule = null;
  let ruleTrace = null;
  if (config.ruleTable && Array.isArray(config.ruleTable.rows)) {
    matchedRule = matchRuleTable(config.ruleTable, item);
    if (!matchedRule) {
      return { partNumber: item.partNumber, status: 'MISSING', missing: { reason: 'NO_RULE_MATCHED', detail: describeForRuleTable(config.ruleTable, item) },
        trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: chosen, selectedBy, steps: [], stockClass: item.stockClass }) };
    }
    const r = matchedRule.row;
    ruleTrace = { no: r.no !== undefined ? r.no : null, id: r.id || null, description: r.description || null };
    scope.rule = { ...(r.result || {}) };
  }

  let running = new Decimal(0);
  // Charges flagged `afterMargin` (packaging, carriage, pick, tooling ...) are calculated like any ADDER / PER_LINE step but are NOT
  // part of the landed cost: they are added to the selling price after the margin (price = landed / (1 - margin) + these), i.e. they
  // are passed through at cost. Off unless a step carries the flag.
  let afterMarginTotal = new Decimal(0);
  const steps = [];

  for (const el of config.buildUp) {
    if (el.when && !evaluateWhen(el.when, scope)) {
      // A skipped element still contributes a (zero) step value so a later FACTOR can safely
      // list it in `basis` alongside the mutually-exclusive branch that DID fire — e.g. China's
      // COO-conditioned freight&duty factors, where exactly one of them ever actually applies.
      // The skip itself is recorded in the trace too — a BINDING caller needs to see why a
      // branch didn't apply, not just what happened in the branch that did.
      ctx.stepValues[el.id] = new Decimal(0);
      steps.push(trace.step(el.id, el.type, { delta: new Decimal(0), runningTotal: running, note: { skipped: true, when: el.when } }));
      continue;
    }

    // A FACTOR may carry a RULES TABLE (decision table): the FIRST row whose conditions hold decides the rate. No row
    // holds = the step does not apply (recorded as skipped, contributing 0), exactly like a failed `when`.
    let hitRule = null;
    let stepEl = el;
    if (el.type === 'FACTOR' && Array.isArray(el.rules)) {
      hitRule = el.rules.find((r) => !r.when || evaluateWhen(r.when, scope)) || null;
      if (!hitRule) {
        ctx.stepValues[el.id] = new Decimal(0);
        steps.push(trace.step(el.id, el.type, { delta: new Decimal(0), runningTotal: running, note: { skipped: true, noRuleMatched: true } }));
        continue;
      }
      stepEl = { ...el, rate: hitRule.rate, rateRef: hitRule.rateRef };
    }

    // A FACTOR with `ruleField` takes its percentage from the matched rule-table row (stored as a percent, e.g. 4.8). A blank
    // cell in that row means the step does not apply for this scenario (recorded as skipped, contributing 0).
    if (el.type === 'FACTOR' && el.ruleField) {
      if (!matchedRule) throw new Error(`FACTOR "${el.id}" reads rule column "${el.ruleField}" but region ${config.region} has no ruleTable.`);
      const raw = (matchedRule.row.result || {})[el.ruleField];
      if (raw === undefined || raw === null || String(raw).trim() === '') {
        ctx.stepValues[el.id] = new Decimal(0);
        steps.push(trace.step(el.id, el.type, { delta: new Decimal(0), runningTotal: running, note: { skipped: true, noRuleValue: el.ruleField, rule: ruleTrace } }));
        continue;
      }
      const pct = toDecimal(raw, 'CONFIG_VALUE_INVALID', `rule ${ruleTrace.no || ruleTrace.id} ${el.ruleField}`);
      stepEl = { ...el, rate: pct.div(100).toString(), rateRef: undefined };
    }

    let result;
    switch (el.type) {
      case 'BASE': result = applyBase(el, ctx); if (baseFx && result.note !== null) result.note = { ...(result.note || {}), fx: baseFx }; if (movNote && result.note !== null) result.note = { ...(result.note || {}), mov: movNote }; break;
      case 'FACTOR': result = applyFactor(stepEl, ctx); if (hitRule && result.note) result.note.rule = { id: hitRule.id || null, when: hitRule.when || null }; else if (el.ruleField && result.note) result.note.rule = ruleTrace; break;
      case 'ADDER': result = applyAdder(el, ctx); break;
      case 'PER_LINE': result = applyPerLine(el, ctx); break;
      default: throw new Error(`Unknown build-up element type "${el.type}" on "${el.id}".`);
    }

    if (result.missing) {
      steps.push(trace.step(el.id, el.type, { missing: result.missing }));
      return {
        partNumber: item.partNumber,
        status: 'MISSING',
        missing: { ...result.missing, elementId: el.id },
        trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: chosen, selectedBy, steps, stockClass: item.stockClass, rule: ruleTrace }),
      };
    }

    ctx.stepValues[el.id] = result.delta;
    if (el.afterMargin) {
      afterMarginTotal = afterMarginTotal.plus(result.delta);
      steps.push(trace.step(el.id, el.type, { delta: result.delta, runningTotal: running, note: { ...(result.note || {}), afterMargin: true } }));
      continue;
    }
    running = running.plus(result.delta);
    steps.push(trace.step(el.id, el.type, { delta: result.delta, runningTotal: running, note: result.note }));
  }

  // Currency conversion (region-config.fx.targetCurrency): the build-up runs in the cost's own currency; when that differs from
  // the region's currency the running total is multiplied by the exchange rate (facts.fx["FROM/TO"], rate + date + source from
  // the caller) BEFORE the order rules, so a MOLV is compared in the region's currency. No rate = typed MISSING, never a guess.
  let outCurrency = chosen.currency;
  if (baseFx) outCurrency = fxTarget; // the base cost was converted up front: the whole build-up is already in the price currency
  if (!fxAtBase && fxTarget && chosen.currency && chosen.currency !== fxTarget) {
    const pair = `${chosen.currency}/${fxTarget}`;
    const { rate, entry } = fxRateOf(facts, pair);
    if (!rate) {
      const missing = { element: 'FX_CONVERSION', reason: 'FX_RATE_MISSING', pair, ...(entry && entry.error ? { detail: entry.error } : {}) };
      steps.push(trace.step('FX_CONVERSION', 'FX', { missing }));
      return { partNumber: item.partNumber, status: 'MISSING', missing: { ...missing, elementId: 'FX_CONVERSION' },
        trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: chosen, selectedBy, steps, stockClass: item.stockClass, rule: ruleTrace }) };
    }
    const converted = running.times(rate);
    steps.push(trace.step('FX_CONVERSION', 'FX', { delta: converted.minus(running), runningTotal: converted,
      note: { from: chosen.currency, to: fxTarget, rate: rate.toString(), asOf: (entry && entry.asOf) || null, source: (entry && entry.source) || null } }));
    running = converted;
    outCurrency = fxTarget;
  }

  const constraintPasses = [];
  const constraintSkipped = [];
  let quantity = item.quantity;
  let sellFloor = null; // { perPiece, pass }: the highest selling-price minimum per piece a PRICE-mode SELL_PRICE floor asked for
  let floorBound = false; // a price-mode MOLV floor raised the price: the rounding below must not undercut the minimum
  // Per-piece SELLING price (margin or typed price), for order rules that are checked on the sell price. null = no selling price known.
  let sellPerPiece = null;
  try {
    const unit = new Decimal(item.priceUnit === undefined || item.priceUnit === null ? 1 : item.priceUnit);
    if (hasManualPrice) sellPerPiece = new Decimal(item.manualPrice).div(unit);
    else if (hasMargin) sellPerPiece = running.div(new Decimal(1).minus(new Decimal(item.margin.marginPct).div(100))).plus(afterMarginTotal);
  } catch (e) { sellPerPiece = null; }
  for (const c of config.constraints || []) {
    if (c.when && !evaluateWhen(c.when, scope)) continue; // e.g. a MOLV rule that only applies to MTS lines
    // A constraint may carry a RULES TABLE of minimum values (MOLV by supplier / category ...): the first row whose conditions
    // hold gives the minimum and its currency; a currency other than the price currency is converted at facts.fx (no rate = the
    // rule is reported as not checked, never guessed). No row holding = the constraint's own min / minRef (supplier terms) applies.
    let cEff = c;
    let ruleInfo = null;
    if (Array.isArray(c.rules)) {
      const hit = c.rules.find((r) => !r.when || evaluateWhen(r.when, scope));
      if (hit) {
        let min = new Decimal(String(hit.min));
        let rate = null;
        if (hit.currency && hit.currency !== outCurrency) {
          const pair = `${hit.currency}/${outCurrency}`;
          const entry = facts.fx && facts.fx[pair];
          const raw = entry && typeof entry === 'object' ? entry.rate : entry;
          try { if (raw !== undefined && raw !== null && raw !== '') { rate = new Decimal(String(raw)); if (!(rate.isFinite() && rate.gt(0))) rate = null; } } catch (e) { rate = null; }
          if (!rate) { constraintSkipped.push({ id: c.id, reason: 'FX_RATE_MISSING', pair, rule: hit.id || null }); continue; }
          min = min.times(rate);
        }
        cEff = { ...c, min: min.toString(), minRef: undefined };
        ruleInfo = { rule: hit.id || null, ...(hit.currency ? { ruleMin: String(hit.min), ruleCurrency: hit.currency } : {}), ...(rate ? { rate: rate.toString() } : {}) };
      }
    }
    const res = applyConstraint(cEff, running, { facts: itemFacts, quantity, sellPerPiece });
    if (res.skipped) { constraintSkipped.push({ id: c.id, reason: res.skipped }); continue; }
    if (res.sellFloor) {
      // a minimum line value on the SELLING price (PRICE mode): applied below, once the selling price exists
      const pass = { id: c.id, ...res.note, ...(ruleInfo || {}) };
      constraintPasses.push(pass);
      if (!sellFloor || res.sellFloor.gt(sellFloor.perPiece)) sellFloor = { perPiece: res.sellFloor, pass };
      continue;
    }
    if (res.applied) {
      constraintPasses.push({ id: c.id, from: running.toString(), to: res.total.toString(), ...res.note, ...(ruleInfo || {}), ...(c.repriceAtNewQuantity && res.quantity ? { reprice: true } : {}) });
      running = res.total;
      if (res.note && res.note.kind === 'FLOOR' && res.note.mode === 'PRICE') floorBound = true;
      // A FLOOR constraint in QUANTITY mode adjusts the order quantity instead of the unit
      // price (config-driven — see elements.js). Later constraints in this same pass (e.g. a
      // MOQ check) see the adjusted quantity, same as they'd see an adjusted price.
      if (res.quantity) quantity = res.quantity.toNumber();
    }
  }

  // Price/cost unit (C4C's c4cMultiplyAmnt, 100 = "per 100 pieces"): everything above is
  // computed per piece at full decimal precision; the unit is applied only HERE, just before the
  // declared rounding, so cents-level parts keep their precision (0.0364 per piece -> 3.64 per
  // 100 instead of rounding to 0.04 per piece first). Unset = 1 = unchanged behaviour.
  const priceUnit = new Decimal(item.priceUnit === undefined || item.priceUnit === null ? 1 : item.priceUnit);
  // A floor-raised price is rounded UP: min / quantity rounded to nearest can land below the minimum (100 / 3 = 33.33 -> 99.99),
  // and a minimum order line value that the price then undercuts by a cent is not a minimum.
  const roundingForPrice = floorBound && config.rounding && config.rounding.decimalPlaces !== undefined ? { ...config.rounding, mode: 'CEIL' } : config.rounding;
  running = roundTotal(running.times(priceUnit), roundingForPrice);

  // Selling price on top of the landed cost (same per-price-unit basis as `unitPrice`):
  //   MARGIN: price = landed / (1 - margin%) + charges added after margin   (margin is a share of the SELLING price)
  //   MANUAL: price as typed; the margin it implies = (price - charges - landed) / (price - charges)
  // `effectiveMarginPct` (only when there are after-margin charges) is the margin on the FINAL price, charges counted as cost.
  const afterUnit = afterMarginTotal.times(priceUnit);
  let selling = null;
  if (hasManualPrice) {
    const p = new Decimal(item.manualPrice);
    const base = p.minus(afterUnit);
    if (base.lte(0)) {
      return { partNumber: item.partNumber, status: 'MISSING', missing: { reason: 'MANUAL_PRICE_BELOW_CHARGES', detail: `price ${p.toString()} does not cover the charges added after margin (${afterUnit.toString()})` },
        trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: chosen, selectedBy, steps, constraintPasses, constraintSkipped, stockClass: item.stockClass, rule: ruleTrace }) };
    }
    selling = { sellingPrice: p, marginPct: base.minus(running).div(base).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP), priceBy: 'MANUAL' };
  } else if (hasMargin) {
    const m = new Decimal(item.margin.marginPct);
    selling = { sellingPrice: roundTotal(running.div(new Decimal(1).minus(m.div(100))).plus(afterUnit), config.rounding), marginPct: m, priceBy: marginRule ? 'DEFAULT_RULE' : 'MARGIN', ...(marginRule ? { marginRule: marginRule.id || null } : {}) };
  }
  // A minimum line value on the selling price (PRICE mode): the margin price is raised to minimum / quantity, rounded UP so the
  // minimum is never undercut. A typed price is the user's explicit choice and is kept (the rule is reported as not enforced).
  let floorRaised = false;
  if (sellFloor && selling) {
    if (hasManualPrice) {
      constraintSkipped.push({ id: sellFloor.pass.id, reason: 'TYPED_PRICE_KEPT' });
      constraintPasses.splice(constraintPasses.indexOf(sellFloor.pass), 1);
    } else {
      const floorUnit = sellFloor.perPiece.times(priceUnit);
      if (selling.sellingPrice.lt(floorUnit)) {
        const raised = config.rounding && config.rounding.decimalPlaces !== undefined ? roundTotal(floorUnit, { ...config.rounding, mode: 'CEIL' }) : floorUnit;
        sellFloor.pass.raisedFrom = selling.sellingPrice.toString();
        sellFloor.pass.raisedTo = raised.toString();
        const base = raised.minus(afterUnit);
        selling.sellingPrice = raised;
        selling.marginPct = base.minus(running).div(base).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
        floorRaised = true;
      }
    }
  }
  if (selling && !afterUnit.isZero()) {
    selling.effectiveMarginPct = selling.sellingPrice.minus(running).minus(afterUnit).div(selling.sellingPrice).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  }

  // Quoted LEAD TIME (region-config.leadTime, off unless declared): the supplier lead time of the line plus the configured additions
  // (a literal, a supplier/part fact such as a per-supplier buffer, or another item field such as a tooling lead time).
  let leadTime = null;
  if (config.leadTime) {
    const lt = config.leadTime;
    const field = lt.baseField || 'leadTimeWeeks';
    const rawBase = item[field];
    if (rawBase === undefined || rawBase === null || String(rawBase).trim() === '') {
      leadTime = { weeks: null, reason: 'SUPPLIER_LEAD_TIME_MISSING' };
    } else {
      let total = null;
      try { total = toDecimal(String(rawBase).trim().replace(',', '.'), 'FACT_INVALID', `item.${field}`); } catch (e) { total = null; }
      if (total === null || total.isNegative()) {
        leadTime = { weeks: null, reason: 'SUPPLIER_LEAD_TIME_INVALID', detail: String(rawBase) };
      } else {
        const parts = [{ label: lt.baseLabel || 'Supplier lead time', weeks: total.toString() }];
        for (const add of lt.addWeeks || []) {
          if (add.when && !evaluateWhen(add.when, scope)) continue;
          let w = null;
          let note;
          if (add.weeks !== undefined) w = new Decimal(String(add.weeks));
          else if (add.itemField) { const r = item[add.itemField]; if (r !== undefined && r !== null && String(r).trim() !== '') { try { w = toDecimal(String(r).trim().replace(',', '.'), 'FACT_INVALID', `item.${add.itemField}`); } catch (e) { w = null; note = 'INVALID'; } } else note = 'NOT_ON_FILE'; }
          else if (add.weeksRef) { const r = readPath(itemFacts.elements, add.weeksRef); if (r !== undefined && r !== null && String(r).trim() !== '') { try { w = toDecimal(r, 'FACT_INVALID', add.weeksRef); } catch (e) { w = null; note = 'INVALID'; } } else note = 'NOT_ON_FILE'; }
          parts.push({ label: add.label || add.itemField || add.weeksRef || 'Addition', weeks: (w || new Decimal(0)).toString(), ...(note ? { note } : {}) });
          if (w) total = total.plus(w);
        }
        if (lt.roundUp) total = total.toDecimalPlaces(0, Decimal.ROUND_UP);
        leadTime = { weeks: total.toString(), parts };
      }
    }
  }

  return {
    partNumber: item.partNumber,
    status: 'PRICED',
    result: { unitPrice: running.toString(), currency: outCurrency, quantity, ...(priceUnit.eq(1) ? {} : { priceUnit: priceUnit.toString() }),
      ...(selling ? { sellingPrice: selling.sellingPrice.toString(), marginPct: selling.marginPct.toString(), priceBy: selling.priceBy, ...(selling.marginRule !== undefined ? { marginRule: selling.marginRule } : {}) } : {}),
      ...(floorRaised ? { priceFloorRaised: true } : {}),
      ...(!afterUnit.isZero() ? { afterMarginCharges: roundTotal(afterUnit, config.rounding).toString(), ...(selling ? { effectiveMarginPct: selling.effectiveMarginPct.toString() } : {}) } : {}),
      ...(leadTime ? { leadTime } : {}) },
    trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: chosen, selectedBy, steps, constraintPasses, constraintSkipped, stockClass: item.stockClass, rule: ruleTrace }),
  };
}

function price(input) {
  const { request, facts } = input || {};
  const config = input && input.config ? hoistExceptions(input.config) : input && input.config; // a region's `exceptions` group is merged in here
  if (!request || !facts || !config) {
    throw new Error('price() requires { request, facts, config }. See docs/PRICING_ENGINE_REQUIREMENTS.md §7.');
  }
  if (!Array.isArray(config.buildUp)) {
    throw new Error(`Config for region "${config.region}" has no buildUp sequence.`);
  }
  return {
    items: request.items.map((item) => {
      try {
        return priceItem(item, request, facts, config);
      } catch (e) {
        // Bad INPUT (a non-numeric fact or cost) is that line's typed MISSING. Config errors
        // (a FACTOR without a basis, an unknown element type) still throw: the engine refuses to run.
        if (e instanceof InvalidValueError) {
          return {
            partNumber: item.partNumber,
            status: 'MISSING',
            missing: { reason: e.reason, detail: e.detail },
            trace: trace.build({ region: config.region, configVersion: config.version, costCandidate: null, steps: [], stockClass: item.stockClass }),
          };
        }
        throw e;
      }
    }),
  };
}

module.exports = { price, roundTotal };
