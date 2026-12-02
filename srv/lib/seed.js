const { store } = require('./store');
const environment = require('./environment');

const HUMAN_PROVENANCE = { source: 'HUMAN', authoredBy: 'seed@tss.example', authoredAt: '2026-08-01T00:00:00Z' };

/**
 * Synthetic Europe-shaped region-wide default config, not real TSS rates — matches
 * engine-core's own test fixture and api6-client's recorded europe-default.json, so the
 * whole stack prices the same known numbers end to end. Real region configs land via a
 * real config-authoring flow once finance-verified rates exist.
 */
/**
 * The line-level "Additional Cost" selector, as one shared table for every region (2026-12-02): flag 0 = hand the cost back
 * 1:1 (nothing is added), 1 = markup + landed cost + pick. This is what makes pricing REPEATABLE: C4C resets the flag to 0
 * after a fetch because the stored cost already contains the add-ons, so a line re-opened from C4C (flag 0, stored landed
 * cost as its cost) must come back unchanged — which needs every region to honour the flag, not only EUROPE. `tariff` is
 * kept in the table only because C4C's option 4 is still named "...No tariff"; there is no tariff step any more, so options
 * 1 and 4 price alike. Option 3 = 0 and option 5 = 1 (owner, 2026-12-02).
 */
const ADDITIONAL_COST_MAP = {
  0: { markup: false, landedCost: false, tariff: false, pick: false }, // "0 - Nothing to add"
  1: { markup: true, landedCost: true, tariff: true, pick: true }, // "1 - Landed cost & Markup"
  2: { markup: true, landedCost: false, tariff: false, pick: false }, // "2 - Markup only"
  3: { markup: false, landedCost: false, tariff: false, pick: false }, // "3 - No Landed cost and Pick" — owner 2026-12-02: no scenario for it, it goes out as 0 (as C4C's own script sends it)
  4: { markup: true, landedCost: true, tariff: false, pick: true }, // "4 - Landed cost & Markup, No tariff"
  5: { markup: true, landedCost: true, tariff: true, pick: true }, // "5 - Recalculation" — owner 2026-12-02: the same as 1
};

function seed() {
  seedRegionConfig();
  seedChinaRegionConfig();
  seedIndiaRegionConfig();
  seedAmericasRegionConfig();
  if (environment.seedDemo()) seedSupplierConfigs(); // demo suppliers: QUA only (real terms come from config/supplier-config.json)
  seedRegionRoutes();
  if (environment.seedDemo()) seedPartyConfigs();
}

