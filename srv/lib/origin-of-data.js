'use strict';

const stripZeros = (v) => String(v === undefined || v === null ? '' : v).trim().replace(/^0+(?=.)/, '');

/**
 * Pick the supplier and warehouse record that apply to ONE quote line from the neutral rows of
 * the custom OriginOfData BO. Pure — no I/O. Mirrors C4C's own getSupplierInformation lookup
 * (material -> the node of the line's Origin of Data, leading zeros stripped -> Supplier node
 * whose own Origin of Data equals it) and never guesses: ambiguity comes back as a typed note.
 *   suppliers:  [{partNumber, ood, parentOod, supplierId, externalId, name, isDefault}]
 *   warehouses: [{partNumber, ood, warehouseId, stockClassRaw, leadTime, country, preferred}]
 *   line:       { partNumber, ood }   (the line's warehouse plays no part in stock class)
 *   knownStockClasses: optional Set of raw classes the region's stockClassMap knows
 */
function pickOriginOfData({ suppliers, warehouses }, line, { knownStockClasses } = {}) {
  const part = String(line.partNumber || '').trim();
  const ood = stripZeros(line.ood);
  const out = {};
  if (!part || !ood) { out.note = 'NO_ORIGIN_OF_DATA_ON_LINE'; return out; }

  // ---- supplier ----
  const candidates = (suppliers || []).filter((s) =>
    s.partNumber === part && stripZeros(s.parentOod) === ood && stripZeros(s.ood) === ood && (s.supplierId || s.externalId));
  if (candidates.length === 0) {
    out.supplierNote = 'NO_SUPPLIER_IN_C4C';
  } else {
    let chosen = null;
    if (candidates.length === 1) chosen = candidates[0];
    else {
      const defaults = candidates.filter((s) => s.isDefault);
      if (defaults.length === 1) chosen = defaults[0];
      else out.supplierNote = `AMBIGUOUS_SUPPLIER:${candidates.map((s) => s.supplierId || s.externalId).join('/')}`;
    }
    if (chosen) out.supplier = { id: chosen.supplierId, externalId: chosen.externalId, name: chosen.name };
  }

  // ---- stock class (and lead time / country) from the node's warehouse ----
  // Exactly as C4C's retrivePriceBI does: the PREFERRED warehouse of the Origin-of-Data node,
  // else the first warehouse carrying a usable stock class. The LINE's own warehouse is NOT
  // used for this (the script ignores it; it only defaults that field by country). "Usable" =
  // a raw class the region's stockClassMap knows (config), so no class codes live in code.
  const rows = (warehouses || []).filter((w) => w.partNumber === part && stripZeros(w.ood) === ood);
  const preferred = rows.find((w) => w.preferred);
  const wh = preferred || rows.find((w) => w.stockClassRaw && (!knownStockClasses || knownStockClasses.has(w.stockClassRaw))) || null;
  const prefRow = rows.find((w) => w.preferred);
  if (prefRow) out.preferredWarehouse = prefRow.warehouseId;
  if (!wh) {
    out.warehouseNote = rows.length === 0 ? 'NO_WAREHOUSE_IN_C4C' : 'NO_USABLE_STOCK_CLASS';
  } else {
    out.stockClassWarehouse = wh.warehouseId;
    if (wh.stockClassRaw) out.stockClassRaw = wh.stockClassRaw;
    if (wh.strategyCode) { out.strategyGroupCode = wh.strategyCode; out.strategyGroupDesc = wh.strategyDesc || ''; }
    if (wh.leadTime) out.leadTime = wh.leadTime;
    if (wh.country) out.country = wh.country;
  }
  return out;
}

