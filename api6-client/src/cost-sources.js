/**
 * Cost sources — one API6 service per source system, the way API6 publishes them (sheet
 * docs/api/API6_COST_SERVICES_REQUEST.xlsx). A source is a row of configuration:
 *
 *   { kind, endpoint, originOfData?, currency? }
 *
 * and `kind` says which request/answer SHAPE the service speaks:
 *
 *   ITEM_COSTS     getListItemCosts — ERP item cost for a batch of article + warehouse + quantity.
 *                  SAP, JDE E1, Fourth Shift and JDE China are the SAME service; they differ only by
 *                  `originOfData`, which is why that is a column of the row (blank = the line's own).
 *   CCP            costcalculator — the central cost platform: article + supplier + dimensions + material.
 *   PRICE_LIST_DB  supplier price list in Databricks: supplier (p_mu_id) + article + quantity.
 *
 * Pure functions only: no I/O. Each kind has `plan()` (which lines can be asked, grouped into the calls to
 * make) and `read()` (the answer of one call -> one result per line). A line is NEVER sent with an invented
 * value: what a service needs and the line does not have is reported as "not asked", with the reason.
 *
 * Result per line: { asked, found, value?, currency?, basis?, note?, fetched?, sent, answered }.
 */

const str = (v) => (v === undefined || v === null ? '' : String(v));
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };

/** Statuses of the two API6 envelope styles -> an error text, or null when the call succeeded. */
function envelopeError(res) {
  const st = res && res.status;
  const code = st && typeof st === 'object' ? st.statusCode : st;
  // PARTIAL_SUCCESS = some articles of the batch were answered and some were not (e.g. one is not a real article): the answered ones
  // are used, the others are reported per line - one bad article must not take every line of the call down with it.
  if (!code || ['SUCCESS', 'PARTIAL_SUCCESS'].includes(String(code).toUpperCase())) return null;
  const faults = st && typeof st === 'object' && Array.isArray(st.faultMessage)
    ? st.faultMessage.map((f) => (f && f.faultMessage) || f).filter(Boolean).join('; ')
    : str(res && res.message);
  return `API6 answered ${code}${faults ? `: ${faults}` : ''}`;
}

/** The envelope's own words for a PARTIAL_SUCCESS (the faults), or '' - added to the note of a line that got no row. */
function partialText(res) {
  const st = res && res.status;
  const code = st && typeof st === 'object' ? st.statusCode : st;
  if (!code || String(code).toUpperCase() !== 'PARTIAL_SUCCESS') return '';
  const faults = st && typeof st === 'object' && Array.isArray(st.faultMessage)
    ? st.faultMessage.map((f) => (f && f.faultMessage) || f).filter(Boolean).join('; ')
    : str(res && res.message);
  return `API6 answered PARTIAL_SUCCESS${faults ? `: ${faults}` : ' (some articles of the batch were not answered)'}`;
}

const SYMBOLS = { '₹': 'INR', '€': 'EUR', '£': 'GBP' }; // the unambiguous ones; "$" and "¥" are not (several currencies)
/** A 3-letter code as sent; otherwise the row's own `currency`; otherwise one unambiguous symbol; otherwise null (never guessed). */
function currencyOf(answered, source) {
  const t = str(answered).trim();
  if (/^[A-Za-z]{3}$/.test(t)) return t.toUpperCase();
  if (source.currency) return source.currency;
  return SYMBOLS[t] || null;
}

