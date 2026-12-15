'use strict';

/**
 * Plain-text explanations of ONE priced line, written onto the C4C item at write-back because this
 * app keeps nothing: C4C is the record of how a number came about. Pure — read straight off the
 * engine trace and result, nothing is recalculated here.
 *
 * Four texts, mirroring what C4C's own BI step stores (Cdesc / Pdesc / Mdesc / sDesc):
 *   cost    how the landed cost was built: base cost, every applied step, the unit, the config version
 *   price   how the selling price came about (margin on landed cost / typed price / predefined rule)
 *   margin  the margin and what it is a share of
 *   source  where the base cost came from
 * A text is '' when there is nothing true to say (e.g. no selling price) — never a placeholder.
 */

const num = (v) => (v === undefined || v === null || v === '' ? null : Number(v));

/** Up to 4 decimals, trailing zeros trimmed: 0.0219 stays 0.0219, 130.7800 becomes 130.78. */
function fmt(v) {
  const n = num(v);
  if (n === null || !Number.isFinite(n)) return String(v === undefined || v === null ? '' : v);
  return String(parseFloat(n.toFixed(4)));
}

/** A rate as a percent without float noise: 0.048 -> 4.8. */
function pct(rate) {
  const n = num(rate);
  if (n === null || !Number.isFinite(n)) return String(rate);
  return String(parseFloat((n * 100).toFixed(4)));
}

function cut(text, max) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  if (!max || t.length <= max) return t;
  return t.slice(0, Math.max(0, max - 1)).trimEnd() + '…';
}

function costText({ trace, result, quantity, priceUnit, additionalCost }) {
  const cc = trace.costCandidate;
  const cur = (result && result.currency) || (cc && cc.currency) || '';
  const qty = num(quantity);
  if (trace.calculatedCost) {
    // The price service (getPriceList) did the whole calculation: say so, with its own explanation (nothing recalculated here).
    const c = trace.calculatedCost;
    const unitTxt = Number(priceUnit) > 1 ? ` per ${fmt(priceUnit)} pcs` : '';
    return `${c.optionSent !== '0' ? `[AddCost ${c.optionSent}] ` : ''}Calculated by the price service (getPriceList, ${c.picksSent} pick${c.picksSent === 1 ? '' : 's'}): ${c.explain || 'no explanation returned'} = ${fmt(result && (result.unitPrice !== undefined ? result.unitPrice : result.landedCost))} ${cur}${unitTxt}; qty ${fmt(quantity)}`;
  }
  const parts = [];
  const baseFx = ((trace.steps || []).find((s) => s.type === 'BASE') || {}).note;
  const fxNote = baseFx && baseFx.fx;
  if (cc) {
    parts.push(fxNote
      ? `${fmt(cc.value)} ${fxNote.from} (Unit Cost) × ${fxNote.rate} (${fxNote.from}/${fxNote.to}${fxNote.asOf ? ` ${fxNote.asOf}` : ''}) = ${fmt(Number(fxNote.original) * Number(fxNote.rate))} ${fxNote.to}`
      : `${fmt(cc.value)} ${cur} (Unit Cost)`);
  }
  if (baseFx && baseFx.mov && baseFx.mov.applied) {
    parts.push(`→ raised to the supplier minimum order value ${fmt(baseFx.mov.min)} ÷ ${fmt(baseFx.mov.quantity)} pcs = ${fmt(baseFx.mov.to)}`);
  }
  for (const s of trace.steps || []) {
    if (s.type === 'BASE') continue;
    if (s.note && s.note.skipped) continue;
    if (s.note && s.note.afterMargin) continue; // not part of the landed cost: described with the price
    const n = s.note || {};
    if (s.type === 'FACTOR') {
      if (Number(n.rate) === 0) continue; // a 0 % step adds nothing to say
      parts.push(`+ ${pct(n.rate)}% (${s.id})`);
    } else if (s.type === 'PER_LINE') {
      // per piece x quantity = the per-order amount that was spread
      const order = qty !== null ? Number(s.delta) * qty : null;
      parts.push(order !== null && Number.isFinite(order)
        ? `+ ${fmt(order)} ${cur} per order${n.fx ? ` (${n.original} ${n.fx.from} × ${n.fx.rate})` : ''}${n.times !== undefined ? ` (× ${n.times} ${n.timesItemField})` : ''} ÷ ${fmt(qty)} pcs (${s.id})`
        : `+ ${s.id} spread per piece`);
    } else {
      parts.push(`+ ${fmt(s.delta)} ${cur} (${s.id})`);
    }
  }
  const skipped = (trace.steps || []).filter((s) => s.note && s.note.skipped).map((s) => s.id);
  const unit = Number(priceUnit) > 1 ? ` per ${fmt(priceUnit)} pcs` : '';
  let text = `${parts.join(' ')} = ${fmt(result && (result.unitPrice !== undefined ? result.unitPrice : result.landedCost))} ${cur}${unit}; qty ${fmt(quantity)}`;
  if (skipped.length) text += `; not applied: ${skipped.join(', ')}`;
  const flag = additionalCost === undefined || additionalCost === null ? '' : String(additionalCost);
  return (flag !== '' && flag !== '0' ? `[AddCost ${flag}] ` : '') + text;
}