/**
 * Canonical stock class for a picked record — or a typed reason why not. Pure.
 *   1. Region `stockClassRules` (owner's golden rule): a rule set COVERS an Origin of Data when
 *      some rule names it (Europe's names SAP). For a covered origin the first rule matching
 *      the line's Origin of Data AND the part's strategy group wins, else the set's default
 *      (SAP + Z4 = MTS, SAP + anything else = NonMTS). Origins no rule names are NOT touched by
 *      it — other origins buy from SAP, not the other way round. Applied only when a warehouse
 *      record was found (nothing to classify otherwise — never the default by accident).
 *   2. Otherwise (every non-SAP origin): the raw StockClass of the preferred warehouse goes through
 *      the region's stockClassMap — exactly what C4C's retrivePriceBI does for non-SAP nodes ("for
 *      other nodes the raw class is used"). The strategy group is NOT consulted here: it only
 *      matters for SAP, where the warehouse StockClass is not what C4C sends (the Z8 case) and the
 *      rule set above decides. (An earlier version held every part that had a strategy group as
 *      STRATEGY_GROUP_RULE_PENDING — that blocked all India / China / Americas parts needlessly.)
 */
function stockClassFromPicked(picked, map, { rules, ood } = {}) {
  const covered = rules && (rules.rules || []).some((r) => stripZeros(r.ood) === stripZeros(ood));
  if (covered) {
    if (!picked.stockClassWarehouse) return {};
    const code = picked.strategyGroupCode || '';
    const hit = (rules.rules || []).find((r) => stripZeros(r.ood) === stripZeros(ood) && r.strategyCode === code);
    return { stockClass: hit ? hit.stockClass : rules.default, stockClassBy: hit ? `RULE:${hit.ood}/${hit.strategyCode}` : 'RULE:DEFAULT' };
  }
  if (!picked.stockClassRaw) return {};
  if (!map) return { note: 'NO_STOCK_CLASS_MAP_FOR_REGION' };
  if (Object.prototype.hasOwnProperty.call(map, picked.stockClassRaw)) return { stockClass: map[picked.stockClassRaw] };
  return { note: `UNMAPPED:${picked.stockClassRaw}` };
}

/**
 * The warehouse a line gets (owner rule): the part's PREFERRED warehouse from its Origin-of-Data
 * record, otherwise the region's configured default (Europe: 1020). Pure. No preferred warehouse
 * and no default = nothing (never invented).
 */
function warehouseFromPicked(picked, defaultWarehouse) {
  if (picked && picked.preferredWarehouse) return { warehouse: picked.preferredWarehouse, warehouseBy: 'PREFERRED' };
  if (defaultWarehouse) return { warehouse: String(defaultWarehouse), warehouseBy: 'DEFAULT' };
  return {};
}

/** The default warehouse of the region that OWNS the line's Origin of Data (SAP -> EUROPE),
 *  falling back to the pricing region's own — same lookup as the stock-class rules. */
function defaultWarehouseForOod({ store, ood, pricingDefault, date }) {
  try {
    const key = stripZeros(ood);
    const route = key ? store.getEffectiveRegionRoute(key, '*', date) : null;
    const owner = route ? store.getEffectiveAsOf(route.region, '*', date) : null;
    return (owner && owner.defaultWarehouse) || pricingDefault || null;
  } catch (e) {
    return pricingDefault || null;
  }
}

/**
 * The origins a line may move to when its part has no record at its own Origin of Data (region-config.originFallback, e.g. ["SAP"]
 * for the Americas). Taken from the region that OWNS the line's origin (SMA -> AMERICAS), falling back to the pricing region's own.
 */
function originFallbackForOod({ store, ood, pricingFallback, date }) {
  const clean = (l) => (Array.isArray(l) ? l.map((x) => String(x || '').trim()).filter(Boolean) : []);
  try {
    const key = stripZeros(ood);
    const route = key ? store.getEffectiveRegionRoute(key, '*', date) : null;
    const owner = route ? store.getEffectiveAsOf(route.region, '*', date) : null;
    return clean((owner && owner.originFallback) || pricingFallback);
  } catch (e) {
    return clean(pricingFallback);
  }
}

/** The warehouse a custom-product line gets (region-config.customProductWarehouse of the region that owns the line's origin,
 *  else the pricing region's own). Nothing configured = nothing (never invented). */
function customProductWarehouseForOod({ store, ood, pricingWarehouse, date }) {
  try {
    const key = stripZeros(ood);
    const route = key ? store.getEffectiveRegionRoute(key, '*', date) : null;
    const owner = route ? store.getEffectiveAsOf(route.region, '*', date) : null;
    return (owner && owner.customProductWarehouse) || pricingWarehouse || null;
  } catch (e) {
    return pricingWarehouse || null;
  }
}

