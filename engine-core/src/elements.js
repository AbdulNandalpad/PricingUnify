/** The 5 element primitives. See requirements §5.1.
 *  BASE | FACTOR (basis REQUIRED) | ADDER | PER_LINE | CONSTRAINT
 *  MROQ is routing input, NOT a constraint. COMPOSITE factors tagged allocatable:false. */
const Decimal = require('decimal.js');

const ELEMENT_TYPES = Object.freeze(['BASE', 'FACTOR', 'ADDER', 'PER_LINE', 'CONSTRAINT']);

/**
 * A value in the input (a fact, a cost) that is not a usable number. Distinct from a CONFIG error
 * (missing basis, unknown element type — those still throw: the engine refuses to run). Bad
 * INPUT is a typed MISSING outcome for that one line, never an exception that fails the batch.
 */
class InvalidValueError extends Error {
  constructor(reason, detail) {
    super(`${reason}: ${detail}`);
    this.name = 'InvalidValueError';
    this.reason = reason;
    this.detail = detail;
  }
}

/** Decimal parse that refuses NaN/Infinity and reports what it choked on. */
function toDecimal(value, reason, detail) {
  let d;
  try { d = new Decimal(value); } catch (e) { throw new InvalidValueError(reason, `${detail} = ${JSON.stringify(value)}`); }
  if (!d.isFinite()) throw new InvalidValueError(reason, `${detail} = ${JSON.stringify(value)}`);
  return d;
}

function readPath(obj, path) {
  return path.split('.').reduce((o, k) => (o == null ? undefined : o[k]), obj);
}

/** A literal `amount`/`rate`/`min`/`step` in config wins; a `*Ref` pulls the value from facts.elements. */
function resolveParam(el, literalKey, refKey, facts) {
  if (el[literalKey] !== undefined) return { value: toDecimal(el[literalKey], 'CONFIG_VALUE_INVALID', `${el.id}.${literalKey}`), source: 'CONFIG' };
  if (el[refKey]) {
    const raw = readPath(facts && facts.elements, el[refKey]);
    if (raw === undefined || raw === null) return { value: null, source: el[refKey] };
    return { value: toDecimal(raw, 'FACT_INVALID', `${el[refKey]} (needed by ${el.id})`), source: el[refKey] };
  }
  return { value: null, source: null };
}

function sumBasis(basisIds, stepValues, elementId) {
  if (!Array.isArray(basisIds) || basisIds.length === 0) {
    throw new Error(`FACTOR "${elementId}" has no declared basis — engine refuses to run. See requirements §5.1.`);
  }
  return basisIds.reduce((sum, id) => {
    if (!Object.prototype.hasOwnProperty.call(stepValues, id)) {
      throw new Error(`FACTOR "${elementId}" basis references unknown step "${id}".`);
    }
    return sum.plus(stepValues[id]);
  }, new Decimal(0));
}

function applyBase(el, ctx) {
  const value = ctx.baseCost;
  return { delta: value, note: { basis: null, rate: null } };
}

function applyFactor(el, ctx) {
  const basisAmount = sumBasis(el.basis, ctx.stepValues, el.id);
  const { value: rate, source } = resolveParam(el, 'rate', 'rateRef', ctx.facts);
  if (rate === null) {
    return { delta: null, missing: { element: el.id, reason: 'RATE_MISSING', from: source } };
  }
  const delta = basisAmount.times(rate);
  // rateSource: 'CONFIG' for a literal rate in the region sheet, else the facts field the
  // rateRef read — so the trace can say where the percentage itself came from, not just its value.
  return { delta, note: { basis: el.basis, basisAmount: basisAmount.toString(), rate: rate.toString(), rateSource: source || 'CONFIG' } };
}

/** A charge that names its own `currency` (the 21 EUR pick) is converted to the line's price currency when the region converts at the
 *  base (ctx.chargeTarget). Returns { value } or { missing }. */
function convertCharge(el, value, ctx) {
  if (!el.currency || !ctx.chargeTarget || el.currency === ctx.chargeTarget) return { value };
  const pair = `${el.currency}/${ctx.chargeTarget}`;
  const { rate, entry } = ctx.fxRateOf(pair);
  if (!rate) return { missing: { element: el.id, reason: 'FX_RATE_MISSING', pair, ...(entry && entry.error ? { detail: entry.error } : {}) } };
  return { value: value.times(rate), fx: { from: el.currency, to: ctx.chargeTarget, rate: rate.toString(), asOf: (entry && entry.asOf) || null, source: (entry && entry.source) || null } };
}

function applyAdder(el, ctx) {
  const { value, source } = resolveParam(el, 'amount', 'amountRef', ctx.facts);
  if (value === null) {
    return { delta: null, missing: { element: el.id, reason: 'AMOUNT_MISSING', from: source } };
  }
  const c = convertCharge(el, value, ctx);
  if (c.missing) return { delta: null, missing: c.missing };
  return { delta: c.value, note: { source, ...(c.fx ? { fx: c.fx, original: value.toString() } : {}) } };
}

