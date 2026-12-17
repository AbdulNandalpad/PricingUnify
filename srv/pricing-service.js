const { describeLine } = require('./lib/explain');
const { collect, logLine } = require('./lib/timing');
const { resolveProductStockClass } = require('./lib/product-stock-class');
const { describePartSourcing, pickOriginOfData, stockClassFromPicked, stockClassRulesForOod, warehouseFromPicked, defaultWarehouseForOod, originFallbackForOod, lacksRecord, hasRecord, customProductWarehouseForOod } = require('./lib/origin-of-data');
const Decimal = require('decimal.js');
const { buildBiBody, applyBiCandidates, biCalcFlag } = require('./lib/bi-cost');
const { applySourceCosts } = require('./lib/source-costs');
const { applyFxRates } = require('./lib/fx');
const { resolveSupplierId } = require('./lib/supplier-id');
const { factsKeyOf, materializeLineFacts } = require('./lib/line-facts');
const { isKitHeader, numberKitComponents, rollUp } = require('./lib/kit');
const { price, resolveAccessSequence, roundTotal, hoistExceptions } = require('@tss-pricing/engine-core');
const { store } = require('./lib/store');
const { api6 } = require('./lib/api6');
const { currentC4c } = require('./lib/c4c');
const { translateCustomerPriceListRequest, renderCalculatedPriceList, buildPricePoints } = require('./lib/c4c-facade');

// Topic 8: kit/BOM header-cost-is-sum-of-components only has a real API6 path for Americas
// (JDE E1) and China (JDE) — Europe's BOM explosion is handled natively inside S4 (see the S4
// Pricing sheet), and India has no kit mechanism in the reference docs at all. A kit item
// requested for any other region is a typed MISSING, not a silent (wrong) price.

// Owner decision 2026-11-24: supported pricing types reduced to exactly these two. COST_PLUS
// is the default (the normal landed-cost build-up over the resolved ERP cost); PRICE_LIST is
// an explicit per-line user selection that sources the COST from a configured price list
// (supplier-keyed, else product-category-keyed) via WSO2 — the same build-up (markup etc.)
// still applies on top, per the owner: "we could use the price list and as usual apply the
// margin to calculate selling price."
const PRICING_TYPES = ['COST_PLUS', 'PRICE_LIST'];

const SUPPLIER_WAREHOUSE_ADDER_FIELDS = ['freight', 'duty', 'tariff'];
// MOQ is deliberately not here — it's a property of the order/part, not the supplier
// (owner: "MOQ is not based on the supplier, its based on the order"); the MIN_QTY
// constraint still reads it from the part's own facts, unaffected by this.
const SUPPLIER_WIDE_ADDER_FIELDS = ['molv', 'mov']; // mov = supplier minimum order value on the COST (read only by a region that declares costMinimum.minRef 'mov')

/**
 * Upper bound on lines (kit components included) per request — an API open to other apps and
 * agents must not accept an unbounded body. Default 500; PRICING_MAX_ITEMS overrides it.
 */
const MAX_ITEMS = Number(process.env.PRICING_MAX_ITEMS) > 0 ? Number(process.env.PRICING_MAX_ITEMS) : 500;
function tooManyItems(items) {
  const n = items.reduce((sum, it) => sum + 1 + (Array.isArray(it && it.components) ? it.components.length : 0), 0);
  return n > MAX_ITEMS ? `payload.items has ${n} lines; the maximum per request is ${MAX_ITEMS}. Split the request.` : null;
}

const PURPOSES = ['INDICATIVE', 'BINDING', 'REPRICE', 'SIMULATION'];
const HOST_OBJECT_TYPES = ['QUOTE', 'OPPORTUNITY'];

/**
 * Strict request-level checks. A value that is "close" (a lowercase `binding`, `opportunity`) must
 * not silently fall back to the permissive default: BINDING refuses weak costs and OPPORTUNITY
 * never returns a price, so treating a typo as INDICATIVE / QUOTE would quietly weaken both.
 * Returns an error message or null.
 */
function validateRequestEnums({ purpose, hostObjectType, priceDate }) {
  if (purpose !== undefined && purpose !== null && !PURPOSES.includes(purpose)) {
    return `payload.purpose "${purpose}" is not valid (one of ${PURPOSES.join(', ')}; case-sensitive).`;
  }
  if (hostObjectType !== undefined && hostObjectType !== null && !HOST_OBJECT_TYPES.includes(hostObjectType)) {
    return `payload.hostObjectType "${hostObjectType}" is not valid (one of ${HOST_OBJECT_TYPES.join(', ')}; case-sensitive).`;
  }
  if (priceDate !== undefined && priceDate !== null) {
    const ok = typeof priceDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(priceDate) && !Number.isNaN(Date.parse(priceDate))
      && new Date(priceDate).toISOString().slice(0, 10) === priceDate;
    if (!ok) return `payload.priceDate "${priceDate}" is not a valid date (YYYY-MM-DD).`;
  }
  return null;
}

function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

function isNonEmpty(v) {
  return v !== undefined && v !== null && String(v).trim() !== '';
}

/**
 * Landed-cost adders/constraints that vary by supplier — independent of the cost access
 * sequence, which only picks WHICH cost candidate to use. A supplier is independent of
 * region (it manufactures in one country and ships to warehouses across regions), so
 * lookup is by supplier id alone. Resolved per line (an item's own `supplier`) and merged
 * over whatever API6 already put in facts.elements — a supplier-specific value wins where
 * set; anything it doesn't override keeps the API6/generic value.
 */
function applySupplierOverrides(facts, items, priceDate) {
  for (const item of items) {
    if (!item.supplier) continue;
    // C4C holds only the first 5 characters of a supplier code (A_CDH_CX -> A_CDH): terms and rules use the short id.
    if (item.supplierRaw === undefined) item.supplierRaw = item.supplier; // a region's own supplier terms may be keyed by the full name
    item.supplier = resolveSupplierId(item.supplier, (id) => !!store.getEffectiveSupplierConfig(id, priceDate));
    const supplierConfig = store.getEffectiveSupplierConfig(item.supplier, priceDate);
    if (!supplierConfig) continue;

    // Owner decision (2026-08-26, mockup review): Americas' LCA domestic/overseas split and
    // India's +40% key off the SUPPLIER's actual country, not the item's ood. An explicit
    // item.supplierCountry always wins (same precedence as everywhere else); otherwise it
    // resolves from supplier-config. Left unresolved, `when` conditions like
    // "item.supplierCountry !== 'US'" put the line in the OVERSEAS branch — the conservative
    // higher rate, never a silent under-price, and always visible in the trace.
    if (!item.supplierCountry && supplierConfig.supplierCountry) {
      item.supplierCountry = supplierConfig.supplierCountry;
    }

    const overrides = {};
    for (const field of SUPPLIER_WIDE_ADDER_FIELDS) {
      if (supplierConfig[field] !== undefined && supplierConfig[field] !== null) overrides[field] = supplierConfig[field];
    }

    // Freight/duty are per-destination-warehouse, not supplier-wide (owner: "supplier
    // is independent of the region... freight duty for specific warehouse") — a
    // line only gets them when it names BOTH a supplier and a warehouse that supplier ships
    // to; no warehouse (or a warehouse this supplier has no entry for) falls back to
    // whatever API6/generic facts already have, same as a supplier with no override at all.
    // originOfData scope (owner 2026-12-02: the SAP freight/duty table is for SAP-sourced parts only; other origins have their own logic).
    const termsInScope = !supplierConfig.originOfData || item.ood === supplierConfig.originOfData;
    const warehouseTerms = termsInScope && item.warehouse && supplierConfig.warehouses?.[item.warehouse];
    if (warehouseTerms) {
      for (const field of SUPPLIER_WAREHOUSE_ADDER_FIELDS) {
        if (warehouseTerms[field] !== undefined && warehouseTerms[field] !== null) overrides[field] = warehouseTerms[field];
      }
    }

    if (Object.keys(overrides).length === 0) continue;

    facts.elements[factsKeyOf(item)] = { ...(facts.elements[factsKeyOf(item)] || {}), ...overrides };
  }
}

/**
 * Normalizes each item's raw ERP stock-class code (facts.classification[partNumber]
 * .stockClassRaw — e.g. China's OMT/SMT/CMT, Americas' MTS-Z/MTS-2C) into the canonical
 * item.stockClass ('MTS'|'NonMTS') engine-core's `when` conditions branch on, using this
 * region's config.stockClassMap. Mutates items in place, mirroring how item.supplierCountry
 * already arrives pre-resolved. A no-op for any region that hasn't declared a stockClassMap — stock
 * class isn't a concern there yet, so existing parts keep pricing exactly as before.
 *
 * Once a region does declare a map, every item must resolve to a mapped code or it comes
 * back MISSING(STOCK_CLASS_UNRESOLVED) from engine-core (via item.stockClassError) rather
 * than silently skipping stockClass-conditioned build-up elements — see kernel.js.
 */
/** Does this region's price actually depend on the stock class? (a `when` reading it, or a stock-class
 *  keyed cost access sequence). A region that only DECLARES a map for classification / display (India,
 *  China) must not fail lines whose class is unknown — nothing in its price would use it. */
function configReadsStockClass(config) {
  const seq = config.costAccessSequence;
  if (seq && !Array.isArray(seq)) return true;
  return JSON.stringify([config.buildUp || [], config.constraints || [], (config.ruleTable && config.ruleTable.rows) || []]).includes('stockClass');
}

/**
 * A region's OWN supplier terms (region-config.supplierTerms — aerospace keeps its own, they differ from the global supplier table).
 * A line that names a supplier (the key or any alias, case-insensitive) gets that entry's terms as facts, which the region's steps
 * read through rateRef / amountRef / minRef / weeksRef. A value that is a map by currency code is resolved with the line's price
 * currency; if the line has no such currency the value is left out (the step that needs it reports it — never a silent 0).
 */
function applyRegionSupplierTerms(facts, items, config) {
  const table = config && Array.isArray(config.supplierTerms) ? config.supplierTerms : null;
  if (!table || table.length === 0) return;
  const index = new Map();
  for (const row of table) for (const key of [row.supplier, ...(row.aliases || [])]) index.set(String(key).trim().toLowerCase(), row);
  for (const item of items) {
    const row = [item.supplierRaw, item.supplier].map((k) => String(k || '').trim().toLowerCase()).filter(Boolean).map((k) => index.get(k)).find(Boolean) || null;
    if (!row) continue;
    const fk = item.factsKey !== undefined && item.factsKey !== null ? item.factsKey : item.partNumber;
    facts.elements = facts.elements || {};
    const target = facts.elements[fk] = facts.elements[fk] || {};
    const currency = String(item.priceCurrency || '').trim().toUpperCase();
    for (const [name, value] of Object.entries(row.terms || {})) {
      if (value !== null && typeof value === 'object') {
        if (currency && value[currency] !== undefined && value[currency] !== null) target[name] = String(value[currency]);
      } else if (value !== undefined && value !== null) {
        target[name] = String(value);
      }
    }
  }
}