function seedRegionConfig() {
  if (store.listVersions('EUROPE', '*').length > 0) return; // idempotent — safe to call more than once
  store.saveVersion({
    region: 'EUROPE',
    salesOrg: '*',
    version: '2026.08.0',
    status: 'ACTIVE',
    supersedes: null,
    validFrom: '2026-08-01',
    validTo: null,
    resolution: [{ id: 'RES_MOVING_AVG', stockClass: 'MTS', costBasis: 'MOVING_AVG', provenance: HUMAN_PROVENANCE }],
    // Non-MTS's real cost source is PIR (Purchase Info Record) data — downloaded from SAP ERP
    // but held for consumption in BI, tagged CCD — so it's tried first for Non-MTS parts,
    // ahead of the original C4C/ERP/CCD/CCP order everything else (including MTS) still uses.
    costAccessSequence: {
      NonMTS: ['CCD', 'C4C', 'ERP', 'CCP'],
      '*': ['C4C', 'ERP', 'CCD', 'CCP'],
    },
    // Normalizes this region's raw ERP stock-class codes into the two canonical buckets
    // buildUp `when` conditions can branch on — see srv/pricing-service.js's
    // applyStockClassNormalization and engine-core/src/kernel.js.
    stockClassMap: { MTS: 'MTS', 'MTS-Z': 'MTS', 'MTS-2C': 'MTS', OMT: 'NonMTS', SMT: 'NonMTS', CMT: 'NonMTS', MTO: 'NonMTS', MTC: 'NonMTS' },
    // Owner's golden rule (2026-11-24): origin SAP + strategy Z4 = MTS, SAP + anything else = NonMTS. Applies to SAP-sourced parts in every region; other origins are untouched.
    stockClassRules: { rules: [{ ood: 'SAP', strategyCode: 'Z4', stockClass: 'MTS' }], default: 'NonMTS' },
    // Owner rule (2026-11-24): a line's warehouse = the part's preferred warehouse, otherwise 1020.
    defaultWarehouse: '1020',
    // Topic 10: the host UI's line-level "Additional Cost" selector (0-4) picks which of
    // these elements apply for that one line, independent of stock class — e.g. "2 - Markup
    // only" means markup fires but freight/duty/pick don't, even for an otherwise
    // Non-MTS part. See srv/pricing-service.js:applyAdditionalCostFlags.
    additionalCostMap: ADDITIONAL_COST_MAP,
    // Topic 4 (Appendix A): Europe's real formula splits by stock class — Non-MTS gets
    // freight+duty on top of the base cost, MTS does not (moving-average cost is already
    // "clean"). SCM markup and pick apply to both classes either way. Each element also
    // respects the Additional Cost flag above when a line sets one.
    // Owner correction (2026-08-26): freight and duty are PERCENTAGES applied on
    // (base cost + markup), not fixed amounts — FACTORs with basis [BASE_COST, SCM_MARKUP],
    // rates read per line from the part's data / the supplier's warehouse terms (a rate of
    // 0.10 = 10%). A skipped SCM_MARKUP (Additional Cost flag) contributes 0 to the basis,
    // so the percentages then apply on the base cost alone.
    buildUp: [
      { id: 'BASE_COST', type: 'BASE', provenance: HUMAN_PROVENANCE },
      // Every rate is a row of a RULES TABLE (first matching row wins; none = step not applied) — see engine-core `rules`.
      { id: 'SCM_MARKUP', type: 'FACTOR', basis: ['BASE_COST'], when: "item.includeMarkup !== false",
        rules: [{ id: 'SCM_ALL', label: 'SCM markup 4.8 % on every line', rate: 0.048 }], provenance: HUMAN_PROVENANCE },
      { id: 'FREIGHT', type: 'FACTOR', basis: ['BASE_COST', 'SCM_MARKUP'], when: "item.includeLandedCost !== false",
        rules: [{ id: 'FREIGHT_NONMTS', label: 'Non-MTS: freight % from the supplier terms (supplier x warehouse)', when: "item.stockClass === 'NonMTS'", rateRef: 'freight' }], provenance: HUMAN_PROVENANCE },
      { id: 'DUTY', type: 'FACTOR', basis: ['BASE_COST', 'SCM_MARKUP'], when: "item.includeLandedCost !== false",
        rules: [{ id: 'DUTY_NONMTS', label: 'Non-MTS: duty % from the supplier terms (supplier x warehouse)', when: "item.stockClass === 'NonMTS'", rateRef: 'duty' }], provenance: HUMAN_PROVENANCE },
      // Owner 2026-11-24, after the real BI sample ("[AddCost 1] .0219 EUR x 1.048 (SCM Markup)
      // x 1.01 (Landed Cost Factor) + 6% (Anticipated Cost Increase) + 21 EUR (Pick Charge)"):
      // markup 4.8 %, a 6 % "Anticipated Cost Increase" on the running total (cost + markup +
      // landed costs), and a 21 EUR pick charge per order. The anticipated increase follows the
      // markup's Additional Cost switch (flag 0 hands the cost back 1:1).
      { id: 'ANTICIPATED_COST_INCREASE', type: 'FACTOR', basis: ['BASE_COST', 'SCM_MARKUP', 'FREIGHT', 'DUTY'], when: "item.includeMarkup !== false",
        rules: [{ id: 'ACI_ALL', label: 'Anticipated cost increase 6 %', rate: 0.06 }], provenance: HUMAN_PROVENANCE },
      { id: 'PICK_CHARGE', type: 'PER_LINE', amount: 21, when: "item.includePick !== false", provenance: HUMAN_PROVENANCE },
    ],
    constraints: [
      { id: 'MOLV', type: 'CONSTRAINT', kind: 'FLOOR', minRef: 'molv', provenance: HUMAN_PROVENANCE },
      { id: 'MOQ', type: 'CONSTRAINT', kind: 'MIN_QTY', minRef: 'moq', provenance: HUMAN_PROVENANCE },
    ],
    rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
    provenance: HUMAN_PROVENANCE,
  });
}