function applyPerLine(el, ctx) {
  const { value, source } = resolveParam(el, 'amount', 'amountRef', ctx.facts);
  if (value === null) {
    return { delta: null, missing: { element: el.id, reason: 'AMOUNT_MISSING', from: source } };
  }
  const quantity = new Decimal(ctx.quantity);
  if (quantity.isZero()) {
    return { delta: null, missing: { element: el.id, reason: 'QUANTITY_ZERO' } };
  }
  // `timesItemField` (config): the per-order amount is charged once per unit of an item field — e.g. the pick charge x the NUMBER OF
  // PICKS of the line (21 EUR x 2 picks = 42 EUR for the order). A blank field takes `timesDefault` when config declares one, else
  // the line cannot be priced (typed MISSING) — never a silent 0 or 1. 0 is a real answer: no pick, no charge.
  const conv = convertCharge(el, value, ctx);
  if (conv.missing) return { delta: null, missing: conv.missing };
  let amount = conv.value;
  let times;
  if (el.timesItemField) {
    const raw = ctx.item ? ctx.item[el.timesItemField] : undefined;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      if (el.timesDefault === undefined) return { delta: null, missing: { element: el.id, reason: 'MULTIPLIER_MISSING', from: `item.${el.timesItemField}` } };
      times = toDecimal(el.timesDefault, 'CONFIG_VALUE_INVALID', `${el.id}.timesDefault`);
    } else {
      times = toDecimal(raw, 'FACT_INVALID', `item.${el.timesItemField} (needed by ${el.id})`);
    }
    if (times.isNegative()) throw new InvalidValueError('FACT_INVALID', `item.${el.timesItemField} = ${JSON.stringify(raw)} (needed by ${el.id}) must not be negative`);
    amount = amount.times(times);
  }
  const delta = amount.div(quantity);
  return { delta, note: { source, perQuantity: ctx.quantity, ...(conv.fx ? { fx: conv.fx, original: value.toString() } : {}), ...(times !== undefined ? { times: times.toString(), timesItemField: el.timesItemField } : {}) } };
}

/** CONSTRAINT does not add to the build-up; it adjusts the running total in place (floor/step). */
function applyConstraint(el, running, ctx) {
  if (el.kind === 'FLOOR') {
    const { value: min } = resolveParam(el, 'min', 'minRef', ctx.facts);
    if (min === null) return { total: running, applied: false };
    // `on: 'SELL_PRICE'` checks the minimum against the SELLING price x quantity instead of the landed cost (China MTS: raises the
    // quantity; aerospace: raises the selling price). It needs a selling price (margin or typed price); without one it is reported, not applied.
    const onSell = el.on === 'SELL_PRICE';
    if (onSell && !ctx.sellPerPiece) return { total: running, applied: false, skipped: 'NO_SELLING_PRICE' };
    const unit = onSell ? ctx.sellPerPiece : running;
    const lineTotal = unit.times(ctx.quantity);
    if (lineTotal.gte(min)) return { total: running, applied: false };
    // `mode` is config-driven, not universal — real MOLV behavior genuinely differs across
    // TSS regions/sheets: some correct the unit price at the existing quantity, others correct
    // the order quantity at the existing unit price. Default (unset) keeps the original
    // price-adjust behavior for backward compatibility.
    if (el.mode === 'QUANTITY') {
      const newQuantity = min.div(unit).ceil();
      return {
        total: running,
        applied: true,
        quantity: newQuantity,
        note: { kind: 'FLOOR', mode: 'QUANTITY', on: onSell ? 'SELL_PRICE' : 'COST', min: min.toString(), from: lineTotal.toString(), quantityFrom: String(ctx.quantity), quantityTo: newQuantity.toString() },
      };
    }
    // PRICE mode checked on the SELLING price: the landed cost stays as it is; the selling price per piece is raised to min / quantity
    // after the margin and the charges added after it (aerospace: a minimum LINE value on the quoted price). The kernel applies it.
    if (onSell) {
      return { total: running, applied: true, sellFloor: min.div(ctx.quantity), note: { kind: 'FLOOR', mode: 'PRICE', on: 'SELL_PRICE', min: min.toString(), lineValue: lineTotal.toString() } };
    }
    const adjusted = min.div(ctx.quantity);
    return { total: adjusted, applied: true, note: { kind: 'FLOOR', mode: 'PRICE', min: min.toString(), from: lineTotal.toString() } };
  }
  if (el.kind === 'STEP') {
    const { value: step } = resolveParam(el, 'step', 'stepRef', ctx.facts);
    if (step === null || step.isZero()) return { total: running, applied: false };
    const steps = running.div(step).ceil();
    const adjusted = steps.times(step);
    if (adjusted.eq(running)) return { total: running, applied: false };
    return { total: adjusted, applied: true, note: { kind: 'STEP', step: step.toString() } };
  }
  if (el.kind === 'MIN_QTY') {
    const { value: minQty } = resolveParam(el, 'min', 'minRef', ctx.facts);
    if (minQty === null) return { total: running, applied: false };
    const quantity = new Decimal(ctx.quantity);
    if (quantity.gte(minQty)) return { total: running, applied: false };
    // Informational only — MOQ never silently changes price (mirrors MROQ being routing
    // input, not a price adjustment, per requirements §5.1). It still surfaces in the
    // trace so a BINDING caller can decide what to do about it.
    return {
      total: running,
      applied: true,
      note: { kind: 'MIN_QTY', min: minQty.toString(), quantity: quantity.toString(), warning: 'Requested quantity is below the minimum order quantity.' },
    };
  }
  throw new Error(`CONSTRAINT "${el.id}" has unknown kind "${el.kind}".`);
}

module.exports = {
  resolveParam, InvalidValueError, toDecimal, ELEMENT_TYPES, applyBase, applyFactor, applyAdder, applyPerLine, applyConstraint, readPath };