/** True when the picked record shows the part is not really there at that origin: no supplier row and/or no warehouse row in C4C
 *  (C4C's own price script switches such a line to the SAP node). An AMBIGUOUS supplier is a record that exists - not a gap. */
function lacksRecord(picked) {
  return picked.supplierNote === 'NO_SUPPLIER_IN_C4C' || picked.warehouseNote === 'NO_WAREHOUSE_IN_C4C';
}

/** True when the picked record has something to use (a supplier, or a warehouse record). */
function hasRecord(picked) {
  return !(picked.supplierNote === 'NO_SUPPLIER_IN_C4C' && picked.warehouseNote === 'NO_WAREHOUSE_IN_C4C');
}

/**
 * The stock-class rules that apply to a line: those of the region that OWNS the line's Origin
 * of Data (via region-route, e.g. SAP -> EUROPE), so a China / Americas / India quote buying a
 * SAP-sourced part gets the Europe answer; falling back to the pricing region's own rules.
 */
function stockClassRulesForOod({ store, ood, pricingRules, date }) {
  try {
    const key = stripZeros(ood);
    const route = key ? store.getEffectiveRegionRoute(key, '*', date) : null;
    const owner = route ? store.getEffectiveAsOf(route.region, '*', date) : null;
    return (owner && owner.stockClassRules) || pricingRules || null;
  } catch (e) {
    return pricingRules || null;
  }
}

/**
 * Everything C4C holds for ONE part, grouped by Origin of Data (the structure of the product screen's Warehouse / Supplier tab),
 * with what the given line uses marked. Pure - no I/O, nothing guessed: a column the tenant does not deliver stays blank.
 *   rows: { suppliers, warehouses, spus } as returned by the C4C adapter; line: { ood, warehouse, supplier }
 */
function describePartSourcing(rows, partNumber, line = {}) {
  const part = String(partNumber || '').trim();
  const norm = stripZeros;
  const oods = [];
  const note = (o) => { const k = norm(o); if (k && !oods.some((x) => norm(x) === k)) oods.push(String(o).trim()); };
  const own = (list) => (list || []).filter((x) => x.partNumber === part);
  own(rows.spus).forEach((x) => note(x.ood));
  own(rows.warehouses).forEach((x) => note(x.ood));
  own(rows.suppliers).forEach((x) => note(x.ood));
  const lineOod = norm(line.ood);
  const origins = oods.map((ood) => {
    const key = norm(ood);
    const node = own(rows.spus).find((x) => norm(x.ood) === key) || {};
    const warehouses = own(rows.warehouses).filter((w) => norm(w.ood) === key).map((w) => ({
      id: w.warehouseId, preferred: !!w.preferred, stockClassRaw: w.stockClassRaw || '', strategyCode: w.strategyCode || '',
      strategyDesc: w.strategyDesc || '', leadTime: w.leadTime || '', country: w.country || '',
      used: key === lineOod && !!line.warehouse && norm(w.warehouseId) === norm(line.warehouse),
    }));
    // Suppliers exactly as the lookup reads them (the node's own supplier rows: own and parent origin equal).
    const suppliers = own(rows.suppliers).filter((x) => norm(x.ood) === key && norm(x.parentOod) === key && (x.supplierId || x.externalId)).map((x) => ({
      id: x.supplierId || '', externalId: x.externalId || '', name: x.name || '', isDefault: !!x.isDefault,
      used: key === lineOod && !!line.supplier && norm(x.supplierId) === norm(line.supplier),
    }));
    return {
      ood, used: key === lineOod, shortNumber: node.shortNumber || '', stockType: node.stockType || '', uom: node.uom || '',
      spu: node.spu || 0, spuLarge: node.spuLarge || 0, warehouses, suppliers,
    };
  });
  return origins;
}

module.exports = {
  describePartSourcing, pickOriginOfData, stockClassFromPicked, stockClassRulesForOod, warehouseFromPicked, defaultWarehouseForOod, originFallbackForOod, lacksRecord, hasRecord, customProductWarehouseForOod };