/**
 * China's real cost-route logic (topic 3 of the reference-doc review): which multiplier
 * stack applies is a genuine 3-way branch on origin of data, supplier, and the country the
 * F&D rate keys on — not a generic per-region markup. Originally (topic 3) that third
 * dimension was COO, per the owner's stakeholder-corrected reference doc at the time: "OOD
 * needs to be considered in the logic, and NOT the Supplier Country." Later, the owner
 * decided COO and supplierCountry are the same input in practice ("supplier country and
 * country of origin is same so keep only supplier country") and had `item.coo` removed
 * app-wide — China's branch now keys on `item.supplierCountry` instead, same real formula.
 *   - OOD is JDE China ("CN"): the cost JDE China returns is already landed (freight+duty
 *     baked in) — only the 3.2% LCS markup applies.
 *   - OOD is not JDE China, sourced directly from an actual supplier (not 88058/LCE):
 *     freight&duty by supplierCountry (US ×1.32, non-US ×1.21 — a COMPOSITE factor per
 *     requirements §5.1, since the real data is one blended rate, not separate freight/duty
 *     percentages), then the 3.2% LCS markup on top.
 *   - OOD is not JDE China, sourced via LCE/SAP Europe (supplier "88058"): same freight&duty
 *     + LCS markup chain, plus a further 6% LCE markup.
 * Real China Pick cost is documented as always 0, so no PER_LINE element at all; no MOLV/MOQ
 * constraints yet either (those are the supplier-config mechanism's job, and no CHINA
 * supplier-config exists yet).
 *
 * Topic 4 (Appendix A) update: Appendix A's compressed summary claims MTS items never get
 * freight&duty, but the detailed UC examples (topic 3) clearly show MTS items sourced via the
 * SAP Europe/LCE route DO get it — only OOD determines that, not stock class (confirmed with
 * the owner). So stock class turns out NOT to change China's build-up structure at all; the
 * real distinction Appendix A is pointing at is the BASE cost's *source* (moving average vs
 * catalog/step price), which API6 already resolves before facts reach us (topic 2's
 * decision). stockClassMap is declared anyway, purely for classification/audit visibility —
 * same as Europe's originally was before any element consumed it.
 */
