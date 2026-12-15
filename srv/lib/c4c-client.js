/**
 * C4C write-back adapter (Phase 5 of the C4C rework). Lives in srv — NEVER in engine-core
 * (the kernel does no I/O). Talks to C4C's OData API through the BTP destination
 * `C4C_ODATA` (a technical user maintained in the destination, not end-user credentials).
 *
 * What gets written (owner spec 2026-11-24):
 *  - QUOTE items: cost, landed cost, price, margin, pricing type.
 *  - OPPORTUNITY items: the cost fields only — price/margin are NEVER written for an
 *    opportunity, enforced here regardless of what a caller sends.
 *  - Header, both object types: ExternallyPriced_SDK=true, PricedBy_SDK=<logged-in user>,
 *    PricedOn_SDK=<timestamp> (these three names come from the owner's spec).
 *
 * Concurrency: every item PATCH carries If-Match with the ETag read in the same run; a 412
 * comes back as the typed C4C_CONFLICT outcome ("Object changed in C4C, reload") — never a
 * blind overwrite.
 *
 * FIELD/PATH NAMES: the item write fields are the REAL names from the tenant's quote-item feed
 * (see DEFAULT_FIELD_MAP). The three _SDK header audit fields are the owner spec's own and
 * are NOT yet confirmed on the tenant: a refusal there is a warning, not a failure. Everything
 * is CONFIGURATION — correcting a name is a Connections-tab / `C4C_FIELD_MAP` change, not code.
 */

const Decimal = require('decimal.js');
const { describeLine } = require('./explain');
const { labelOf, summarize } = require('./timing');

/** Value for use INSIDE an OData single-quoted string literal in a URL: the quote is doubled
 *  (otherwise a value could close the literal and rewrite the filter) and the rest URL-encoded. */