function applyStockClassNormalization(facts, items, config) {
  if (!config.stockClassMap) return;
  const needed = configReadsStockClass(config);
  for (const item of items) {
    // Explicit selection always wins, same precedence as cost candidates, supplier country,
    // and region — a caller that already knows the stock class skips ERP-code normalization.
    if (item.stockClass) continue;
    const raw = facts.classification && facts.classification[factsKeyOf(item)] && facts.classification[factsKeyOf(item)].stockClassRaw;
    if (raw === undefined || raw === null || raw === '') {
      if (needed) item.stockClassError = 'STOCK_CLASS_NOT_PROVIDED';
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(config.stockClassMap, raw)) {
      item.stockClass = config.stockClassMap[raw];
    } else if (needed) {
      item.stockClassError = `STOCK_CLASS_UNMAPPED:${raw}`;
    }
  }
}

/**
 * In production a host system (C4C) resolves an item's own master-data attributes —
 * supplier, warehouse, supplier country — before it ever calls this pricing API, and sends
 * them already populated in the request; that's why every one of those fields already
 * follows "explicit selection always wins" throughout this file. `facts.itemAttributes`
 * (from API6's recorded payloads, standing in for that C4C resolution in dev/test) fills in
 * only what the caller left unset — the same fallback shape as everything else here, never
 * overriding a value the request already supplied.
 */
function applyItemAttributesFromFacts(facts, items) {
  for (const item of items) {
    const attrs = facts.itemAttributes && facts.itemAttributes[factsKeyOf(item)];
    if (!attrs) continue;
    if (!item.supplier && attrs.supplier) item.supplier = attrs.supplier;
    if (!item.supplierCountry && attrs.supplierCountry) item.supplierCountry = attrs.supplierCountry;
    if (!item.warehouse && attrs.warehouse) item.warehouse = attrs.warehouse;
  }
}

/**
 * The Additional Cost flag (topic 10): a line-level selector the host UI exposes (e.g.
 * "0 - Nothing to add", "1 - Landed cost & Markup", "2 - Markup only", "3 - No Landed cost
 * and Pick", "4 - Landed cost & Markup, No tariff") that picks which build-up elements apply
 * for that one line — independent of stock class or region. Resolved through this region's
 * config.additionalCostMap into item.includeMarkup/includeLandedCost/includeTariff/
 * includePick, which buildUp `when` clauses read via `!== false`.
 *
 * Unlike stock class, an item that never sets additionalCost at all is NOT an error — the
 * flag is opt-in (most lines never touch it), and every include* flag stays unset, which
 * `!== false` treats as "not excluded" — i.e. every element still applies, exactly as before
 * this flag existed. Only an explicitly-set but unrecognized value is a typed MISSING.
 */
function applyAdditionalCostFlags(items, config) {
  if (!config.additionalCostMap) return;
  for (const item of items) {
    if (item.additionalCost === undefined || item.additionalCost === null) continue;
    const mapping = config.additionalCostMap[String(item.additionalCost)];
    if (!mapping) {
      item.additionalCostError = `ADDITIONAL_COST_UNMAPPED:${item.additionalCost}`;
      continue;
    }
    item.includeMarkup = mapping.markup;
    item.includeLandedCost = mapping.landedCost;
    item.includeTariff = mapping.tariff;
    item.includePick = mapping.pick;
  }
}

/**
 * Trelleborg's "price list" pricing technique (topic 7 of the reference-doc review): a
 * supplier COST that varies by quantity break (e.g. qty 10 -> 18.49, 25 -> 15.41, ...) — per
 * the owner, this is a supplier cost, not necessarily the final customer sell price, so it
 * still feeds into the normal landed-cost build-up (markup, freight, duty, pick) afterward,
 * exactly like any other resolved cost candidate.
 *
 * facts.qtyBreaks[partNumber] is that table (the shape a real API6 call would return). Two
 * ways a line ends up here:
 *  - Automatic (the normal case): any part carrying a qtyBreaks table gets its cost tier
 *    picked by the ACTUAL requested quantity — no special input needed, this is just how that
 *    part is priced.
 *  - The Americas MROQ standalone flow: a business user without host-system context can type
 *    a hypothetical Minimum Reorder Quantity (item.mroqOverride, only meaningful when
 *    item.ood === 'SMA' — see topic 2) and see the cost at THAT quantity break instead of the
 *    real order quantity. In the normal host-system-integrated flow, API6 already resolves
 *    which of Americas' cost tiers applies before facts reach us, so this only matters
 *    standalone.
 * Either way, the matching tier is added as one more cost candidate and explicitly selected
 * via item.selectedCostId — reusing engine-core's existing "an explicit user selection always
 * wins" precedence. An item that already carries its own selectedCostId (the caller
 * deliberately picked a specific candidate for some other reason) is left alone.
 */
function applyQuantityBreakCost(facts, items) {
  if (!facts.qtyBreaks) return;
  for (const item of items) {
    if (item.selectedCostId) continue;
    const breaks = facts.qtyBreaks[factsKeyOf(item)];
    if (!breaks || breaks.length === 0) continue;

    const isMroqOverride = !!item.mroqOverride && item.ood === 'SMA';
    const requestedQty = Number(isMroqOverride ? item.mroqOverride : item.quantity);
    if (!Number.isFinite(requestedQty) || requestedQty <= 0) continue;

    const applicable = [...breaks]
      .filter((b) => Number(b.minQty) <= requestedQty)
      .sort((a, b) => Number(b.minQty) - Number(a.minQty))[0];
    if (!applicable) continue;

    const existing = facts.costs[factsKeyOf(item)] || { default: null, candidates: [] };
    const candidateKey = `${isMroqOverride ? 'MROQ_OVERRIDE' : 'QTY_BREAK'}_${item.partNumber}_${applicable.minQty}`;
    facts.costs[factsKeyOf(item)] = {
      ...existing,
      candidates: [
        ...existing.candidates,
        {
          value: applicable.value,
          currency: applicable.currency || existing.candidates[0]?.currency || 'USD',
          basis: 'SUPPLIER_CATALOG',
          source: { system: 'JDE_E1', table: 'F41291', field: 'QTY_BREAK', key: candidateKey },
          validFrom: applicable.validFrom || null,
          retrievedAt: applicable.retrievedAt || null,
          confidence: 'EXACT',
        },
      ],
    };
    item.selectedCostId = candidateKey;
  }
}

/**
 * Validates each line's pricing type against the two supported types (owner decision
 * 2026-11-24). Unset defaults to COST_PLUS — the overwhelmingly normal case, and exactly how
 * every line priced before pricing types existed on the request at all. An explicitly-set but
 * unsupported value is a typed MISSING (engine-core short-circuits on pricingTypeError), never
 * a silent fall-back to COST_PLUS — same pattern as additionalCost/stock class.
 */
function applyPricingTypes(items) {
  for (const item of items) {
    if (item.pricingType === undefined || item.pricingType === null || item.pricingType === '') {
      item.pricingType = 'COST_PLUS';
      continue;
    }
    if (!PRICING_TYPES.includes(item.pricingType)) {
      item.pricingTypeError = `PRICING_TYPE_UNSUPPORTED:${item.pricingType} (supported: ${PRICING_TYPES.join(', ')})`;
    }
  }
}

/**
 * PRICE_LIST lines get their COST from the WSO2 price-list lookup (supplier-keyed first, else
 * product-category-keyed — owner decision 2026-11-24), injected as one more cost candidate and
 * explicitly selected via item.selectedCostId, reusing engine-core's "an explicit selection
 * always wins" precedence — the same mechanism as the quantity-break cost. The normal build-up
 * (markup, freight/duty, pick, constraints) then applies unchanged on top. A line whose
 * caller already picked a specific candidate (selectedCostId set) is left alone — the most
 * explicit choice wins. A lookup miss is a typed MISSING naming every key tried.
 */
/**
 * A cost the HOST already holds on the line (C4C's c4cUnitCostAmt, the BI contract's "Cost
 * Handed Over") becomes an explicitly selected MANUAL candidate from system C4C — in the real
 * BI service a non-zero C4C cost wins over a CCD lookup (sample, quote 235616: lines with a C4C
 * cost used it, the line with cost 0 fell through to CCD). Explicit selection beats the
 * configured access sequence, same precedence as everywhere else; no cost/currency given =
 * nothing added (a currency is never guessed). Whether markup etc. is then added on top is the
 * Additional Cost flag's job (0 = hand it back 1:1, 1 = add), not this step's.
 */
function applyHostProvidedCosts(facts, items) {
  for (const item of items) {
    const hc = item.hostCost;
    if (!hc || item.selectedCostId) continue;
    if (!(Number(hc.value) > 0) || !hc.currency) continue;
    const key = `C4C_INPUT_${item.partNumber}`;
    const existing = facts.costs[factsKeyOf(item)] || { default: null, candidates: [] };
    facts.costs[factsKeyOf(item)] = {
      ...existing,
      candidates: [
        ...existing.candidates,
        { value: String(hc.value), currency: String(hc.currency), basis: 'MANUAL',
          source: { system: 'C4C', table: 'REQUEST', field: 'c4cUnitCostAmt', key }, confidence: 'EXACT' },
      ],
    };
    item.selectedCostId = key;
  }
}

async function applyPriceListCosts(facts, items, { region, salesOrg, priceDate }) {
  for (const item of items) {
    if (item.pricingType !== 'PRICE_LIST' || item.pricingTypeError || item.selectedCostId) continue;
    if (!item.supplier && !item.productCategory) {
      item.priceListError = 'NO_SUPPLIER_OR_PRODUCT_CATEGORY';
      continue;
    }

    const { entry, matchedBy, tried } = await api6.fetchPriceListCost({
      region,
      salesOrg,
      partNumber: item.partNumber,
      supplier: item.supplier,
      productCategory: item.productCategory,
      quantity: item.quantity,
      priceDate,
    });

    if (!entry) {
      item.priceListError = `TRIED:${tried.join(',')}`;
      continue;
    }

    const candidateKey = `PRICE_LIST_${item.partNumber}_${entry.minQty}`;
    const existing = facts.costs[factsKeyOf(item)] || { default: null, candidates: [] };
    facts.costs[factsKeyOf(item)] = {
      ...existing,
      candidates: [
        ...existing.candidates,
        {
          value: entry.value,
          currency: entry.currency,
          basis: 'SUPPLIER_CATALOG',
          source: { system: 'PRICE_LIST', table: 'WSO2', field: matchedBy, key: candidateKey },
          validFrom: entry.validFrom || null,
          retrievedAt: entry.retrievedAt || null,
          confidence: 'EXACT',
        },
      ],
    };
    item.selectedCostId = candidateKey;
  }
}