function seedChinaRegionConfig() {
  if (store.listVersions('CHINA', '*').length > 0) return;
  store.saveVersion({
    region: 'CHINA',
    salesOrg: '*',
    version: '2026.08.0',
    status: 'ACTIVE',
    supersedes: null,
    validFrom: '2026-08-01',
    validTo: null,
    // Default warehouse when the part has no PREFERRED warehouse in its Origin-of-Data record (owner rule 2026-11-25).
    defaultWarehouse: 'CNSHS1',
    resolution: [
      { id: 'RES_JDE_CHINA', originOfData: 'CN', costBasis: 'MOVING_AVG', provenance: HUMAN_PROVENANCE },
      { id: 'RES_SAP_EUROPE_FALLBACK', originOfData: 'SAP', fallback: ['RES_JDE_CHINA'], costBasis: 'SUPPLIER_CATALOG', provenance: HUMAN_PROVENANCE },
    ],
    stockClassMap: { MTS: 'MTS', 'MTS-Z': 'MTS', 'MTS-2C': 'MTS', OMT: 'NonMTS', SMT: 'NonMTS', CMT: 'NonMTS', MTO: 'NonMTS', MTC: 'NonMTS' },
    additionalCostMap: ADDITIONAL_COST_MAP,
    // Predefined margin, from retrivePriceBI's "Default Margin for China and India" (C4C sales unit
    // TSSCHINA): customer business segment AUT -> 35 %, IND -> 65 %. `item.segment` is the
    // customer's business segment (payload.customer.segmentCode) — not read from C4C yet.
    marginRules: [
      { id: 'CN_SEGMENT_AUT', when: "item.segment === 'AUT'", marginPct: 35, provenance: HUMAN_PROVENANCE },
      { id: 'CN_SEGMENT_IND', when: "item.segment === 'IND'", marginPct: 65, provenance: HUMAN_PROVENANCE },
    ],
    buildUp: [
      { id: 'BASE_COST', type: 'BASE', provenance: HUMAN_PROVENANCE },
      // Owner's "China Pricing Scenarios — Stock Class Based" (2026-12-02), as RULES TABLES: each step lists rows, the first row
      // whose conditions hold decides the rate (no row = step not applied). Two routes by Origin of Data:
      //   JDE China (OOD = CN): MTS cost already contains freight + duty; Non-MTS gets the supplier-country factor, then LCS.
      //   SAP fallback (OOD is not CN, or supplier 88058 = LCE): freight & duty by supplier country, LCS, then LCE — MTS and Non-MTS alike.
      // "a || b" in a condition is either/or; a list of conditions is AND.
      {
        id: 'FREIGHT_DUTY', type: 'FACTOR', basis: ['BASE_COST'], composite: true, allocatable: false, when: 'item.includeLandedCost !== false',
        rules: [
          { id: 'FD_JDE_MTS', label: 'JDE China, MTS: cost already includes freight & duty', when: ["item.ood === 'CN'", "item.supplier !== '88058'", "item.stockClass === 'MTS'"], rate: 0 },
          { id: 'FD_US', label: 'US supplier: freight & duty x1.32', when: "item.supplierCountry === 'US'", rate: 0.32 },
          { id: 'FD_VN', label: 'Vietnam supplier: x1.10', when: "item.supplierCountry === 'VN'", rate: 0.10 },
          { id: 'FD_CN', label: 'China supplier: x1.00', when: "item.supplierCountry === 'CN'", rate: 0 },
          { id: 'FD_OTHER', label: 'Any other country: x1.21', rate: 0.21 },
        ],
        provenance: HUMAN_PROVENANCE,
      },
      {
        id: 'LCS_MARKUP', type: 'FACTOR', basis: ['BASE_COST', 'FREIGHT_DUTY'], when: 'item.includeMarkup !== false',
        rules: [{ id: 'LCS_ALL', label: 'LCS markup 3.7 % on every line', rate: 0.037 }],
        provenance: HUMAN_PROVENANCE,
      },
      {
        id: 'LCE_MARKUP', type: 'FACTOR', basis: ['BASE_COST', 'FREIGHT_DUTY', 'LCS_MARKUP'], when: 'item.includeMarkup !== false',
        rules: [{ id: 'LCE_SAP', label: 'SAP fallback (OOD is not CN, or supplier 88058): LCE markup 6 %', when: "item.ood !== 'CN' || item.supplier === '88058'", rate: 0.06 }],
        provenance: HUMAN_PROVENANCE,
      },
    ],
    // Topic 5: the newest China sheet (with a stakeholder correction comment) says MOLV
    // adjusts QUANTITY, not price -- "Quantity = MOLV/Unit sell price". Older China/Americas
    // sheets describe adjusting cost instead; owner confirmed this is a config decision, not
    // universal, so only China opts into QUANTITY mode here (Europe/Americas keep the default
    // PRICE-adjust FLOOR behavior via their supplier-config-driven MOLV).
    constraints: [
      // Owner's China scenarios, section 5: MTS checks the MOLV on the SELL price, Non-MTS on the COST. Both raise the quantity.
      { id: 'MOLV_MTS', type: 'CONSTRAINT', kind: 'FLOOR', minRef: 'molv', mode: 'QUANTITY', on: 'SELL_PRICE', when: "item.stockClass === 'MTS'", provenance: HUMAN_PROVENANCE },
      { id: 'MOLV_NONMTS', type: 'CONSTRAINT', kind: 'FLOOR', minRef: 'molv', mode: 'QUANTITY', on: 'COST', when: "item.stockClass === 'NonMTS'", provenance: HUMAN_PROVENANCE },
    ],
    // Prices in CNY: a cost in another currency (the SAP route) is converted at the online daily rate (srv/lib/fx.js).
    fx: { targetCurrency: 'CNY', rateType: 'ONLINE_DAILY', position: 'FINAL' },
    rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
    provenance: HUMAN_PROVENANCE,
  });
}

/**
 * India (topic 4, new region): the reference docs document almost nothing systematic for
 * India — MOLV, freight&duty, and pick cost are all explicitly "NA", and the standard flow is
 * "cost retrieved from India are always RAW costs; user updates cost and manually adds
 * Margin" (a manual/UI concern, not a landed-cost build-up element). The one real rule: an
 * overseas-sourcing markup when the item's origin of data isn't India itself. Owner confirmed
 * the docx's Appendix A figure (+40%) is authoritative over the xlsx India sheet's "1.45%"
 * (almost certainly a x1.45 multiplier written down as "1.45%" by mistake — the two aren't
 * actually describing different rules), and that "OOD is not IN" is what overseas means here.
 * No stock-class split in the PRICE — Appendix A gives India the identical formula for both
 * classes. A stockClassMap is declared anyway (2026-11-25) so the line's Stock type can be shown
 * from C4C's raw class (MTS / MTO / MTC): India's price build-up does not read it.
 */