const KINDS = {
  ITEM_COSTS: {
    basis: 'MOVING_AVG',
    plan(lines, source, ctx) {
      const calls = new Map(); // originOfData -> { lines: [{ index, ... }] }
      const notAsked = [];
      lines.forEach((line, index) => {
        const ood = source.originOfData || str(line.ood);
        if (!ood) return notAsked.push({ index, note: 'no Origin of Data on the line and none on the source row' });
        if (!str(line.warehouse)) return notAsked.push({ index, note: 'no warehouse on the line' });
        if (!calls.has(ood)) calls.set(ood, []);
        calls.get(ood).push({ index, line });
      });
      return {
        notAsked,
        calls: [...calls].map(([ood, entries]) => ({
          lines: entries.map((e) => e.index),
          body: {
            itemWarehouseList: { itemWarehouse: entries.map(({ line }) => ({
              tssArticleNumber: str(line.partNumber), warehouseCode: str(line.warehouse), quantity: str(line.quantity),
            })) },
            originOfData: ood,
            requestorId: ctx.requestorId,
          },
        })),
      };
    },
    read(res, call, lines, source) {
      const list = res && res.itemCostList && res.itemCostList.itemCost;
      const rows = Array.isArray(list) ? list : (list ? [list] : []);
      const used = new Set();
      return call.lines.map((index, k) => {
        const line = lines[index];
        // What the trace shows as 'sent': the line AND the request's own fields (origin, who it was asked as), so nothing sent is hidden.
        const sent = { ...call.body.itemWarehouseList.itemWarehouse[k], originOfData: call.body.originOfData, requestorId: call.body.requestorId };
        // Match by article (and quantity when the same article is asked at several quantities); never by position alone.
        const pick = rows.findIndex((r, i) => !used.has(i) && str(r.tssArticleNumber) === str(line.partNumber) && num(r.quantity) === num(line.quantity));
        const at = pick >= 0 ? pick : rows.findIndex((r, i) => !used.has(i) && str(r.tssArticleNumber) === str(line.partNumber));
        if (at < 0) return { index, asked: true, found: false, note: 'no row for this article in the answer', sent, answered: null };
        used.add(at);
        const row = rows[at];
        const c = row.cost || {};
        const value = Number(c.cost);
        const currency = currencyOf(c.currency && c.currency.code, source);
        if (!Number.isFinite(value) || value <= 0) return { index, asked: true, found: false, note: 'no cost on file (cost is 0 or missing)', sent, answered: row };
        if (!currency) return { index, asked: true, found: false, note: 'the answer has no currency code', sent, answered: row };
        return {
          index, asked: true, found: true, value: String(c.cost), currency, basis: 'MOVING_AVG',
          fetched: { freight: c.freight, duty: c.duty, obsolescence: c.obselence }, // returned by the service; the rates used are the region's own (not read from here)
          sent, answered: row,
        };
      });
    },
  },

  CCP: {
    basis: 'SUPPLIER_CATALOG',
    plan(lines, source, ctx) {
      const asked = [];
      const notAsked = [];
      lines.forEach((line, index) => {
        if (!str(line.supplier)) return notAsked.push({ index, note: 'no supplier on the line' });
        const s = line.spec || {};
        asked.push({
          index,
          item: {
            lineItemNumber: String(index + 1),
            tssArticleNumber: str(line.partNumber),
            supplierId: str(line.supplier),
            productType: str(line.productType),
            quantity: num(line.quantity),
            annualQuantity: num(s.expectedAnnualQty),
            innerDiameter: num(s.insideDia),
            outerDiameter: num(s.outsideDia),
            width: num(s.width),
            thickness: num(s.thickness),
            length: num(s.length),
            materialCode: str(s.matCode),
            uom: str(s.dimensionUom) || 'mm',
          },
        });
      });
      if (!asked.length) return { notAsked, calls: [] };
      return {
        notAsked,
        calls: [{
          lines: asked.map((a) => a.index),
          body: {
            customerId: str(ctx.customerId),
            userIdentifier: str(ctx.userId),
            userName: str(ctx.userId),
            ...(ctx.quoteId ? { quoteId: Number(ctx.quoteId) || str(ctx.quoteId) } : {}),
            ...(ctx.opportunityId ? { opportunityId: Number(ctx.opportunityId) || str(ctx.opportunityId) } : {}),
            lineItems: asked.map((a) => a.item),
          },
        }],
      };
    },
    read(res, call, lines, source) {
      const rows = (res && res.data && res.data.lineItemCosts) || [];
      return call.lines.map((index, k) => {
        const sent = call.body.lineItems[k];
        const row = rows.find((r) => str(r.lineItemNumber) === sent.lineItemNumber);
        if (!row) return { index, asked: true, found: false, note: 'no row for this line in the answer', sent, answered: null };
        const ok = !row.status || String(row.status).toUpperCase() === 'SUCCESS';
        const value = Number(row.perUnitCost);
        if (!ok || !Number.isFinite(value) || value <= 0) return { index, asked: true, found: false, note: str(row.message) || 'no cost calculated', sent, answered: row };
        const currency = currencyOf(row.currency, source);
        if (!currency) return { index, asked: true, found: false, note: `the answer's currency "${str(row.currency)}" is not a code — set Currency on the source row`, sent, answered: row };
        return { index, asked: true, found: true, value: String(row.perUnitCost), currency, basis: 'SUPPLIER_CATALOG', sent, answered: row };
      });
    },
    envelope: (res) => {
      const s = res && res.status;
      return s && String(s).toUpperCase() !== 'SUCCESS' ? `API6 answered ${s}${res.message ? `: ${res.message}` : ''}` : null;
    },
  },

  PRICE_LIST_DB: {
    basis: 'SUPPLIER_CATALOG',
    perLine: true, // the service answers one article per call
    plan(lines) {
      const calls = [];
      const notAsked = [];
      lines.forEach((line, index) => {
        if (!str(line.supplier)) return notAsked.push({ index, note: 'no supplier on the line' });
        calls.push({ lines: [index], body: { p_mu_id: str(line.supplier), p_item: str(line.partNumber), p_qty: num(line.quantity) } });
      });
      return { notAsked, calls };
    },
    read(res, call, lines, source) {
      const index = call.lines[0];
      const row = Array.isArray(res) ? res[0] : res;
      if (!row) return [{ index, asked: true, found: false, note: 'no price list entry', sent: call.body, answered: null }];
      const value = Number(row.unit_price);
      if (!Number.isFinite(value) || value <= 0) return [{ index, asked: true, found: false, note: 'no price on the list', sent: call.body, answered: row }];
      const currency = currencyOf(row.currency, source);
      if (!currency) return [{ index, asked: true, found: false, note: 'the answer has no currency code', sent: call.body, answered: row }];
      return [{
        index, asked: true, found: true, value: String(row.unit_price), currency, basis: 'SUPPLIER_CATALOG',
        fetched: { proposedQty: row.proposed_qty, molv: row.molv }, // the service's own minimum-order view; our MOLV rules are separate
        sent: call.body, answered: row,
      }];
    },
  },
};

const KIND_NAMES = Object.keys(KINDS);

module.exports = { KINDS, KIND_NAMES, envelopeError, partialText };