const PRICE_LIST_SYSTEM = 'PRICE_LIST';

/**
 * Freight / duty / tariff RATES from a SERVICE (region-config.landedCostRates.source = 'API6'; the Americas — owner 2026-12-02: "coming
 * from service and not stored like other regions"). For every line the configured fields are first CLEARED (neither the supplier table nor
 * recorded part facts may supply them), then filled from API6's answer for the line's supplier x receiving plant (= warehouse). A field
 * the service has no record for stays unset, so a step that needs it answers a typed MISSING (RATE_MISSING) — never a silent 0.
 * Returns Map(line -> what was asked and what came back) for the trace.
 */
async function applyLandedCostService(facts, items, config, { region, priceDate }) {
  const cfg = config && config.landedCostRates;
  const out = new Map();
  if (!cfg || cfg.source !== 'API6' || !items.length) return out;
  const fields = Array.isArray(cfg.fields) && cfg.fields.length ? cfg.fields : ['freight', 'duty', 'tariff'];
  // Optional scope: only lines of the listed Origins of Data use the service; the others keep the supplier table untouched.
  const origins = Array.isArray(cfg.origins) && cfg.origins.length ? cfg.origins.map(String) : null;
  const inScope = (it) => !it.costCalculated && (!origins || !String(it.ood || '').trim() || origins.includes(String(it.ood).trim())); // a line the price call calculated needs no rates
  items = items.filter(inScope);
  if (!items.length) return out;
  const answer = await api6.fetchLandedCostRates({
    region,
    validOn: priceDate,
    items: items.map((it) => ({ supplier: it.supplier, supplierExternalId: it.supplierExternalId, warehouse: it.warehouse, partNumber: it.partNumber })),
  });
  items.forEach((it, i) => {
    const key = factsKeyOf(it);
    facts.elements = facts.elements || {};
    const el = (facts.elements[key] = facts.elements[key] || {});
    for (const f of fields) delete el[f];
    const r = answer.results && answer.results[i];
    const info = { source: 'API6', endpoint: answer.endpoint, status: answer.status, ...(answer.message ? { note: answer.message } : {}) };
    for (const f of fields) {
      const c = r && r[f];
      if (c && c.rate !== undefined) { el[f] = c.rate; info[f] = { rate: c.rate, conditionType: c.conditionType, validFrom: c.validFrom, validTo: c.validTo }; }
      else if (c && c.unsupported) info[f] = { unsupported: c.unsupported, conditionType: c.conditionType };
      else info[f] = null;
    }
    out.set(it, info);
  });
  return out;
}

/**
 * The supplier price list as the LAST source of a region's cost source order (owner 2026-12-02, Europe: C4C > ERP/CCD > CCP > supplier
 * price list). Only lines priced as cost-plus whose order names PRICE_LIST, that have no cost from any earlier source and no explicit
 * cost choice, look it up (supplier first, else product category — the same lookup as the PRICE_LIST pricing type). The entry is added as
 * an ordinary candidate with source system PRICE_LIST; the engine's own order walk then picks it (selectedBy ACCESS_SEQUENCE:PRICE_LIST),
 * so a fallback is never silent. Not found = the line stays without a cost (typed MISSING), nothing is invented.
 */
async function applyPriceListFallback(facts, items, config, { region, salesOrg, priceDate }) {
  for (const item of items) {
    if (item.pricingType === 'PRICE_LIST' || item.selectedCostId || item.stockClassError || item.pricingTypeError || item.priceListError) continue;
    const sequence = resolveAccessSequence(config.costAccessSequence, item.stockClass);
    if (!Array.isArray(sequence) || !sequence.includes(PRICE_LIST_SYSTEM)) continue;
    const key = factsKeyOf(item);
    const existing = facts.costs[key];
    if (existing && Array.isArray(existing.candidates) && existing.candidates.length > 0) continue; // an earlier source had a cost
    if (!item.supplier && !item.productCategory) continue;
    if (api6.mode === 'live' && api6.costSources && api6.costSources[PRICE_LIST_SYSTEM]) continue; // already asked as a listed cost source
    let found;
    try {
      found = await api6.fetchPriceListCost({
        region, salesOrg, partNumber: item.partNumber, supplier: item.supplier, productCategory: item.productCategory, quantity: item.quantity, priceDate,
      });
    } catch (_err) { continue; } // an unreachable price list means "no cost from it" for this line — never a failed request
    const { entry, matchedBy } = found;
    if (!entry) continue;
    facts.costs[key] = {
      default: null,
      candidates: [{
        value: entry.value, currency: entry.currency, basis: 'SUPPLIER_CATALOG',
        source: { system: PRICE_LIST_SYSTEM, table: 'WSO2', field: matchedBy, key: `PRICE_LIST_${item.partNumber}_${entry.minQty}` },
        validFrom: entry.validFrom || null, retrievedAt: entry.retrievedAt || null, confidence: 'EXACT',
      }],
    };
  }
}

/**
 * Per-source cost routing (owner decision 2026-11-24): where a region configures a cost access
 * sequence, the sequence doesn't just pick among already-fetched candidates — it drives WHICH
 * WSO2/API6 endpoints get called, in order, stopping at the first source that has a cost.
 * The walk itself is recorded ({system, endpoint, found} per call) and attached to the line's
 * trace as costRouting, so a fallback is always visible, never silent.
 *
 * Deliberately skipped for: lines with an explicit selectedCostId (the full candidate set must
 * stay available for the user's pick — including the PRICE_LIST/qty-break candidates injected
 * above, whose source systems aren't in any sequence); lines already carrying a typed error
 * (they short-circuit in the kernel before cost resolution); and regions with no sequence
 * configured (legacy single-payload candidates, unchanged). A walk that finds nothing leaves
 * the original facts untouched so engine-core's existing default-candidate fallback still
 * applies — identical outcomes to the pre-routing behavior, with the exhausted walk still
 * recorded.
 */
async function applySequenceRouting(facts, items, config, { region, salesOrg }) {
  const routingByItem = new Map(); // flat item -> walks recorded for ITS line
  const walks = new Map();         // one gateway walk per (part, sequence, quantity), shared by identical lines

  for (const item of items) {
    if (item.selectedCostId || item.stockClassError || item.pricingTypeError || item.priceListError) continue;
    const sequence = resolveAccessSequence(config.costAccessSequence, item.stockClass);
    if (!sequence) continue;

    // PRICE_LIST (the supplier price list) is a source in the order, but not a gateway cost endpoint: it is looked up
    // separately by applyPriceListFallback, and only when the sources before it had no cost.
    const walkSequence = sequence.filter((s) => s !== PRICE_LIST_SYSTEM);
    if (walkSequence.length === 0) continue;
    const walkKey = `${item.partNumber}|${walkSequence.join(',')}|${item.quantity}`;
    if (!walks.has(walkKey)) {
      walks.set(walkKey, await api6.fetchCostsBySequence({
        region,
        salesOrg,
        partNumber: item.partNumber,
        quantity: item.quantity,
        sequence: walkSequence,
      }));
    }
    const { candidates, routing } = walks.get(walkKey);
    routingByItem.set(item, [{ sequence: walkSequence, calls: routing }]);

    // The engine's own resolveCandidate() walks the same sequence over whatever candidates it
    // gets, so when the pricing-facts payload already carries this line's candidates the walk
    // here changes nothing about selection — it exists to make the endpoint routing visible in
    // the trace and to bound live-mode HTTP calls. Only when the payload carried NO candidates
    // for the line (the real live-WSO2 shape, where costs come exclusively through per-source
    // endpoints) do the routed candidates become the line's cost facts.
    const key = factsKeyOf(item);
    const existing = facts.costs[key];
    if (candidates.length > 0 && (!existing || !Array.isArray(existing.candidates) || existing.candidates.length === 0)) {
      facts.costs[key] = { default: null, candidates: structuredClone(candidates) };
    }
  }

  return routingByItem;
}

/**
 * KIT / BOM, generic for EVERY region (owner decision 2026-11-26; supersedes topic 8's AMERICAS/CHINA-only
 * whitelist) and modeled on standard SAP SD — see lib/kit.js for the rules:
 *
 *  - A kit header (item.components, or itemType ZKIT with no components yet) is EXPLODED: when it carries no
 *    components they are fetched from the ERP behind its ORIGIN OF DATA, through that OOD's own configured
 *    endpoint (connection-config api6.kitEndpoints). No endpoint answer = a typed MISSING, never an invented BOM.
 *  - Each component is priced as an ordinary line at quantity = kit quantity x quantity per kit (so
 *    quantity breaks, MOLV and pick charges see the REAL total quantity), inheriting the header's OOD and,
 *    unless it has its own, the header's margin.
 *  - Pricing is at HEADER level: the header's cost, price and margin are the roll-up of its components
 *    (per kit; scaled by the header's own price unit). Header-level manual price is not supported (it would
 *    have to be allocated across components) — a typed MISSING that says so.
 *
 * Every component across every kit is flattened into ONE extra batch alongside the regular items, so the
 * existing per-line fact resolution (supplier terms, stock class, quantity-break cost, BI cost) and a single
 * price() call cover components exactly the way they cover any other line — no separate pricing path.
 */
const MAX_REPRICE_PASSES = 3; // upper bound for the re-pricing loop (each pass can only raise the quantity)