function seedIndiaRegionConfig() {
  if (store.listVersions('INDIA', '*').length > 0) return;
  store.saveVersion({
    region: 'INDIA',
    salesOrg: '*',
    version: '2026.08.0',
    status: 'ACTIVE',
    supersedes: null,
    validFrom: '2026-08-01',
    validTo: null,
    resolution: [{ id: 'RES_LOCAL', originOfData: 'IN', costBasis: 'STANDARD', provenance: HUMAN_PROVENANCE }],
    stockClassMap: { MTS: 'MTS', 'MTS-Z': 'MTS', 'MTS-2C': 'MTS', OMT: 'NonMTS', SMT: 'NonMTS', CMT: 'NonMTS', MTO: 'NonMTS', MTC: 'NonMTS' },
    // Default warehouse when the part has no PREFERRED warehouse in its Origin-of-Data record (owner rule 2026-11-25).
    defaultWarehouse: 'LCI',
    // Predefined margin = retrivePriceBI's "Default Margin for China and India" (C4C sales unit
    // TSSINDIA), COMPLETE rule set from the C4C export (DEV2605): by product category group, and
    // whether the supplier is "TSSB" (S_BNG). Non-TSSB / imported = 58 % in the TSSB groups; fixed
    // groups ignore the supplier; every other category = 58 %. First match wins; the final rule has
    // no `when` (the script's "default margin for all other product categories").
    marginRules: [
      { id: 'IN_TSSB_90', when: ["item.supplier === 'S_BNG'", "item.productCategory in PG,PH,PS,PT,RG,RS,RT,TG,TJ,PR,RR"], marginPct: 90, provenance: HUMAN_PROVENANCE },
      { id: 'IN_TSSB_80', when: ["item.supplier === 'S_BNG'", "item.productCategory in YV,YU,WA,WD,WK,WM,WN,WS,WX,WW,PD,AP,AD,AR,AW,RH,PQ,RQ,RD,WE,TV,TP,DV,TB,RV,TE,PE,RE,TT,RN,PV,PU,RU"], marginPct: 80, provenance: HUMAN_PROVENANCE },
      { id: 'IN_TSSB_65', when: ["item.supplier === 'S_BNG'", "item.productCategory in BA,BB,BC,BD,BG,BH,BM,BP,BU,BV,BX,GC,GL,GN,GP,GR,GT,PK"], marginPct: 65, provenance: HUMAN_PROVENANCE },
      { id: 'IN_TSSB_60', when: ["item.supplier === 'S_BNG'", "item.productCategory === 'T'"], marginPct: 60, provenance: HUMAN_PROVENANCE },
      { id: 'IN_FIXED_60', when: "item.productCategory in OA,OB,OC,OD,OE,OF,OG,OH,OI,OJ,OK,OL,OM,ON,OP,OQ,OR,OS,OT,OU,OV,OW,OX,OY,OZ", marginPct: 60, provenance: HUMAN_PROVENANCE },
      { id: 'IN_FIXED_55', when: "item.productCategory in DC,DD,DF,DK,DP,DU,GB,MR,MX,PF,RF,TC,TM,XK,YC,YE,YF,YK,YR,YW", marginPct: 55, provenance: HUMAN_PROVENANCE },
      { id: 'IN_FIXED_80', when: "item.productCategory === 'YB'", marginPct: 80, provenance: HUMAN_PROVENANCE },
      { id: 'IN_DEFAULT_58', marginPct: 58, provenance: HUMAN_PROVENANCE },
    ],
    additionalCostMap: ADDITIONAL_COST_MAP,
    buildUp: [
      { id: 'BASE_COST', type: 'BASE', provenance: HUMAN_PROVENANCE },
      // Owner decision (2026-08-26, mockup review): "overseas" means the supplier's actual
      // country, not the item's ood. Unresolved supplierCountry -> overseas branch (+40%),
      // the conservative higher rate — never a silent under-price.
      { id: 'OVERSEAS_MARKUP', type: 'FACTOR', basis: ['BASE_COST'], when: 'item.includeMarkup !== false',
        rules: [{ id: 'IN_OVERSEAS', label: 'Supplier outside India (or country unknown): +40 %', when: "item.supplierCountry !== 'IN'", rate: 0.40 }], provenance: HUMAN_PROVENANCE },
    ],
    constraints: [],
    rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
    provenance: HUMAN_PROVENANCE,
  });
}

/**
 * Americas (topic 4, new region): Non-MTS gets freight+duty on top of the base cost
 * (per-supplier percentages, via F41291 in the real system — the same shape our existing
 * supplier-config mechanism already models); MTS does not. Both classes get the LCA Handling
 * Fee (this region's name for the SCM markup) and a flat $34 Pick charge (not per-part, unlike
 * Europe's pickCharge fact). LCA Handling Fee has two tiers — local (OOD is Americas' own
 * "SMA") and overseas (anything else) — mirroring India's local/overseas split via the same
 * OOD-based `when` pattern.
 *
 * Two versions are seeded deliberately, as a concrete effective-dated repricing example (the
 * kind CLAUDE.md has flagged as still-needed since Phase 1 started): the real LCA Handling Fee
 * changed 6.2%->6.7% (local) / 10%->10.5% (overseas) effective Jan 2026. Pricing as of a date
 * before 2026-01-01 uses the old rate; on/after uses the new one — engine-core needs zero
 * changes for this, it's purely config-model's effective-dating doing its job.
 */