function sourceText(trace) {
  const cc = trace.costCandidate;
  if (!cc) return '';
  const sys = cc.source && cc.source.system ? cc.source.system : 'unknown source';
  const how = cc.selectedBy ? ` (${String(cc.selectedBy).replace('ACCESS_SEQUENCE:', 'cost source order → ')})` : '';
  const said = cc.fetchedFrom ? `; ${cc.fetchedFrom}` : '';
  return `Cost from ${sys}${how}${said}`;
}

function priceText({ result }) {
  if (!result || result.sellingPrice === undefined) return '';
  const cur = result.currency || '';
  const per = Number(result.priceUnit) > 1 ? ` per ${fmt(result.priceUnit)} pcs` : '';
  if (result.priceBy === 'MANUAL') {
    return `Price entered by the user: ${fmt(result.sellingPrice)} ${cur}${per}; margin derived from the landed cost ${fmt(result.unitPrice)}`;
  }
  const how = result.priceBy === 'DEFAULT_RULE' ? `predefined margin${result.marginRule ? ' ' + result.marginRule : ''}` : 'margin entered by the user';
  if (result.afterMarginCharges !== undefined) {
    return `Price = landed cost ${fmt(result.unitPrice)} ÷ (1 − ${fmt(result.marginPct)}%) + ${fmt(result.afterMarginCharges)} charges added after the margin = ${fmt(result.sellingPrice)} ${cur}${per} (${how})`;
  }
  return `Price = landed cost ${fmt(result.unitPrice)} ÷ (1 − ${fmt(result.marginPct)}%) = ${fmt(result.sellingPrice)} ${cur}${per} (${how})`;
}

function marginText({ result }) {
  if (!result || result.marginPct === undefined) return '';
  const how = result.priceBy === 'MANUAL' ? 'derived from the typed price' : result.priceBy === 'DEFAULT_RULE' ? 'predefined margin rule' : 'entered by the user';
  const eff = result.effectiveMarginPct !== undefined ? `; ${fmt(result.effectiveMarginPct)}% on the final price after the charges added after the margin` : '';
  return `Margin ${fmt(result.marginPct)}% of the selling price (${how})${eff}`;
}

/**
 * @param line   { trace, result, quantity, priceUnit, additionalCost } as sent by the pricing screen
 * @param opts   { kind: 'QUOTE'|'OPPORTUNITY', max: number, stamp: string }
 * @returns      { cost, price, margin, source }
 */
function describeLine(line, opts = {}) {
  const trace = (line && line.trace) || null;
  if (!trace || !line.result) return { cost: '', price: '', margin: '', source: '' };
  const max = opts.max || 0;
  const tail = [trace.configVersion ? `config ${trace.configVersion}` : '', trace.rule && trace.rule.no !== null && trace.rule.no !== undefined ? `rule ${trace.rule.no}` : '', opts.stamp || ''].filter(Boolean).join(', ');
  const suffix = tail ? ` [${tail}]` : '';
  const cost = costText(line);
  const quote = opts.kind !== 'OPPORTUNITY';
  return {
    cost: max ? cut(cost, Math.max(0, max - suffix.length)) + suffix : cost + suffix,
    price: quote ? cut(priceText(line), max) : '',
    margin: quote ? cut(marginText(line), max) : '',
    source: cut(sourceText(trace), max),
  };
}

module.exports = { describeLine };