async function priceWithKits({ region, salesOrg, priceDate, facts, config, request, biContext }) {
  const isOpp = (request.context && request.context.hostObjectType) === 'OPPORTUNITY';
  const sourceContext = { customerId: biContext.customerId, userId: biContext.userId, ...(isOpp ? { opportunityId: biContext.hostObjectId } : { quoteId: biContext.hostObjectId }) };
  const items = request.items;
  const kitIndices = [];
  items.forEach((it, i) => { if (isKitHeader(it)) kitIndices.push(i); });
  const isKit = new Set(kitIndices);

  const kitFailure = (kitItem, reason, extra = {}) => ({
    partNumber: kitItem.partNumber,
    status: 'MISSING',
    missing: { reason, ...extra },
    trace: { kit: true, region, configVersion: config.version, components: [] },
  });

  // 1. Explode headers and build the component lines (or a typed failure for that kit).
  const kitPlans = new Map(); // kitIndex -> { failure } | { ood, components: [{ input, perKitQuantity }], headerQty }
  for (const kitIndex of kitIndices) {
    const kitItem = items[kitIndex];
    const regionOods = store.listOodsForRegion(region, priceDate);
    const ood = (kitItem.ood && String(kitItem.ood).trim()) || (regionOods.length === 1 ? regionOods[0] : null);

    let headerQty;
    try { headerQty = new Decimal(kitItem.quantity); } catch (e) { headerQty = null; }
    if (kitItem.quantity === null || kitItem.quantity === undefined || kitItem.quantity === '' || !headerQty || !headerQty.isFinite() || headerQty.lte(0)) {
      kitPlans.set(kitIndex, { failure: kitFailure(kitItem, 'QUANTITY_INVALID', { detail: `quantity = ${JSON.stringify(kitItem.quantity === undefined ? null : kitItem.quantity)} (must be a number greater than 0)` }) });
      continue;
    }
    if (kitItem.manualPrice !== undefined && kitItem.manualPrice !== null && kitItem.manualPrice !== '') {
      kitPlans.set(kitIndex, { failure: kitFailure(kitItem, 'KIT_HEADER_PRICE_UNSUPPORTED', { detail: 'A kit price is the sum of its components: enter a margin on the header, or a price on a component.' }) });
      continue;
    }

    let components = Array.isArray(kitItem.components) ? kitItem.components : [];
    if (components.length === 0) {
      if (!ood) { kitPlans.set(kitIndex, { failure: kitFailure(kitItem, 'KIT_OOD_UNKNOWN', { detail: 'The kit has no Origin of Data, so there is no ERP to fetch its components from.' }) }); continue; }
      const exploded = await api6.fetchKitComponents({ ood, partNumber: kitItem.partNumber, warehouse: kitItem.warehouse });
      if (exploded.status !== 'OK') {
        kitPlans.set(kitIndex, { failure: kitFailure(kitItem, exploded.status === 'NOT_FOUND' ? 'KIT_COMPONENTS_NOT_FOUND' : 'KIT_FETCH_FAILED', { ood, endpoint: exploded.endpoint, detail: exploded.message }) });
        continue;
      }
      components = exploded.components;
    }

    kitPlans.set(kitIndex, {
      ood,
      headerQty,
      components: components.map((c) => {
        const perKit = c.quantity;
        let total = null;
        try { const d = new Decimal(perKit).times(headerQty); total = d.isFinite() ? d : null; } catch (e) { total = null; }
        const input = { ...c }; // never mutate the caller's component
        if (!input.ood && ood) input.ood = ood;
        if (input.margin === undefined && input.manualPrice === undefined && kitItem.margin) input.margin = kitItem.margin; // header margin applies to its components
        // Pass an unusable per-kit quantity through unchanged so the kernel answers its typed QUANTITY_INVALID.
        input.quantity = total === null ? perKit : total.toNumber();
        return { input, perKitQuantity: perKit };
      }),
    });
  }

  const nonKitItems = items.filter((_, i) => !isKit.has(i));
  const componentItems = [];
  const componentOwner = [];  // which kit's request-array index each componentItems[i] belongs to
  const componentPerKit = []; // quantity of that component in ONE kit
  for (const kitIndex of kitIndices) {
    const plan = kitPlans.get(kitIndex);
    if (plan.failure) continue;
    for (const c of plan.components) {
      componentItems.push(c.input);
      componentOwner.push(kitIndex);
      componentPerKit.push(c.perKitQuantity);
    }
  }

  const flatItems = [...nonKitItems, ...componentItems];

  // Re-pricing at a raised quantity (an order rule in QUANTITY mode with repriceAtNewQuantity): the cost can be different
  // at the new quantity break and a per-order charge (pick) spreads over more pieces, so the line is priced AGAIN at the
  // quantity the rule asked for, from the original (untouched) input and a fresh copy of the part facts. Taken up front,
  // because every step below mutates the lines and the facts in place.
  const repriceEnabled = (config.constraints || []).some((c) => c.repriceAtNewQuantity);
  const pristine = repriceEnabled ? flatItems.map((it) => structuredClone(it)) : null;
  const baseFacts = repriceEnabled ? structuredClone(facts) : null;

  // Fallback to another origin in the cost source walk (lib/source-costs.js): the default warehouse of the origin the source
  // belongs to (config: region-config.defaultWarehouse of the region that owns that origin) and the part's stock type there
  // (the same lookup and rules as the line's own: C4C Origin of Data record -> that origin's stock class rules / raw class).
  const originHooks = {
    warehouseFor: (ood) => defaultWarehouseForOod({ store, ood, pricingDefault: null, date: todayIso() }),
    classify: async (lines) => {
      const out = new Map();
      const fail = (note) => lines.forEach((l) => out.set(l.partNumber, { note: `NOT_CHECKED:${note}` }));
      try {
        const rows = await currentC4c().fetchOriginOfDataRows({ partNumbers: lines.map((l) => l.partNumber) });
        if (rows.status !== 'OK') { fail(rows.status); return out; }
        const map = config.stockClassMap || null;
        for (const l of lines) {
          const picked = pickOriginOfData(rows, l, { knownStockClasses: map ? new Set(Object.keys(map)) : null });
          const sc = stockClassFromPicked(picked, map, { rules: stockClassRulesForOod({ store, ood: l.ood, pricingRules: config.stockClassRules, date: todayIso() }), ood: l.ood });
          out.set(l.partNumber, sc.stockClass ? { stockClass: sc.stockClass, by: sc.stockClassBy || 'RAW_CLASS' } : { note: `NOT_CHECKED:${sc.note || 'NO_STOCK_CLASS_AT_ORIGIN'}` });
        }
      } catch (e) { fail('LOOKUP_FAILED'); }
      return out;
    },
  };

  // One full pass over a set of lines: facts per line, supplier terms, stock class, cost candidates (quantity breaks, price
  // list, BI endpoint in live mode, per-source walk), exchange rates, then the engine.
  const runPass = async (passItems, passFacts, prefix) => {
    materializeLineFacts(passFacts, passItems, prefix); // each line gets its OWN copy of its part's facts (same part on several lines must not share)
    applySupplierOverrides(passFacts, passItems, priceDate);
    applyRegionSupplierTerms(passFacts, passItems, config);
    applyStockClassNormalization(passFacts, passItems, config);
    applyAdditionalCostFlags(passItems, config);
    applyPricingTypes(passItems);
    // PRICE_LIST before the automatic quantity-break cost: both select via selectedCostId, and
    // an explicit user choice of PRICE_LIST outranks the automatic qty-break mechanism.
    applyHostProvidedCosts(passFacts, passItems);
    await applyPriceListCosts(passFacts, passItems, { region, salesOrg, priceDate });
    applyQuantityBreakCost(passFacts, passItems);

    // Live mode: costs come from the API6 BI price endpoint (TEMPORARY cost source — see
    // lib/bi-cost.js) for every COST_PLUS line that has no explicitly chosen cost. The per-source
    // /costs/* endpoints don't exist on the gateway yet, so the sequence walk is skipped in live
    // mode; in recorded mode nothing changes.
    const biRouting = new Map();
    if (api6.mode === 'live') {
      // TEMPORARY (owner 2026-12-15, Americas until the landed-cost service exists; region-config.calculatedCost): for the lines in scope the
      // older getPriceList call does the WHOLE calculation with the line's own Additional Cost option and picks. Its answer is the cost, and
      // the engine then adds no charges of its own (Additional Cost 0 = hand the cost back 1:1) - only the margin comes on top. A line the
      // call finds no cost for continues the normal way below.
      const cc = config.calculatedCost;
      // An unresolved CUSTOM_PROD line (placeholder article, no TSS Custom Item ID) is not an article any cost service knows: it is never
      // sent (one bad article makes API6 answer PARTIAL_SUCCESS for the batch); its cost is the user's own (hostCost).
      const clean = (it) => it.pricingType !== 'PRICE_LIST' && !it.stockClassError && !it.pricingTypeError && !it.additionalCostError && !it.unresolvedCustom;
      const inCalcScope = (it) => !!cc && cc.source === 'PRICE_CALL' && clean(it)
        && (!it.selectedCostId || /^C4C_INPUT_/.test(it.selectedCostId)) // an explicit choice other than a cost typed in C4C stays as chosen
        && (!cc.stockClass || it.stockClass === cc.stockClass)
        && (!Array.isArray(cc.origins) || cc.origins.length === 0 || cc.origins.map(String).includes(String(it.ood || '').trim()));
      const calcLines = passItems.filter(inCalcScope);
      const calcDone = new Set();
      if (calcLines.length) {
        const bi = await api6.fetchBiCosts(buildBiBody({ items: calcLines, ...biContext, calculated: true }), { calculated: true });
        const before = new Map(calcLines.map((it) => [it, it.selectedCostId]));
        for (const [item, routing] of applyBiCandidates(passFacts, calcLines, bi, 'BI_CALCULATED')) biRouting.set(item, routing);
        calcLines.forEach((item, i) => {
          if (item.selectedCostId === before.get(item)) return; // no cost came back: the line continues the normal way
          const cand = bi.candidates && bi.candidates[String(i + 1)];
          const sent = biCalcFlag(item);
          item.costCalculated = { source: 'PRICE_CALL', endpoint: bi.endpoint, optionSent: sent.flag, picksSent: sent.picks, explain: (cand && cand.explain) || '' };
          item.additionalCostAsked = item.additionalCost === undefined ? null : item.additionalCost;
          item.additionalCost = '0'; // nothing is added on top of what the service calculated
          applyAdditionalCostFlags([item], config);
          calcDone.add(item);
        });
      }
      const eligible = passItems.filter((it) => !calcDone.has(it) && !it.selectedCostId && clean(it));
      // 1. The real per-system services named in the connection setting `costSources`, in each line's own source order.
      // A source row of type PRICE_CALL (e.g. CCD until API6 delivers its own service) is answered by the older getPriceList call.
      const priceCall = async (lines) => {
        const bi = await api6.fetchBiCosts(buildBiBody({ items: lines, ...biContext }));
        const results = lines.map((_, i) => {
          const lineId = String(i + 1);
          const cand = bi.candidates && bi.candidates[lineId];
          const sent = bi.request && Array.isArray(bi.request.item) ? bi.request.item.find((x) => String(x.lineId) === lineId) : null;
          const answered = bi.raw && Array.isArray(bi.raw.calculatedPriceList) ? bi.raw.calculatedPriceList.find((x) => String(x.lineId) === lineId) : null;
          const base = { index: i, asked: true, sent: { customer: bi.request ? bi.request.customer : null, item: sent }, answered: answered || (bi.raw && bi.raw.status) || null };
          if (bi.status !== 'OK') return { ...base, found: false, note: `${bi.status}${bi.message ? `: ${bi.message}` : ''}` };
          if (!cand || !cand.found) return { ...base, found: false, note: (cand && cand.note) || bi.warning || 'no cost returned' };
          return { ...base, found: true, value: String(cand.value), currency: cand.currency, basis: cand.basis, confidence: cand.confidence, fetched: { answeredAs: cand.source && cand.source.system, fromGetPriceList: true } };
        });
        return { status: bi.status === 'OK' ? 'OK' : bi.status, endpoint: bi.endpoint, kind: 'PRICE_CALL', results };
      };
      const sourced = await applySourceCosts({ facts: passFacts, items: eligible, config, api6, context: sourceContext, origin: originHooks, priceCall });
      for (const [item, routing] of sourced.routing) biRouting.set(item, [...(biRouting.get(item) || []), ...routing]); // after the calculated-cost call, if it was made
      // A line that fell back to another origin (China -> SAP) now has that origin's warehouse: its supplier terms are looked up again.
      if (sourced.moved.size) applySupplierOverrides(passFacts, [...sourced.moved], priceDate);
      // 2. A line that found no cost from the listed sources goes to the older getPriceList call — until that is switched off
      //    (Connections: "Also use the old Price list call"), so nothing stops working while some endpoints are still missing.
      // A line that already asked the price call as one of its sources (a PRICE_CALL row such as CCD) is not asked a second time.
      const askedPriceCall = (it) => (sourced.routing.get(it) || []).some((w) => w.calls.some((c) => (api6.costSources[c.system] || {}).kind === 'PRICE_CALL'));
      const forBi = api6.legacyPriceCall === false ? [] : eligible.filter((it) => !sourced.found.has(it) && !askedPriceCall(it));
      if (forBi.length) {
        const bi = await api6.fetchBiCosts(buildBiBody({ items: forBi, ...biContext }));
        for (const [item, routing] of applyBiCandidates(passFacts, forBi, bi)) biRouting.set(item, [...(biRouting.get(item) || []), ...routing]);
      }
    }
    const routingByItem = api6.mode === 'live' ? new Map() : await applySequenceRouting(passFacts, passItems, config, { region, salesOrg });
    await applyPriceListFallback(passFacts, passItems, config, { region, salesOrg, priceDate }); // last source of the order: the supplier price list
    const landedByItem = await applyLandedCostService(passFacts, passItems, config, { region, priceDate }); // Americas: freight / duty / tariff come from API6

    await applyFxRates(passFacts, config, { api6Mode: api6.mode, items: passItems }); // online exchange rates: a fixed region currency (China) or each line's price currency (Europe)

    const out = passItems.length ? price({ request: { ...request, items: passItems }, facts: passFacts, config }) : { items: [] };
    out.items.forEach((line, i) => {
      const walks = biRouting.get(passItems[i]) || routingByItem.get(passItems[i]);
      if (walks && line.trace) line.trace.costRouting = walks.length === 1 ? walks[0] : walks;
      if (passItems[i].repointed && line.trace) line.trace.repointed = passItems[i].repointed;
      const landed = landedByItem.get(passItems[i]);
      if (landed && line.trace) line.trace.landedCostRates = landed;
      if (passItems[i].costCalculated && line.trace) line.trace.calculatedCost = passItems[i].costCalculated;
    });
    return out;
  };

  const flatResult = await runPass(flatItems, facts, 'L');

  if (repriceEnabled && flatResult.items.length) {
    const wantsMore = (line, item) => line && line.status === 'PRICED' && line.trace && Array.isArray(line.trace.constraintPasses)
      && line.trace.constraintPasses.some((c) => c.reprice) && Number(line.result.quantity) > Number(item.quantity);
    const history = new Map(); // line index -> [{ pass, quantity, unitPrice, resultQuantity }]
    let pending = [];
    flatResult.items.forEach((line, i) => { if (wantsMore(line, flatItems[i])) pending.push(i); });
    const pricedAt = new Map(flatItems.map((it, i) => [i, it.quantity])); // the quantity each line is currently priced at
    for (let pass = 1; pass <= MAX_REPRICE_PASSES && pending.length; pass++) {
      const passItems = pending.map((i) => ({ ...structuredClone(pristine[i]), quantity: flatResult.items[i].result.quantity }));
      const sub = await runPass(passItems, structuredClone(baseFacts), `R${pass}_`);
      const stillPending = [];
      pending.forEach((i, k) => {
        const line = sub.items[k];
        const before = flatResult.items[i];
        const list = history.get(i) || [];
        list.push({ pass, quantity: Number(passItems[k].quantity), unitPrice: line.status === 'PRICED' ? line.result.unitPrice : null, resultQuantity: line.status === 'PRICED' ? line.result.quantity : null,
          ...(line.status === 'PRICED' ? {} : { status: line.status, reason: line.missing && line.missing.reason }) });
        history.set(i, list);
        pricedAt.set(i, passItems[k].quantity);
        flatResult.items[i] = line.status === 'PRICED' ? line : before; // a re-pricing that fails keeps the last good line, said in the history
        if (line.status === 'PRICED' && wantsMore(line, passItems[k])) stillPending.push(i);
      });
      pending = stillPending;
    }
    for (const [i, list] of history) {
      const line = flatResult.items[i];
      if (line.trace) line.trace.repricing = { requestedQuantity: Number(flatItems[i].quantity), passes: list, settled: !pending.includes(i) };
    }
  }
  const nonKitLines = flatResult.items.slice(0, nonKitItems.length);
  const componentLines = flatResult.items.slice(nonKitItems.length);
  componentLines.forEach((line, i) => { line.perKitQuantity = componentPerKit[i]; });

  // 2. Roll each kit's component results up into its header line.
  const kitLines = kitIndices.map((kitIndex) => {
    const kitItem = items[kitIndex];
    const plan = kitPlans.get(kitIndex);
    if (plan.failure) return plan.failure;

    const myLines = componentLines.filter((_, i) => componentOwner[i] === kitIndex);
    const traceBase = { kit: true, region, configVersion: config.version, ood: plan.ood, components: myLines };
    const failed = myLines.find((l) => l.status !== 'PRICED');
    if (failed) {
      return {
        partNumber: kitItem.partNumber,
        status: failed.status,
        missing: { reason: 'KIT_COMPONENT_UNRESOLVED', componentPartNumber: failed.partNumber, componentIssue: failed.missing },
        trace: traceBase,
      };
    }
    const currencies = [...new Set(myLines.map((l) => l.result.currency))];
    if (currencies.length > 1) {
      return { partNumber: kitItem.partNumber, status: 'MISSING', missing: { reason: 'KIT_CURRENCY_MISMATCH', currencies }, trace: traceBase };
    }

    // Header figures per KIT (one kit of the ordered quantity), then the header's own price unit.
    // A component line's own result.quantity may have been RAISED by an order rule (a MOLV in QUANTITY
    // mode) — that is a purchasing quantity for that line, not what the kit contains, so the roll-up
    // uses the BOM quantity; the raised figure stays visible in the component's own entry.
    const { landed, selling, marginPct } = rollUp(myLines.map((line) => ({ line, perKitQuantity: line.perKitQuantity })));
    let headerUnit = new Decimal(1);
    try { const u = new Decimal(kitItem.priceUnit === undefined || kitItem.priceUnit === null || kitItem.priceUnit === '' ? 1 : kitItem.priceUnit); if (u.isFinite() && u.gt(0)) headerUnit = u; } catch (e) { /* default 1 */ }
    const scaled = (d) => roundTotal(d.times(headerUnit), config.rounding).toString();
    return {
      partNumber: kitItem.partNumber,
      status: 'PRICED',
      result: {
        unitPrice: scaled(landed),
        currency: currencies[0],
        quantity: plan.headerQty.toNumber(),
        ...(headerUnit.eq(1) ? {} : { priceUnit: headerUnit.toString() }),
        ...(selling !== null ? { sellingPrice: scaled(selling), marginPct: marginPct.toDecimalPlaces(2).toString(), priceBy: 'KIT_COMPONENTS' } : {}),
      },
      trace: traceBase,
    };
  });

  const merged = [];
  let nonKitCursor = 0;
  let kitCursor = 0;
  for (let i = 0; i < items.length; i++) {
    merged.push(isKit.has(i) ? kitLines[kitCursor++] : nonKitLines[nonKitCursor++]);
  }
  return { items: merged };
}