function seedAmericasRegionConfig() {
  if (store.listVersions('AMERICAS', '*').length > 0) return;
  const stockClassMap = { MTS: 'MTS', 'MTS-Z': 'MTS', 'MTS-2C': 'MTS', OMT: 'NonMTS', SMT: 'NonMTS', CMT: 'NonMTS', MTO: 'NonMTS', MTC: 'NonMTS' };
  const buildUpFor = (localRate, overseasRate) => [
    { id: 'BASE_COST', type: 'BASE', provenance: HUMAN_PROVENANCE },
    // Owner decision (2026-08-26, mockup review): the domestic/overseas split keys off the
    // SUPPLIER's actual country, not the item's ood — the two can genuinely diverge. An
    // unresolved supplierCountry falls into the overseas branch (undefined !== 'US'): the
    // conservative higher rate, never a silent under-price, and visible in the trace.
    { id: 'LCA_HANDLING', type: 'FACTOR', basis: ['BASE_COST'], when: 'item.includeMarkup !== false',
      rules: [
        { id: 'LCA_LOCAL', label: 'US supplier: LCA handling fee (local)', when: "item.supplierCountry === 'US'", rate: localRate },
        { id: 'LCA_OVERSEAS', label: 'Any other supplier country: LCA handling fee (overseas)', rate: overseasRate },
      ], provenance: HUMAN_PROVENANCE },
    // Owner correction (2026-08-26): freight/duty are percentages on (base cost + markup) — the markup is the LCA handling fee.
    { id: 'FREIGHT', type: 'FACTOR', basis: ['BASE_COST', 'LCA_HANDLING'], when: 'item.includeLandedCost !== false',
      rules: [{ id: 'FREIGHT_NONMTS', label: 'Non-MTS: freight % from the supplier terms', when: "item.stockClass === 'NonMTS'", rateRef: 'freight' }], provenance: HUMAN_PROVENANCE },
    { id: 'DUTY', type: 'FACTOR', basis: ['BASE_COST', 'LCA_HANDLING'], when: 'item.includeLandedCost !== false',
      rules: [{ id: 'DUTY_NONMTS', label: 'Non-MTS: duty % from the supplier terms', when: "item.stockClass === 'NonMTS'", rateRef: 'duty' }], provenance: HUMAN_PROVENANCE },
    { id: 'PICK_CHARGE', type: 'PER_LINE', amount: 34, when: "item.includePick !== false", provenance: HUMAN_PROVENANCE },
  ];

  // Owner decision (2026-12-02): "use 6.7 % for Americas" — ONE LCA handling fee for every line, no local/overseas split any more
  // (the gateway's own rule for the real Americas line, "Non Local", also used 6.7 %). The supplier's country no longer matters here.
  const buildUpSingleRate = (rate) => [
    { id: 'BASE_COST', type: 'BASE', provenance: HUMAN_PROVENANCE },
    { id: 'LCA_HANDLING', type: 'FACTOR', basis: ['BASE_COST'], when: 'item.includeMarkup !== false',
      rules: [{ id: 'LCA_ALL', label: 'LCA handling fee on every line', rate }], provenance: HUMAN_PROVENANCE },
    { id: 'FREIGHT', type: 'FACTOR', basis: ['BASE_COST', 'LCA_HANDLING'], when: 'item.includeLandedCost !== false',
      rules: [{ id: 'FREIGHT_NONMTS', label: 'Non-MTS: freight % from the supplier terms', when: "item.stockClass === 'NonMTS'", rateRef: 'freight' }], provenance: HUMAN_PROVENANCE },
    { id: 'DUTY', type: 'FACTOR', basis: ['BASE_COST', 'LCA_HANDLING'], when: 'item.includeLandedCost !== false',
      rules: [{ id: 'DUTY_NONMTS', label: 'Non-MTS: duty % from the supplier terms', when: "item.stockClass === 'NonMTS'", rateRef: 'duty' }], provenance: HUMAN_PROVENANCE },
    { id: 'PICK_CHARGE', type: 'PER_LINE', amount: 34, when: "item.includePick !== false", provenance: HUMAN_PROVENANCE }, // owner: keep the 34 USD pick
  ];

  store.saveVersion({
    region: 'AMERICAS',
    salesOrg: '*',
    version: '2025.06.0',
    status: 'ACTIVE',
    supersedes: null,
    validFrom: '2025-06-01',
    validTo: null,
    resolution: [{ id: 'RES_JDE_E1', originOfData: 'SMA', costBasis: 'WEIGHTED_AVG', provenance: HUMAN_PROVENANCE }],
    // Default warehouse when the part has no PREFERRED warehouse in its Origin-of-Data record (owner rule 2026-11-25).
    defaultWarehouse: 'LG01',
    stockClassMap,
    additionalCostMap: ADDITIONAL_COST_MAP,
    buildUp: buildUpFor(0.062, 0.10),
    constraints: [],
    rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
    provenance: HUMAN_PROVENANCE,
  });
  store.saveVersion({
    region: 'AMERICAS',
    salesOrg: '*',
    version: '2026.01.0',
    status: 'ACTIVE',
    supersedes: '2025.06.0',
    validFrom: '2026-01-01',
    validTo: null,
    resolution: [{ id: 'RES_JDE_E1', originOfData: 'SMA', costBasis: 'WEIGHTED_AVG', provenance: HUMAN_PROVENANCE }],
    // Default warehouse when the part has no PREFERRED warehouse in its Origin-of-Data record (owner rule 2026-11-25).
    defaultWarehouse: 'LG01',
    stockClassMap,
    additionalCostMap: ADDITIONAL_COST_MAP,
    buildUp: buildUpFor(0.067, 0.105),
    constraints: [],
    rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
    provenance: HUMAN_PROVENANCE,
  });
  store.saveVersion({
    region: 'AMERICAS',
    salesOrg: '*',
    version: '2026.12.0',
    status: 'ACTIVE',
    supersedes: '2026.01.0',
    validFrom: '2026-12-01',
    validTo: null,
    resolution: [{ id: 'RES_JDE_E1', originOfData: 'SMA', costBasis: 'WEIGHTED_AVG', provenance: HUMAN_PROVENANCE }],
    defaultWarehouse: 'LG01',
    stockClassMap,
    additionalCostMap: ADDITIONAL_COST_MAP,
    buildUp: buildUpSingleRate(0.067),
    constraints: [],
    rounding: { mode: 'HALF_UP', decimalPlaces: 2 },
    provenance: HUMAN_PROVENANCE,
  });
}