function odataLit(value) {
  return encodeURIComponent(String(value === undefined || value === null ? '' : value).replace(/'/g, "''"));
}

/** Lookups by part number go to C4C in chunks of 20 (an OData or-filter per chunk keeps the URL short), a few chunks at
 *  a time. They used to take only the FIRST 20 parts and silently ignore the rest, so a 100-line quote came back
 *  mostly un-enriched. */
const LOOKUP_CHUNK = 20;
const LOOKUP_PARALLEL = 3;
const LOOKUP_MAX_PARTS = 500; // = the pricing API's own line cap
const MAX_PAGES = 20;

// What the tenant accepted for the customer read (which properties, with or without the sales-data expand). The client is built per
// request, so this lives at module level: a property C4C refuses is dropped ONCE and never asked for (and paid for) again. Measured on
// QUA (2026-12-01): two refused attempts cost ~1 s per quote opening, and the plain read that finally worked took 3.3 s.
const learnedCustomerRead = new Map();

/** C4C answers some errors as XML (<error><message>…</message></error>) instead of JSON: take just the message text. */
/** C4C locks a quote for the user who has it open in edit mode; a change made by anyone else (our technical user) is then refused
 *  with a "locked" text. Say what that means and what to do, instead of leaving only C4C's own words. */
const LOCK_HINT = 'The quote is open for editing in C4C, and C4C locks it while it is in edit mode. Changes made in C4C (for example a deleted item) only reach the database when the quote is SAVED there. Save or close the quote in C4C, then try again.';
function isLockedReason(why) { return /\block(ed)?\b/i.test(String(why || '')); }

function xmlMessage(text) {
  const m = /<message[^>]*>([\s\S]*?)<\/message>/i.exec(String(text || ''));
  return m ? m[1].trim() : '';
}

function chunked(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/** Run fn over items with at most `limit` in flight; results keep the input order. */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// Answers that mean "this tenant does not offer $batch" (nothing was processed): then, and only then, write one call per item.
const BATCH_UNSUPPORTED = new Set([404, 405, 415, 501]);

// Property names C4C really sends on a quote/opportunity item (learned from every item feed read in this process). The price-state
// markers are written only when their name is in here: a wrong spelling is skipped with a warning instead of making C4C refuse the
// whole write ("Property 'X' not found").
const KNOWN_ITEM_PROPS = new Set();
function learnItemProps(row) { if (row && typeof row === 'object') for (const k of Object.keys(row)) KNOWN_ITEM_PROPS.add(k); }
// The one-time Additional Cost actions (Recalculation / recalculate with or without tariff): C4C resets them to 0 after use.
const ONE_SHOT_ADD_COST = new Set(['5', '13', '14']);

/** Build an OData v2 $batch body: ONE changeset holding every operation (atomic — all of it or none of it). */
function multipartBatch(ops) {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const batch = `batch_${id}`;
  const change = `changeset_${id}`;
  let body = `--${batch}\r\nContent-Type: multipart/mixed; boundary=${change}\r\n\r\n`;
  ops.forEach((op, i) => {
    body += `--${change}\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: ${i + 1}\r\n\r\n`;
    const hasBody = op.body !== undefined;
    body += `${op.method} ${op.path} HTTP/1.1\r\n${hasBody ? 'Content-Type: application/json\r\n' : ''}Accept: application/json\r\n`;
    if (op.ifMatch) body += `If-Match: ${op.ifMatch}\r\n`;
    // A request without a body (DELETE) still needs the blank line that ends its headers AND the line break before the next
    // boundary: two blank lines in a row, as in SAP's own $batch examples. One was a malformed batch ("request could not be understood").
    body += hasBody ? `\r\n${JSON.stringify(op.body)}\r\n` : '\r\n\r\n';
  });
  body += `--${change}--\r\n--${batch}--\r\n`;
  return { boundary: batch, body };
}

/** Read an OData v2 $batch answer: one { status, json, text } per embedded HTTP response, in order. A failed changeset
 *  comes back as ONE embedded error response for the whole changeset. */
function parseBatchResponse(text) {
  const out = [];
  const re = /^HTTP\/1\.[01] (\d{3})[^\r\n]*\r?\n/gm;
  const starts = [];
  let m;
  while ((m = re.exec(String(text || '')))) starts.push({ status: Number(m[1]), index: m.index, end: re.lastIndex });
  starts.forEach((st, i) => {
    const chunk = String(text).slice(st.end, i + 1 < starts.length ? starts[i + 1].index : undefined);
    const sep = chunk.search(/\r?\n\r?\n/);
    let bodyText = sep >= 0 ? chunk.slice(sep) : '';
    bodyText = bodyText.replace(/\r?\n--[\s\S]*$/, '').trim();
    let json = null;
    try { json = bodyText ? JSON.parse(bodyText) : null; } catch (e) { json = null; }
    out.push({ status: st.status, json, text: bodyText });
  });
  return out;
}

const DEFAULT_SERVICE_PATH = '/sap/c4c/odata/v1/c4codataapi';

const DEFAULT_FIELD_MAP = {
  // Header audit fields (ExternallyPriced / PricedBy / PricedOn) from the original spec: they do NOT exist on the QUA tenant
  // (C4C: "Property 'ExternallyPriced_SDK' not found", 2026-12-01), so they are OFF by default — no header update is sent at all.
  // Who calculated and when is recorded in the cost description text instead (srv/lib/explain.js stamp). Set real names here
  // (Connections field map) if C4C header fields for it are ever created.
  externallyPriced: '',
  pricedBy: '',
  pricedOn: '',

  // WRITE side of an item — verified against C4C's own script (retrivePriceBI, 2026-11 version, the
  // code that writes a BI answer onto the item) AND the tenant's real quote-item feed (quote 235616):
  //   C4C writes CostAmount (cost for the whole price/cost unit), the STANDARD item price
  //   ItemMainPrice.Rate (price for the whole unit, = OData MainPrice + MainPriceCurrencyCode, its
  //   base quantity MainPriceBaseQuantity = the price unit, e.g. 100) and ZMarginBI (margin in PERCENT,
  //   69.00). NetAmount is derived by C4C's pricing engine and ZRecommendPrice/ZRecommendMargin only get a first
  //   value when empty — those are not written. A blank name = that value is not written. Overridable on Connections.
  landedCost: 'CostAmountContent_KUT', // our landed cost per price unit
  landedCostCurrency: 'CostAmountcurrencyCode_KUT',
  price: 'MainPrice', // QUOTE only: the standard item price per price unit (as the grid shows it)
  priceCurrency: 'MainPriceCurrencyCode',
  marginPct: 'ZMarginBI_KUT', // QUOTE only: percent, as C4C itself stores it
  priceUnitField: 'MainPriceBaseQuantity', // READ-only check: C4C's price unit must equal ours, else refuse
  // Derived line totals. C4C's AfterModify normally derives them, but write-back now runs as the technical user whose
  // changes skip that logic (heavy and slow), so they are written here: cost total = landed x qty / unit; margin amount =
  // line value - cost total; margin percent of the line value (3 decimals, as C4C stores it). A blank name = not written.
  lineCost: 'ZItemCostcontent',
  lineCostCurrency: 'ZItemCostcurrencyCode',
  lineMargin: 'ZItemMargincontent', // QUOTE only
  lineMarginCurrency: 'ZItemMargincurrencyCode',
  lineMarginPct: 'ZItemMarginPercent',
  // ADDITIONAL COST stays on the line exactly as the user set it (owner 2026-12-02; C4C's current retrivePriceBI does the same: "the
  // selection stays on the line so the rep can see what was chosen"). Only the one-time actions 5 / 13 / 14 are written as 0, like C4C.
  // Blank = the flag is not written at all.
  additionalCostReset: 'ZAddCost_KUT',
  additionalCostResetValue: '0',
  // PRICE STATE — C4C's own bookkeeping that tells a later C4C "Fetch Price" (and our next load) that the stored cost is already
  // priced: ZIsPriceFetch_KUT true = priced and clean, ZPriceFlags_KUT = letters of what changed since (N Q C P M A R; cleared
  // here), ZPCalled_KUT = priced once, ZLastPrice_KUT = the price just written (retrivePriceBI compares the line's price with it to
  // spot a TYPED price: without it the next C4C fetch would see our MainPrice as typed and raise the price+margin conflict).
  // The write user skips Item.AfterModify, so nothing else sets these. Each is written ONLY when the property really exists on the
  // item (seen in the item feed) — a wrong spelling is skipped with a warning, never sent to make C4C refuse the whole write.
  priceClean: 'ZIsPriceFetch_KUT',
  priceFlags: 'ZPriceFlags_KUT',
  priceCalled: 'ZPCalled_KUT',
  // A line with no cost: C4C's RFQ checkbox (`QuoteRFQ`) is a TRANSIENT field — not in OData, so it cannot be ticked from here (owner 2026-12-02).
  // Instead the line's cost description (below) carries this text, and the write result tells the user to create the RFQ in C4C. Blank = off.
  noCostText: 'No cost found - check "Create RFQ" and raise an RFQ.',
  lastPrice: 'ZLastPrice_KUTcontent', // the ABSL's ZLastPrice_KUT.content (owner-confirmed base name); the spelling on the feed decides (see `known` in writeBack)
  lastPriceCurrency: 'ZLastPrice_KUTcurrencyCode',
  cost: '', // the fetched base cost has no C4C home
  // The Excel upload template's remaining item columns (TSS's own Excel->C4C iFlow "Quote_Item_creation_4", mapping Mapc4c.mmap):
  // key = the line field the app carries, value = the C4C item property (QUOTE only; an OPPORTUNITY item has none of these).
  // kind: text | decimal | bool (only TRUE is sent) | code (the part before " - " of "CODE - description"). `unit`: a companion
  // unit-code property written with a fixed value (the iFlow sends EA). A blank/missing property = not written, so a tenant
  // that lacks one is a field-map change, not a code change. Values that are not valid for their kind are refused BEFORE the
  // first write (typed C4C_ERROR naming the line and the field), never sent to fail the whole $batch inside C4C.
  spec: {
    easyText: { prop: 'Text1_KUT', kind: 'text' },
    quotedLeadTime: { prop: 'QT_LEAD_TIME', kind: 'decimal' },
    productSubCategory: { prop: 'ProductSubCategoryInternalID_SDK', kind: 'text' },
    expectedAnnualQty: { prop: 'ExpectedAnnualQuantitycontent_SDK', kind: 'decimal', unitProp: 'ExpectedAnnualQuantityunitCode_SDK', unit: 'EA' },
    dimensionUom: { prop: 'ItemDimensionUnit_SDK', kind: 'text' },
    length: { prop: 'Length_SDK', kind: 'decimal' },
    insideDia: { prop: 'In_Diam_SDK', kind: 'decimal' },
    outsideDia: { prop: '', kind: 'decimal' }, // the template says: no matching C4C field yet — read, not sent
    thickness: { prop: 'Thickness_SDK', kind: 'decimal' },
    width: { prop: 'Width_SDK', kind: 'decimal' },
    nato: { prop: 'NATO_SDK', kind: 'bool' },
    militaryUse: { prop: 'Military_SDK', kind: 'bool' },
    matCode: { prop: 'Mat_Code_SDK', kind: 'text' },
    matType: { prop: 'MaterialTypecontent_SDK', kind: 'code' },
    qualityCharCode: { prop: 'QualChcontent_SDK', kind: 'text' },
    lotSize: { prop: 'LotSizecontent_SDK', kind: 'decimal', unitProp: 'LotSizeunitCode_SDK', unit: 'EA' },
    requestedSupplierLevel: { prop: 'RequestedSupplierLevelcontent_SDK', kind: 'text' },
    initialSampling: { prop: 'InitialSamplingcontent_SDK', kind: 'text' },
    sampleQuantity: { prop: 'SampleQuantitycontent_SDK', kind: 'decimal', unitProp: 'SampleQuantityunitCode_SDK', unit: 'EA' },
    institutionalApproval: { prop: 'InstitutionalApproval_SDK', kind: 'bool' },
    shoreHardness: { prop: 'Shore_SDK', kind: 'text' },
    mtoFlag: { prop: 'ZPriceAccept_KUT', kind: 'bool' },
    mtsMtcFlag: { prop: 'ZLandedCost_KUT', kind: 'bool' },
    discountPct: { prop: '', kind: 'decimal' }, // the iFlow does not send a discount — carried in the app only
  },
  // Explanation texts (C4C's own Cdesc / Pdesc / Mdesc / sDesc, tenant spellings from the item feed). This app keeps
  // nothing, so the calculation is RECORDED here, built from the trace (srv/lib/explain.js). Price/margin texts are
  // QUOTE only. descMaxLength: the longest text sent (the feed shows 200+ chars in Cdesc; the real limit is unconfirmed).
  costDesc: 'Cdesc_SDK',
  priceDesc: 'Pdesc_SDK',
  marginDesc: 'Mdesc_SDK',
  sourceDesc: 'sDesc_SDK',
  descMaxLength: 255,
  pricingType: '',

  // Entity model knobs — CONFIRMED against the real my352500 tenant (quote 235063, 2026-11-24):
  headerIdField: 'ID',
  itemProductField: 'ProductInternalID',
  itemParentField: 'ParentObjectID',
  // CREATING an item in C4C (a line built in this app that is not on the quote yet). Names of the OData properties set on
  // the new item besides the parent link and the product; they reuse the read-side names (the extension fields are the same
  // properties). TO CONFIRM on the first live create: C4C answers with the property it rejects, and these are overridable on
  // the Connections field map. A blank name = not sent.
  create: {
    quantity: 'Quantity',
    quantityUnit: 'QuantityMeasureUnitCode',
    originOfData: 'OriginOfDataID',
    warehouse: 'WarehouseID',
    picks: 'ZNumberOfPicks',
    customerPartNumber: 'ZProductBuyerID',
    priceBreak: 'PriceBreakIndicator_KUT',
    alternativeTo: 'AlternativeToItemID',
    // From TSS's own Excel->C4C integration flow (QUOTE items): the item number is SET by the caller (its "Line" column), the
    // price-break / alternative link is simply that number, item type goes in ProcessingTypeCode and the TSS custom item ID
    // in ItemID_KUT. All items of a quote go in ONE $batch changeset, so no round trip is needed to learn C4C's numbers.
    itemId: 'ItemID',
    processingType: 'ProcessingTypeCode',
    tssItemId: 'ItemID_KUT',
  },
  // Cost/price unit written on the item (blank = not written). QUOTE items carry it as MainPriceBaseQuantity (checked, not
  // written); OPPORTUNITY items have their own cost-unit property, see `opportunity` below.
  costUnit: '',
  costUnitCode: '',
  // OPPORTUNITY items are a different entity (OpportunityItemCollection): other names for the product, item number, unit,
  // customer part number and cost, and NO price / margin / origin / warehouse / Additional Cost / description-text fields.
  // Taken from TSS's own Excel->C4C integration flow for opportunity items (OpptItemMap / the 1203 item schema). Applied
  // on top of everything above whenever objectType is OPPORTUNITY; blank = that value does not exist on an opportunity item.
  opportunity: {
    itemProductField: 'ProductID',
    create: {
      quantity: 'Quantity', quantityUnit: 'QuantityUnitCode', originOfData: '', warehouse: '', picks: 'ZNumberOfPicks',
      customerPartNumber: 'ZProductBuyerID_SDK', priceBreak: '', alternativeTo: '', itemId: 'ID', processingType: '', tssItemId: 'ItemID_KUT',
    },
    read: {
      itemId: 'ID', description: 'PROD_DESC_KUT', quantityUnit: 'QuantityUnitCode', customerPartNumber: 'ZProductBuyerID_SDK',
      originOfData: '', warehouse: '', additionalCost: '', priceClean: '', priceFlags: '', leadTime: '', productCategory: 'ProductCategoryInternalID_SDK',
      supplier: 'Fcast_Suppliercontent_SDK', priceBreak: '', alternativeToLine: '', itemType: '', customItemId: 'ItemID_KUT',
      savedCost: 'CostAmountContent_KUT', savedCostCurrency: 'CostAmountcurrencyCode_KUT', savedPrice: '', savedPriceCurrency: '',
      savedPriceUnit: 'ZCostUnit_KUTContent_KUT', savedMargin: '',
    },
    lineCost: 'ItemCostcontent', lineCostCurrency: 'ItemCostcurrencyCode',
    additionalCostReset: '',
    priceClean: '', priceFlags: '', priceCalled: '', lastPrice: '', lastPriceCurrency: '', noCostText: '',
    costDesc: '', priceDesc: '', marginDesc: '', sourceDesc: '',
    costUnit: 'ZCostUnit_KUTContent_KUT', costUnitCode: 'ZCostUnit_KUTUnitCode_KUT',
  },
  collections: {
    QUOTE: { header: 'SalesQuoteCollection', item: 'SalesQuoteItemCollection' },
    OPPORTUNITY: { header: 'OpportunityCollection', item: 'OpportunityItemCollection' },
  },

  // READ side (fetching a quote/opportunity's items to fill the pricing grid) — CONFIRMED
  // against the real my352500 tenant (quote 235063, 2026-11-24): extension fields keep
  // their xbo names (typed ones flattened to <name>content/<name>currencyCode/unitCode),
  // standard fields use the c4codataapi spellings below. Still overridable via the
  // Connections field map / C4C_FIELD_MAP env.
  read: {
    headerAccount: 'BuyerPartyName',
    headerSalesOrg: 'SalesOrganisationID', // the quote's sales organisation (TSS China, TSS Germany ...): decides the pricing region (blank = not read)
    headerCurrency: 'CurrencyCode',
    itemId: 'ItemID',
    description: 'PROD_DESC', // 'Description' carries the product id on this tenant
    quantity: 'Quantity',
    quantityUnit: 'QuantityMeasureUnitCode',
    customerPartNumber: 'ZProductBuyerID',
    originOfData: 'OriginOfDataID',
    warehouse: 'WarehouseID',
    numberOfPicks: 'ZNumberOfPicks',
    leadTime: 'ZLeadTime',
    additionalCost: 'ZAddCost_KUT',
    priceClean: 'ZIsPriceFetch_KUT', // C4C's priced-and-clean marker (true) and the letters of what changed since — read back on load
    priceFlags: 'ZPriceFlags_KUT',
    supplier: '', // no supplier field on the quote item — it resolves via OOD/supplier master later
    productCategory: 'ProductCategoryID',
    // Customer master (CorporateAccount, same service as the quote) — the quote header's
    // BuyerPartyID is its AccountID. Names confirmed from a real account row (account 32539):
    // ExternalID = the ERP customer number the BI contract calls customerId, ExternalSystem =
    // the customer's Origin of Data, SALESTERRITORYDETCODE / CountryCode / ABC class as named.
    headerBuyerId: 'BuyerPartyID',
    accountCollection: 'CorporateAccountCollection',
    accountKey: 'AccountID',
    accountExternalId: 'ExternalID',
    accountOod: 'ExternalSystem',
    accountOodRouting: 'OOD_Routing_KUT',
    accountClass: 'CustomerABCClassificationCode',
    accountSegment: 'BUS_SEG_CDE_KUT', // customer business segment (AUT / IND ...) -> China's predefined margin; spelling CONFIRMED by the owner 2026-11-24
    accountCountry: 'CountryCode',
    accountTerritory: 'SALESTERRITORYDETCODE',
    accountCurrency: 'CURRENCY_KUT',
    // Price group sits on the account's sales-data node (confirmed on a real account:
    // PriceGroupCode 'X0' = "Catalog Price EUR"). Like C4C's own script, the first sales-data
    // entry that has one is used. Blank key = not read.
    accountSalesDataNav: 'CorporateAccountSalesData',
    accountPriceGroup: 'PriceGroupCode',
    priceBreak: 'PriceBreakIndicator_KUT',
    alternativeToLine: 'AlternativeToItemID',
    // Item type (AGN / ZKIT / ZCOM ...) and the TSS Custom Item ID — both names CONFIRMED from a real quote-item feed (quote 234398).
    // A line whose Product ID is the placeholder product (customProductId, 'CUSTOM_PROD' on this tenant) is NOT a real article:
    // the real article number is the TSS Custom Item ID, so that is what the grid shows and what is priced (blank id = the line
    // keeps the placeholder and is reported, never guessed). A blank customProductId switches this off.
    itemType: 'ProcessingTypeCode',
    customItemId: 'ItemID_KUT',
    customProductId: 'CUSTOM_PROD',
    // Values a previous write-back (or C4C's own fetch) left on the item — read back when a quote is opened so reopening the
    // tab shows cost / price / margin again, not just the product. Names = the write-side names below.
    savedCost: 'CostAmountContent_KUT',
    savedCostCurrency: 'CostAmountcurrencyCode_KUT',
    savedPrice: 'MainPrice',
    savedPriceCurrency: 'MainPriceCurrencyCode',
    savedPriceUnit: 'MainPriceBaseQuantity',
    savedMargin: 'ZMarginBI_KUT',
    // Product master (Add-item type-ahead + blank-field enrichment). Confirmed against the
    // tenant's $metadata: entity set ProductCollection, Product.ID / .Description /
    // .UnitOfMeasureCode (ShortNumber and JDEMaterialNo_KUT also exist on it).
    productCollection: 'ProductCollection',
    // The product master is served by the full c4codata service (verified by the owner:
    // .../c4codata/ProductCollection?$filter=ID eq '...' works); the c4codataapi service
    // used for quotes answers HTTP 400 on it. Separate path so quotes are unaffected.
    productServicePath: '/sap/c4c/odata/v1/c4codata',
    productId: 'ID',
    productDescription: 'Description',
    productUom: 'UnitOfMeasureCode',
    // Per-sales-org product data (navigation ProductSales; its properties per the tenant's
    // $metadata): the raw ERP stock class lives here, NOT on the quote item.
    productSalesNav: 'ProductSales',
    // Expanding ProductSales (raw stock class per sales org) is heavy and the screen no longer uses it (stock class comes from the
    // Origin of Data rules) — off by default; set true to get it back.
    productSalesExpand: false,
    productSalesOrg: 'SalesOrganisationID',
    // The product's category (navigation ProductCategoryAssignment, field ProductCategoryID —
    // names from the tenant $metadata).
    productCategoryNav: 'ProductCategoryAssignment',
    productCategoryId: 'ProductCategoryID',
    productStockClass: 'StockClass',
    // Custom OriginOfData BO (its own OData service; names confirmed from the tenant $metadata
    // and a real row): per material + Origin of Data, a Supplier node and a Warehouse node.
    originServicePath: '/sap/c4c/odata/cust/v1/originofdata',
    originSupplierCollection: 'OriginOfDataSupplierCollection',
    originWarehouseCollection: 'OriginOfDataWarehouseCollection',
    originMaterial: 'MaterialID',
    originOod: 'OriginOfDataID',
    originParentOod: 'OriginOfDataID1',
    originSupplierCode: 'GlobalSupplierCode',
    originSupplierExternalId: 'ExternalID',
    originSupplierName: 'SupplierName',
    originSupplierDefault: 'DefaultSupplier',
    originWarehouseId: 'WarehouseID',
    originStockClass: 'StockClass',
    // SPU = Ship Pack Unit, held on the Origin-of-Data NODE itself (OriginOfData.OriginOfData: Spu_Qty = small, Large_Spu_Qty = large;
    // the C4C script copies them to ZSPU_Small / ZSPU). The node's collection name and the two field names are TO CONFIRM against the
    // service's $metadata — a wrong name only costs the SPU warning (a note says why), never the supplier / stock / warehouse lookup.
    originNodeCollection: 'OriginOfDataOriginOfDataCollection',
    originShortNumber: 'ShortNumber', // TO CONFIRM (node field, shown in 'Where this part is sourced'; blank when the tenant names it otherwise)
    originStockType: 'Stock_Type', // TO CONFIRM (the 'Stocking Type' column of the Warehouse / Supplier tab)
    originSpu: 'Spu_Qty',
    originSpuLarge: 'Large_Spu_Qty',
    originBaseUom: 'BaseMeasureUnitCode',
    originStrategyCode: 'Strategy_code',
    originStrategyDesc: 'Strategy_desc',
    originLeadTime: 'LeadTime',
    originCountry: 'Country_WH',
    originPreferredWarehouse: 'PreferredWarehouse',
  },
};

/** Default destination resolver: the CF `destinations` env convention
 *  ('[{"name":"C4C_ODATA","url":"...","username":"...","password":"..."}]'). A full BTP
 *  Destination-service lookup can be injected via resolveDestination without touching this
 *  file. Returns null when nothing is configured — the adapter then answers with the typed
 *  C4C_NOT_CONFIGURED status instead of failing or faking a write. */
function envDestinationResolver(name) {
  try {
    const all = JSON.parse(process.env.destinations || '[]');
    return all.find((d) => d.name === name) || null;
  } catch {
    return null;
  }
}

function deepMerge(base, override) {
  const out = { ...base };
  for (const [key, value] of Object.entries(override || {})) {
    out[key] = value && typeof value === 'object' && !Array.isArray(value) ? deepMerge(base[key] || {}, value) : value;
  }
  return out;
}

/** OData booleans arrive as true / "true" / "X" / 1 depending on the service — accept all, never guess otherwise. */
function isTrue(v) { return v === true || v === 1 || /^(true|x|1|yes|y)$/i.test(String(v === undefined || v === null ? '' : v).trim()); }

function createC4cClient({
  destinationName = 'C4C_ODATA',
  resolveDestination = envDestinationResolver,
  resolveWriteDestination = null, // the user write-back runs as (see writeBack); null = use the read user
  cache = null, // optional short-lived lookup cache (lib/lookup-cache.js)
  servicePath = process.env.C4C_SERVICE_PATH || DEFAULT_SERVICE_PATH,
  fieldMap,
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  // Every call to C4C is timed (label + milliseconds only) while a public method runs, and the sum per kind of call is
  // returned as `timing` so slowness can be MEASURED (see lib/timing.js). Nothing else about a request is kept.
  const rawFetch = fetchImpl;
  let recording = null;
  fetchImpl = async (url, init) => {
    const t0 = Date.now();
    const label = labelOf(init && init.method, url);
    try {
      const res = await rawFetch(url, init);
      if (recording) recording.push({ label, ms: Date.now() - t0, status: res && res.status });
      return res;
    } catch (err) {
      if (recording) recording.push({ label, ms: Date.now() - t0, error: true });
      throw err;
    }
  };
  function timed(fn) {
    return async (...args) => {
      const start = Date.now();
      const mine = [];
      const outer = recording;
      recording = mine;
      try {
        const out = await fn(...args);
        if (out && typeof out === 'object' && mine.length > 0) out.timing = { ms: Date.now() - start, calls: summarize(mine) };
        return out;
      } finally {
        recording = outer;
      }
    };
  }

  let envMap = {};
  try { envMap = JSON.parse(process.env.C4C_FIELD_MAP || '{}'); } catch { envMap = {}; }
  const fields = deepMerge(deepMerge(DEFAULT_FIELD_MAP, envMap), fieldMap || {});
  // The field names for one object type: OPPORTUNITY items are another entity, so their names are layered on top.
  function fieldsFor(kind) {
    return kind === 'OPPORTUNITY' ? deepMerge(fields, fields.opportunity || {}) : fields;
  }

  function authHeaders(destination) {
    const token = Buffer.from(`${destination.username}:${destination.password}`).toString('base64');
    return { Authorization: `Basic ${token}` };
  }

  /** Shared gate for every C4C call: typed outcomes, never a half-configured attempt. */
  async function gate(objectId) {
    const destination = await resolveDestination(destinationName);
    if (!destination || !destination.url) {
      return { error: {
        status: 'C4C_NOT_CONFIGURED',
        message: `No C4C connection — set the C4C URL in the admin Connections tab (or the "${destinationName}" destination). Nothing was called.`,
      } };
    }
    if (!destination.username || !destination.password) {
      return { error: {
        status: 'C4C_CREDENTIALS_MISSING',
        message: 'C4C URL is set but the technical user is not — provide credentials via the BTP destination or the C4C_USERNAME / C4C_PASSWORD environment variables (never in config).',
      } };
    }
    if (!objectId) {
      return { error: { status: 'C4C_ERROR', message: 'objectId is required.' } };
    }
    return { destination };
  }

  /**
   * READ: fetch a quote/opportunity header + items from C4C to fill the pricing grid —
   * the "replace the Products tab" direction. Returns typed outcomes like writeBack:
   * { status:'OK', objectId, header:{account,currency}, items:[...] } with each item
   * carrying the grid's columns (partNumber, description, quantity, uom, customer part
   * number, origin of data, warehouse, picks, lead time, additional cost, supplier).
   */
  async function fetchObjectItems({ objectType, objectId, withCustomer = true, customerOnly = false, fresh = false }) {
    const kind = objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE';
    const fields = fieldsFor(kind);
    const gated = await gate(objectId);
    if (gated.error) return gated.error;
    const destination = gated.destination;

    const root = destination.url.replace(/\/$/, '') + servicePath;
    const base = { ...authHeaders(destination), Accept: 'application/json' };
    const collections = fields.collections[kind];
    const r = fields.read;

    try {
      const headerRes = await fetchImpl(
        `${root}/${collections.header}?$filter=${fields.headerIdField} eq '${odataLit(objectId)}'`,
        { method: 'GET', headers: base },
      );
      if (!headerRes.ok) { return { status: 'C4C_ERROR', message: `C4C header lookup failed (HTTP ${headerRes.status}).` }; }
      const headerBody = await headerRes.json();
      const headerRows = (headerBody.d && headerBody.d.results) || [];
      if (headerRows.length === 0) { return { status: 'C4C_ERROR', message: `${kind} "${objectId}" not found in C4C.` }; }
      const headerRow = headerRows[0];

      // The items and the customer lookup do not depend on each other (both only need the header), so they run side by
      // side. Items are read page by page (C4C pages a long list and names the next page in d.__next); the old single
      // call silently stopped at the first page.
      // customerOnly (the background half of a two-step load) reads no items at all.
      const itemsPromise = customerOnly ? Promise.resolve({ rows: [] }) : (async () => {
        let url = `${root}/${collections.item}?$filter=${fields.itemParentField} eq '${headerRow.ObjectID}'`;
        const all = [];
        for (let page = 0; url && page < MAX_PAGES; page++) {
          const res = await fetchImpl(url, { method: 'GET', headers: base });
          if (!res.ok) return { error: { status: 'C4C_ERROR', message: `C4C item lookup failed (HTTP ${res.status}).` } };
          const body = await res.json();
          all.push(...((body.d && body.d.results) || []));
          url = body.d && body.d.__next ? String(body.d.__next) : '';
        }
        return { rows: all };
      })().catch((err) => ({ error: { status: 'C4C_ERROR', message: `C4C call failed: ${err.message}` } }));

      const val = (row, key) => (key && row[key] !== undefined && row[key] !== null ? String(row[key]) : '');
      // What a previous calculation left on the item (cost / price / margin / price unit). Only when there IS something: zero or
      // blank means "never priced", and the screen then shows an empty line as before.
      const positive = (v) => Number.isFinite(Number(v)) && Number(v) > 0;
      // The article a line really stands for. A placeholder product (customProductId) is replaced by the TSS Custom Item ID; the
      // placeholder stays visible as `c4cProduct`. A placeholder line with no TSS Custom Item ID keeps the placeholder and says so
      // (`needsCustomId`) — it is never priced under a made-up article.
      const productOf = (row) => {
        const raw = val(row, fields.itemProductField);
        const custom = val(row, r.customItemId).trim();
        const placeholder = Boolean(r.customProductId) && raw === r.customProductId;
        if (placeholder && custom) return { partNumber: custom, c4cProduct: raw, customItemId: custom };
        return { partNumber: raw, customItemId: custom, ...(placeholder ? { c4cProduct: raw, needsCustomId: true } : {}) };
      };
      const savedValues = (row) => {
        const cost = val(row, r.savedCost);
        const price = val(row, r.savedPrice);
        if (!positive(cost) && !positive(price)) return {};
        return {
          saved: {
            landedCost: positive(cost) ? cost : '',
            costCurrency: val(row, r.savedCostCurrency),
            price: positive(price) ? price : '',
            priceCurrency: val(row, r.savedPriceCurrency),
            priceUnit: positive(val(row, r.savedPriceUnit)) ? val(row, r.savedPriceUnit) : '',
            marginPct: val(row, r.savedMargin),
          },
        };
      };

      // C4C's priced-and-clean marker and the letters of what changed since the last fetch (N Q C P M A R). null = the tenant does
      // not send them (names not on the item): the screen then falls back to "the stored cost is final".
      const priceStateOf = (row) => {
        learnItemProps(row);
        if (!r.priceClean && !r.priceFlags) return null;
        const cleanRaw = r.priceClean ? row[r.priceClean] : undefined;
        const flagsRaw = r.priceFlags ? row[r.priceFlags] : undefined;
        if (cleanRaw === undefined && flagsRaw === undefined) return null;
        const letters = (String(flagsRaw === undefined || flagsRaw === null ? '' : flagsRaw).match(/[NQCPMAR]/g) || []).join('');
        return { clean: cleanRaw === true || cleanRaw === 'true' || cleanRaw === 'X', flags: letters };
      };

      // Customer master for the BI contract's customer block. A failed/empty account lookup
      // never fails the item fetch — the customer comes back with a `note` instead.
      let customer = null;
      const buyerId = val(headerRow, r.headerBuyerId);
      // withCustomer:false skips it (the screen asks for the customer separately, in the background): the customer read is
      // the slowest part of opening a quote (4.3-4.7 s measured on QUA) and nothing on screen waits for it.
      if (buyerId && (withCustomer || customerOnly)) {
        customer = { accountId: buyerId, quoteId: String(objectId), note: '' };
        try {
          // The customer and its sales data (price group) in ONE call via $expand — one round trip less when opening a quote.
          // A tenant that rejects the expand answers 400: then the plain customer call is made and the sales data fetched
          // separately below (the older, slower path).
          const accUrl = `${root}/${r.accountCollection}?$filter=${r.accountKey} eq '${odataLit(buyerId)}'&$format=json`;
          const wantExpand = Boolean(r.accountPriceGroup && r.accountSalesDataNav);
          // An account changes rarely and is the same for every user: the row is reused for a few minutes (a reload with
          // `fresh` goes back to C4C).
          const accKey = `account|${destination.url}|${buyerId}`;
          const cachedAccount = !fresh && cache ? cache.get(accKey) : undefined;
          let accRes = { ok: true, status: 200 };
          let accRows;
          if (cachedAccount) {
            accRows = [cachedAccount];
          } else {
            // CorporateAccount is a wide entity: asking for the whole row (and the whole sales-data node) took 4.3-4.7 s on QUA.
            // Only the properties used here are requested ($select, and just the price group of the sales data). A tenant that
            // rejects the narrow query gets the older full query, then the plainest one — slower, never broken.
            const planKey = `${destination.url}|${r.accountCollection}`;
            const learned = learnedCustomerRead.get(planKey);
            const plan = learned
              ? { picked: [...learned.picked], expand: learned.expand }
              : { picked: [r.accountKey, 'ObjectID', r.accountExternalId, r.accountOod, r.accountOodRouting, r.accountClass,
                r.accountSegment, r.accountCountry, r.accountTerritory, r.accountCurrency].filter(Boolean), expand: wantExpand };
            accRes = { ok: false, status: 0 };
            for (let attempt = 0; attempt < 6 && !accRes.ok; attempt++) {
              const sel = [...plan.picked, ...(plan.expand ? [`${r.accountSalesDataNav}/${r.accountPriceGroup}`] : [])];
              accRes = await fetchImpl(`${accUrl}&$select=${sel.join(',')}${plan.expand ? `&$expand=${r.accountSalesDataNav}` : ''}`, { method: 'GET', headers: base });
              if (accRes.ok) { learnedCustomerRead.set(planKey, { picked: [...plan.picked], expand: plan.expand }); break; }
              // C4C names the property it does not know ("Property 'X' not found"): leave exactly that one out and ask again.
              let text = '';
              try { text = typeof accRes.text === 'function' ? await accRes.text() : ''; } catch (e) { text = ''; }
              const named = /Property '([^']+)'/.exec(text);
              const bad = named && plan.picked.find((pn) => pn === named[1] || named[1].endsWith(`/${pn}`));
              console.warn(`[c4c] customer read refused (HTTP ${accRes.status}): ${String(text).replace(/\s+/g, ' ').slice(0, 160)}`);
              if (bad && bad !== r.accountKey && bad !== 'ObjectID') { plan.picked = plan.picked.filter((pn) => pn !== bad); }
              else if (plan.expand) { plan.expand = false; }
              else break;
            }
            if (!accRes.ok) { accRes = await fetchImpl(accUrl, { method: 'GET', headers: base }); } // the plainest read: slower, never broken
            accRows = accRes.ok ? (((await accRes.json()).d || {}).results || []) : [];
            if (cache && accRows.length > 0) cache.set(accKey, accRows[0]);
          }
          if (accRows.length === 0) {
            customer.note = accRes.ok ? `Customer account ${buyerId} not found in C4C.` : `Customer lookup failed (HTTP ${accRes.status}).`;
          } else {
            const a = accRows[0];
            customer.customerId = val(a, r.accountExternalId);
            // Origin of Data: the account's source system; the account's OOD routing field is
            // the fallback (raw — region-route decides what it means, no translation here).
            const sys = val(a, r.accountOod);
            const routing = val(a, r.accountOodRouting);
            customer.originOfData = sys || routing;
            customer.originOfDataSource = sys ? 'ExternalSystem' : (routing ? 'OOD_Routing' : '');
            customer.classCode = val(a, r.accountClass);
            customer.segmentCode = val(a, r.accountSegment);
            customer.countryCode = val(a, r.accountCountry);
            customer.salesTerritory = val(a, r.accountTerritory);
            const accCurrency = val(a, r.accountCurrency);
            customer.currency = accCurrency || val(headerRow, r.headerCurrency);
            customer.currencySource = accCurrency ? 'ACCOUNT' : (customer.currency ? 'QUOTE' : '');
            customer.priceGroup = '';
            const expandedNav = a[r.accountSalesDataNav];
            const expandedSales = Array.isArray(expandedNav) ? expandedNav : (expandedNav && expandedNav.results) || null;
            if (r.accountPriceGroup && expandedSales) {
              const first = expandedSales.find((x) => val(x, r.accountPriceGroup));
              customer.priceGroup = first ? val(first, r.accountPriceGroup) : '';
            } else if (r.accountPriceGroup && a.ObjectID) {
              try {
                const sdRes = await fetchImpl(
                  `${root}/${r.accountCollection}('${odataLit(a.ObjectID)}')/${r.accountSalesDataNav}?$format=json`,
                  { method: 'GET', headers: base },
                );
                const sd = sdRes.ok ? (((await sdRes.json()).d || {}).results || []) : [];
                const first = sd.find((x) => val(x, r.accountPriceGroup));
                customer.priceGroup = first ? val(first, r.accountPriceGroup) : '';
              } catch (e) { customer.priceGroup = ''; }
            }
          }
        } catch (err) {
          customer.note = `Customer lookup failed: ${err.message}`;
        }
      }

      const itemsOut = await itemsPromise;
      if (itemsOut.error) return itemsOut.error;
      const rows = itemsOut.rows;

      return {
        status: 'OK',
        objectId,
        header: {
          account: val(headerRow, r.headerAccount) || null,
          currency: val(headerRow, r.headerCurrency) || null,
          salesOrg: (r.headerSalesOrg && val(headerRow, r.headerSalesOrg)) || null,
        },
        customer,
        customProductId: r.customProductId || '', // the placeholder product: the screen shows the TSS Custom Item ID column only while a line uses it
        // C4C answers in no particular order: show the lines in item-number order (10, 20, 30 …)
        items: rows.slice().sort((a, b) => (Number(val(a, r.itemId)) || 0) - (Number(val(b, r.itemId)) || 0)).map((row) => ({
          itemId: val(row, r.itemId),
          ...productOf(row),
          itemType: val(row, r.itemType),
          description: val(row, r.description),
          quantity: val(row, r.quantity),
          uom: val(row, r.quantityUnit),
          customerPartNumber: val(row, r.customerPartNumber),
          ood: val(row, r.originOfData),
          warehouse: val(row, r.warehouse),
          picks: val(row, r.numberOfPicks),
          leadTime: val(row, r.leadTime),
          additionalCost: val(row, r.additionalCost),
          priceState: priceStateOf(row),
          supplier: val(row, r.supplier),
          productCategory: val(row, r.productCategory),
          priceBreak: row[r.priceBreak] === true || row[r.priceBreak] === 'true' || row[r.priceBreak] === 'X',
          alternativeToLine: val(row, r.alternativeToLine),
          ...savedValues(row),
        })),
      };
    } catch (err) {
      return { status: 'C4C_ERROR', message: `C4C call failed: ${err.message}` };
    }
  }

  /**
   * Writes one pricing run's results back to the C4C host object.
   * items: [{ partNumber, cost, landedCost, price, marginPct, pricingType, currency }]
   * Returns one of the typed outcomes:
   *   { status: 'OK', written, objectId }
   *   { status: 'C4C_NOT_CONFIGURED', message }
   *   { status: 'C4C_CONFLICT', message, partNumbers }     // ETag mismatch — reload in C4C
   *   { status: 'C4C_ERROR', message, detail? }
   */
  async function writeBack({ objectType, objectId, items, user }) {
    const kind = objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE';
    const fields = fieldsFor(kind);
    // WRITE identity: C4C's AfterModify scripts skip their heavy line logic (origin-of-data lookups, price flags, margin
    // sync, description rewriting) for one technical user — every update made as the normal integration user ran all of it
    // per PATCH and was slow. The write user needs its own password (env only); without it the write falls back to the
    // normal user, still works, and says so.
    let destination;
    let slowNote = '';
    const wd = resolveWriteDestination ? await resolveWriteDestination(destinationName) : null;
    if (wd && wd.url && wd.username && wd.password) {
      if (!objectId) return { status: 'C4C_ERROR', message: 'objectId is required.' };
      destination = wd;
    } else {
      const gated = await gate(objectId);
      if (gated.error) return gated.error;
      destination = gated.destination;
      if (resolveWriteDestination) {
        slowNote = ` The update ran as "${destination.username}" because the write user's password (C4C_WRITE_PASSWORD) is not set, so C4C ran its full line logic and this took longer.`;
      }
    }

    const root = destination.url.replace(/\/$/, '') + servicePath;
    const base = { ...authHeaders(destination), Accept: 'application/json' };
    const collections = fields.collections[kind];

    // C4C binds the CSRF token to the SESSION: the token is only valid together with the
    // cookie that came back on the request that issued it. Node's fetch keeps no cookies, so
    // without this jar every update was answered 403 (token not accepted). The jar lives for
    // this one write-back run only — never shared between users or calls.
    const jar = new Map();
    function remember(res) {
      const h = res && res.headers;
      if (!h) return;
      let raw = [];
      if (typeof h.getSetCookie === 'function') { raw = h.getSetCookie(); }
      else if (typeof h.get === 'function' && h.get('set-cookie')) { raw = [h.get('set-cookie')]; }
      raw.forEach((c) => {
        const pair = String(c).split(';')[0];
        const eq = pair.indexOf('=');
        if (eq > 0) { jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()); }
      });
    }

    async function call(method, url, { headers = {}, body, raw } = {}) {
      const cookie = jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {};
      const res = await fetchImpl(url, {
        method,
        headers: { ...base, ...cookie, ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: raw !== undefined ? raw : (body ? JSON.stringify(body) : undefined),
      });
      remember(res);
      return res;
    }

    /** A short, safe reason for a refused update, so "HTTP 403" is never all the user sees:
     *  C4C's own error text when it sends one, or the CSRF hint it signals in a header. */
    function reasonFromText(text) {
      let msg = text;
      try { const j = JSON.parse(text); msg = (j.error && j.error.message && (j.error.message.value || j.error.message)) || text; } catch (e) { msg = xmlMessage(text) || text; }
      msg = String(msg || '').replace(/\s+/g, ' ').trim();
      return msg.length > 200 ? msg.slice(0, 200) + '…' : msg;
    }

    async function reasonOf(res) {
      try {
        if (res.headers && typeof res.headers.get === 'function' && String(res.headers.get('x-csrf-token')).toLowerCase() === 'required') {
          return 'CSRF token not accepted';
        }
        if (typeof res.text === 'function') return reasonFromText(await res.text());
      } catch (e) { /* the reason is a courtesy; never fail because of it */ }
      return '';
    }

    try {
      // 1+2. Resolve the header by its visible ID -> internal ObjectID, and take the CSRF token (C4C OData requires one for modifying
      //      calls) from the SAME answer: a separate call to the service root cost ~0.5 s and was refused by C4C anyway. Only when
      //      the answer carries no token is the old separate fetch made.
      const headerRes = await call('GET',
        `${root}/${collections.header}?$filter=${fields.headerIdField} eq '${odataLit(objectId)}'&$select=ObjectID`,
        { headers: { 'x-csrf-token': 'fetch' } });
      let csrf = (headerRes.headers && typeof headerRes.headers.get === 'function' && headerRes.headers.get('x-csrf-token')) || '';
      if (!csrf || String(csrf).toLowerCase() === 'required') {
        const tokenRes = await call('GET', `${root}/`, { headers: { 'x-csrf-token': 'fetch' } });
        csrf = tokenRes.headers.get('x-csrf-token') || '';
      }
      if (!headerRes.ok) { return { status: 'C4C_ERROR', message: `C4C header lookup failed (HTTP ${headerRes.status}).` }; }
      const headerBody = await headerRes.json();
      const headerRows = (headerBody.d && headerBody.d.results) || [];
      if (headerRows.length === 0) {
        return { status: 'C4C_ERROR', message: `${kind} "${objectId}" not found in C4C.` };
      }
      const headerObjectId = headerRows[0].ObjectID;
      const headerEtag = (headerRows[0].__metadata && headerRows[0].__metadata.etag) || null;

      // 3. Read the items (ObjectID + product + ETag each) — only when a line has to be matched to an item that already exists
      //    (an update). A run that only CREATES items needs nothing from this read, so its 1.4 s (measured on QUA) is saved.
      const onlyCreates = items.length > 0 && items.every((l) => l.create === true && String(l.itemId === undefined || l.itemId === null ? '' : l.itemId).trim() === '');
      let c4cItems = [];
      if (!onlyCreates) {
        const itemsRes = await call('GET',
          `${root}/${collections.item}?$filter=${fields.itemParentField} eq '${headerObjectId}'`);
        if (!itemsRes.ok) { return { status: 'C4C_ERROR', message: `C4C item lookup failed (HTTP ${itemsRes.status}).` }; }
        const itemsBody = await itemsRes.json();
        c4cItems = (itemsBody.d && itemsBody.d.results) || [];
        c4cItems.forEach(learnItemProps);
      }
      const norm = (v) => String(v === undefined || v === null ? '' : v).trim().replace(/^0+(?=\d)/, '');

      const specErrors = [];
      const markerMissing = new Set(); // price-state property names the item feed does not show
      let noCostCount = 0; // lines written without a cost (the user must create an RFQ in C4C)
      // Builds the PATCH body for one line from the (configurable) field map.
      function buildBody(line) {
        const body = {};
        const has = (v) => v !== undefined && v !== null && String(v).trim() !== '';
        const put = (name, value) => { if (name && has(value)) body[name] = String(value); };
        const cur = has(line.currency) ? String(line.currency) : undefined;

        put(fields.cost, line.cost);
        put(fields.pricingType, line.pricingType);
        // The Additional Cost the user chose stays on the line; only the one-time actions (5 / 13 / 14) go out as 0, like C4C.
        if (fields.additionalCostReset && has(line.additionalCost)) {
          const flag = String(line.additionalCost).trim();
          put(fields.additionalCostReset, ONE_SHOT_ADD_COST.has(flag) ? fields.additionalCostResetValue : flag);
        }
        // The line has no cost: the RFQ checkbox is transient (not in OData), so the line's cost description says what to do.
        if (line.noCost === true && !(line.trace && line.result)) {
          noCostCount += 1;
          if (kind === 'QUOTE') put(fields.costDesc, fields.noCostText);
        }
        // Price state: this line was just priced here, so it is "priced and clean" in C4C's own terms (see the field map).
        if (kind === 'QUOTE' && line.trace && line.result) {
          // A name is used only if the item feed really shows it. An amount field of an extension appears under a flattened name
          // (the ABSL's `ZLastPrice_KUT.content` is `ZLastPrice_KUTcontent` in OData, in this tenant's own spelling), so when the
          // configured spelling is not on the feed, the feed's own property that starts with the same stem (and has 'content' / 'currency') is used.
          const known = (name, part) => {
            if (!name) return '';
            if (KNOWN_ITEM_PROPS.has(name)) return name;
            const stem = String(name).replace(/(content|currencycode|unitcode).*$/i, '').toLowerCase();
            if (!stem) return '';
            for (const k of KNOWN_ITEM_PROPS) if (k.toLowerCase().startsWith(stem) && (!part || k.toLowerCase().includes(part))) return k;
            return '';
          };
          const wanted = [fields.priceClean, fields.priceFlags, fields.priceCalled, has(line.price) ? fields.lastPrice : ''].filter(Boolean);
          const missing = wanted.filter((n) => !known(n, n === fields.lastPrice ? 'content' : ''));
          if (missing.length) markerMissing.add(missing.join(', '));
          if (known(fields.priceClean)) body[known(fields.priceClean)] = true;
          if (known(fields.priceFlags)) body[known(fields.priceFlags)] = '';
          if (known(fields.priceCalled)) body[known(fields.priceCalled)] = true;
          if (has(line.price) && known(fields.lastPrice, 'content')) {
            body[known(fields.lastPrice, 'content')] = String(line.price);
            const curName = known(fields.lastPriceCurrency, 'currency');
            if (curName && cur) body[curName] = cur;
          }
        }
        // Line totals (C4C derives them itself on a normal edit; the write user skips that logic, so they are written):
        // cost total = landed x qty / unit. Only when quantity and unit are valid numbers — never a guess.
        let costTotal = null;
        if (has(line.landedCost)) {
          put(fields.landedCost, line.landedCost);
          if (fields.landedCost) put(fields.landedCostCurrency, cur);
          const qty = Number(line.quantity);
          const unit = has(line.priceUnit) ? Number(line.priceUnit) : 1;
          if (Number.isFinite(qty) && qty > 0 && Number.isFinite(unit) && unit > 0) {
            costTotal = new Decimal(String(line.landedCost)).times(String(line.quantity)).div(String(has(line.priceUnit) ? line.priceUnit : 1));
            if (fields.lineCost) {
              body[fields.lineCost] = costTotal.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
              put(fields.lineCostCurrency, cur);
            }
          }
        }
        // Cost/price unit as its own property (OPPORTUNITY items; blank name = not written)
        if (fields.costUnit && has(line.priceUnit)) put(fields.costUnit, line.priceUnit);
        if (fields.costUnitCode && has(line.uom)) put(fields.costUnitCode, line.uom);
        // The calculation, recorded in C4C's own description fields (the app itself keeps nothing).
        if (line.trace && line.result) {
          const d = describeLine(line, { kind, max: Number(fields.descMaxLength) || 0, stamp: `${user || 'unknown'} ${now().toISOString().slice(0, 10)}` });
          put(fields.costDesc, d.cost);
          put(fields.sourceDesc, d.source);
          if (kind === 'QUOTE') { put(fields.priceDesc, d.price); put(fields.marginDesc, d.margin); }
        }
        // The upload template's other item columns (QUOTE only), per the field map's `spec` section.
        if (kind === 'QUOTE' && line.spec && fields.spec) {
          for (const [key, def] of Object.entries(fields.spec)) {
            const d = typeof def === 'string' ? { prop: def, kind: 'text' } : (def || {});
            const raw = line.spec[key];
            if (!d.prop || raw === undefined || raw === null || String(raw).trim() === '') continue;
            let v = String(raw).trim();
            if (d.kind === 'bool') {
              if (raw !== true && !/^(true|x|yes|1|✓)$/i.test(v)) continue; // only a ticked flag is sent
              body[d.prop] = true;
              continue;
            }
            if (d.kind === 'decimal') {
              v = v.replace(',', '.');
              if (!/^-?\d+(\.\d+)?$/.test(v)) { specErrors.push(`${key} "${raw}" of "${line.partNumber}" is not a number`); continue; }
            }
            if (d.kind === 'code') v = v.replace(/^\s*(\S+)\s+-\s+.*$/, '$1');
            body[d.prop] = v;
            if (d.unitProp && d.unit) body[d.unitProp] = d.unit;
          }
        }
        // OPPORTUNITY never gets a price or margin — enforced here, not trusted from the caller.
        if (kind === 'QUOTE') {
          if (has(line.price)) {
            put(fields.price, line.price);
            if (fields.price) put(fields.priceCurrency, cur);
            // line margin = line value - cost total, and its share of the line value (3 decimals like C4C's 68.995)
            const qty = Number(line.quantity);
            const unit = has(line.priceUnit) ? Number(line.priceUnit) : 1;
            if (costTotal && Number.isFinite(qty) && qty > 0 && Number.isFinite(unit) && unit > 0) {
              const value = new Decimal(String(line.price)).times(String(line.quantity)).div(String(has(line.priceUnit) ? line.priceUnit : 1));
              if (value.gt(0)) {
                const margin = value.minus(costTotal);
                if (fields.lineMargin) { body[fields.lineMargin] = margin.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2); put(fields.lineMarginCurrency, cur); }
                if (fields.lineMarginPct) body[fields.lineMarginPct] = margin.div(value).times(100).toDecimalPlaces(3, Decimal.ROUND_HALF_UP).toFixed(3);
              }
            }
          }
          put(fields.marginPct, line.marginPct);
        }
        return body;
      }

      // 4a. Plan every line BEFORE the first write — a bad line must not leave the quote half written.
      //     update: by C4C ItemID when the caller sends one (price-break lines share a product, so the product alone is
      //             ambiguous); by product only when exactly one C4C item carries it.
      //     create: a line the caller marks `create` (built in this app, not an item of the quote yet) becomes a NEW C4C item.
      const itemIdField = (fields.read && fields.read.itemId) || 'ItemID';
      const plan = [];
      for (const line of items) {
        if (specErrors.length) break;
        if (line.create === true && norm(line.itemId) === '') {
          const body = buildBody(line); // may be empty: a line without a calculation is created as an item only (product, quantity, …)
          plan.push({ line, create: true, body });
          continue;
        }
        let candidates;
        if (norm(line.itemId) !== '') {
          candidates = c4cItems.filter((it) => norm(it[itemIdField]) === norm(line.itemId));
          if (candidates.length === 0) {
            return { status: 'C4C_ERROR', message: `Item ${line.itemId} ("${line.partNumber}") is not an item of ${kind} "${objectId}" in C4C.`, written: 0 };
          }
        } else {
          candidates = c4cItems.filter((it) => String(it[fields.itemProductField]) === String(line.partNumber));
          if (candidates.length === 0) {
            return { status: 'C4C_ERROR', message: `Product "${line.partNumber}" is not an item of ${kind} "${objectId}" in C4C.`, written: 0 };
          }
          if (candidates.length > 1) {
            return { status: 'C4C_ERROR', message: `Product "${line.partNumber}" appears on ${candidates.length} items of ${kind} "${objectId}" — send the item number to say which one.`, written: 0 };
          }
        }
        // C4C's price is per ITS price unit (MainPriceBaseQuantity); ours per the unit sent. A mismatch would
        // write a number that means something else — refuse instead (nothing is written yet).
        const unitName = fields.priceUnitField;
        if (kind === 'QUOTE' && unitName && candidates[0][unitName] !== undefined && norm(line.priceUnit) !== '') {
          const c4cUnit = Number(candidates[0][unitName]);
          if (Number.isFinite(c4cUnit) && c4cUnit > 0 && c4cUnit !== Number(line.priceUnit)) {
            return { status: 'C4C_ERROR', message: `Price unit differs for "${line.partNumber}": C4C item ${norm(candidates[0][itemIdField])} prices per ${c4cUnit} pcs, the app per ${Number(line.priceUnit)}. Set the same unit and calculate again.`, written: 0 };
          }
        }
        const body = buildBody(line);
        const hasQty = fields.create && fields.create.quantity && line.quantity !== undefined && line.quantity !== null && String(line.quantity).trim() !== '';
        if (Object.keys(body).length === 0 && !hasQty) {
          return { status: 'C4C_ERROR', message: `Nothing to write for "${line.partNumber}": no value is mapped to a C4C field (check the field map on the Connections tab).`, written: 0 };
        }
        plan.push({ line, target: candidates[0], body });
      }

      if (specErrors.length) {
        return { status: 'C4C_ERROR', message: `Nothing was written: ${specErrors.slice(0, 5).join('; ')}${specErrors.length > 5 ? ` (+${specErrors.length - 5} more)` : ''}.`, written: 0 };
      }

      // 4b. Write in request order: PATCH existing items (ETag-guarded), POST new ones. A new item's C4C ItemID is read from
      //     C4C's answer so the price-break / alternative links of LATER lines can point at it.
      const conflicts = [];
      const itemIds = []; // one entry per request line: { lineNo, itemId, created }
      const idByLineNo = new Map();
      for (const c of c4cItems) idByLineNo.set(norm(c[itemIdField]), norm(c[itemIdField]));
      let written = 0;
      let createdCount = 0;
      const renumbered = []; // C4C gave an item another number than the one we sent
      const cr = fields.create || {};

      // What one entry sends: method, path relative to the service root, JSON body (+ the ETag for an update).
      function prepare(entry) {
        const { line, target, body } = entry;
        if (entry.create) {
          const post = {
            [fields.itemParentField]: headerObjectId,
            [fields.itemProductField]: line.partNumber,
            ...body,
          };
          const putNew = (name, value) => { if (name && value !== undefined && value !== null && String(value).trim() !== '') post[name] = String(value); };
          putNew(cr.quantity, line.quantity);
          putNew(cr.quantityUnit, line.uom);
          putNew(cr.originOfData, line.ood);
          putNew(cr.warehouse, line.warehouse);
          putNew(cr.picks, line.picks);
          putNew(cr.customerPartNumber, line.customerPartNumber);
          putNew(cr.processingType, line.itemType);
          putNew(cr.tssItemId, line.tssItemId);
          if (cr.itemId && /^\d+$/.test(String(line.lineNo === undefined ? '' : line.lineNo).trim())) {
            post[cr.itemId] = String(line.lineNo).trim();
            entry.sentItemId = norm(line.lineNo);
          }
          if (cr.priceBreak && line.priceBreak === true) post[cr.priceBreak] = true;
          if (cr.alternativeTo && String(line.alternativeToLine || '').trim() !== '') {
            post[cr.alternativeTo] = String(line.alternativeToLine).trim(); // the number of the main line: C4C's own, or the one sent for it in this same batch
          }
          return { method: 'POST', path: collections.item, body: post };
        }
        const etag = (target.__metadata && target.__metadata.etag) || null;
        // The quantity is part of what was priced: an update must carry it too (a changed quantity used to reach C4C with the
        // new price but the OLD quantity).
        const upd = { ...body };
        if (cr.quantity && line.quantity !== undefined && line.quantity !== null && String(line.quantity).trim() !== '') upd[cr.quantity] = String(line.quantity);
        // Origin of Data and warehouse too: a calculation can MOVE a line to another origin (China line -> SAP, warehouse 1020 — see
        // lib/source-costs.js), and C4C must then show the origin the cost really came from. Only when they differ from what C4C holds.
        for (const [prop, value] of [[cr.originOfData, line.ood], [cr.warehouse, line.warehouse]]) {
          if (!prop || value === undefined || value === null || String(value).trim() === '') continue;
          const held = target[prop];
          const strip = (v) => String(v === undefined || v === null ? '' : v).trim().replace(/^0+(?=\d)/, '');
          if (held === undefined || strip(held) !== strip(value)) upd[prop] = String(value).trim();
        }
        return { method: 'PATCH', path: `${collections.item}('${target.ObjectID}')`, body: upd, ifMatch: etag };
      }

      // Record a successful answer for one entry.
      function settle(entry, json) {
        const { line, target } = entry;
        const lineNo = String(line.lineNo === undefined ? '' : line.lineNo);
        if (entry.create) {
          const made = (json && json.d) || {};
          const answered = norm(made[itemIdField]);
          const newId = answered || entry.sentItemId || '';
          entry.result = { lineNo, itemId: newId, created: true };
          if (answered && entry.sentItemId && answered !== entry.sentItemId) renumbered.push(`${entry.sentItemId} → ${answered}`);
          if (newId) idByLineNo.set(norm(line.lineNo), newId);
          createdCount++;
        } else {
          entry.result = { lineNo, itemId: norm(target[itemIdField]), created: false };
        }
        written++;
      }

      // Fallback only: the tenant does not offer $batch, so nothing has been processed yet — write one call per entry.
      async function oneByOne(wave) {
        for (const entry of wave) {
          const op = prepare(entry);
          const res = await call(op.method, `${root}/${op.path}`, { headers: { 'x-csrf-token': csrf, ...(op.ifMatch ? { 'If-Match': op.ifMatch } : {}) }, body: op.body });
          if (!res.ok && res.status !== 204) {
            return { status: res.status, why: await reasonOf(res), entry };
          }
          let json = null;
          try { json = res.status === 204 ? null : await res.json(); } catch (e) { json = null; }
          settle(entry, json);
        }
        return null;
      }

      // The normal path: ONE $batch request for the whole wave, as one changeset = one transaction in C4C (all of it or none of
      // it). C4C needs ~7 s per created item and refuses parallel creates on one quote (measured on QUA, 2026-12-01), so one
      // request that C4C processes in a single save is the way to avoid paying the per-call overhead once per item.
      async function sendWave(wave) {
        const ops = wave.map(prepare);
        const batch = multipartBatch(ops);
        const res = await call('POST', `${root}/$batch`, {
          headers: { 'x-csrf-token': csrf, 'Content-Type': `multipart/mixed; boundary=${batch.boundary}`, Accept: 'multipart/mixed' },
          raw: batch.body,
        });
        if (BATCH_UNSUPPORTED.has(res.status)) return oneByOne(wave);
        const csrfRefused = res.headers && typeof res.headers.get === 'function' && String(res.headers.get('x-csrf-token')).toLowerCase() === 'required';
        let text = '';
        try { text = typeof res.text === 'function' ? await res.text() : ''; } catch (e) { text = ''; }
        const parts = parseBatchResponse(text);
        const bad = parts.find((x) => x.status >= 400) || (!res.ok && parts.length === 0 ? { status: res.status, text } : null);
        if (bad) {
          const why = csrfRefused ? 'CSRF token not accepted' : reasonFromText(bad.json ? JSON.stringify(bad.json) : bad.text);
          return { status: bad.status, why, wave };
        }
        if (parts.length !== wave.length) {
          return { status: res.status, why: 'C4C answered the batch with an unexpected number of results — reload the quote to see what was saved', wave };
        }
        wave.forEach((entry, i) => settle(entry, parts[i].json));
        return null;
      }

      // Everything goes in ONE batch (one changeset): the item numbers are ours, so price-break lines can point at their main
      // line without waiting for C4C to answer.
      const failure = plan.length > 0 ? await sendWave(plan) : null;
      for (const e of plan) if (e.result) itemIds.push(e.result); // request order
      if (failure) {
        const group = failure.wave || (failure.entry ? [failure.entry] : []);
        if (failure.status === 412) {
          const parts = group.filter((e) => !e.create).map((e) => e.line.partNumber);
          return { status: 'C4C_CONFLICT', message: 'Object changed in C4C, reload.', partNumbers: parts, written, created: createdCount, items: itemIds };
        }
        const names = group.map((e) => `"${e.line.partNumber}"`);
        const subject = group.length === 1
          ? `${group[0].create ? 'create' : 'update'} the item for ${names[0]}`
          : `write ${group.length} items together (${names.slice(0, 3).join(', ')}${names.length > 3 ? ', …' : ''})`;
        const tail = group.length > 1 && failure.wave ? ' C4C handles them as one unit, so none of them should be saved — reload to check.' : '';
        if (failure.status === 423 || isLockedReason(failure.why)) {
          return { status: 'C4C_LOCKED', message: `C4C could not ${subject} (HTTP ${failure.status}${failure.why ? ': ' + failure.why : ''}). ${LOCK_HINT}`, written, created: createdCount, items: itemIds };
        }
        // `reason` = C4C's own words alone and `failedLines` = the line numbers of the refused group, so a caller can retry the lines one by
        // one and name exactly which ones C4C refuses and why (the whole group is refused when one line is).
        return { status: 'C4C_ERROR', message: `C4C could not ${subject} (HTTP ${failure.status}${failure.why ? ': ' + failure.why : ''}).${tail}`, reason: failure.why || '', httpStatus: failure.status, failedLines: group.map((e) => String(e.line.lineNo === undefined ? '' : e.line.lineNo)), written, created: createdCount, items: itemIds };
      }

      // 5. Header audit flags — the three spec-given fields, on both object types. The item
      //    values are already in C4C by now, so a refusal here is reported as a WARNING on an
      //    OK result (never a silent success, never a failure that hides what was written).
      //    A blank field name switches that audit field off.
      const audit = {};
      if (fields.externallyPriced) audit[fields.externallyPriced] = true;
      if (fields.pricedBy) audit[fields.pricedBy] = user || 'unknown';
      if (fields.pricedOn) audit[fields.pricedOn] = now().toISOString();
      let warning;
      if (Object.keys(audit).length > 0) {
        const auditRes = await call('PATCH', `${root}/${collections.header}('${headerObjectId}')`, {
          headers: { 'x-csrf-token': csrf, ...(headerEtag ? { 'If-Match': headerEtag } : {}) },
          body: audit,
        });
        if (auditRes.status === 412) {
          warning = 'The items were written, but the header audit fields were not (the object changed in C4C meanwhile).';
        } else if (!auditRes.ok && auditRes.status !== 204) {
          const why = await reasonOf(auditRes);
          warning = `The items were written, but C4C rejected the header audit update (HTTP ${auditRes.status}${why ? ': ' + why : ''}).`;
        }
      }

      const numberNote = renumbered.length > 0
        ? `C4C numbered some new items differently than sent (${renumbered.join(', ')}): check the price-break / alternative links.`
        : '';
      const markerNote = markerMissing.size > 0
        ? `The price state (priced and clean) could not be written for some lines because C4C's item does not show the field(s) ${[...markerMissing].join(' | ')} — set the real names on the Connections field map (or write once more after the quote has items); a later Fetch Price in C4C may treat those lines as changed.`
        : '';
      const noCostNote = noCostCount > 0
        ? `${noCostCount} line(s) have no cost. In C4C check "Create RFQ" on ${noCostCount === 1 ? 'that line' : 'those lines'} and raise an RFQ.`
        : '';
      // The missing price-state fields are a setup detail for the maintainer, not something a user can act on: they travel as `markerNote`
      // (visible in the answer and the log), not in the warning the screen shows.
      if (markerNote) console.warn(`[c4c] ${markerNote}`);
      const finalWarning = [warning, slowNote.trim(), numberNote].filter(Boolean).join(' ');
      return { status: 'OK', written, created: createdCount, items: itemIds, objectId, writtenAs: destination.username, ...(noCostCount > 0 ? { noCost: noCostCount, noCostNote } : {}), ...(markerNote ? { markerNote } : {}), ...(finalWarning ? { warning: finalWarning } : {}) };
    } catch (err) {
      return { status: 'C4C_ERROR', message: `C4C call failed: ${err.message}` };
    }
  }

  /**
   * The item numbers C4C holds for an object RIGHT NOW (one small read: header -> items, ItemID only). The screen compares them with
   * its own lines when the tab is shown again, so an item deleted in the C4C Products tab disappears from the app too.
   */
  async function listItemIds({ objectType, objectId }) {
    const kind = objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE';
    const fields = fieldsFor(kind);
    const gated = await gate(objectId);
    if (gated.error) return gated.error;
    const destination = gated.destination;
    const root = destination.url.replace(/\/$/, '') + servicePath;
    const base = { ...authHeaders(destination), Accept: 'application/json' };
    const collections = fields.collections[kind];
    const itemIdField = (fields.read && fields.read.itemId) || 'ItemID';
    try {
      const headerRes = await fetchImpl(`${root}/${collections.header}?$filter=${fields.headerIdField} eq '${odataLit(objectId)}'&$select=ObjectID`, { method: 'GET', headers: base });
      if (!headerRes.ok) return { status: 'C4C_ERROR', message: `C4C header lookup failed (HTTP ${headerRes.status}).` };
      const headerRows = ((await headerRes.json()).d || {}).results || [];
      if (headerRows.length === 0) return { status: 'C4C_ERROR', message: `${kind} "${objectId}" not found in C4C.` };
      let url = `${root}/${collections.item}?$filter=${fields.itemParentField} eq '${headerRows[0].ObjectID}'&$select=${itemIdField}`;
      const ids = [];
      for (let page = 0; url && page < MAX_PAGES; page++) {
        const res = await fetchImpl(url, { method: 'GET', headers: base });
        if (!res.ok) return { status: 'C4C_ERROR', message: `C4C item lookup failed (HTTP ${res.status}).` };
        const body = await res.json();
        ((body.d && body.d.results) || []).forEach((row) => {
          const id = String(row[itemIdField] === undefined || row[itemIdField] === null ? '' : row[itemIdField]).trim().replace(/^0+(?=\d)/, '');
          if (id) ids.push(id);
        });
        url = body.d && body.d.__next ? String(body.d.__next) : '';
      }
      return { status: 'OK', objectId, itemIds: ids };
    } catch (err) {
      return { status: 'C4C_ERROR', message: `C4C call failed: ${err.message}` };
    }
  }

  /**
   * Delete items of a quote/opportunity in C4C (the user removed lines in the app and confirmed that they go from C4C too).
   * One $batch changeset = all of them or none. Runs as the write user (no heavy item logic). An item that is already gone is
   * simply not there to delete (counted as `alreadyGone`, never an error).
   */
  async function deleteItems({ objectType, objectId, itemIds }) {
    const kind = objectType === 'OPPORTUNITY' ? 'OPPORTUNITY' : 'QUOTE';
    const fields = fieldsFor(kind);
    let destination;
    const wd = resolveWriteDestination ? await resolveWriteDestination(destinationName) : null;
    if (wd && wd.url && wd.username && wd.password) {
      if (!objectId) return { status: 'C4C_ERROR', message: 'objectId is required.' };
      destination = wd;
    } else {
      const gated = await gate(objectId);
      if (gated.error) return gated.error;
      destination = gated.destination;
    }
    const wanted = [...new Set((itemIds || []).map((v) => String(v === undefined || v === null ? '' : v).trim().replace(/^0+(?=\d)/, '')).filter(Boolean))];
    if (wanted.length === 0) return { status: 'C4C_ERROR', message: 'itemIds must name at least one item.' };

    const root = destination.url.replace(/\/$/, '') + servicePath;
    const base = { ...authHeaders(destination), Accept: 'application/json' };
    const collections = fields.collections[kind];
    const itemIdField = (fields.read && fields.read.itemId) || 'ItemID';
    const jar = new Map();
    const call = async (method, url, { headers = {}, raw } = {}) => {
      const cookie = jar.size ? { Cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } : {};
      const res = await fetchImpl(url, { method, headers: { ...base, ...cookie, ...headers }, body: raw });
      const h = res && res.headers;
      if (h) {
        const raws = typeof h.getSetCookie === 'function' ? h.getSetCookie() : (typeof h.get === 'function' && h.get('set-cookie') ? [h.get('set-cookie')] : []);
        raws.forEach((c) => { const pair = String(c).split(';')[0]; const eq = pair.indexOf('='); if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim()); });
      }
      return res;
    };
    const reason = async (res) => {
      try {
        if (res.headers && typeof res.headers.get === 'function' && String(res.headers.get('x-csrf-token')).toLowerCase() === 'required') return 'CSRF token not accepted';
        const text = typeof res.text === 'function' ? await res.text() : '';
        let msg = text;
        try { const j = JSON.parse(text); msg = (j.error && j.error.message && (j.error.message.value || j.error.message)) || text; } catch (e) { msg = xmlMessage(text) || text; }
        msg = String(msg || '').replace(/\s+/g, ' ').trim();
        return msg.length > 200 ? msg.slice(0, 200) + '…' : msg;
      } catch (e) { return ''; }
    };
    try {
      const headerRes = await call('GET', `${root}/${collections.header}?$filter=${fields.headerIdField} eq '${odataLit(objectId)}'&$select=ObjectID`, { headers: { 'x-csrf-token': 'fetch' } });
      let csrf = (headerRes.headers && typeof headerRes.headers.get === 'function' && headerRes.headers.get('x-csrf-token')) || '';
      if (!csrf || String(csrf).toLowerCase() === 'required') {
        const tokenRes = await call('GET', `${root}/`, { headers: { 'x-csrf-token': 'fetch' } });
        csrf = tokenRes.headers.get('x-csrf-token') || '';
      }
      if (!headerRes.ok) return { status: 'C4C_ERROR', message: `C4C header lookup failed (HTTP ${headerRes.status}).` };
      const headerRows = ((await headerRes.json()).d || {}).results || [];
      if (headerRows.length === 0) return { status: 'C4C_ERROR', message: `${kind} "${objectId}" not found in C4C.` };
      const itemsRes = await call('GET', `${root}/${collections.item}?$filter=${fields.itemParentField} eq '${headerRows[0].ObjectID}'`);
      if (!itemsRes.ok) return { status: 'C4C_ERROR', message: `C4C item lookup failed (HTTP ${itemsRes.status}).` };
      const c4cItems = ((await itemsRes.json()).d || {}).results || [];
      const idOf = (it) => String(it[itemIdField] === undefined || it[itemIdField] === null ? '' : it[itemIdField]).trim().replace(/^0+(?=\d)/, '');
      const targets = c4cItems.filter((it) => wanted.includes(idOf(it)));
      const alreadyGone = wanted.filter((id) => !targets.some((it) => idOf(it) === id));
      if (targets.length === 0) return { status: 'OK', deleted: 0, deletedIds: [], alreadyGone, objectId };

      const ops = targets.map((it) => ({ method: 'DELETE', path: `${collections.item}('${it.ObjectID}')`, ifMatch: (it.__metadata && it.__metadata.etag) || null }));
      const batch = multipartBatch(ops);
      const res = await call('POST', `${root}/$batch`, { headers: { 'x-csrf-token': csrf, 'Content-Type': `multipart/mixed; boundary=${batch.boundary}`, Accept: 'multipart/mixed' }, raw: batch.body });
      if (BATCH_UNSUPPORTED.has(res.status)) {
        for (const it of targets) {
          const one = await call('DELETE', `${root}/${collections.item}('${it.ObjectID}')`, { headers: { 'x-csrf-token': csrf, ...((it.__metadata && it.__metadata.etag) ? { 'If-Match': it.__metadata.etag } : {}) } });
          if (!one.ok && one.status !== 204) {
            const why = await reason(one);
            const locked = one.status === 423 || isLockedReason(why);
            return { status: locked ? 'C4C_LOCKED' : 'C4C_ERROR', message: `C4C could not delete item ${idOf(it)} (HTTP ${one.status}${why ? ': ' + why : ''}).${locked ? ' ' + LOCK_HINT : ''}`, deleted: 0 };
          }
        }
      } else {
        let text = '';
        try { text = typeof res.text === 'function' ? await res.text() : ''; } catch (e) { text = ''; }
        const parts = parseBatchResponse(text);
        const bad = parts.find((x) => x.status >= 400) || (!res.ok && parts.length === 0 ? { status: res.status, text } : null);
        if (bad) {
          if (bad.status === 412) return { status: 'C4C_CONFLICT', message: 'Object changed in C4C, reload.', deleted: 0 };
          let why = '';
          try { why = bad.json && bad.json.error ? String((bad.json.error.message && (bad.json.error.message.value || bad.json.error.message)) || '') : (xmlMessage(bad.text) || String(bad.text || '')); } catch (e) { why = ''; }
          why = why.replace(/\s+/g, ' ').trim().slice(0, 200);
          const locked = bad.status === 423 || isLockedReason(why);
          return { status: locked ? 'C4C_LOCKED' : 'C4C_ERROR', message: `C4C could not delete ${targets.length === 1 ? `item ${idOf(targets[0])}` : `these ${targets.length} items`} (HTTP ${bad.status}${why ? ': ' + why : ''}). Nothing was deleted.${locked ? ' ' + LOCK_HINT : ''}`, deleted: 0 };
        }
      }
      return { status: 'OK', deleted: targets.length, deletedIds: targets.map(idOf), alreadyGone, objectId, writtenAs: destination.username };
    } catch (err) {
      return { status: 'C4C_ERROR', message: `C4C call failed: ${err.message}` };
    }
  }

  /**
   * Product-master type-ahead for the Add-item dialog: searches C4C materials by the typed
   * prefix. Same typed outcomes as every other C4C call; the caller decides what to do when
   * C4C isn't connected (srv falls back to the local recorded catalog, honestly labeled).
   */
  async function searchProducts({ query }) {
    const q = String(query || '').trim();
    const gated = await gate(q); // reuses the URL/credentials gate; q doubles as the non-empty check
    if (gated.error) return gated.error;
    const destination = gated.destination;

    const r = fields.read;
    const productPath = r.productServicePath || servicePath;
    const root = destination.url.replace(/\/$/, '') + productPath;
    try {
      const res = await fetchImpl(
        `${root}/${r.productCollection}?$filter=startswith(${r.productId},'${odataLit(q)}')&$top=10&$select=${r.productId},${r.productDescription}`,
        { method: 'GET', headers: { ...authHeaders(destination), Accept: 'application/json' } },
      );
      if (!res.ok) { return { status: 'C4C_ERROR', message: `C4C product search failed (HTTP ${res.status} on ${productPath}/${r.productCollection}).` }; }
      const body = await res.json();
      const rows = (body.d && body.d.results) || [];
      return {
        status: 'OK',
        source: 'C4C',
        products: rows.map((row) => ({
          id: row[r.productId] !== undefined && row[r.productId] !== null ? String(row[r.productId]) : '',
          description: row[r.productDescription] !== undefined && row[r.productDescription] !== null ? String(row[r.productDescription]) : '',
        })),
      };
    } catch (err) {
      return { status: 'C4C_ERROR', message: `C4C call failed: ${err.message}` };
    }
  }

  /**
   * Product-master details for a set of parts (fills blanks after a quote fetch or import —
   * description/base UoM today; supplier is NOT here: it lives in the custom OriginOfData
   * BO, which needs its own OData service name from the owner before we can read it).
   */
  async function fetchProductDetails({ partNumbers, fresh = false }) {
    const allParts = [...new Set((partNumbers || []).map((p) => String(p || '').trim()).filter(Boolean))].slice(0, LOOKUP_MAX_PARTS);
    if (allParts.length === 0) return { status: 'OK', products: {} };
    const gated = await gate(allParts[0]);
    if (gated.error) return gated.error;
    const destination = gated.destination;
    // Parts looked up a few minutes ago are reused (master data, the same for every user); only the rest goes to C4C.
    const ckey = (p) => `product|${destination.url}|${p}`;
    const cached = {};
    const parts = [];
    for (const p of allParts) {
      const hit = cache && !fresh ? cache.get(ckey(p)) : undefined;
      if (hit !== undefined) { if (hit) cached[p] = hit; } else { parts.push(p); }
    }
    // Parts C4C's product master does not hold (looked up now, or remembered as unknown): the screen refuses them.
    const unknownOf = (known) => allParts.filter((p) => !Object.prototype.hasOwnProperty.call(known, p));
    if (parts.length === 0) return { status: 'OK', products: cached, unknown: unknownOf(cached) };

    const r = fields.read;
    const productPath = r.productServicePath || servicePath;
    const root = destination.url.replace(/\/$/, '') + productPath;
    const get = (url) => fetchImpl(url, { method: 'GET', headers: { ...authHeaders(destination), Accept: 'application/json' } });
    const str = (v) => (v !== undefined && v !== null ? String(v) : '');
    // The tenant either accepts the $expand of the sales + category navigations or it does not. It is tried optimistically
    // (all chunks in parallel); the first rejection switches it off for every chunk that has not started yet, so a
    // rejecting tenant costs at most one extra call per chunk of the first wave, never per chunk overall.
    let useExpand = true;

    async function oneChunk(chunkParts) {
      const filter = chunkParts.map((p) => `${r.productId} eq '${odataLit(p)}'`).join(' or ');
      const base = `${root}/${r.productCollection}?$filter=${filter}&$top=${chunkParts.length}`;
      const navs = [r.productSalesExpand ? r.productSalesNav : '', r.productCategoryNav].filter(Boolean).join(',');
      let res = useExpand ? await get(`${base}&$expand=${navs}`) : null;
      let expanded = !!(res && res.ok);
      if (!res || !res.ok) { useExpand = false; res = await get(base); }
      if (!res.ok) { const e = new Error(`C4C product lookup failed (HTTP ${res.status} on ${productPath}/${r.productCollection}).`); e.typed = true; throw e; }
      const body = await res.json();
      return { rows: (body.d && body.d.results) || [], expanded };
    }

    try {
      const groups = chunked(parts, LOOKUP_CHUNK);
      const answers = await mapLimit(groups, LOOKUP_PARALLEL, oneChunk);
      const products = {};
      for (const { rows, expanded } of answers) {
        for (const row of rows) {
          const id = str(row[r.productId]);
          if (!id) continue;
          const nav = expanded && r.productSalesExpand ? row[r.productSalesNav] : null;
          const salesRows = Array.isArray(nav) ? nav : ((nav && nav.results) || []);
          const catNav = expanded ? row[r.productCategoryNav] : null;
          const catRows = Array.isArray(catNav) ? catNav : ((catNav && catNav.results) || []);
          products[id] = {
            description: str(row[r.productDescription]),
            uom: str(row[r.productUom]),
            categories: [...new Set(catRows.map((cr) => str(cr[r.productCategoryId])).filter(Boolean))],
            sales: salesRows.map((sr) => ({ salesOrg: str(sr[r.productSalesOrg]), stockClassRaw: str(sr[r.productStockClass]) })),
          };
        }
      }
      if (cache) for (const p of parts) cache.set(ckey(p), products[p] || null); // a part C4C does not know is remembered too
      const all = { ...cached, ...products };
      return { status: 'OK', products: all, unknown: unknownOf(all) };
    } catch (err) {
      return err.typed ? { status: 'C4C_ERROR', message: err.message } : { status: 'C4C_ERROR', message: `C4C call failed: ${err.message}` };
    }
  }

  /**
   * Supplier + warehouse rows of the custom OriginOfData BO for a set of materials (one call
   * each, or-filtered; <=20 distinct parts). Returns NEUTRAL rows only — which row applies to
   * a given line (Origin of Data, warehouse, default supplier) is decided by the pure picker
   * in lib/origin-of-data.js, so the rules are testable without C4C.
   */
  async function fetchOriginOfDataRows({ partNumbers, fresh = false }) {
    const allParts = [...new Set((partNumbers || []).map((p) => String(p || '').trim()).filter(Boolean))].slice(0, LOOKUP_MAX_PARTS);
    if (allParts.length === 0) return { status: 'OK', suppliers: [], warehouses: [], spus: [] };
    const gated = await gate(allParts[0]);
    if (gated.error) return gated.error;
    const destination = gated.destination;
    const ckey = (p) => `origin|${destination.url}|${p}`;
    const cachedSuppliers = [];
    const cachedWarehouses = [];
    const cachedSpus = [];
    const parts = [];
    for (const p of allParts) {
      const hit = cache && !fresh ? cache.get(ckey(p)) : undefined;
      if (hit && hit.spus) { cachedSuppliers.push(...hit.suppliers); cachedWarehouses.push(...hit.warehouses); cachedSpus.push(...hit.spus); } else { parts.push(p); } // an entry without SPU (its read failed) is asked again
    }
    if (parts.length === 0) return { status: 'OK', suppliers: cachedSuppliers, warehouses: cachedWarehouses, spus: cachedSpus };

    const r = fields.read;
    const root = destination.url.replace(/\/$/, '') + r.originServicePath;
    const headers = { ...authHeaders(destination), Accept: 'application/json' };
    // One collection for one chunk of parts: all pages (C4C answers a long result in pages and says where the next
    // one is in d.__next — ignoring it would silently drop suppliers/warehouses of the later parts).
    const getAll = async (collection, chunkParts) => {
      const filter = chunkParts.map((p) => `${r.originMaterial} eq '${odataLit(p)}'`).join(' or ');
      let url = `${root}/${collection}?$filter=${filter}&$top=500`;
      const rows = [];
      for (let page = 0; url && page < MAX_PAGES; page++) {
        const res = await fetchImpl(url, { method: 'GET', headers });
        if (!res.ok) { const e = new Error(`HTTP ${res.status} on ${r.originServicePath}/${collection}`); e.http = true; throw e; }
        const body = await res.json();
        rows.push(...((body.d && body.d.results) || []));
        url = body.d && body.d.__next ? String(body.d.__next) : '';
      }
      return rows;
    };
    const str = (v) => (v !== undefined && v !== null ? String(v).trim() : '');
    try {
      let spuNote = '';
      const spuOf = async (chunkParts) => {
        if (!r.originNodeCollection) return [];
        try { return await getAll(r.originNodeCollection, chunkParts); }
        catch (e) { spuNote = `SPU could not be read (${e.message}) — check the Origin-of-Data node collection and its Spu_Qty field names on the Connections field map.`; return []; }
      };
      const perChunk = await mapLimit(chunked(parts, LOOKUP_CHUNK), LOOKUP_PARALLEL,
        (chunkParts) => Promise.all([getAll(r.originSupplierCollection, chunkParts), getAll(r.originWarehouseCollection, chunkParts), spuOf(chunkParts)]));
      const supplierRows = perChunk.flatMap((c) => c[0]);
      const warehouseRows = perChunk.flatMap((c) => c[1]);
      const toQty = (v) => { const n = Number(String(v === undefined || v === null ? '' : v).replace(',', '.')); return Number.isFinite(n) && n > 0 ? n : 0; };
      const spus = perChunk.flatMap((c) => c[2]).map((x) => ({
        partNumber: str(x[r.originMaterial]),
        ood: str(x[r.originOod]),
        spu: toQty(x[r.originSpu]),
        spuLarge: toQty(x[r.originSpuLarge]),
        uom: str(x[r.originBaseUom]),
        shortNumber: r.originShortNumber ? str(x[r.originShortNumber]) : '',
        stockType: r.originStockType ? str(x[r.originStockType]) : '',
      }));
      const suppliers = supplierRows.map((x) => ({
        partNumber: str(x[r.originMaterial]),
        ood: str(x[r.originOod]),
        parentOod: str(x[r.originParentOod]),
        supplierId: str(x[r.originSupplierCode]),
        externalId: str(x[r.originSupplierExternalId]),
        name: str(x[r.originSupplierName]),
        isDefault: x[r.originSupplierDefault] === true,
      }));
      const warehouses = warehouseRows.map((x) => ({
        partNumber: str(x[r.originMaterial]),
        ood: str(x[r.originOod]),
        warehouseId: str(x[r.originWarehouseId]),
        stockClassRaw: str(x[r.originStockClass]),
        strategyCode: str(x[r.originStrategyCode]),
        strategyDesc: str(x[r.originStrategyDesc]),
        leadTime: str(x[r.originLeadTime]),
        country: str(x[r.originCountry]),
        preferred: isTrue(x[r.originPreferredWarehouse]),
      }));
      if (cache) {
        for (const p of parts) {
          cache.set(ckey(p), { suppliers: suppliers.filter((x) => x.partNumber === p), warehouses: warehouses.filter((x) => x.partNumber === p), spus: spuNote ? undefined : spus.filter((x) => x.partNumber === p) });
        }
      }
      return { status: 'OK', suppliers: [...cachedSuppliers, ...suppliers], warehouses: [...cachedWarehouses, ...warehouses], spus: [...cachedSpus, ...spus], ...(spuNote ? { spuNote } : {}) };
    } catch (err) {
      return { status: 'C4C_ERROR', message: `C4C Origin of Data lookup failed: ${err.message}` };
    }
  }

  /** For the admin "Connections" view: what this adapter would talk to, and whether a
   *  destination is actually configured — never the credentials themselves. */
  async function describe() {
    const destination = await resolveDestination(destinationName);
    return {
      destinationName,
      configured: !!(destination && destination.url && destination.username && destination.password),
      urlConfigured: !!(destination && destination.url),
      credentialsConfigured: !!(destination && destination.username && destination.password),
      url: destination && destination.url ? destination.url : null,
      servicePath,
      fieldMap: fields,
    };
  }

  return {
    writeBack: timed(writeBack),
    fetchObjectItems: timed(fetchObjectItems),
    listItemIds: timed(listItemIds),
    deleteItems: timed(deleteItems),
    searchProducts: timed(searchProducts),
    fetchProductDetails: timed(fetchProductDetails),
    fetchOriginOfDataRows: timed(fetchOriginOfDataRows),
    describe,
    fields,
  };
}

function resetLearnedReads() { learnedCustomerRead.clear(); }

module.exports = { createC4cClient, DEFAULT_FIELD_MAP, DEFAULT_SERVICE_PATH, resetLearnedReads, multipartBatch };