/**
 * Real host systems (e.g. C4C) don't send our internal region code at all — they send a
 * customer's Origin of Data + salesOrg (see CLAUDE.md Decision Log, the C4C payload review),
 * and region-route config resolves that to a region. `payload.region` still wins whenever
 * the caller supplies it explicitly — same "explicit selection always wins" precedence used
 * everywhere else in this file (cost candidates, MROQ override) — so every existing caller
 * that already knows its region keeps working unchanged; this only fires when region is
 * omitted. Never a silent guess: an unresolvable (ood, salesOrg) is a typed 422, and a
 * resolved region always says how it got there (`region.derivedBy`), mirroring
 * `costCandidate.selectedBy`.
 */
function resolveRegion({ region, salesOrg, customerOod, priceDate }) {
  if (region) return { region, derivedBy: 'EXPLICIT' };
  if (!customerOod) return { region: null, derivedBy: null, reason: 'NO_REGION_OR_CUSTOMER_OOD' };
  const route = store.getEffectiveRegionRoute(customerOod, salesOrg, priceDate);
  if (!route) return { region: null, derivedBy: null, reason: 'NO_MATCHING_REGION_ROUTE' };
  return { region: route.region, derivedBy: `ROUTE:${customerOod}`, entityLabel: route.entityLabel };
}

/**
 * The whole pricing run as a plain function, shared by the neutral `price` action and the
 * C4C-compatible facade (`getCustomerPriceList`): returns { error: {status, message} } for
 * request-level problems or { body } with the normal response. Behavior is byte-identical
 * to the original handler — this is extraction, not change.
 */
/**
 * Part facts for a run. Live mode has no /pricing-facts endpoint on the gateway (costs come
 * from the BI price endpoint, charge amounts from supplier terms / region config), so the
 * facts start empty there instead of failing every call that needs them.
 */
async function loadFacts(args) {
  if (api6.mode === 'live') return { costs: {}, elements: {}, classification: {}, qtyBreaks: {}, fx: {}, itemAttributes: {}, priceLists: {} };
  return api6.getPricingFacts(args);
}