/**
 * Landed-cost adders/constraints that vary by supplier — independent of the cost access
 * sequence (which only picks WHICH cost candidate to use). A line only gets these when the
 * caller names BOTH a supplier and a warehouse that supplier has terms for; with no supplier,
 * no warehouse, or a warehouse the supplier doesn't ship to, pricing uses whatever API6
 * already put in facts.elements (see api6-client/recorded/europe-default.json,
 * moq:"1" defaults) — there's no wildcard supplier-config entry to fall back to.
 *
 * A supplier is independent of region (owner, 2026-08-26: "supplier is independent of the
 * region... they manufacture items and they send it to warehouse in US or CN or IN or EUR") —
 * one supplier document per supplier id, no region/salesOrg scoping. `supplierCountry` is a
 * single supplier-wide attribute; freight/duty are per-destination-warehouse, since
 * the same supplier ships the same goods to different warehouses at different logistics
 * costs. ACME deliberately ships to all four regions' warehouses to demonstrate that; GLOBEX
 * and INITECH each ship to a subset.
 */
function seedSupplierConfigs() {
  if (store.listSupplierConfigVersions('ACME').length > 0) return;
  const suppliers = [
    {
      supplier: 'ACME',
      supplierCountry: 'DE',
      molv: '300.00',
      warehouses: {
        EU01: { freight: '0.18', duty: '0.095' },
        US01: { freight: '0.25', duty: '0.15' },
        CN01: { freight: '0.3', duty: '0.2' },
        IN01: { freight: '0.22', duty: '0.12' },
      },
    },
    {
      // The real supplier of the BI sample part (OR1600810-V9005, Siliconiton S.r.l.), shipping to
      // the SAP warehouse 1020. Freight + duty are split so together they equal the BI's single
      // 1 % landed-cost factor (0.6 % + 0.4 %). Demo terms — replace
      // with the real ones in the Suppliers config.
      supplier: 'X_SIL',
      supplierCountry: 'IT',
      warehouses: {
        '1020': { freight: '0.006', duty: '0.004' },
      },
    },
    {
      supplier: 'GLOBEX',
      supplierCountry: 'NL',
      molv: '50.00',
      warehouses: {
        EU01: { freight: '0.08', duty: '0.04' },
      },
    },
    {
      supplier: 'INITECH',
      supplierCountry: 'CN',
      molv: '50.00',
      warehouses: {
        EU01: { freight: '0.12', duty: '0.06' },
        CN01: { freight: '0.05', duty: '0.02' },
      },
    },
    // Exists purely so pricing can resolve item.supplierCountry from supplier master data
    // (owner decision 2026-08-26: the LCA domestic/overseas split keys off the supplier's
    // country, not ood) — no warehouse terms of its own.
    { supplier: 'US-ACME', supplierCountry: 'US' },
    // Dummy test suppliers (2026-08-26, per owner request for more countries/factors to
    // test with): each ships from a different country with deliberately distinct
    // freight/duty so a tester can tell suppliers apart by the price alone.
    {
      supplier: 'TOKYO',
      supplierCountry: 'JP',
      molv: '500.00',
      warehouses: {
        EU01: { freight: '0.2', duty: '0.11' },
        US01: { freight: '0.16', duty: '0.08' },
        CN01: { freight: '0.1', duty: '0.05' },
      },
    },
    {
      supplier: 'BHARAT',
      supplierCountry: 'IN',
      molv: '20.00',
      warehouses: {
        IN01: { freight: '0.05', duty: '0.02' },
        EU01: { freight: '0.28', duty: '0.14' },
      },
    },
    {
      supplier: 'AZTECA',
      supplierCountry: 'MX',
      molv: '40.00',
      warehouses: {
        US01: { freight: '0.06', duty: '0.03' },
      },
    },
  ];
  for (const s of suppliers) {
    store.saveSupplierConfig({
      version: '2026.08.0',
      status: 'ACTIVE',
      validFrom: '2026-08-01',
      validTo: null,
      provenance: HUMAN_PROVENANCE,
      ...s,
    });
  }
}

