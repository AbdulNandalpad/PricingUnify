/**
 * TEMPORARY cost source (owner decision 2026-11-24): the API6 BI price endpoint currently does
 * the whole calculation; until API6 exposes cost-only endpoints we ask it for the cost ALONE
 * (api6.fetchBiCosts forces Additional Cost "0" and zero picks, so it hands the cost back 1:1)
 * and run OUR build-up on top. Pure helpers: no I/O here, so they are unit-testable.
 */

const { factsKeyOf } = require('./line-facts');
const str = (v) => (v === undefined || v === null ? '' : String(v));

/** Our canonical stock class -> the raw group code the BI contract speaks (MTS/MTO). */
function biStockClass(stockClass) {
  if (stockClass === 'MTS') return 'MTS';
  if (stockClass === 'NonMTS') return 'MTO';
  return '';
}

/**
 * Builds the C4C-shaped BI request body for a batch of (flat) pricing items. lineId is the
 * 1-based position in `items`, which is how answers are mapped back to lines.
 */
/**
 * What the BI price service is told for a line when IT does the whole calculation (owner 2026-12-15): the line's Additional Cost option and
 * picks as C4C's own retrivePriceBI sends them. Option 3 and the item types ZSRV / ZTOL go out as flag 0 with no picks (C4C does the same);
 * option 5 (recalculate) is 1; no option given = C4C's default 1; picks default to 1. Pure.
 */
function biCalcFlag(it) {
  const type = String(it.itemType || '').toUpperCase();
  const raw = it.additionalCost === undefined || it.additionalCost === null || it.additionalCost === '' ? '1' : String(it.additionalCost);
  if (type === 'ZSRV' || type === 'ZTOL' || raw === '3') return { flag: '0', picks: 0 };
  const flag = raw === '5' ? '1' : raw;
  const picks = it.picks === undefined || it.picks === null || it.picks === '' ? 1 : Number(it.picks);
  return { flag, picks: Number.isFinite(picks) && picks >= 0 ? picks : 1 };
}

function buildBiBody({ items, customerId, customerOod, customer, hostObjectId, userId, calculated = false }) {
  const c = customer || {};
  // A line added by hand has no customer master behind it; the BI routes on the customer's
  // Origin of Data, so fall back to the lines' own (when they agree) rather than send blank.
  const lineOods = [...new Set(items.map((it) => str(it.ood)).filter(Boolean))];
  const originOfData = str(customerOod) || (lineOods.length === 1 ? lineOods[0] : '');
  return {
    customer: {
      customerId: str(customerId),
      salesTerritory: str(c.salesTerritory),
      originOfData,
      countryCode: str(c.countryCode),
      custcurrency: str(c.currency),
      priceGroup: str(c.priceGroup),
      classCode: str(c.classCode),
      quoteId: str(hostObjectId),
      userIdentifier: str(userId),
      userName: str(userId),
    },
    item: items.map((it, i) => ({
      lineId: String(i + 1),
      warehouseCode: str(it.warehouse),
      itemLongNumber: str(it.partNumber),
      salesQuantity: Number(it.quantity) || 1,
      unitCode: str(it.uom),
      uom: str(it.uom),
      itemCategoryCode: str(it.productCategory),
      itemTypeDesc: str(it.itemType), // blank -> the request mapping's default item type is applied by the client
      // plain cost lookups ask for the raw cost (flag 0, no picks, no cost handed over); a calculated lookup carries the line's own option,
      // picks and a typed C4C cost (the gateway then adds the add-ons on top of it, like C4C's own Fetch Price)
      c4cUnitCostAmt: calculated && it.hostCost && Number(it.hostCost.value) > 0 ? Number(it.hostCost.value) : 0,
      ...(calculated && it.hostCost && Number(it.hostCost.value) > 0 && it.hostCost.currency ? { costCurrencyCode: String(it.hostCost.currency) } : {}),
      c4cPickCount: calculated ? biCalcFlag(it).picks : 0,
      useCostPlusFlag: calculated ? biCalcFlag(it).flag : '0',
      stockClassGroupCode: biStockClass(it.stockClass),
      supplierMainGroupCode: str(it.supplier),
      supplierExternalID: str(it.supplierExternalId),
      supplierCountryCode: str(it.supplierCountry),
    })),
  };
}

/**
 * Turns the BI answer into one explicitly selected cost candidate per line (same mechanism as
 * a host-provided cost: selectedCostId = "explicit selection wins"). Returns the per-line
 * routing notes the trace shows, so a failed or empty answer is visible, never silent.
 */
function applyBiCandidates(facts, items, bi, label = 'BI_PRICE_LIST') {
  const routingByItem = new Map();
  items.forEach((item, i) => {
    const lineId = String(i + 1);
    const note = { system: label, endpoint: bi.endpoint || null, found: false };
    // The exact payload for this line and the gateway's raw answer, so "why no cost?" can be
    // read straight off the trace (credentials never appear: they are headers, not body).
    const sent = bi.request && Array.isArray(bi.request.item) ? bi.request.item.find((x) => String(x.lineId) === lineId) : null;
    const answered = bi.raw && Array.isArray(bi.raw.calculatedPriceList) ? bi.raw.calculatedPriceList.find((x) => String(x.lineId) === lineId) : null;
    note.payload = { request: { customer: bi.request ? bi.request.customer : null, item: sent }, answer: answered || (bi.raw && bi.raw.status) || (bi.message ? { message: bi.message } : null) };
    routingByItem.set(item, [{ sequence: [label], calls: [note] }]);
    if (bi.status !== 'OK') { note.note = `${bi.status}${bi.message ? `: ${bi.message}` : ''}`; return; }
    const cand = bi.candidates && bi.candidates[lineId];
    if (!cand || !cand.found) { note.note = (cand && cand.note) || bi.warning || 'no cost returned'; return; }
    const key = `BI_${item.partNumber}_${lineId}`;
    const existing = facts.costs[factsKeyOf(item)] || { default: null, candidates: [] };
    facts.costs[factsKeyOf(item)] = {
      ...existing,
      candidates: [...existing.candidates, {
        value: String(cand.value), currency: cand.currency, basis: cand.basis,
        source: { ...cand.source, key }, confidence: cand.confidence,
      }],
    };
    item.selectedCostId = key;
    note.found = true;
  });
  return routingByItem;
}

module.exports = { buildBiBody, applyBiCandidates, biStockClass, biCalcFlag };