async function runPricing({ payload, userId }) {
  const { salesOrg = '*', purpose = 'INDICATIVE', items, instructions, hostSystem, hostObjectType, hostObjectId, customerId, customerOod, customer } = payload;
  const priceDate = payload.priceDate || todayIso();

  if (!Array.isArray(items) || items.length === 0) return { error: { status: 400, message: 'payload.items must be a non-empty array.' } };
  { const bad = validateRequestEnums({ purpose: payload.purpose, hostObjectType, priceDate: payload.priceDate }); if (bad) return { error: { status: 400, message: bad } }; }
  { const tooMany = tooManyItems(items); if (tooMany) return { error: { status: 413, message: tooMany } }; }

  // party-config is customerId's master data (territory/country/currency/ood); an explicit
  // payload.customerOod overrides its stored customerOod, same precedence pattern as every
  // other override in this file.
  const partyConfig = customerId ? store.getEffectivePartyConfig(customerId, priceDate) : null;
  const resolvedCustomerOod = customerOod || (partyConfig && partyConfig.customerOod) || null;

  const { region, derivedBy: regionDerivedBy, entityLabel, reason: regionUnresolvedReason } =
    resolveRegion({ region: payload.region, salesOrg, customerOod: resolvedCustomerOod, priceDate });
  if (!region) {
    return { error: { status: 400, message: `payload.region is required (or provide customerId/customerOod that resolves via region-route) — ${regionUnresolvedReason}.` } };
  }

  const config = hoistExceptions(store.getEffectiveAsOf(region, salesOrg, priceDate)); // a region's `exceptions` group is merged in
  if (!config) {
    return { error: { status: 422, message: `No effective config for region "${region}" / salesOrg "${salesOrg}" as of ${priceDate}.` } };
  }

  // Kit components need their own facts too (they're priced as full lines in their own
  // right), so fetch for every part number that will actually be priced, not just the
  // top-level request items.
  const allPartNumbers = items.flatMap((it) => (Array.isArray(it.components) ? it.components : [it]));
  // Live mode has no /pricing-facts endpoint: costs come from the BI price endpoint (see
  // priceWithKits) and charge amounts from the supplier terms / region config, so the facts
  // start empty instead of failing the whole run.
  const facts = await loadFacts({ region, salesOrg, items: allPartNumbers });

  const request = {
    context: { hostSystem: hostSystem || 'API', hostObjectType: hostObjectType || 'QUOTE', hostObjectId, purpose },
    party: {
      customerId,
      salesOrg,
      ood: resolvedCustomerOod,
      // Customer header: values the caller read from the customer master (payload.customer)
      // win over the stored party-config, the same explicit-selection precedence as elsewhere.
      territory: (customer && customer.salesTerritory) || (partyConfig ? partyConfig.territory : null),
      country: (customer && customer.countryCode) || (partyConfig ? partyConfig.customerCountry : null),
      currency: (customer && customer.currency) || (partyConfig ? partyConfig.customerCurrency : null),
      priceGroup: (customer && customer.priceGroup) || null,
      classCode: (customer && customer.classCode) || null,
      segment: (customer && customer.segmentCode) || null,
    },
    // The customer's business segment feeds the predefined-margin rules (China): per line, an
    // explicit item.segment wins.
    // The customer's sales territory feeds the rule table (Americas: Mexico); an explicit item.salesTerritory wins.
    items: items.map((it) => {
      const add = {};
      if (customer && customer.segmentCode && !it.segment) add.segment = customer.segmentCode;
      const territory = (customer && customer.salesTerritory) || (partyConfig ? partyConfig.territory : null);
      if (territory && !it.salesTerritory) add.salesTerritory = territory;
      // the sales organisation of the order feeds the rule table's Sales org column; an explicit item.salesOrg wins
      if (salesOrg && salesOrg !== '*' && !it.salesOrg) add.salesOrg = salesOrg;
      return Object.keys(add).length ? { ...it, ...add } : it;
    }),
    priceDate,
    instructions,
  };

  const result = await priceWithKits({
    region, salesOrg, priceDate, facts, config, request,
    biContext: { customerId, customerOod: resolvedCustomerOod, customer, hostObjectId, userId },
  });

  // An OPPORTUNITY is cost-only (owner spec 2026-11-24): the build-up result is returned as
  // landedCost and no price or margin field ever appears — nor will one ever be written back
  // to C4C for an opportunity. The trace stays: it's the cost derivation.
  const costOnly = (hostObjectType || 'QUOTE') === 'OPPORTUNITY';
  if (costOnly) {
    for (const line of result.items) {
      const stripPrice = (l) => {
        if (!l.result) return;
        const { unitPrice, sellingPrice, marginPct, priceBy, effectiveMarginPct, afterMarginCharges, ...rest } = l.result; // an opportunity never carries a price, a margin or the price-side charges
        l.result = { landedCost: unitPrice, ...rest };
      };
      stripPrice(line);
      // A kit's components live in its trace: a cost-only object must not leak a component price either.
      if (line.trace && Array.isArray(line.trace.components)) line.trace.components.forEach(stripPrice);
    }
  }

  // The calculation in words, straight off each line's trace (same texts the C4C write-back records):
  // cost / source / price / margin. Quote-only price + margin; a kit header has no single build-up to describe.
  const requested = (request && request.items) || [];
  result.items.forEach((line, i) => {
    if (line.status !== 'PRICED' || !line.result || !line.trace || !Array.isArray(line.trace.steps) || line.trace.kit) return;
    const asked = requested.length === result.items.length ? requested[i] : null;
    const e = describeLine(
      { trace: line.trace, result: line.result, quantity: line.result.quantity, priceUnit: line.result.priceUnit, additionalCost: asked && asked.additionalCost },
      { kind: costOnly ? 'OPPORTUNITY' : 'QUOTE' },
    );
    line.explanation = costOnly ? { cost: e.cost, source: e.source } : { cost: e.cost, source: e.source, ...(e.price ? { price: e.price } : {}), ...(e.margin ? { margin: e.margin } : {}) };
  });

  return {
    body: {
      config: { region: config.region, salesOrg: config.salesOrg, version: config.version, status: config.status, ...(config.fixedPriceUnit !== undefined && config.fixedPriceUnit !== null ? { fixedPriceUnit: Number(config.fixedPriceUnit) } : {}) },
      region: { value: region, derivedBy: regionDerivedBy, entityLabel: entityLabel || null },
      priceDate,
      api6Mode: api6.mode, // so the UI can say plainly when costs come from demo data, not the gateway
      requestedBy: userId,
      ...(costOnly ? { costOnly: true } : {}),
      ...result,
    },
  };
}