/**
 * Real host systems (e.g. C4C) send a customer's Origin of Data + salesOrg, not our internal
 * region code — see CLAUDE.md's C4C payload review. These four are the real combinations the
 * owner shared: SMA/SAP/CN/IN, each an ood-wide ("*" salesOrg) default. A sales-org-specific
 * route only needs its own document where it actually diverges from its ood's default.
 */
function seedRegionRoutes() {
  if (store.listRegionRouteVersions('SAP', '*').length > 0) return;
  const routes = [
    { ood: 'SAP', region: 'EUROPE', entityLabel: 'TSS Germany' },
    { ood: 'SMA', region: 'AMERICAS', entityLabel: 'TSS US Industrial' },
    { ood: 'CN', region: 'CHINA', entityLabel: 'TSS China' },
    { ood: 'IN', region: 'INDIA', entityLabel: 'TSS India' },
  ];
  for (const r of routes) {
    store.saveRegionRoute({
      ood: r.ood,
      salesOrg: '*',
      region: r.region,
      entityLabel: r.entityLabel,
      version: '2026.08.0',
      status: 'ACTIVE',
      validFrom: '2026-08-01',
      validTo: null,
      provenance: HUMAN_PROVENANCE,
    });
  }
}

/**
 * Demo customer master data — first real consumer of `party.customerId`, which the object-
 * agnostic request has carried since Phase 1 (requirements §7) but nothing previously read.
 * CUST-DE-001's customerOod (SAP) matches its country; CUST-US-002 is the "can diverge"
 * demo from the C4C payload review — a US customer (ood SMA) who can still order a part
 * whose own item-level ood/supplierCountry point elsewhere, since item-level routing is independent.
 */
function seedPartyConfigs() {
  if (store.listPartyConfigVersions('CUST-DE-001').length > 0) return;
  store.savePartyConfig({
    customerId: 'CUST-DE-001',
    version: '2026.08.0',
    status: 'ACTIVE',
    validFrom: '2026-08-01',
    validTo: null,
    territory: 'DACH',
    customerCountry: 'DE',
    customerCurrency: 'EUR',
    customerOod: 'SAP',
    provenance: HUMAN_PROVENANCE,
  });
  store.savePartyConfig({
    customerId: 'CUST-US-002',
    version: '2026.08.0',
    status: 'ACTIVE',
    validFrom: '2026-08-01',
    validTo: null,
    territory: 'US-INDUSTRIAL',
    customerCountry: 'US',
    customerCurrency: 'USD',
    customerOod: 'SMA',
    provenance: HUMAN_PROVENANCE,
  });
}

module.exports = { seed };