module.exports = (srv) => {
  // Every action that talks to C4C or API6 reports how long it took and where (`timing`: total ms + per kind of call), and
  // writes one log line — slowness is measured, not guessed. Only labels and milliseconds, never ids, filters or payloads.
  const reportTiming = (action, res, startedAt) => {
    if (!res || typeof res !== 'object') return res;
    const ms = Date.now() - startedAt;
    res.timing = { calls: [], ...(res.timing || {}), ms };
    logLine(action, res.timing);
    return res;
  };

  const TIMED = ['fetchC4cObject', 'fetchC4cProductDetails', 'fetchC4cOriginOfData', 'writeBackToC4C', 'listC4cItemIds', 'deleteC4cItems'];
  srv.before(TIMED, (req) => { req._tssStarted = Date.now(); });
  srv.after(TIMED, (res, req) => reportTiming(req.event, res, req._tssStarted || Date.now()));

  srv.on('price', async (req) => {
    const { value: out, timing } = await collect(() => runPricing({ payload: req.data.payload || {}, userId: req.user.id }));
    if (out.error) return req.reject(out.error.status, out.error.message);
    if ((req.data.payload || {}).includeTiming === true) out.body.timing = timing; // opt-in: API callers get no extra field
    logLine(`price (${(out.body.items || []).length} lines)`, timing);
    return out.body;
  });

  /**
   * C4C facade (owner decision 2026-11-24): the exact request/response contract the quote
   * and opportunity `retrivePriceBI` ABSL scripts already speak to the BI price service —
   * served here so PricingUnify can replace that service with only a WSO2 route change.
   * Top-level body is the raw ABSL payload ({requestorId, customer, item[]}), NOT wrapped
   * in `payload`. Errors come back as {status:"FAILED", message} with HTTP 200, matching
   * the ABSL's own Content-based error branches.
   */
  // C4C's ABSL only understands the answer's Content ("SUCCESS" / "FAILED"): ANY failure here — a
  // thrown error included — must come back as {status:'FAILED'} with HTTP 200, never a 500 whose
  // body the script cannot parse.
  const asFacadeFailure = (e) => ({ status: 'FAILED', message: `Pricing failed: ${(e && e.message) || e}` });

  srv.on('getCustomerPriceList', async (req) => {
    try {
      const translated = translateCustomerPriceListRequest(req.data || {}, { store, priceDate: todayIso() });
      if (translated.error) return { status: 'FAILED', message: translated.error };
      const out = await runPricing({ payload: translated.payload, userId: req.user.id });
      if (out.error) return { status: 'FAILED', message: out.error.message };
      return { status: 'SUCCESS', calculatedPriceList: renderCalculatedPriceList(out.body.items, translated.meta) };
    } catch (e) {
      return asFacadeFailure(e);
    }
  });

  srv.on('getPricePoints', async (req) => {
    try {
      const { originOfData, itemLongNumber, unitCode } = req.data || {};
      if (!isNonEmpty(originOfData) || !isNonEmpty(itemLongNumber)) {
        return { status: 'FAILED', message: 'originOfData and itemLongNumber are required.' };
      }
      const priceDate = todayIso();
      const route = store.getEffectiveRegionRoute(String(originOfData).trim(), '*', priceDate);
      if (!route) return { status: 'FAILED', message: `Cannot resolve a region from originOfData "${originOfData}".` };
      const partNumber = String(itemLongNumber).trim();
      const facts = await loadFacts({ region: route.region, salesOrg: '*', items: [{ partNumber }] });
      return { status: 'SUCCESS', pricePoints: buildPricePoints({ facts, partNumber, unitCode }) };
    } catch (e) {
      return asFacadeFailure(e);
    }
  });

  srv.on('fetchKitComponents', async (req) => {
    const payload = req.data.payload || {};
    const { kits, region, usedItemNos } = payload;
    if (!Array.isArray(kits) || kits.length === 0) return req.reject(400, 'payload.kits must be a non-empty array of { partNumber, ood?, itemNo? }.');
    if (kits.length > 50) return req.reject(413, 'payload.kits has more than 50 entries; split the request.');
    const regionOods = region ? store.listOodsForRegion(region, todayIso()) : [];
    const used = Array.isArray(usedItemNos) ? [...usedItemNos] : [];

    const out = [];
    for (const kit of kits) {
      const partNumber = kit && kit.partNumber ? String(kit.partNumber).trim() : '';
      if (!partNumber) { out.push({ partNumber: '', status: 'FAILED', message: 'partNumber is required.', components: [] }); continue; }
      const ood = (kit.ood && String(kit.ood).trim()) || (regionOods.length === 1 ? regionOods[0] : null);
      if (!ood) { out.push({ partNumber, status: 'OOD_UNKNOWN', message: 'The kit has no Origin of Data, so there is no ERP to fetch its components from.', components: [] }); continue; }

      const res = await api6.fetchKitComponents({ ood, partNumber, warehouse: kit.warehouse });
      // SAP-style numbering: header 10 -> 11, 12, 13 ...; numbers already used by other lines are skipped.
      const numbers = numberKitComponents(kit.itemNo, res.components.length, used);
      numbers.forEach((n) => { if (n !== null) used.push(n); });
      out.push({
        partNumber, ood, status: res.status, endpoint: res.endpoint, ...(res.message ? { message: res.message } : {}),
        components: res.components.map((c, i) => ({ ...c, itemNo: numbers[i] })),
      });
    }
    return { kits: out };
  });

  srv.on('searchC4cProducts', async (req) => {
    const { query, region } = req.data.payload || {};
    const q = String(query || '').trim();
    if (q.length < 2) return { status: 'OK', source: 'NONE', products: [] };

    const fromC4c = await currentC4c().searchProducts({ query: q });
    if (fromC4c.status === 'OK') return fromC4c;

    // C4C not connected (or the search errored) -> the region's local recorded catalog
    // answers instead, carrying the C4C message as `note` — never a silent empty list.
    try {
      const facts = await api6.getPricingFacts({ region: region || 'EUROPE', salesOrg: '*', items: [] });
      const upper = q.toUpperCase();
      const products = Object.keys(facts.costs || {})
        .filter((part) => part.toUpperCase().includes(upper))
        .sort()
        .slice(0, 10)
        .map((part) => ({ id: part, description: '' }));
      return { status: 'OK', source: 'LOCAL_CATALOG', note: fromC4c.message, products };
    } catch {
      return { status: 'OK', source: 'LOCAL_CATALOG', note: fromC4c.message, products: [] };
    }
  });

  srv.on('fetchC4cProductDetails', async (req) => {
    const { partNumbers, region, salesOrg } = req.data.payload || {};
    const res = await currentC4c().fetchProductDetails({ partNumbers: Array.isArray(partNumbers) ? partNumbers : [], fresh: !!(req.data.payload || {}).fresh });
    if (res.status !== 'OK') return res;

    // Raw ERP stock class (ProductSales.StockClass, per sales org) -> canonical MTS/NonMTS
    // through the region's OWN stockClassMap — config, never a guess. Anything that can't be
    // resolved is said so (stockClassNote), never silently defaulted.
    let map = null;
    try { map = (region && store.getEffectiveAsOf(region, salesOrg || '*', todayIso()) || {}).stockClassMap || null; } catch (e) { map = null; }
    for (const product of Object.values(res.products)) {
      product.productCategory = (product.categories || []).length === 1 ? product.categories[0] : ''; // several categories = not guessed
      delete product.categories;
      // ProductSales is only read when `read.productSalesExpand` is on (off by default: heavy, and the screen takes the
      // stock class from the Origin of Data rules). Nothing read = nothing to resolve, and no note about it.
      if ((product.sales || []).length > 0) {
        const resolved = resolveProductStockClass(product.sales, { salesOrg, map });
        if (resolved.stockClassRaw) product.stockClassRaw = resolved.stockClassRaw;
        if (resolved.stockClass) product.stockClass = resolved.stockClass;
        if (resolved.note) product.stockClassNote = resolved.note;
      }
      delete product.sales;
    }
    return res;
  });

  srv.on('fetchC4cOriginOfData', async (req) => {
    const { items, region, salesOrg } = req.data.payload || {};
    // A line without an Origin of Data (a manually added one) gets its region's own origin —
    // only when exactly one origin routes to that region (EUROPE -> SAP); otherwise it stays
    // blank. The UI shows the value it was given (`ood` in the answer), never a silent change.
    const regionOods = region ? store.listOodsForRegion(region, todayIso()) : [];
    const defaultOod = regionOods.length === 1 ? regionOods[0] : '';
    const lines = (Array.isArray(items) ? items : []).map((l) => (String(l.ood || '').trim() ? l : { ...l, ood: defaultOod, oodDefaulted: !!defaultOod }));
    const rows = await currentC4c().fetchOriginOfDataRows({ partNumbers: lines.map((l) => l.partNumber), fresh: !!(req.data.payload || {}).fresh });
    if (rows.status !== 'OK') return rows;

    let map = null;
    let pricingRules = null;
    let pricingDefaultWarehouse = null;
    let pricingFallback = null;
    let pricingCustomWarehouse = null;
    try {
      const cfg = (region && store.getEffectiveAsOf(region, salesOrg || '*', todayIso())) || {};
      map = cfg.stockClassMap || null;
      pricingRules = cfg.stockClassRules || null;
      pricingDefaultWarehouse = cfg.defaultWarehouse || null;
      pricingFallback = cfg.originFallback || null;
      pricingCustomWarehouse = cfg.customProductWarehouse || null;
    } catch (e) { map = null; pricingRules = null; pricingDefaultWarehouse = null; pricingFallback = null; pricingCustomWarehouse = null; }
    // The stock-class rule belongs to the part's ORIGIN of data, not to the quote's region: a
    // China / Americas / India quote buying a SAP-sourced part must get the Europe (SAP) answer.
    // So the rules come from the region that owns the line's Origin of Data (via region-route,
    // e.g. SAP -> EUROPE), falling back to the pricing region's own.
    const rulesForOod = (ood) => stockClassRulesForOod({ store, ood, pricingRules, date: todayIso() });
    const results = lines.map((ownLine) => {
      const pickOpts = { knownStockClasses: map ? new Set(Object.keys(map)) : null };
      let line = ownLine;
      let picked = pickOriginOfData(rows, line, pickOpts);
      // The part has no record at the origin the line was given automatically (SMA for an Americas quote): it moves to the first
      // fallback origin that does have one (config: region-config.originFallback, e.g. SAP) with that origin's warehouse and stock-type
      // rules. Only a line whose origin was filled in HERE (blank when added) moves - an origin the user typed or C4C holds never changes.
      let oodFallback = null;
      // A CUSTOM-PRODUCT line (the placeholder article has no record in C4C): never moved to the fallback origin - it quotes at the
      // quoting region's own origin with that region's custom-product warehouse (config: region-config.customProductWarehouse).
      if (ownLine.custom) {
        const res0 = { partNumber: ownLine.partNumber, ood: ownLine.ood || '', oodDefaulted: !!ownLine.oodDefaulted, custom: true, ...picked };
        delete res0.supplierNote; delete res0.warehouseNote; // 'no record' is expected for a custom article, not a problem to report
        const sc0 = stockClassFromPicked(picked, map, { rules: rulesForOod(ownLine.ood), ood: ownLine.ood });
        if (sc0.stockClass) { res0.stockClass = sc0.stockClass; res0.stockClassBy = sc0.stockClassBy; }
        if (!String(ownLine.warehouse || '').trim()) {
          const w = customProductWarehouseForOod({ store, ood: ownLine.ood, pricingWarehouse: pricingCustomWarehouse, date: todayIso() });
          if (w) { res0.warehouse = w; res0.warehouseBy = 'CUSTOM_PRODUCT'; }
        }
        return res0;
      }
      const triedOods = [ownLine.ood];
      if (ownLine.oodDefaulted && lacksRecord(picked)) {
        for (const fb of originFallbackForOod({ store, ood: ownLine.ood, pricingFallback, date: todayIso() })) {
          if (String(fb).toUpperCase() === String(ownLine.ood).toUpperCase()) continue;
          triedOods.push(fb);
          const candidate = pickOriginOfData(rows, { ...ownLine, ood: fb }, pickOpts);
          if (!hasRecord(candidate)) continue;
          line = { ...ownLine, ood: fb, warehouse: '' }; // the own origin's warehouse means nothing at the new one
          picked = candidate;
          oodFallback = { from: ownLine.ood, to: fb };
          break;
        }
      }
      const res = { partNumber: line.partNumber, ood: line.ood || '', oodDefaulted: !!line.oodDefaulted, ...(oodFallback ? { oodFallback } : {}), ...picked };
      // No supplier AND no warehouse record at the line's origin (nor at any fallback origin tried): the line cannot be completed or priced.
      // Say where the part DOES exist (other origins), so the user can remove the line or re-enter it with the right origin - never silent.
      if (!hasRecord(picked)) {
        const norm = (v) => String(v === undefined || v === null ? '' : v).trim().replace(/^0+(?=.)/, '').toUpperCase();
        const seen = new Map();
        for (const list of [rows.suppliers, rows.warehouses, rows.spus]) {
          for (const x of list || []) { if (x.partNumber === line.partNumber && norm(x.ood)) seen.set(norm(x.ood), String(x.ood).trim()); }
        }
        res.noRecord = true;
        res.triedOods = triedOods.filter(Boolean);
        res.otherOods = [...seen.entries()].filter(([k]) => !res.triedOods.some((t) => norm(t) === k)).map(([, v]) => v).sort();
      }
      // Stock class: see stockClassFromPicked (region rules on Origin of Data + strategy group).
      const sc = stockClassFromPicked(picked, map, { rules: rulesForOod(line.ood), ood: line.ood });
      if (sc.stockClass) res.stockClass = sc.stockClass;
      if (sc.stockClassBy) res.stockClassBy = sc.stockClassBy;
      // Warehouse (owner rule): preferred warehouse, else the region's default (Europe 1020) —
      // only for a line that has none of its own.
      if (!String(line.warehouse || '').trim()) {
        const wh = warehouseFromPicked(picked, defaultWarehouseForOod({ store, ood: line.ood, pricingDefault: pricingDefaultWarehouse, date: todayIso() }));
        if (wh.warehouse) { res.warehouse = wh.warehouse; res.warehouseBy = wh.warehouseBy; }
      }
      if (sc.note) res.stockClassNote = sc.note;
      // SPU (ship pack unit) of the part at the line's Origin of Data: shown as a warning when the quantity is below it (no price effect).
      const zeros = (v) => String(v || '').trim().replace(/^0+(?=\d)/, '');
      const spuRow = (rows.spus || []).find((x) => x.partNumber === line.partNumber && zeros(x.ood) === zeros(line.ood));
      if (spuRow && (spuRow.spu || spuRow.spuLarge)) res.spu = { qty: spuRow.spu || 0, large: spuRow.spuLarge || 0, uom: spuRow.uom || '' };
      return res;
    });
    return { status: 'OK', results, ...(rows.spuNote ? { spuNote: rows.spuNote } : {}), ...(rows.timing ? { timing: rows.timing } : {}) };
  });

  // "Where this part is sourced": every Origin of Data of ONE part with its warehouses and suppliers (the product screen's Warehouse /
  // Supplier tab), the line's own choice marked. Read-only and asked ON DEMAND only (the screen calls it when the user opens that
  // section) - never as part of loading, calculating or looking up lines.
  srv.on('fetchC4cPartSourcing', async (req) => {
    const p = req.data.payload || {};
    const part = String(p.partNumber || '').trim();
    if (!part) return req.reject(400, 'payload.partNumber is required.');
    const rows = await currentC4c().fetchOriginOfDataRows({ partNumbers: [part], fresh: p.fresh === true });
    if (rows.status !== 'OK') return rows;
    return { status: 'OK', partNumber: part, origins: describePartSourcing(rows, part, { ood: p.ood, warehouse: p.warehouse, supplier: p.supplier }),
      ...(rows.spuNote ? { spuNote: rows.spuNote } : {}), ...(rows.timing ? { timing: rows.timing } : {}) };
  });

  srv.on('fetchC4cObject', async (req) => {
    const payload = req.data.payload || {};
    const res = await currentC4c().fetchObjectItems({
      objectType: payload.objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE',
      objectId: payload.objectId,
      // Two-step load (the screen's way): items first, the slow customer read afterwards in the background (customerOnly).
      // Callers that send neither flag get everything in one answer, as before.
      withCustomer: payload.withCustomer !== false,
      customerOnly: payload.customerOnly === true,
      fresh: payload.fresh === true,
    });

    // Bonus from the real tenant data: items carry OriginOfDataID (e.g. SMA), so the pricing
    // region can be derived through the same region-route table the pricing API uses — the
    // UI sets it automatically, derivation named, never a silent guess.
    if (res.status === 'OK') {
      if (res.customer) res.customer.userIdentifier = String((req.user && req.user.id) || '');
      // The line items' Origin of Data wins; with none on the lines, the customer's own does.
      // The pricing region follows the quote's SALES ORGANISATION (a TSS China quote is a China quote even when its parts come
      // from Europe — owner 2026-12-15); the lines' Origin of Data stays a per-line attribute (cost source, stock rules). A
      // sales organisation that is not in the routing table falls back to the Origin of Data, and says so.
      const salesOrg = (res.header && res.header.salesOrg) || '';
      const bySalesOrg = salesOrg ? store.getEffectiveRegionRoute('*', salesOrg, todayIso()) : null;
      if (bySalesOrg) {
        res.region = { value: bySalesOrg.region, derivedBy: `SALES_ORG:${salesOrg}`, entityLabel: bySalesOrg.entityLabel || null };
      } else {
        const ood = (res.items.find((it) => it.ood) || {}).ood || (res.customer && res.customer.originOfData) || '';
        const route = ood ? store.getEffectiveRegionRoute(ood, '*', todayIso()) : null;
        res.region = route ? { value: route.region, derivedBy: `ROUTE:${ood}`, entityLabel: route.entityLabel || null,
          ...(salesOrg ? { note: `Sales organisation ${salesOrg} is not in the routing table - the region follows the Origin of Data.` } : {}) } : null;
      }
    }
    return res;
  });

  srv.on('writeBackToC4C', async (req) => {
    const payload = req.data.payload || {};
    const { objectType, objectId, items } = payload;
    if (!Array.isArray(items) || items.length === 0) return req.reject(400, 'payload.items must be a non-empty array.');
    if (require('./lib/write-job').running({ objectType: objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE', objectId })) return req.reject(409, 'A background write to this object is still running. Wait until it has finished.');
    return currentC4c().writeBack({
      objectType: objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE',
      objectId,
      items,
      user: req.user.id, // PricedBy_SDK is always the logged-in user, never caller-supplied
    });
  });

  // Background write-back: the server runs the chunked write itself (srv/lib/write-job.js); the screen polls.
  const writeJobs = require('./lib/write-job');
  const kindOf = (t) => (t === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE');
  const mayRead = (req, job) => job && (job.user === req.user.id || req.user.is('PricingAdmin'));
  const jobView = (j) => { const { user, ...rest } = j; return rest; };
  srv.on('startWriteBack', async (req) => {
    const { objectType, objectId, items } = req.data.payload || {};
    if (!objectId) return req.reject(400, 'payload.objectId is required.');
    if (!Array.isArray(items) || items.length === 0) return req.reject(400, 'payload.items must be a non-empty array.');
    if (items.length > 500) return req.reject(413, 'At most 500 lines per write.');
    const { job, alreadyRunning } = writeJobs.start({ c4c: currentC4c(), objectType: kindOf(objectType), objectId, items, user: req.user.id });
    if (alreadyRunning && !mayRead(req, job)) return req.reject(409, 'A write to this object is already running (started by another user).');
    return { ...jobView(job), alreadyRunning };
  });
  srv.on('getWriteBackJob', async (req) => {
    const job = writeJobs.get(String((req.data.payload || {}).jobId || ''));
    if (!job) return { status: 'UNKNOWN', message: 'This write is no longer known to the server (it was restarted or the result expired). What C4C accepted is written; press Write Back again to continue.' };
    if (!mayRead(req, job)) return req.reject(403, 'Forbidden');
    return jobView(job);
  });
  srv.on('findWriteBackJob', async (req) => {
    const { objectType, objectId } = req.data.payload || {};
    const job = writeJobs.find({ objectType: kindOf(objectType), objectId });
    if (!job) return { status: 'NONE' };
    // another user's running write only tells that the object is locked (no line details)
    if (!mayRead(req, job)) return job.finishedAt ? { status: 'NONE' } : { status: 'RUNNING', lockedByOther: true, total: job.total, done: job.done, estimateSeconds: job.estimateSeconds, elapsedMs: job.elapsedMs };
    return jobView(job);
  });

  // The item numbers C4C holds now (cheap read) — lets the screen drop lines that were deleted in the C4C Products tab.
  srv.on('listC4cItemIds', async (req) => {
    const { objectType, objectId } = req.data.payload || {};
    return currentC4c().listItemIds({ objectType: objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE', objectId });
  });

  // The user removed lines in the app and confirmed that they are deleted in C4C too.
  srv.on('deleteC4cItems', async (req) => {
    const { objectType, objectId, itemIds } = req.data.payload || {};
    if (!Array.isArray(itemIds) || itemIds.length === 0) return req.reject(400, 'payload.itemIds must be a non-empty array.');
    if (itemIds.length > 200) return req.reject(413, 'At most 200 items per request.');
    if (require('./lib/write-job').running({ objectType: objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE', objectId })) return req.reject(409, 'A background write to this object is still running. Wait until it has finished.');
    return currentC4c().deleteItems({ objectType: objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE', objectId, itemIds });
  });

  // Viewer for everyone who is authenticated, unless TSS_VIEWER_FOR_ALL=false (then the PricingViewer role is required).
  srv.before('*', (req) => {
    if (req.event === 'me') return;
    if (!require('./lib/environment').viewerForAll() && !req.user.is('PricingViewer')) return req.reject(403, 'Forbidden');
  });

  srv.on('me', (req) => ({
    id: req.user.id,
    environment: require('./lib/environment').name(),
    configEditable: require('./lib/environment').configEditable(),
    roles: {
      PricingViewer: req.user.is('PricingViewer') || require('./lib/environment').viewerForAll(),
      PricingAdmin: req.user.is('PricingAdmin'),
    },
  }));

  /**
   * Real-world flow: a user adds the items to price, the host system calls C4C to resolve
   * each item's attributes (supplier, stock class, supplier country, warehouse), shows them
   * up front, THEN prices using those attributes plus the region's rules. This endpoint is
   * that first step, standing in for the C4C call — a pure preview, no price() call at all,
   * so the calculator can populate a line's attributes before the user ever clicks "price."
   * A real API caller does the same two-call dance itself (resolve attributes, then call
   * `price` with them already filled in) — `price` doesn't call this internally, since in
   * production a caller has always already resolved these before reaching it.
   */
  srv.on('fetchItemAttributes', async (req) => {
    const payload = req.data.payload || {};
    const { salesOrg = '*', items, customerId, customerOod } = payload;
    const priceDate = payload.priceDate || todayIso();

    if (!Array.isArray(items) || items.length === 0) return req.reject(400, 'payload.items must be a non-empty array.');
    { const bad = validateRequestEnums({ priceDate: payload.priceDate }); if (bad) return req.reject(400, bad); }
    { const tooMany = tooManyItems(items); if (tooMany) return req.reject(413, tooMany); }

    const partyConfig = customerId ? store.getEffectivePartyConfig(customerId, priceDate) : null;
    const resolvedCustomerOod = customerOod || (partyConfig && partyConfig.customerOod) || null;

    const { region, derivedBy: regionDerivedBy, entityLabel, reason: regionUnresolvedReason } =
      resolveRegion({ region: payload.region, salesOrg, customerOod: resolvedCustomerOod, priceDate });
    if (!region) {
      return req.reject(400, `payload.region is required (or provide customerId/customerOod that resolves via region-route) — ${regionUnresolvedReason}.`);
    }

    const config = hoistExceptions(store.getEffectiveAsOf(region, salesOrg, priceDate)); // a region's `exceptions` group is merged in
    if (!config) {
      return req.reject(422, `No effective config for region "${region}" / salesOrg "${salesOrg}" as of ${priceDate}.`);
    }

    const facts = await loadFacts({ region, salesOrg, items });
    const workingItems = items.map((it) => ({ ...it }));
    materializeLineFacts(facts, workingItems, 'A');
    applyItemAttributesFromFacts(facts, workingItems);
    applySupplierOverrides(facts, workingItems, priceDate);
    applyStockClassNormalization(facts, workingItems, config);

    const attributes = {};
    const lines = [];
    for (const item of workingItems) {
      const resolved = {
        supplier: item.supplier || null,
        supplierCountry: item.supplierCountry || null,
        warehouse: item.warehouse || null,
        stockClass: item.stockClass || null,
        stockClassError: item.stockClassError || null,
      };
      lines.push({ partNumber: item.partNumber, ...resolved }); // one entry per requested line, in order
      attributes[item.partNumber] = resolved;                   // by part number: the last line of a repeated part wins here
    }

    return {
      region: { value: region, derivedBy: regionDerivedBy, entityLabel: entityLabel || null },
      attributes,
      lines,
    };
  });
};
