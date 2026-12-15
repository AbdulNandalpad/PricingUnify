const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createC4cClient: createRawClient } = require('../lib/c4c-client');

const { batchAware } = require('./batch-aware');
function createC4cClient(opts = {}) {
  return createRawClient(opts.fetchImpl ? { ...opts, fetchImpl: batchAware(opts.fetchImpl) } : opts);
}

/** Unit tests against a fake fetch — the real C4C never exists in this sandbox, and the
 *  adapter's whole contract (typed NOT_CONFIGURED, CSRF + ETag mechanics, 412 -> typed
 *  conflict, OPPORTUNITY-never-writes-price) is testable without it. */

const DEST = { name: 'C4C_ODATA', url: 'https://my-c4c.example', username: 'tech-user', password: 'secret' };

function jsonRes(body, { status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (k) => headers[k.toLowerCase()] || null },
    json: async () => body,
  };
}

/** A fake C4C: one quote Q-1 with items EU-T100 and P-10023, recording every request. */
function fakeC4c({ patchStatus = 204, items } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const tokenHeaders = init.headers && init.headers['x-csrf-token'] === 'fetch' ? { 'x-csrf-token': 'csrf-123' } : {};
    if (init.method === 'GET' && init.headers['x-csrf-token'] === 'fetch' && /\/$/.test(url)) {
      return jsonRes({}, { headers: { 'x-csrf-token': 'csrf-123' } });
    }
    if (init.method === 'GET' && url.includes('SalesQuoteCollection') || (init.method === 'GET' && url.includes('OpportunityCollection'))) {
      return jsonRes({ d: { results: [{ ObjectID: 'HDR-OBJ-1', __metadata: { etag: 'W/"hdr-1"' } }] } }, { headers: tokenHeaders });
    }
    if (init.method === 'GET' && (url.includes('SalesQuoteItemCollection') || url.includes('OpportunityItemCollection'))) {
      return jsonRes({ d: { results: items || [
        { ObjectID: 'ITM-1', ItemID: '10', ID: '10', ProductInternalID: 'EU-T100', ProductID: 'EU-T100', __metadata: { etag: 'W/"itm-1"' } },
        { ObjectID: 'ITM-2', ItemID: '20', ProductInternalID: 'P-10023', __metadata: { etag: 'W/"itm-2"' } },
      ] } });
    }
    if (init.method === 'PATCH') {
      return jsonRes({}, { status: patchStatus });
    }
    throw new Error('unexpected call: ' + init.method + ' ' + url);
  };
  return { calls, fetchImpl };
}

test('no destination configured -> typed C4C_NOT_CONFIGURED, nothing attempted', async () => {
  const client = createC4cClient({ resolveDestination: () => null, fetchImpl: () => { throw new Error('must not be called'); } });
  const res = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', items: [{ partNumber: 'EU-T100' }], user: 'alice' });
  assert.equal(res.status, 'C4C_NOT_CONFIGURED');
  assert.match(res.message, /C4C_ODATA/);
});

test('QUOTE write-back: ETag-guarded item PATCHes with the mapped fields, then the header audit flags', async () => {
  const c4c = fakeC4c();
  const fixedNow = new Date('2026-11-24T10:00:00Z');
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl, now: () => fixedNow, fieldMap: { externallyPriced: 'ExternallyPriced_SDK', pricedBy: 'PricedBy_SDK', pricedOn: 'PricedOn_SDK' } });

  const res = await client.writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ partNumber: 'EU-T100', quantity: 50, priceUnit: 100, currency: 'EUR', cost: '100.00', landedCost: '130.78', price: '150.00', marginPct: '12.8', pricingType: 'COST_PLUS', additionalCost: '1' }],
  });
  assert.equal(res.status, 'OK');
  assert.equal(res.written, 1);

  const itemPatch = c4c.calls.find((c) => c.method === 'PATCH' && c.url.includes("SalesQuoteItemCollection('ITM-1')"));
  assert.ok(itemPatch, 'item ITM-1 was patched');
  assert.equal(itemPatch.headers['If-Match'], 'W/"itm-1"'); // never a blind overwrite
  assert.equal(itemPatch.headers['x-csrf-token'], 'csrf-123');
  // the REAL C4C item fields (from the tenant's own quote-item feed), amounts with their currency
  assert.deepEqual(itemPatch.body, {
    Quantity: '50', // an update carries the quantity too
    CostAmountContent_KUT: '130.78', CostAmountcurrencyCode_KUT: 'EUR', // C4C CostAmount: cost per price unit
    ZItemCostcontent: '65.39', ZItemCostcurrencyCode: 'EUR',            // line cost total: 130.78 x 50 / 100
    MainPrice: '150.00', MainPriceCurrencyCode: 'EUR',                   // the standard item price per price unit
    ZItemMargincontent: '9.61', ZItemMargincurrencyCode: 'EUR',          // line value 75.00 - cost total 65.39
    ZItemMarginPercent: '12.813',                                        // 9.61 / 75.00, 3 decimals like C4C's 68.995
    ZMarginBI_KUT: '12.8',                                               // percent, as C4C stores it
    ZAddCost_KUT: '1',                                                   // the flag STAYS as the user chose it (a record of how the cost was built)
  }); // (the write user skips C4C's own derivation, so the totals are written; NetAmount is the pricing engine's)
  // the old placeholder names are gone: C4C answered "Property 'Cost_SDK' not found"
  assert.equal(itemPatch.body.Cost_SDK, undefined);

  const headerPatch = c4c.calls.find((c) => c.method === 'PATCH' && c.url.includes("SalesQuoteCollection('HDR-OBJ-1')"));
  assert.ok(headerPatch, 'header audit flags were written');
  assert.equal(headerPatch.body.ExternallyPriced_SDK, true);
  assert.equal(headerPatch.body.PricedBy_SDK, 'alice'); // always the logged-in user
  assert.equal(headerPatch.body.PricedOn_SDK, fixedNow.toISOString());
});

test('OPPORTUNITY write-back NEVER writes a price or margin, whatever the caller sends', async () => {
  const c4c = fakeC4c();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl, fieldMap: { externallyPriced: 'ExternallyPriced_SDK', pricedBy: 'PricedBy_SDK', pricedOn: 'PricedOn_SDK' } });

  const res = await client.writeBack({
    objectType: 'OPPORTUNITY', objectId: 'O-9', user: 'bob',
    items: [{ partNumber: 'EU-T100', cost: '100.00', landedCost: '130.78', price: '130.78', marginPct: '23.5 %', pricingType: 'COST_PLUS' }],
  });
  assert.equal(res.status, 'OK');

  const itemPatch = c4c.calls.find((c) => c.method === 'PATCH' && c.url.includes('OpportunityItemCollection'));
  assert.ok(itemPatch);
  assert.equal(itemPatch.body.MainPrice, undefined);
  assert.equal(itemPatch.body.MainPriceCurrencyCode, undefined);
  assert.equal(itemPatch.body.ZMarginBI_KUT, undefined);
  assert.equal(itemPatch.body.CostAmountContent_KUT, '130.78'); // cost fields still go
  const headerPatch = c4c.calls.find((c) => c.method === 'PATCH' && c.url.includes('OpportunityCollection('));
  assert.equal(headerPatch.body.ExternallyPriced_SDK, true); // audit flags on both object types
});

test('a 412 on an item PATCH is the typed conflict outcome, naming the part', async () => {
  const c4c = fakeC4c({ patchStatus: 412 });
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ partNumber: 'EU-T100', landedCost: '130.78' }],
  });
  assert.equal(res.status, 'C4C_CONFLICT');
  assert.equal(res.message, 'Object changed in C4C, reload.');
  assert.deepEqual(res.partNumbers, ['EU-T100']);
});

test('a product that is not an item of the C4C object is a typed error, not a silent skip', async () => {
  const c4c = fakeC4c();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ partNumber: 'NOT-ON-QUOTE', landedCost: '1.00' }],
  });
  assert.equal(res.status, 'C4C_ERROR');
  assert.match(res.message, /NOT-ON-QUOTE/);
});

test('the field map is configuration: an override changes what gets written, not the code', async () => {
  const c4c = fakeC4c();
  const client = createC4cClient({
    resolveDestination: () => DEST,
    fetchImpl: c4c.fetchImpl,
    fieldMap: { price: 'zNetPrice', landedCost: 'zLandedCost', priceCurrency: '' },
  });
  await client.writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ partNumber: 'EU-T100', landedCost: '130.78', price: '130.78' }],
  });
  const itemPatch = c4c.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection'));
  assert.equal(itemPatch.body.zNetPrice, '130.78');
  assert.equal(itemPatch.body.zLandedCost, '130.78');
  assert.equal(itemPatch.body.MainPrice, undefined);
  assert.equal(itemPatch.body.CostAmountContent_KUT, undefined);
});

test('write-back: the derived line totals can be switched off by blanking their field names; an opportunity gets the cost total but never a margin', async () => {
  const off = fakeC4c();
  await createC4cClient({ resolveDestination: () => DEST, fetchImpl: off.fetchImpl, fieldMap: { lineCost: '', lineMargin: '', lineMarginPct: '' } })
    .writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', quantity: 50, priceUnit: 100, currency: 'EUR', landedCost: '130.78', price: '150' }] });
  const b1 = off.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body;
  assert.equal(b1.ZItemCostcontent, undefined);
  assert.equal(b1.ZItemMarginPercent, undefined);

  const opp = fakeC4c();
  await createC4cClient({ resolveDestination: () => DEST, fetchImpl: opp.fetchImpl })
    .writeBack({ objectType: 'OPPORTUNITY', objectId: 'O-1', user: 'alice', items: [{ partNumber: 'EU-T100', quantity: 50, priceUnit: 100, currency: 'EUR', landedCost: '130.78', price: '150' }] });
  const b2 = opp.calls.find((c) => c.method === 'PATCH' && c.url.includes('OpportunityItemCollection')).body;
  assert.equal(b2.ItemCostcontent, '65.39'); // an opportunity item's own cost-total property
  assert.equal(b2.ZItemCostcontent, undefined);
  assert.equal(b2.ZItemMargincontent, undefined);
  assert.equal(b2.ZItemMarginPercent, undefined);
});

test('write-back: a price unit that differs from the C4C item\'s own (MainPriceBaseQuantity) is refused before anything is written', async () => {
  const c4c = fakeC4c({ items: [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'EU-T100', MainPriceBaseQuantity: '100.00000000000000', __metadata: { etag: 'W/"1"' } }] });
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const bad = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', itemId: '10', priceUnit: 1, landedCost: '1', price: '2', currency: 'EUR' }] });
  assert.equal(bad.status, 'C4C_ERROR');
  assert.match(bad.message, /Price unit differs.*prices per 100 pcs, the app per 1/);
  assert.equal(c4c.calls.filter((c) => c.method === 'PATCH').length, 0);
  const ok = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', itemId: '10', priceUnit: 100, landedCost: '1', price: '2', currency: 'EUR' }] });
  assert.equal(ok.status, 'OK');
});

test('write-back: header audit is OFF by default (no header update at all); when names are configured, a refusal is a WARNING on an OK result', async () => {
  const refuse = async (url, init) => {
    if (init.method === 'PATCH' && url.includes('SalesQuoteCollection(')) {
      return { ...jsonRes({}, { status: 400 }), text: async () => JSON.stringify({ error: { message: { value: "Property 'PricedBy_SDK' not found" } } }) };
    }
    return base.fetchImpl(url, init);
  };
  const base = fakeC4c();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: refuse, fieldMap: { externallyPriced: 'ExternallyPriced_SDK', pricedBy: 'PricedBy_SDK', pricedOn: 'PricedOn_SDK' } });
  const res = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', landedCost: '1' }] });
  assert.equal(res.status, 'OK');
  assert.equal(res.written, 1);
  assert.match(res.warning, /items were written, but C4C rejected the header audit update \(HTTP 400: Property 'PricedBy_SDK' not found\)/);

  const off = fakeC4c();
  const quiet = createC4cClient({ resolveDestination: () => DEST, fetchImpl: off.fetchImpl }); // the default: audit fields are off
  const ok = await quiet.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', landedCost: '1' }] });
  assert.equal(ok.status, 'OK');
  assert.equal(ok.warning, undefined);
  assert.equal(off.calls.filter((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteCollection(')).length, 0);
});

test('write-back: a line with nothing mapped is refused before any PATCH; no quantity -> no line total (never a guess)', async () => {
  const c4c = fakeC4c();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const bare = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl, fieldMap: { additionalCostReset: '' } });
  const none = await bare.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', cost: '5', pricingType: 'COST_PLUS' }] });
  assert.equal(none.status, 'C4C_ERROR');
  assert.match(none.message, /Nothing to write/);
  assert.equal(c4c.calls.filter((c) => c.method === 'PATCH').length, 0);

  const noQty = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', landedCost: '2.5', currency: 'USD' }] });
  assert.equal(noQty.status, 'OK');
  const patch = c4c.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection'));
  assert.deepEqual(patch.body, { CostAmountContent_KUT: '2.5', CostAmountcurrencyCode_KUT: 'USD' }); // no flag on the line -> none written
});

// --- READ side: fetchObjectItems (fill the pricing grid from a C4C object) ---

function fakeC4cRead() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method });
    if (url.includes('SalesQuoteCollection?')) {
      return jsonRes({ d: { results: [{ ObjectID: 'HDR-OBJ-1', BuyerPartyName: 'Boston Scientific', BuyerPartyID: '32539', CurrencyCode: 'EUR' }] } });
    }
    if (url.includes("CorporateAccountCollection('ACC-OBJ-1')/CorporateAccountSalesData")) {
      // Real sales-data shape: several sales orgs, only some carry a price group.
      return jsonRes({ d: { results: [{ SalesOrganisationID: 'TSSOTHER', PriceGroupCode: '' }, { SalesOrganisationID: 'TSSGERMANY', PriceGroupCode: 'X0' }] } });
    }
    if (url.includes('CorporateAccountCollection?')) {
      // Real account row (account 32539): note CURRENCY_KUT is genuinely empty on this tenant.
      return jsonRes({ d: { results: [{ ObjectID: 'ACC-OBJ-1', AccountID: '32539', ExternalID: '0001035211', ExternalSystem: 'SAP',
        CustomerABCClassificationCode: 'A', CountryCode: 'DE', SALESTERRITORYDETCODE: 'GJ1', CURRENCY_KUT: '', OOD_Routing_KUT: '' }] } });
    }
    if (url.includes('SalesQuoteItemCollection?')) {
      return jsonRes({ d: { results: [
        { ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'EU-T100', PROD_DESC: 'Seal kit', Quantity: '10.00000000000000', QuantityMeasureUnitCode: 'EA',
          ZProductBuyerID: 'CUST-4711', OriginOfDataID: 'SAP', WarehouseID: 'EU01', ZNumberOfPicks: '2', ZLeadTime: '6', ZAddCost_KUT: '1',
          ProductCategoryID: 'OR', PriceBreakIndicator_KUT: false, AlternativeToItemID: '' },
        { ObjectID: 'ITM-2', ItemID: '20', ProductInternalID: 'P-10023', Quantity: '5' },
      ] } });
    }
    throw new Error('unexpected: ' + url);
  };
  return { calls, fetchImpl };
}

test('fetchObjectItems returns the header context and every grid column the Products tab carries', async () => {
  const c4c = fakeC4cRead();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.fetchObjectItems({ objectType: 'QUOTE', objectId: 'Q-140981' });
  assert.equal(res.status, 'OK');
  assert.deepEqual(res.header, { account: 'Boston Scientific', currency: 'EUR', salesOrg: null });
  assert.equal(res.items.length, 2);
  assert.deepEqual(res.items[0], {
    itemId: '10', partNumber: 'EU-T100', description: 'Seal kit', quantity: '10.00000000000000', uom: 'EA',
    customerPartNumber: 'CUST-4711', ood: 'SAP', warehouse: 'EU01', picks: '2', leadTime: '6',
    additionalCost: '1', supplier: '', // no supplier field on the quote item (confirmed on the real tenant)
    priceState: null, // the tenant's item feed carries no price-state fields here
    productCategory: 'OR', priceBreak: false, alternativeToLine: '',
    customItemId: '', itemType: '',
  });
  assert.equal(res.items[1].partNumber, 'P-10023'); // sparse rows come back with empty strings, never undefined keys
  assert.equal(res.items[1].ood, '');
});

test('fetchObjectItems distinguishes "no URL" from "URL set but credentials missing" — both typed, nothing called', async () => {
  const none = createC4cClient({ resolveDestination: () => null, fetchImpl: () => { throw new Error('must not call'); } });
  assert.equal((await none.fetchObjectItems({ objectType: 'QUOTE', objectId: 'Q-1' })).status, 'C4C_NOT_CONFIGURED');

  const urlOnly = createC4cClient({
    resolveDestination: () => ({ name: 'C4C_ODATA', url: 'https://my332854.crm.ondemand.com', username: null, password: null }),
    fetchImpl: () => { throw new Error('must not call'); },
  });
  const res = await urlOnly.fetchObjectItems({ objectType: 'QUOTE', objectId: 'Q-1' });
  assert.equal(res.status, 'C4C_CREDENTIALS_MISSING');
  assert.match(res.message, /C4C_USERNAME/);
});

test('searchProducts queries the material collection and maps id/description; typed when unconfigured', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push(url);
    return jsonRes({ d: { results: [
      { ID: 'EU-T100', Description: 'Verification part' },
      { ID: 'EU-T200', Description: null },
    ] } });
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl });
  const res = await client.searchProducts({ query: 'EU-T' });
  assert.equal(res.status, 'OK');
  assert.equal(res.source, 'C4C');
  assert.deepEqual(res.products, [
    { id: 'EU-T100', description: 'Verification part' },
    { id: 'EU-T200', description: '' },
  ]);
  assert.match(calls[0], /ProductCollection\?\$filter=startswith\(ID,'EU-T'\)/);
  // Product master lives on the full c4codata service, not the c4codataapi one used for quotes.
  assert.match(calls[0], /\/sap\/c4c\/odata\/v1\/c4codata\/ProductCollection/);

  const offline = createC4cClient({ resolveDestination: () => null, fetchImpl: () => { throw new Error('no'); } });
  assert.equal((await offline.searchProducts({ query: 'EU-T' })).status, 'C4C_NOT_CONFIGURED');
});

test('fetchProductDetails looks up a set of parts in one or-filtered call and maps description/base UoM', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return jsonRes({ d: { results: [
      { ID: 'ORAR00125-N7H07', Description: 'O-Rings', UnitOfMeasureCode: 'EA' },
      { ID: 'EU-T100', Description: 'Verification part', UnitOfMeasureCode: null },
    ] } });
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl });
  const res = await client.fetchProductDetails({ partNumbers: ['ORAR00125-N7H07', 'EU-T100', 'ORAR00125-N7H07', '  '] });
  assert.equal(res.status, 'OK');
  assert.deepEqual(res.products, {
    'ORAR00125-N7H07': { description: 'O-Rings', uom: 'EA', categories: [], sales: [] },
    'EU-T100': { description: 'Verification part', uom: '', categories: [], sales: [] },
  });
  assert.match(calls[0], /&\$expand=ProductCategoryAssignment$/); // ProductSales is NOT expanded by default (heavy, unused)
  assert.ok(!calls[0].includes('ProductSales'));
  // One call, duplicates/blanks dropped, or-joined filter against the material collection.
  assert.equal(calls.length, 1);
  assert.match(calls[0], /ProductCollection\?\$filter=ID eq 'ORAR00125-N7H07' or ID eq 'EU-T100'/);

  // No parts -> nothing called, empty OK. Unconfigured -> typed, nothing called.
  assert.deepEqual(await client.fetchProductDetails({ partNumbers: [] }), { status: 'OK', products: {} });
  const offline = createC4cClient({ resolveDestination: () => null, fetchImpl: () => { throw new Error('no'); } });
  assert.equal((await offline.fetchProductDetails({ partNumbers: ['X'] })).status, 'C4C_NOT_CONFIGURED');
});

test('fetchProductDetails names the parts C4C\'s product master does not hold (also from the cache), so the screen can refuse them', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonRes({ d: { results: [{ ID: 'KNOWN-1', Description: 'Known', UnitOfMeasureCode: 'EA' }] } }); };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl, cache: undefined });
  const res = await client.fetchProductDetails({ partNumbers: ['KNOWN-1', 'ORAR00446-V6T81', 'ORIE86000-N7003'] });
  assert.equal(res.status, 'OK');
  assert.deepEqual(res.unknown, ['ORAR00446-V6T81', 'ORIE86000-N7003']);
  assert.deepEqual(Object.keys(res.products), ['KNOWN-1']);
  // all found -> nothing unknown
  const ok = await client.fetchProductDetails({ partNumbers: ['KNOWN-1'] });
  assert.deepEqual(ok.unknown, []);
  assert.ok(calls >= 2);
});

test('fetchProductDetails returns the raw stock class per sales org when productSalesExpand is switched on, and retries without $expand if the tenant rejects it', async () => {
  const urls = [];
  const withSales = async (url) => {
    urls.push(url);
    return jsonRes({ d: { results: [{
      ID: 'ORAR00125-N7H07', Description: 'O-Rings', UnitOfMeasureCode: 'EA',
      ProductCategoryAssignment: { results: [{ ProductCategoryID: 'OR' }, { ProductCategoryID: 'OR' }] },
      ProductSales: { results: [
        { SalesOrganisationID: 'SO1', StockClass: 'MTS' },
        { SalesOrganisationID: 'SO2', StockClass: 'OMT' },
      ] },
    }] } });
  };
  const ok = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: withSales, fieldMap: { read: { productSalesExpand: true } } }).fetchProductDetails({ partNumbers: ['ORAR00125-N7H07'] });
  assert.deepEqual(ok.products['ORAR00125-N7H07'].categories, ['OR']); // duplicates collapsed
  assert.deepEqual(ok.products['ORAR00125-N7H07'].sales, [
    { salesOrg: 'SO1', stockClassRaw: 'MTS' },
    { salesOrg: 'SO2', stockClassRaw: 'OMT' },
  ]);

  const retry = [];
  const rejectsExpand = async (url) => {
    retry.push(url);
    if (url.includes('$expand')) return { ok: false, status: 400, json: async () => ({}) };
    return jsonRes({ d: { results: [{ ID: 'X', Description: 'Plain', UnitOfMeasureCode: 'PC' }] } });
  };
  const fallback = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: rejectsExpand }).fetchProductDetails({ partNumbers: ['X'] });
  assert.equal(fallback.status, 'OK');
  assert.equal(retry.length, 2); // expand attempt, then plain
  assert.deepEqual(fallback.products.X, { description: 'Plain', uom: 'PC', categories: [], sales: [] });
});

test('fetchOriginOfDataRows reads the OriginOfData service (supplier + warehouse) and maps the real row shape', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('OriginOfDataSupplierCollection')) {
      return jsonRes({ d: { results: [{
        MaterialID: 'ORAR00125-N7H07', OriginOfDataID: 'SMA', OriginOfDataID1: 'SMA',
        GlobalSupplierCode: 'X_TUI', ExternalID: '113955', SupplierName: 'Tuico Products SJC', DefaultSupplier: false,
      }] } });
    }
    if (url.includes('OriginOfDataOriginOfDataCollection')) {
      return jsonRes({ d: { results: [{ MaterialID: 'ORAR00125-N7H07', OriginOfDataID: 'SMA', Spu_Qty: '25.000', Large_Spu_Qty: '100', BaseMeasureUnitCode: 'EA' }] } });
    }
    return jsonRes({ d: { results: [{
      MaterialID: 'ORAR00125-N7H07', OriginOfDataID: 'SMA', WarehouseID: 'LG01', StockClass: 'OMT', Strategy_code: 'Z8', Strategy_desc: 'MTS-Z & QuickSeal', LeadTime: '14', Country_WH: 'US', PreferredWarehouse: true,
    }] } });
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl });
  const res = await client.fetchOriginOfDataRows({ partNumbers: ['ORAR00125-N7H07', 'ORAR00125-N7H07'] });
  assert.equal(res.status, 'OK');
  assert.deepEqual(res.suppliers, [{ partNumber: 'ORAR00125-N7H07', ood: 'SMA', parentOod: 'SMA', supplierId: 'X_TUI', externalId: '113955', name: 'Tuico Products SJC', isDefault: false }]);
  assert.deepEqual(res.warehouses, [{ partNumber: 'ORAR00125-N7H07', ood: 'SMA', warehouseId: 'LG01', stockClassRaw: 'OMT', strategyCode: 'Z8', strategyDesc: 'MTS-Z & QuickSeal', leadTime: '14', country: 'US', preferred: true }]);
  // SPU (ship pack unit) comes from the Origin-of-Data node: small = Spu_Qty, large = Large_Spu_Qty
  assert.deepEqual(res.spus, [{ partNumber: 'ORAR00125-N7H07', ood: 'SMA', spu: 25, spuLarge: 100, uom: 'EA', shortNumber: '', stockType: '' }]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((u) => u.includes('/sap/c4c/odata/cust/v1/originofdata/')));
  assert.match(calls[0], /OriginOfDataSupplierCollection\?\$filter=MaterialID eq 'ORAR00125-N7H07'&\$top=500/);

  assert.deepEqual(await client.fetchOriginOfDataRows({ partNumbers: [] }), { status: 'OK', suppliers: [], warehouses: [], spus: [] });
  const denied = createC4cClient({ resolveDestination: () => DEST, fetchImpl: async () => ({ ok: false, status: 403, json: async () => ({}) }) });
  const err = await denied.fetchOriginOfDataRows({ partNumbers: ['X'] });
  assert.equal(err.status, 'C4C_ERROR');
  assert.match(err.message, /HTTP 403 on \/sap\/c4c\/odata\/cust\/v1\/originofdata\//);
  const offline = createC4cClient({ resolveDestination: () => null, fetchImpl: () => { throw new Error('no'); } });
  assert.equal((await offline.fetchOriginOfDataRows({ partNumbers: ['X'] })).status, 'C4C_NOT_CONFIGURED');
});

test('fetchObjectItems also reads the customer header from the account (BuyerPartyID -> CorporateAccount), with the quote currency as the labelled fallback', async () => {
  const c4c = fakeC4cRead();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.fetchObjectItems({ objectType: 'QUOTE', objectId: '235616' });
  assert.deepEqual(res.customer, {
    accountId: '32539', quoteId: '235616', note: '',
    customerId: '0001035211', originOfData: 'SAP', originOfDataSource: 'ExternalSystem',
    classCode: 'A', countryCode: 'DE', salesTerritory: 'GJ1', segmentCode: '',
    currency: 'EUR', currencySource: 'QUOTE', // CURRENCY_KUT empty -> the quote's currency, and it says so
    priceGroup: 'X0', // first sales-data entry that has one, like C4C's own script
  });
  assert.ok(c4c.calls.some((c) => /CorporateAccountCollection\?\$filter=AccountID eq '32539'/.test(c.url)));
});

test('a failed customer lookup never fails the item fetch — the customer carries a note', async () => {
  const base = fakeC4cRead().fetchImpl;
  const fetchImpl = async (url, init) => (url.includes('CorporateAccountCollection?') ? { ok: false, status: 403, json: async () => ({}) } : base(url, init));
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl }).fetchObjectItems({ objectType: 'QUOTE', objectId: '235616' });
  assert.equal(res.status, 'OK');
  assert.equal(res.items.length, 2);
  assert.equal(res.customer.accountId, '32539');
  assert.match(res.customer.note, /HTTP 403/);
});

const PRICE_BREAK_ITEMS = [
  { ObjectID: 'ITM-A', ItemID: '10', ProductInternalID: 'EU-T100', __metadata: { etag: 'W/"a"' } },
  { ObjectID: 'ITM-B', ItemID: '20', ProductInternalID: 'EU-T100', __metadata: { etag: 'W/"b"' } }, // price-break line: same product
  { ObjectID: 'ITM-C', ItemID: '30', ProductInternalID: 'P-10023', __metadata: { etag: 'W/"c"' } },
];

test('write-back: a line carrying its C4C item number patches THAT item, even when the product repeats', async () => {
  const c4c = fakeC4c({ items: PRICE_BREAK_ITEMS });
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ partNumber: 'EU-T100', itemId: '10', landedCost: '1.00' }, { partNumber: 'EU-T100', itemId: '20', landedCost: '2.00' }],
  });
  assert.equal(res.status, 'OK');
  assert.equal(res.written, 2);
  const patches = c4c.calls.filter((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection'));
  assert.deepEqual(patches.map((c) => [c.url.match(/'(ITM-\w)'/)[1], c.body.CostAmountContent_KUT]), [['ITM-A', '1.00'], ['ITM-B', '2.00']]);
});

test('write-back: a repeated product with no item number is ambiguous -> typed error, and NOTHING is written', async () => {
  const c4c = fakeC4c({ items: PRICE_BREAK_ITEMS });
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ partNumber: 'P-10023', itemId: '30', landedCost: '9.00' }, { partNumber: 'EU-T100', landedCost: '1.00' }],
  });
  assert.equal(res.status, 'C4C_ERROR');
  assert.match(res.message, /appears on 2 items/);
  assert.equal(c4c.calls.filter((c) => c.method === 'PATCH').length, 0, 'validated up front: no partial write');
});

test('write-back: an unknown item number fails before any PATCH (no half-written quote)', async () => {
  const c4c = fakeC4c();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ partNumber: 'EU-T100', itemId: '10', landedCost: '1.00' }, { partNumber: 'P-10023', itemId: '99', landedCost: '2.00' }],
  });
  assert.equal(res.status, 'C4C_ERROR');
  assert.match(res.message, /Item 99/);
  assert.equal(c4c.calls.filter((c) => c.method === 'PATCH').length, 0);
});

test('OData literals: a quote character in an id is doubled, so it cannot rewrite the filter', async () => {
  const c4c = fakeC4c();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  await client.writeBack({ objectType: 'QUOTE', objectId: "1' or ID ne '", user: 'alice', items: [{ partNumber: 'EU-T100', landedCost: '1' }] });
  const lookup = c4c.calls.find((c) => c.method === 'GET' && c.url.includes('SalesQuoteCollection'));
  assert.ok(lookup.url.includes("eq '1''%20or%20ID%20ne%20'''"), lookup.url); // every quote doubled: the value stays one literal
});

/** C4C ties the CSRF token to the session cookie issued with it. A client that fetches the
 *  token and then sends the update WITHOUT that cookie is answered 403 — this fake models
 *  exactly that, which the first live write-back hit. */
function fakeC4cSessionBound({ patchStatus = 204, patchBody = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'GET' && init.headers['x-csrf-token'] === 'fetch' && /\/$/.test(url)) {
      return jsonRes({}, { headers: { 'x-csrf-token': 'csrf-123', 'set-cookie': 'sap-usercontext=sap-client=100; path=/; secure; HttpOnly' } });
    }
    if (init.method === 'GET' && url.includes('SalesQuoteCollection')) {
      return jsonRes({ d: { results: [{ ObjectID: 'HDR-OBJ-1', __metadata: { etag: 'W/"hdr-1"' } }] } });
    }
    if (init.method === 'GET' && url.includes('SalesQuoteItemCollection')) {
      return jsonRes({ d: { results: [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'EU-T100', __metadata: { etag: 'W/"itm-1"' } }] } });
    }
    if (init.method === 'PATCH') {
      if (!init.headers.Cookie || !/sap-usercontext=/.test(init.headers.Cookie)) {
        return jsonRes({}, { status: 403, headers: { 'x-csrf-token': 'Required' } });
      }
      const res = jsonRes({}, { status: patchStatus });
      if (patchBody !== null) { res.text = async () => patchBody; }
      return res;
    }
    throw new Error('unexpected call: ' + init.method + ' ' + url);
  };
  return { calls, fetchImpl };
}

test('write-back sends the session cookie from the CSRF request back on every update (else C4C answers 403)', async () => {
  const c4c = fakeC4cSessionBound();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl, fieldMap: { externallyPriced: 'ExternallyPriced_SDK', pricedBy: 'PricedBy_SDK', pricedOn: 'PricedOn_SDK' } });
  const res = await client.writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ partNumber: 'EU-T100', itemId: '10', landedCost: '1.19', price: '1.50' }],
  });
  assert.equal(res.status, 'OK');
  const patches = c4c.calls.filter((c) => c.method === 'PATCH');
  assert.equal(patches.length, 2); // item + header audit
  patches.forEach((p) => assert.match(p.headers.Cookie, /sap-usercontext=sap-client=100/));
  // the cookie jar is per run: nothing leaks onto the plain reads that came before the token
  const firstGet = c4c.calls[0];
  assert.equal(firstGet.headers.Cookie, undefined);
});

test('a refused update says WHY (C4C error text or the CSRF hint), not just the HTTP status', async () => {
  const body = JSON.stringify({ error: { code: 'X', message: { lang: 'en', value: 'Property Foo_X is invalid in SalesQuoteItem' } } });
  const c4c = fakeC4cSessionBound({ patchStatus: 400, patchBody: body });
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', itemId: '10', landedCost: '1' }] });
  assert.equal(res.status, 'C4C_ERROR');
  assert.match(res.message, /HTTP 400: Property Foo_X is invalid/);

  // and the CSRF case is named when C4C signals it (no cookie jar support -> simulate by a fetch that never sets one)
  const noCookie = async (url, init) => {
    if (init.method === 'GET' && init.headers['x-csrf-token'] === 'fetch' && /\/$/.test(url)) return jsonRes({}, { headers: { 'x-csrf-token': 'csrf-123' } });
    if (init.method === 'GET' && url.includes('SalesQuoteCollection')) return jsonRes({ d: { results: [{ ObjectID: 'H', __metadata: {} }] } });
    if (init.method === 'GET' && url.includes('SalesQuoteItemCollection')) return jsonRes({ d: { results: [{ ObjectID: 'I', ItemID: '10', ProductInternalID: 'EU-T100', __metadata: {} }] } });
    return jsonRes({}, { status: 403, headers: { 'x-csrf-token': 'Required' } });
  };
  const client2 = createC4cClient({ resolveDestination: () => DEST, fetchImpl: noCookie });
  const res2 = await client2.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', itemId: '10', landedCost: '1' }] });
  assert.match(res2.message, /HTTP 403: CSRF token not accepted/);
});

// --- lookups by part number: ALL parts, in chunks of 20, paged ---

test('product lookup covers every part (chunks of 20, a few in parallel) — it used to stop silently at the first 20', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const ids = [...decodeURIComponent(url).matchAll(/ID eq '([^']+)'/g)].map((m) => m[1]);
    return jsonRes({ d: { results: ids.map((id) => ({ ID: id, Description: 'd ' + id, UnitOfMeasureCode: 'PC' })) } });
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl });
  const parts = Array.from({ length: 45 }, (_, i) => `P-${i}`);
  const res = await client.fetchProductDetails({ partNumbers: [...parts, 'P-3', ' P-4 '] }); // duplicates / spaces collapse
  assert.equal(res.status, 'OK');
  assert.equal(Object.keys(res.products).length, 45);
  assert.equal(res.products['P-44'].description, 'd P-44');
  assert.equal(calls.length, 3); // 20 + 20 + 5
  calls.forEach((u) => assert.ok(u.length < 2000, 'each URL stays short'));
});

test('a tenant that rejects the $expand costs at most one extra call per chunk of the FIRST wave, then none', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('$expand')) return jsonRes({}, { status: 400 });
    const ids = [...decodeURIComponent(url).matchAll(/ID eq '([^']+)'/g)].map((m) => m[1]);
    return jsonRes({ d: { results: ids.map((id) => ({ ID: id, Description: 'd', UnitOfMeasureCode: 'PC' })) } });
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl });
  const res = await client.fetchProductDetails({ partNumbers: Array.from({ length: 100 }, (_, i) => `P-${i}`) }); // 5 chunks, 3 in flight
  assert.equal(Object.keys(res.products).length, 100);
  assert.equal(calls.filter((u) => u.includes('$expand')).length, 3); // only the first wave tried it; chunks 4 and 5 went plain at once
  assert.equal(calls.length, 3 + 5); // 3 rejected expands + 5 plain answers
});

test('Origin of Data rows: every part is looked up (chunked) and a paged answer is followed via d.__next', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const u = decodeURIComponent(url);
    if (u.includes('PAGE2')) return jsonRes({ d: { results: [{ MaterialID: 'P-0', OriginOfDataID: 'SAP', WarehouseID: 'W2' }] } });
    const ids = [...u.matchAll(/MaterialID eq '([^']+)'/g)].map((m) => m[1]);
    const rows = ids.map((id) => ({ MaterialID: id, OriginOfDataID: 'SAP', WarehouseID: 'W1' }));
    const isWarehouse = u.includes('OriginOfDataWarehouseCollection');
    // the first chunk's warehouse answer is paged: the rest of it sits behind __next
    return jsonRes({ d: { results: rows, ...(isWarehouse && ids.includes('P-0') ? { __next: 'https://my-c4c.example/sap/c4c/odata/cust/v1/originofdata/OriginOfDataWarehouseCollection?PAGE2' } : {}) } });
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl });
  const res = await client.fetchOriginOfDataRows({ partNumbers: Array.from({ length: 45 }, (_, i) => `P-${i}`) });
  assert.equal(res.status, 'OK');
  assert.equal(new Set(res.warehouses.map((w) => w.partNumber)).size, 45);
  assert.ok(res.warehouses.some((w) => w.warehouseId === 'W2'), 'the second page was read');
  assert.equal(res.suppliers.length, 45);
  assert.equal(calls.length, 3 * 3 + 1); // 3 chunks x (suppliers + warehouses + SPU node) + 1 extra page
});

test('quote items are read page by page: a long item list is not cut at the first page', async () => {
  const fetchImpl = async (url) => {
    const u = decodeURIComponent(url);
    if (u.includes('SalesQuoteCollection?')) return jsonRes({ d: { results: [{ ObjectID: 'H1', ID: '1', CurrencyCode: 'EUR' }] } });
    if (u.includes('ITEMS_PAGE2')) return jsonRes({ d: { results: [{ ObjectID: 'I3', ItemID: '30', ProductInternalID: 'C' }] } });
    if (u.includes('SalesQuoteItemCollection')) return jsonRes({ d: { results: [{ ObjectID: 'I1', ItemID: '10', ProductInternalID: 'A' }, { ObjectID: 'I2', ItemID: '20', ProductInternalID: 'B' }], __next: 'https://my-c4c.example/sap/c4c/odata/v1/c4codataapi/SalesQuoteItemCollection?ITEMS_PAGE2' } });
    return jsonRes({ d: { results: [] } });
  };
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl }).fetchObjectItems({ objectType: 'QUOTE', objectId: '1' });
  assert.equal(res.status, 'OK');
  assert.deepEqual(res.items.map((i) => i.partNumber), ['A', 'B', 'C']);
});

// --- write identity + lookup cache ---

test('write-back runs as the technical write user (C4C skips its heavy line logic for it); the read user still serves reads', async () => {
  const auth = [];
  const base = fakeC4c();
  const fetchImpl = async (url, init) => { auth.push([init.method, init.headers.Authorization]); return base.fetchImpl(url, init); };
  const WRITE = { name: 'C4C_ODATA_WRITE', url: 'https://my-c4c.example', username: '_C4C_DEV_ODA', password: 'w-secret' };
  const client = createC4cClient({ resolveDestination: () => DEST, resolveWriteDestination: () => WRITE, fetchImpl });
  const res = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', landedCost: '1', currency: 'EUR' }] });
  assert.equal(res.status, 'OK');
  assert.equal(res.writtenAs, '_C4C_DEV_ODA');
  assert.equal(res.warning, undefined);
  const expected = 'Basic ' + Buffer.from('_C4C_DEV_ODA:w-secret').toString('base64');
  assert.ok(auth.length > 0 && auth.every(([, a]) => a === expected), 'every call of the write run uses the write user');
});

test('without the write user\'s password the write falls back to the integration user and SAYS so (slower, never silent)', async () => {
  const c4c = fakeC4c();
  const NOPASS = { name: 'C4C_ODATA_WRITE', url: 'https://my-c4c.example', username: '_C4C_DEV_ODA', password: null };
  const res = await createC4cClient({ resolveDestination: () => DEST, resolveWriteDestination: () => NOPASS, fetchImpl: c4c.fetchImpl })
    .writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', landedCost: '1', currency: 'EUR' }] });
  assert.equal(res.status, 'OK');
  assert.equal(res.writtenAs, 'tech-user');
  assert.match(res.warning, /ran as "tech-user" because the write user's password \(C4C_WRITE_PASSWORD\) is not set/);
});

test('lookup cache: a part looked up moments ago is not asked of C4C again; fresh bypasses it; only the missing parts go out', async () => {
  const { createLookupCache } = require('../lib/lookup-cache');
  const cache = createLookupCache({ ttlSeconds: 60 });
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(decodeURIComponent(url));
    const ids = [...decodeURIComponent(url).matchAll(/ID eq '([^']+)'/g)].map((m) => m[1]);
    return jsonRes({ d: { results: ids.map((id) => ({ ID: id, Description: 'd ' + id, UnitOfMeasureCode: 'PC' })) } });
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl, cache });
  await client.fetchProductDetails({ partNumbers: ['A', 'B'] });
  assert.equal(calls.length, 1);
  const again = await client.fetchProductDetails({ partNumbers: ['A', 'B'] });
  assert.equal(calls.length, 1, 'served from the cache');
  assert.equal(again.products.B.description, 'd B');
  const partial = await client.fetchProductDetails({ partNumbers: ['A', 'C'] });
  assert.equal(calls.length, 2);
  assert.ok(calls[1].includes("ID eq 'C'") && !calls[1].includes("ID eq 'A'"), 'only the missing part was requested');
  assert.deepEqual(Object.keys(partial.products).sort(), ['A', 'C']);
  await client.fetchProductDetails({ partNumbers: ['A'], fresh: true });
  assert.equal(calls.length, 3, 'fresh goes to C4C');
});

test('lookup cache expires; Origin of Data rows are cached per part (including "no record")', async () => {
  const { createLookupCache } = require('../lib/lookup-cache');
  let t = 1000;
  const cache = createLookupCache({ ttlSeconds: 10, now: () => t });
  cache.set('k', 1);
  assert.equal(cache.get('k'), 1);
  t += 11000;
  assert.equal(cache.get('k'), undefined);
  assert.equal(createLookupCache({ ttlSeconds: 0 }).enabled, false);

  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    const ids = [...decodeURIComponent(url).matchAll(/MaterialID eq '([^']+)'/g)].map((m) => m[1]);
    const isWh = url.includes('OriginOfDataWarehouseCollection');
    return jsonRes({ d: { results: ids.filter((id) => id !== 'NOREC').map((id) => (isWh ? { MaterialID: id, OriginOfDataID: 'SAP', WarehouseID: '1020' } : { MaterialID: id, OriginOfDataID: 'SAP', GlobalSupplierCode: 'S1' })) } });
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl, cache: createLookupCache({ ttlSeconds: 60 }) });
  const first = await client.fetchOriginOfDataRows({ partNumbers: ['P1', 'NOREC'] });
  assert.equal(first.warehouses.length, 1);
  assert.equal(calls.length, 3); // suppliers, warehouses, SPU node
  const second = await client.fetchOriginOfDataRows({ partNumbers: ['P1', 'NOREC'] });
  assert.equal(calls.length, 3, 'both parts served from the cache, the part without a record too');
  assert.equal(second.warehouses.length, 1);
  assert.equal(second.suppliers[0].supplierId, 'S1');
});

test('timing: every C4C call is timed per kind (label + ms only) and returned with the result', async () => {
  const { labelOf, summarize } = require('../lib/timing');
  assert.equal(labelOf('get', "https://x/sap/c4c/odata/v1/c4codataapi/SalesQuoteItemCollection?$filter=ParentObjectID eq 'SECRET'"), 'GET SalesQuoteItemCollection');
  assert.equal(labelOf('PATCH', "https://x/c4codataapi/SalesQuoteItemCollection('00163E1234ID')"), "PATCH SalesQuoteItemCollection('…')");
  assert.deepEqual(summarize([{ label: 'GET A', ms: 100 }, { label: 'GET A', ms: 300, status: 500 }, { label: 'GET B', ms: 50 }]),
    [{ label: 'GET A', calls: 2, ms: 400, maxMs: 300, failed: 1 }, { label: 'GET B', calls: 1, ms: 50, maxMs: 50, failed: 0 }]);

  const c4c = fakeC4c();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', landedCost: '1', currency: 'EUR' }] });
  assert.equal(res.status, 'OK');
  const labels = res.timing.calls.map((c) => c.label);
  assert.ok(labels.includes('POST $batch'), labels.join(' | ')); // the whole write is ONE batch call
  assert.ok(labels.includes('GET SalesQuoteCollection'));
  assert.ok(!JSON.stringify(res.timing).includes('Q-1'), 'no ids in the timing');
  assert.equal(typeof res.timing.ms, 'number');
});

test('opening a quote reads the customer AND its price group in one call (via $expand); a tenant that rejects the expand falls back to the older two-call path', async () => {
  const mk = (rejectExpand) => {
    const calls = [];
    const fetchImpl = async (url) => {
      const u = decodeURIComponent(url);
      calls.push(u);
      if (u.includes('SalesQuoteCollection?')) return jsonRes({ d: { results: [{ ObjectID: 'H1', ID: '1', BuyerPartyID: '9', CurrencyCode: 'EUR' }] } });
      if (u.includes('SalesQuoteItemCollection')) return jsonRes({ d: { results: [] } });
      if (u.includes('CorporateAccountCollection?') && u.includes('$expand')) {
        if (rejectExpand) return jsonRes({}, { status: 400 });
        return jsonRes({ d: { results: [{ ObjectID: 'A1', ExternalID: '0001', CountryCode: 'DE', CorporateAccountSalesData: { results: [{ PriceGroupCode: 'X0' }] } }] } });
      }
      if (u.includes('CorporateAccountCollection?')) return jsonRes({ d: { results: [{ ObjectID: 'A1', ExternalID: '0001', CountryCode: 'DE' }] } });
      if (u.includes("CorporateAccountCollection('A1')/")) return jsonRes({ d: { results: [{ PriceGroupCode: 'X0' }] } });
      return jsonRes({ d: { results: [] } });
    };
    return { calls, client: createC4cClient({ resolveDestination: () => DEST, fetchImpl }) };
  };
  const fast = mk(false);
  const a = await fast.client.fetchObjectItems({ objectType: 'QUOTE', objectId: '1' });
  assert.equal(a.customer.priceGroup, 'X0');
  assert.equal(fast.calls.filter((u) => u.includes('CorporateAccount')).length, 1, 'customer + price group = one call');

  const slow = mk(true);
  const b = await slow.client.fetchObjectItems({ objectType: 'QUOTE', objectId: '1' });
  assert.equal(b.customer.priceGroup, 'X0', 'same answer on the fallback path');
  assert.equal(slow.calls.filter((u) => u.includes('CorporateAccount')).length, 3); // rejected expand + plain + sales data
});

// --- items built in the app are CREATED in C4C; values saved on an item are read back ---

function fakeC4cCreate({ existing = [], failCreateFor = null } = {}) {
  const calls = [];
  let next = (existing.length + 1) * 10;
  const fetchImpl = async (url, init) => {
    const u = decodeURIComponent(url);
    calls.push({ url: u, method: init.method, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'GET' && init.headers['x-csrf-token'] === 'fetch' && /\/$/.test(url)) return jsonRes({}, { headers: { 'x-csrf-token': 'csrf-1' } });
    if (init.method === 'GET' && u.includes('SalesQuoteCollection')) return jsonRes({ d: { results: [{ ObjectID: 'HDR', __metadata: { etag: 'h' } }] } });
    if (init.method === 'GET' && u.includes('SalesQuoteItemCollection')) return jsonRes({ d: { results: existing } });
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      if (failCreateFor && body.ProductInternalID === failCreateFor) return { ...jsonRes({}, { status: 400 }), text: async () => JSON.stringify({ error: { message: { value: "Property 'Foo' not found" } } }) };
      const id = String(next); next += 10;
      return jsonRes({ d: { ObjectID: 'NEW-' + id, ItemID: id, ProductInternalID: body.ProductInternalID } }, { status: 201 });
    }
    return jsonRes({}, { status: 204 });
  };
  return { calls, fetchImpl };
}

test('write-back CREATES the items that only exist in the app (and links price-break lines to the new C4C item numbers)', async () => {
  const c4c = fakeC4cCreate({ existing: [] });
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const common = { currency: 'USD', priceUnit: 100, create: true, ood: 'SMA', warehouse: 'LG01', picks: '1', uom: 'PC' };
  const res = await client.writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [
      { ...common, lineNo: '10', partNumber: 'ORAR00125-N7H07', quantity: 1, landedCost: '1.19', price: '1.59', marginPct: '25' },
      { ...common, lineNo: '20', partNumber: 'ORAR00125-N7H07', quantity: 10, landedCost: '1.19', price: '1.83', marginPct: '35', priceBreak: true, alternativeToLine: '10' },
    ],
  });
  assert.equal(res.status, 'OK');
  assert.equal(res.created, 2);
  assert.deepEqual(res.items, [{ lineNo: '10', itemId: '10', created: true }, { lineNo: '20', itemId: '20', created: true }]);
  const posts = c4c.calls.filter((c) => c.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].url.endsWith('/SalesQuoteItemCollection'), true);
  assert.equal(posts[0].body.ParentObjectID, 'HDR');
  assert.equal(posts[0].body.ProductInternalID, 'ORAR00125-N7H07');
  assert.equal(posts[0].body.Quantity, '1');
  assert.equal(posts[0].body.OriginOfDataID, 'SMA');
  assert.equal(posts[0].body.WarehouseID, 'LG01');
  assert.equal(posts[0].body.MainPrice, '1.59');          // the priced values go in the SAME create call
  assert.equal(posts[0].body.CostAmountContent_KUT, '1.19');
  assert.equal(posts[0].body.AlternativeToItemID, undefined);
  assert.equal(posts[1].body.PriceBreakIndicator_KUT, true);
  assert.equal(posts[1].body.AlternativeToItemID, '10', 'points at the C4C number of the line created just before');
  assert.equal(c4c.calls.filter((c) => c.method === 'PATCH').length, 0);
});

test('a mix: an item that is already in C4C is updated, a new one is created next to it', async () => {
  const c4c = fakeC4cCreate({ existing: [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'A', __metadata: { etag: 'e1' } }] });
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [
      { lineNo: '10', itemId: '10', partNumber: 'A', quantity: 1, landedCost: '1', currency: 'USD' },
      { lineNo: '20', create: true, partNumber: 'B', quantity: 5, landedCost: '2', currency: 'USD', priceBreak: true, alternativeToLine: '10' },
    ],
  });
  assert.equal(res.status, 'OK');
  assert.deepEqual(res.items, [{ lineNo: '10', itemId: '10', created: false }, { lineNo: '20', itemId: '20', created: true }]);
  assert.equal(c4c.calls.filter((c) => c.method === 'PATCH').length, 1);
  assert.equal(c4c.calls.find((c) => c.method === 'POST').body.AlternativeToItemID, '10');
});

test('write-back writes lines WITHOUT a calculation as items only (create and update), no cost/price fields', async () => {
  const c4c = fakeC4cCreate({ existing: [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'A', __metadata: { etag: 'e1' } }] });
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [
      { lineNo: '10', itemId: '10', partNumber: 'A', quantity: 3 },
      { lineNo: '20', create: true, partNumber: 'B', quantity: 5, ood: 'SMA' },
    ],
  });
  assert.equal(res.status, 'OK');
  assert.equal(res.written, 2);
  assert.equal(res.created, 1);
  const post = c4c.calls.find((c) => c.method === 'POST' && c.url.endsWith('/SalesQuoteItemCollection'));
  assert.equal(post.body.ProductInternalID, 'B');
  assert.equal(post.body.Quantity, '5');
  assert.equal(post.body.MainPrice, undefined);
  assert.equal(post.body.CostAmountContent_KUT, undefined);
  const patch = c4c.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection'));
  assert.equal(patch.body.Quantity, '3');
  assert.equal(patch.body.MainPrice, undefined);
});

test('a refused create says why; the group is one unit, so nothing from it is reported as written', async () => {
  const c4c = fakeC4cCreate({ failCreateFor: 'BAD' });
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ lineNo: '10', create: true, partNumber: 'GOOD', quantity: 1, landedCost: '1', currency: 'USD' }, { lineNo: '20', create: true, partNumber: 'BAD', quantity: 1, landedCost: '1', currency: 'USD' }],
  });
  assert.equal(res.status, 'C4C_ERROR');
  assert.match(res.message, /could not write 2 items together \("GOOD", "BAD"\) \(HTTP 400: Property 'Foo' not found\)/);
  assert.match(res.message, /one unit/);
  assert.equal(res.created, 0);
  assert.deepEqual(res.items, []);
  // the screen retries the group line by line: it needs C4C's own words alone and the line numbers of the refused group
  assert.equal(res.reason, "Property 'Foo' not found");
  assert.equal(res.httpStatus, 400);
  assert.deepEqual(res.failedLines, ['10', '20']);
  // one line alone: the good one is accepted, the bad one is refused with the same reason (what the retry relies on)
  const good = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: fakeC4cCreate({ failCreateFor: 'BAD' }).fetchImpl }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ lineNo: '10', create: true, partNumber: 'GOOD', quantity: 1, landedCost: '1', currency: 'USD' }],
  });
  assert.equal(good.status, 'OK');
  assert.equal(good.created, 1);
  const bad = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: fakeC4cCreate({ failCreateFor: 'BAD' }).fetchImpl }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ lineNo: '20', create: true, partNumber: 'BAD', quantity: 1, landedCost: '1', currency: 'USD' }],
  });
  assert.equal(bad.status, 'C4C_ERROR');
  assert.equal(bad.reason, "Property 'Foo' not found");
  assert.deepEqual(bad.failedLines, ['20']);
});

// Write-back speed: C4C needs several seconds per created item and refuses parallel creates on one quote, so the whole
// write goes out as ONE $batch changeset; only a line that points at a line created in the same run waits for it.
function countingC4c() {
  let next = 10;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = decodeURIComponent(url);
    calls.push({ method: init.method, url: u, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'GET' && init.headers['x-csrf-token'] === 'fetch' && /\/$/.test(url)) return jsonRes({}, { headers: { 'x-csrf-token': 'csrf-1' } });
    if (init.method === 'GET' && u.includes('SalesQuoteCollection')) return jsonRes({ d: { results: [{ ObjectID: 'HDR', __metadata: { etag: 'h' } }] } });
    if (init.method === 'GET' && u.includes('SalesQuoteItemCollection')) return jsonRes({ d: { results: [] } });
    if (init.method === 'POST') {
      const id = String(next); next += 10;
      return jsonRes({ d: { ObjectID: 'NEW-' + id, ItemID: id } }, { status: 201 });
    }
    return jsonRes({}, { status: 204 });
  };
  return { calls, fetchImpl };
}

test('write-back sends ALL items in ONE $batch: our own item numbers, price breaks point at them, type + TSS item ID go along', async () => {
  const c4c = countingC4c();
  // count the $batch requests the client really sends: the spy sits OUTSIDE the C4C-side wrapper
  const sent = [];
  const plays = batchAware(c4c.fetchImpl);
  const spy = async (url, init) => { if (init && init.method === 'POST' && String(url).endsWith('/$batch')) sent.push(String(init.body)); return plays(url, init); };
  const res = await createRawClient({ resolveDestination: () => DEST, fetchImpl: spy }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [
      { lineNo: '10', create: true, partNumber: 'A', quantity: 1, landedCost: '1', currency: 'USD', itemType: 'AGN', tssItemId: 'T-1' },
      { lineNo: '20', create: true, partNumber: 'B', quantity: 1, landedCost: '1', currency: 'USD' },
      { lineNo: '30', create: true, partNumber: 'A', quantity: 10, landedCost: '1', currency: 'USD', priceBreak: true, alternativeToLine: '10' },
      { lineNo: '40', create: true, partNumber: 'A', quantity: 20, landedCost: '1', currency: 'USD', priceBreak: true, alternativeToLine: '10' },
    ],
  });
  assert.equal(res.status, 'OK');
  assert.equal(res.created, 4);
  assert.equal(res.warning, undefined, 'C4C kept the numbers we sent: nothing to warn about');
  assert.equal(sent.length, 1, 'one $batch request for all four items');
  assert.equal((sent[0].match(/^POST /gm) || []).length, 4);
  assert.match(sent[0], /^Content-Type: multipart\/mixed; boundary=changeset_/m, 'one changeset = one transaction');
  assert.deepEqual(res.items.map((i) => i.lineNo), ['10', '20', '30', '40'], 'answer keeps the request order');
  const posts = c4c.calls.filter((c) => c.method === 'POST');
  assert.deepEqual(posts.map((p) => p.body.ItemID), ['10', '20', '30', '40'], 'the item numbers are the ones the app shows');
  assert.equal(posts[0].body.ProcessingTypeCode, 'AGN');
  assert.equal(posts[0].body.ItemID_KUT, 'T-1');
  for (const p of posts.filter((x) => x.body.PriceBreakIndicator_KUT)) assert.equal(p.body.AlternativeToItemID, '10', 'the link is the main line\'s number');
});

test('if C4C numbers a new item differently than sent, the result says so (the links may be wrong)', async () => {
  const c4c = fakeC4cCreate({ existing: [{ ObjectID: 'X', ItemID: '10', ProductInternalID: 'Z', __metadata: {} }] }); // its next free number is 20
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [{ lineNo: '50', create: true, partNumber: 'A', quantity: 1, landedCost: '1', currency: 'USD' }],
  });
  assert.equal(res.status, 'OK');
  assert.match(res.warning, /50 → 20/);
});

test('a tenant that does not offer $batch gets one call per item instead (nothing was processed by the refused batch)', async () => {
  const c4c = fakeC4cCreate();
  const noBatch = async (url, init) => (init && init.method === 'POST' && String(url).endsWith('/$batch') ? jsonRes({}, { status: 404 }) : c4c.fetchImpl(url, init));
  const res = await createRawClient({ resolveDestination: () => DEST, fetchImpl: noBatch }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice',
    items: [
      { lineNo: '10', create: true, partNumber: 'A', quantity: 1, landedCost: '1', currency: 'USD' },
      { lineNo: '20', create: true, partNumber: 'B', quantity: 1, landedCost: '1', currency: 'USD' },
    ],
  });
  assert.equal(res.status, 'OK');
  assert.equal(res.created, 2);
  assert.equal(c4c.calls.filter((c) => c.method === 'POST').length, 2);
});

test('OPPORTUNITY items use the opportunity entity\'s own names (from the Excel->C4C opportunity flow): create + cost unit, nothing quote-only', async () => {
  const calls = [];
  let next = 10;
  const fetchImpl = async (url, init) => {
    const u = decodeURIComponent(url);
    calls.push({ method: init.method, url: u, body: init.body ? JSON.parse(init.body) : null });
    if (init.method === 'GET' && init.headers['x-csrf-token'] === 'fetch' && /\/$/.test(url)) return jsonRes({}, { headers: { 'x-csrf-token': 'csrf-1' } });
    if (init.method === 'GET' && u.includes('OpportunityCollection')) return jsonRes({ d: { results: [{ ObjectID: 'OPP-H', __metadata: { etag: 'h' } }] } });
    if (init.method === 'GET' && u.includes('OpportunityItemCollection')) return jsonRes({ d: { results: [] } });
    if (init.method === 'POST') { const id = String(next); next += 10; return jsonRes({ d: { ObjectID: 'N' + id, ID: id } }, { status: 201 }); }
    return jsonRes({}, { status: 204 });
  };
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl }).writeBack({
    objectType: 'OPPORTUNITY', objectId: 'O-1', user: 'alice',
    items: [{ lineNo: '10', create: true, partNumber: 'ORAR00125', quantity: 50, uom: 'EA', priceUnit: 100, customerPartNumber: 'CUST-1', picks: '1', itemType: 'AGN', tssItemId: 'T-9',
      ood: 'SAP', warehouse: '1020', landedCost: '1.19', currency: 'USD', price: '2', marginPct: '40', trace: { configVersion: 'v1', steps: [], costCandidate: { value: '1', source: { system: 'CCD' } } }, result: { unitPrice: '1.19', currency: 'USD' } }],
  });
  assert.equal(res.status, 'OK');
  assert.deepEqual(res.items, [{ lineNo: '10', itemId: '10', created: true }]);
  const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/OpportunityItemCollection')).body;
  assert.equal(post.ParentObjectID, 'OPP-H');
  assert.equal(post.ProductID, 'ORAR00125', 'the opportunity item\'s product property');
  assert.equal(post.ProductInternalID, undefined);
  assert.equal(post.ID, '10', 'the item number is sent');
  assert.equal(post.QuantityUnitCode, 'EA');
  assert.equal(post.ZProductBuyerID_SDK, 'CUST-1');
  assert.equal(post.ZNumberOfPicks, '1');
  assert.equal(post.ItemID_KUT, 'T-9');
  assert.equal(post.CostAmountContent_KUT, '1.19');
  assert.equal(post.ItemCostcontent, '0.60', 'cost total = 1.19 x 50 / 100');
  assert.equal(post.ZCostUnit_KUTContent_KUT, '100');
  assert.equal(post.ZCostUnit_KUTUnitCode_KUT, 'EA');
  for (const quoteOnly of ['MainPrice', 'ZMarginBI_KUT', 'OriginOfDataID', 'WarehouseID', 'ProcessingTypeCode', 'ZAddCost_KUT', 'Cdesc_SDK', 'sDesc_SDK', 'PriceBreakIndicator_KUT', 'ZItemCostcontent']) {
    assert.equal(post[quoteOnly], undefined, `${quoteOnly} does not exist on an opportunity item`);
  }
});

test('an OPPORTUNITY quote-style read still works with the opportunity names (ID, ProductID, cost unit, saved cost)', async () => {
  const fetchImpl = async (url) => {
    const u = decodeURIComponent(url);
    if (u.includes('OpportunityCollection?')) return jsonRes({ d: { results: [{ ObjectID: 'OPP-H' }] } });
    if (u.includes('OpportunityItemCollection?')) return jsonRes({ d: { results: [{ ObjectID: 'I1', ID: '10', ProductID: 'ORAR00125', Quantity: '50.000', QuantityUnitCode: 'EA', ZProductBuyerID_SDK: 'CUST-1', CostAmountContent_KUT: '1.19', CostAmountcurrencyCode_KUT: 'USD', ZCostUnit_KUTContent_KUT: '100' }] } });
    return jsonRes({ d: { results: [] } });
  };
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl }).fetchObjectItems({ objectType: 'OPPORTUNITY', objectId: 'O-1' });
  assert.equal(res.status, 'OK');
  const it = res.items[0];
  assert.equal(it.itemId, '10');
  assert.equal(it.partNumber, 'ORAR00125');
  assert.equal(it.uom, 'EA');
  assert.equal(it.customerPartNumber, 'CUST-1');
  assert.deepEqual(it.saved, { landedCost: '1.19', costCurrency: 'USD', price: '', priceCurrency: '', priceUnit: '100', marginPct: '' });
});

test('an UPDATE carries the changed quantity (it used to reach C4C with the new price but the old quantity)', async () => {
  const c4c = fakeC4c({ items: [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'EU-T100', __metadata: { etag: 'W/"1"' } }] });
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', itemId: '10', quantity: 2, landedCost: '1', currency: 'EUR' }],
  });
  assert.equal(res.status, 'OK');
  assert.equal(c4c.calls.find((c) => c.method === 'PATCH').body.Quantity, '2');
});

test('items come back from C4C in item-number order, whatever order C4C answered in', async () => {
  const fetchImpl = async (url) => {
    const u = decodeURIComponent(url);
    if (u.includes('SalesQuoteCollection?')) return jsonRes({ d: { results: [{ ObjectID: 'H' }] } });
    if (u.includes('SalesQuoteItemCollection?')) return jsonRes({ d: { results: [{ ItemID: '20', ProductInternalID: 'B' }, { ItemID: '40', ProductInternalID: 'D' }, { ItemID: '10', ProductInternalID: 'A' }, { ItemID: '30', ProductInternalID: 'C' }] } });
    return jsonRes({ d: { results: [] } });
  };
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl }).fetchObjectItems({ objectType: 'QUOTE', objectId: 'Q-1' });
  assert.deepEqual(res.items.map((i) => i.itemId), ['10', '20', '30', '40']);
});

test('the customer read is NARROW ($select of the used properties only) and the account row is cached; the two-step load splits items from customer', async () => {
  require('../lib/c4c-client').resetLearnedReads();
  const urls = [];
  const fetchImpl = async (url) => {
    const u = decodeURIComponent(url);
    urls.push(u);
    if (u.includes('SalesQuoteCollection?')) return jsonRes({ d: { results: [{ ObjectID: 'H1', ID: '1', BuyerPartyID: '9', CurrencyCode: 'EUR' }] } });
    if (u.includes('SalesQuoteItemCollection')) return jsonRes({ d: { results: [{ ItemID: '10', ProductInternalID: 'A' }] } });
    if (u.includes('CorporateAccountCollection?')) return jsonRes({ d: { results: [{ ObjectID: 'A1', ExternalID: '0001', CountryCode: 'DE', CorporateAccountSalesData: { results: [{ PriceGroupCode: 'X0' }] } }] } });
    return jsonRes({ d: { results: [] } });
  };
  const { createLookupCache } = require('../lib/lookup-cache');
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl, cache: createLookupCache({ ttlSeconds: 60 }) });
  const acct = () => urls.filter((u) => u.includes('CorporateAccountCollection?'));

  // step 1: items only, no customer read at all
  const first = await client.fetchObjectItems({ objectType: 'QUOTE', objectId: '1', withCustomer: false });
  assert.equal(first.items.length, 1);
  assert.equal(first.customer, null);
  assert.equal(acct().length, 0);

  // step 2: customer only — one narrow call, no items read
  const itemCallsBefore = urls.filter((u) => u.includes('SalesQuoteItemCollection')).length;
  const second = await client.fetchObjectItems({ objectType: 'QUOTE', objectId: '1', customerOnly: true });
  assert.deepEqual(second.items, []);
  assert.equal(second.customer.priceGroup, 'X0');
  assert.equal(second.customer.customerId, '0001');
  assert.equal(urls.filter((u) => u.includes('SalesQuoteItemCollection')).length, itemCallsBefore, 'no items read');
  assert.equal(acct().length, 1);
  assert.match(acct()[0], /\$select=[^&]*ExternalID/);
  assert.match(acct()[0], /CorporateAccountSalesData\/PriceGroupCode/, 'only the price group of the sales data');

  // cached: the next open does not go back to C4C for the account; `fresh` does
  await client.fetchObjectItems({ objectType: 'QUOTE', objectId: '1', customerOnly: true });
  assert.equal(acct().length, 1, 'served from the cache');
  await client.fetchObjectItems({ objectType: 'QUOTE', objectId: '1', customerOnly: true, fresh: true });
  assert.equal(acct().length, 2, 'fresh bypasses the cache');
});

// ---- Deleting items / listing item numbers (the Products tab and the app must agree about which items exist) ----

function fakeC4cWithDelete({ deleteStatus = 204, items } = {}) {
  const base = fakeC4c({ items });
  const deletes = [];
  const fetchImpl = async (url, init) => {
    if (init.method === 'DELETE') {
      deletes.push({ url, ifMatch: init.headers['If-Match'] });
      return jsonRes({}, { status: deleteStatus });
    }
    return base.fetchImpl(url, init);
  };
  return { calls: base.calls, deletes, fetchImpl };
}

test('listItemIds: only the item numbers, via one narrow read (header, then items with $select)', async () => {
  const c4c = fakeC4c();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.listItemIds({ objectType: 'QUOTE', objectId: 'Q-1' });
  assert.deepEqual(res, { status: 'OK', objectId: 'Q-1', itemIds: ['10', '20'], timing: res.timing });
  const itemCall = c4c.calls.find((c) => c.url.includes('SalesQuoteItemCollection'));
  assert.match(itemCall.url, /\$select=ItemID/);
});

test('listItemIds: not configured -> typed outcome, nothing called', async () => {
  const client = createC4cClient({ resolveDestination: () => null, fetchImpl: () => { throw new Error('must not be called'); } });
  const res = await client.listItemIds({ objectType: 'QUOTE', objectId: 'Q-1' });
  assert.equal(res.status, 'C4C_NOT_CONFIGURED');
});

test('deleteItems: ONE $batch of DELETEs, each guarded by its own ETag; an item already gone is reported, not an error', async () => {
  const c4c = fakeC4cWithDelete();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const res = await client.deleteItems({ objectType: 'QUOTE', objectId: 'Q-1', itemIds: ['20', '30', '20'] });
  assert.equal(res.status, 'OK');
  assert.equal(res.deleted, 1);
  assert.deepEqual(res.deletedIds, ['20']);
  assert.deepEqual(res.alreadyGone, ['30']);
  assert.equal(c4c.deletes.length, 1);
  assert.match(c4c.deletes[0].url, /SalesQuoteItemCollection\('ITM-2'\)/);
  assert.equal(c4c.deletes[0].ifMatch, 'W/"itm-2"');
});

test('deleteItems: nothing to delete (all already gone) never calls DELETE; a refusal deletes nothing and says why', async () => {
  const none = fakeC4cWithDelete();
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: none.fetchImpl });
  const res = await client.deleteItems({ objectType: 'QUOTE', objectId: 'Q-1', itemIds: ['99'] });
  assert.deepEqual([res.status, res.deleted, res.alreadyGone], ['OK', 0, ['99']]);
  assert.equal(none.deletes.length, 0);

  const refused = fakeC4cWithDelete({ deleteStatus: 403 });
  const client2 = createC4cClient({ resolveDestination: () => DEST, fetchImpl: refused.fetchImpl });
  const bad = await client2.deleteItems({ objectType: 'QUOTE', objectId: 'Q-1', itemIds: ['10'] });
  assert.equal(bad.status, 'C4C_ERROR');
  assert.match(bad.message, /HTTP 403/);
  assert.equal(bad.deleted, 0);
});

test('deleteItems / write-back: a "locked" refusal (the quote is open in edit mode in C4C) is a typed C4C_LOCKED outcome that says what to do', async () => {
  const locked = (status) => {
    const base = fakeC4cWithDelete();
    return { ...base, fetchImpl: async (url, init) => {
      if (init.method === 'DELETE' || init.method === 'PATCH') { // the operations inside the $batch (replayed one by one by batchAware)
        return { ...jsonRes({}, { status }), text: async () => JSON.stringify({ error: { message: { value: 'Object is locked by user TSSUSER' } } }) };
      }
      return base.fetchImpl(url, init);
    } };
  };
  const c4c = locked(423);
  const del = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl }).deleteItems({ objectType: 'QUOTE', objectId: 'Q-1', itemIds: ['10'] });
  assert.equal(del.status, 'C4C_LOCKED');
  assert.match(del.message, /locked by user TSSUSER/);
  assert.match(del.message, /Save or close the quote in C4C/);
  assert.equal(del.deleted, 0);

  const write = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: locked(400).fetchImpl }).writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ lineNo: '10', itemId: '10', partNumber: 'A', quantity: 1 }] });
  assert.equal(write.status, 'C4C_LOCKED');
  assert.match(write.message, /Save or close the quote in C4C/);
});

test('customer read: a property C4C refuses by name is left out and never asked for again (learned once, not paid for on every opening)', async () => {
  require('../lib/c4c-client').resetLearnedReads();
  const urls = [];
  const fetchImpl = async (url) => {
    const u = decodeURIComponent(url);
    urls.push(u);
    if (u.includes('SalesQuoteCollection?')) return jsonRes({ d: { results: [{ ObjectID: 'H1', ID: '1', BuyerPartyID: '9', CurrencyCode: 'EUR' }] } });
    if (u.includes('CorporateAccountCollection?')) {
      if (u.includes('OOD_Routing_KUT')) return { ok: false, status: 400, headers: { get: () => null }, text: async () => "{\"error\":{\"message\":{\"value\":\"Property 'OOD_Routing_KUT' not found\"}}}" };
      return jsonRes({ d: { results: [{ ObjectID: 'A1', ExternalID: '0001', CountryCode: 'DE', CorporateAccountSalesData: { results: [{ PriceGroupCode: 'X0' }] } }] } });
    }
    return jsonRes({ d: { results: [] } });
  };
  const warn = console.warn; console.warn = () => {};
  try {
    const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl });
    const acct = () => urls.filter((u) => u.includes('CorporateAccountCollection?'));
    const first = await client.fetchObjectItems({ objectType: 'QUOTE', objectId: '1', customerOnly: true });
    assert.equal(first.customer.customerId, '0001');
    assert.equal(first.customer.priceGroup, 'X0', 'the expand still worked once the unknown property was dropped');
    assert.equal(acct().length, 2, 'one refused, one accepted');
    assert.doesNotMatch(acct()[1], /OOD_Routing_KUT/);
    const second = await client.fetchObjectItems({ objectType: 'QUOTE', objectId: '1', customerOnly: true });
    assert.equal(second.customer.customerId, '0001');
    assert.equal(acct().length, 3, 'the next opening asks once, without the refused property');
    assert.doesNotMatch(acct()[2], /OOD_Routing_KUT/);
  } finally { console.warn = warn; }
});

test('$batch wire format: a DELETE has no body and no content type, and ends with the blank line + the line break before the next boundary', () => {
  const { multipartBatch } = require('../lib/c4c-client');
  const { boundary, body } = multipartBatch([
    { method: 'DELETE', path: "SalesQuoteItemCollection('A1')", ifMatch: 'W/"1"' },
    { method: 'PATCH', path: "SalesQuoteItemCollection('B2')", body: { Quantity: '2' } },
  ]);
  const change = /boundary=(changeset_\S+)/.exec(body)[1];
  assert.ok(boundary.startsWith('batch_'));
  const del = body.split(`--${change}`)[1];
  assert.equal(del, '\r\nContent-Type: application/http\r\nContent-Transfer-Encoding: binary\r\nContent-ID: 1\r\n\r\n'
    + 'DELETE SalesQuoteItemCollection(\'A1\') HTTP/1.1\r\nAccept: application/json\r\nIf-Match: W/"1"\r\n\r\n\r\n');
  const patch = body.split(`--${change}`)[2];
  assert.match(patch, /PATCH SalesQuoteItemCollection\('B2'\) HTTP\/1\.1\r\nContent-Type: application\/json\r\nAccept: application\/json\r\n\r\n\{"Quantity":"2"\}\r\n$/);
});

test('upload-template columns (iFlow Mapc4c names): sent on create, units + flags + code handled, bad numbers refuse the whole write, OPPORTUNITY gets none', async () => {
  const c4c = fakeC4cCreate({ existing: [] });
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
  const spec = {
    easyText: 'Print me', quotedLeadTime: '6', productSubCategory: 'SC1', expectedAnnualQty: '5000',
    dimensionUom: 'mm', length: '12,5', insideDia: '3', outsideDia: '9', thickness: '1', width: '2',
    nato: true, militaryUse: false, institutionalApproval: true, matCode: 'M1', matType: '67 - NBR', qualityCharCode: '-',
    lotSize: '100', requestedSupplierLevel: 'L1', initialSampling: '01', sampleQuantity: '5', shoreHardness: '70',
    mtoFlag: true, mtsMtcFlag: false, discountPct: '5',
  };
  const item = { lineNo: '10', create: true, partNumber: 'A', quantity: 1, landedCost: '1', currency: 'USD', spec };
  const res = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [item] });
  assert.equal(res.status, 'OK');
  const body = c4c.calls.find((c) => c.method === 'POST').body;
  assert.equal(body.Text1_KUT, 'Print me');
  assert.equal(body.QT_LEAD_TIME, '6');
  assert.equal(body.ProductSubCategoryInternalID_SDK, 'SC1');
  assert.equal(body.ExpectedAnnualQuantitycontent_SDK, '5000');
  assert.equal(body.ExpectedAnnualQuantityunitCode_SDK, 'EA');
  assert.equal(body.ItemDimensionUnit_SDK, 'mm');
  assert.equal(body.Length_SDK, '12.5', 'a decimal comma is accepted');
  assert.equal(body.In_Diam_SDK, '3');
  assert.equal(body.Out_Diam_SDK, undefined, 'outside diameter: no C4C field yet — read, not sent');
  assert.equal(body.NATO_SDK, true);
  assert.equal(body.Military_SDK, undefined, 'an unticked flag is not sent');
  assert.equal(body.InstitutionalApproval_SDK, true);
  assert.equal(body.MaterialTypecontent_SDK, '67', 'only the code of "CODE - description" is sent');
  assert.equal(body.LotSizecontent_SDK, '100');
  assert.equal(body.LotSizeunitCode_SDK, 'EA');
  assert.equal(body.SampleQuantityunitCode_SDK, 'EA');
  assert.equal(body.Shore_SDK, '70');
  assert.equal(body.ZPriceAccept_KUT, true);
  assert.equal(body.ZLandedCost_KUT, undefined);
  assert.equal(Object.keys(body).some((k) => /discount/i.test(k)), false, 'the iFlow sends no discount');

  // a value that is not a number never reaches C4C: nothing is written
  const c4c2 = fakeC4cCreate({ existing: [] });
  const bad = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c2.fetchImpl }).writeBack({
    objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ ...item, spec: { length: '12 mm' } }],
  });
  assert.equal(bad.status, 'C4C_ERROR');
  assert.match(bad.message, /length "12 mm" of "A" is not a number/);
  assert.equal(bad.written, 0);
  assert.equal(c4c2.calls.filter((c) => c.method === 'POST').length, 0);

  // an opportunity item has none of these properties
  const c4c3 = fakeC4cCreate({ existing: [] });
  c4c3.fetchImpl.__opp = true;
  const opp = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: (u, i) => c4c3.fetchImpl(String(u).replace('OpportunityCollection', 'SalesQuoteCollection').replace('OpportunityItemCollection', 'SalesQuoteItemCollection'), i) }).writeBack({
    objectType: 'OPPORTUNITY', objectId: 'O-1', user: 'alice', items: [item],
  });
  const oppPost = c4c3.calls.find((c) => c.method === 'POST');
  if (oppPost) assert.equal(oppPost.body.Text1_KUT, undefined);
  assert.ok(opp);
});

// --- Additional Cost flag stays; C4C's price state (priced and clean) is read and written (owner 2026-12-02) ---

function jsonFeed(rows) { return jsonRes({ d: { results: rows } }); }

test('fetchObjectItems reads C4C price state: the clean marker and the change letters (baseline text ignored)', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('SalesQuoteCollection?')) return jsonFeed([{ ObjectID: 'H1', CurrencyCode: 'EUR' }]);
    return jsonFeed([
      { ObjectID: 'I1', ItemID: '10', ProductInternalID: 'A', ZAddCost_KUT: '1', ZIsPriceFetch_KUT: true, ZPriceFlags_KUT: '' },
      { ObjectID: 'I2', ItemID: '20', ProductInternalID: 'B', ZAddCost_KUT: '4', ZIsPriceFetch_KUT: false, ZPriceFlags_KUT: 'QA~45.00^25.00^' },
    ]);
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl });
  const res = await client.fetchObjectItems({ objectType: 'QUOTE', objectId: 'Q-1', withCustomer: false });
  assert.deepEqual(res.items[0].priceState, { clean: true, flags: '' });
  assert.equal(res.items[0].additionalCost, '1'); // the flag is read as it is
  assert.deepEqual(res.items[1].priceState, { clean: false, flags: 'QA' });
});

test('write-back keeps the Additional Cost the user chose; only the one-time actions 5 / 13 / 14 are written as 0', async () => {
  for (const [sent, written] of [['1', '1'], ['0', '0'], ['4', '4'], ['5', '0'], ['13', '0'], ['14', '0']]) {
    const c4c = fakeC4c();
    const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl });
    const res = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', landedCost: '2.5', currency: 'EUR', additionalCost: sent }] });
    assert.equal(res.status, 'OK');
    const patch = c4c.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection'));
    assert.equal(patch.body.ZAddCost_KUT, written, `flag ${sent}`);
  }
});

test('write-back marks a calculated line priced and clean in C4C terms — only for properties the item really has', async () => {
  const withState = [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'EU-T100', ZIsPriceFetch_KUT: false, ZPriceFlags_KUT: 'Q', ZPCalled_KUT: false, ZLastPrice_KUTContent_KUT: '0', ZLastPrice_KUTCurrencyCode_KUT: 'EUR', __metadata: { etag: 'W/"1"' } }];
  const line = { partNumber: 'EU-T100', quantity: 50, priceUnit: 100, currency: 'EUR', landedCost: '130.78', price: '150.00', additionalCost: '1', trace: { steps: [] }, result: { unitPrice: '130.78' } };

  const ok = fakeC4c({ items: withState });
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: ok.fetchImpl }).writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [line] });
  assert.equal(res.status, 'OK');
  assert.equal(res.warning, undefined);
  const body = ok.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body;
  assert.equal(body.ZIsPriceFetch_KUT, true);          // priced and clean
  assert.equal(body.ZPriceFlags_KUT, '');              // the change letters are cleared
  assert.equal(body.ZPCalled_KUT, true);
  assert.equal(body.ZLastPrice_KUTContent_KUT, '150.00'); // C4C compares the line's price with it to spot a TYPED price
  assert.equal(body.ZLastPrice_KUTCurrencyCode_KUT, 'EUR');

  // a tenant whose item does not show these properties: they are NOT sent (C4C would refuse the whole write), and it is said
  const bareItems = [{ ObjectID: 'ITM-9', ItemID: '10', ProductInternalID: 'EU-T100', __metadata: { etag: 'W/"1"' } }];
  const bare = fakeC4c({ items: bareItems });
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: bare.fetchImpl, fieldMap: { priceClean: 'ZIsPriceFetch_WRONG', priceFlags: 'ZPriceFlags_WRONG', priceCalled: 'ZPCalled_WRONG', lastPrice: 'ZLastPrice_WRONG', lastPriceCurrency: '' } });
  const res2 = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [line] });
  assert.equal(res2.status, 'OK');
  const body2 = bare.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body;
  assert.equal(body2.ZIsPriceFetch_WRONG, undefined);
  assert.equal(res2.warning, undefined);                  // nothing the user can act on is shown to them
  assert.match(res2.markerNote, /price state/);           // the maintainer still gets it, in the answer and the log
  assert.match(res2.markerNote, /ZIsPriceFetch_WRONG/);
});

test('a line that was NOT calculated leaves C4C\'s price state alone', async () => {
  const items = [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'EU-T100', ZIsPriceFetch_KUT: true, ZPriceFlags_KUT: '', __metadata: { etag: 'W/"1"' } }];
  const c4c = fakeC4c({ items });
  await createC4cClient({ resolveDestination: () => DEST, fetchImpl: c4c.fetchImpl }).writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', quantity: 5, additionalCost: '1' }] });
  const body = c4c.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body;
  assert.equal(body.ZIsPriceFetch_KUT, undefined);
  assert.equal(body.ZPriceFlags_KUT, undefined);
});

test('SPU: a failing SPU read never breaks the supplier / warehouse lookup — it says why, and is asked again next time', async () => {
  const { createLookupCache } = require('../lib/lookup-cache');
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('OriginOfDataOriginOfDataCollection')) return { ok: false, status: 404, json: async () => ({}) };
    const id = 'P1';
    return jsonRes({ d: { results: [url.includes('Warehouse') ? { MaterialID: id, OriginOfDataID: 'SAP', WarehouseID: '1020' } : { MaterialID: id, OriginOfDataID: 'SAP', GlobalSupplierCode: 'S1' }] } });
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl, cache: createLookupCache({ ttlSeconds: 60 }) });
  const res = await client.fetchOriginOfDataRows({ partNumbers: ['P1'] });
  assert.equal(res.status, 'OK');
  assert.equal(res.suppliers.length, 1);
  assert.equal(res.warehouses.length, 1);
  assert.deepEqual(res.spus, []);
  assert.match(res.spuNote, /SPU could not be read \(HTTP 404/);
  await client.fetchOriginOfDataRows({ partNumbers: ['P1'] });
  assert.equal(calls.length, 6, 'a part whose SPU read failed is not served from the cache');
});

test('No cost: QuoteRFQ is transient (not in OData) — the line carries a text and the result tells the user to create an RFQ; never writes a checkbox', async () => {
  const feed = [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'EU-T100', __metadata: { etag: 'W/"1"' } }];
  const loaded = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: async (url) => (url.includes('SalesQuoteCollection?') ? jsonFeed([{ ObjectID: 'H1', CurrencyCode: 'EUR' }]) : jsonFeed([{ ObjectID: 'I1', ItemID: '10', ProductInternalID: 'A', QuoteRFQ_KUT: true }])) }).fetchObjectItems({ objectType: 'QUOTE', objectId: 'Q-1', withCustomer: false });
  assert.equal(loaded.items[0].rfq, undefined, 'the transient field is not read');

  const ok = fakeC4c({ items: feed });
  const res = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: ok.fetchImpl }).writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', quantity: 5, noCost: true }] });
  assert.equal(res.status, 'OK');
  assert.equal(res.noCost, 1);
  assert.match(res.noCostNote, /1 line\(s\) have no cost.*Create RFQ.*raise an RFQ/);
  assert.equal(res.warning, undefined, 'a missing cost is its own message, not a warning about the write');
  const body = ok.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body;
  assert.match(body.Cdesc_SDK, /check "Create RFQ" and raise an RFQ/);
  assert.equal(body.QuoteRFQ_KUT, undefined);

  // a line that has a cost (or is not marked) gets neither text nor message
  const off = fakeC4c({ items: feed });
  const r2 = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: off.fetchImpl }).writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', quantity: 5 }] });
  assert.equal(r2.noCost, undefined);
  assert.equal(off.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body.Cdesc_SDK, undefined);

  // the text is configuration; blank switches it off (the message stays)
  const blank = fakeC4c({ items: feed });
  const r3 = await createC4cClient({ resolveDestination: () => DEST, fetchImpl: blank.fetchImpl, fieldMap: { noCostText: '' } }).writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', quantity: 5, noCost: true }] });
  assert.equal(r3.noCost, 1);
  assert.equal(blank.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body.Cdesc_SDK, undefined);
});

test('the last-price marker is written under the spelling the item feed actually shows (ZLastPrice_KUT.content -> the feed\'s own flattened name)', async () => {
  const line = { partNumber: 'EU-T100', itemNo: '10', quantity: 10, landedCost: '100', price: '150.00', currency: 'EUR', priceUnit: 1,
    result: { unitPrice: '100', sellingPrice: '150.00', currency: 'EUR', quantity: 10 }, trace: { steps: [] } };
  const items = [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'EU-T100', ZIsPriceFetch_KUT: false, ZPriceFlags_KUT: 'Q', ZPCalled_KUT: false, ZLastPrice_KUTcontent: '0', ZLastPrice_KUTcurrencyCode: 'EUR', __metadata: { etag: 'W/"1"' } }];
  const f = fakeC4c({ items });
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: f.fetchImpl });
  const res = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [line] });
  assert.equal(res.status, 'OK');
  const body = f.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body;
  assert.equal(body.ZLastPrice_KUTcontent, '150.00');
  assert.equal(body.ZLastPrice_KUTcurrencyCode, 'EUR');
  assert.equal(body.ZPriceFlags_KUT, '');
  assert.equal(res.markerNote, undefined);
});

test('update: a line the calculation MOVED to another origin (SMA/LG01 -> SAP/1020) writes the new Origin of Data and warehouse; an unchanged one does not send them', async () => {
  const items = [{ ObjectID: 'ITM-1', ItemID: '10', ProductInternalID: 'EU-T100', OriginOfDataID: 'SMA', WarehouseID: 'LG01', __metadata: { etag: 'W/"1"' } }];
  const run = async (ood, warehouse) => {
    const f = fakeC4c({ items });
    const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl: f.fetchImpl });
    const res = await client.writeBack({ objectType: 'QUOTE', objectId: 'Q-1', user: 'alice', items: [{ partNumber: 'EU-T100', itemId: '10', quantity: 250, ood, warehouse }] });
    assert.equal(res.status, 'OK');
    return f.calls.find((c) => c.method === 'PATCH' && c.url.includes('SalesQuoteItemCollection')).body;
  };
  const moved = await run('SAP', '1020');
  assert.equal(moved.OriginOfDataID, 'SAP');
  assert.equal(moved.WarehouseID, '1020');
  const same = await run('SMA', 'LG01');
  assert.equal(same.OriginOfDataID, undefined);
  assert.equal(same.WarehouseID, undefined);
});

test('a CUSTOM_PROD line reads as its TSS Custom Item ID; a kit is read with its item types; a placeholder with no id is flagged (quote 234398 shapes)', async () => {
  const base = fakeC4cRead();
  const fetchImpl = async (url, init) => {
    if (url.includes('SalesQuoteItemCollection?')) {
      return jsonRes({ d: { results: [
        { ItemID: '10', ProcessingTypeCode: 'AGN', ProductInternalID: 'CUSTOM_PROD', ItemID_KUT: '', ZProductBuyerID: 'HENGLI 123', Quantity: '133' },
        { ItemID: '30', ProcessingTypeCode: 'ZKIT', ProductInternalID: 'CUSTOM_PROD', ItemID_KUT: 'WEG203530-T46NK', Quantity: '4' },
        { ItemID: '31', ProcessingTypeCode: 'ZCOM', ProductInternalID: 'CUSTOM_PROD', ItemID_KUT: 'WEG203530-T46', Quantity: '2' },
        { ItemID: '32', ProcessingTypeCode: 'ZCOM', ProductInternalID: 'ORAR00454-N7083', ItemID_KUT: '', Quantity: '1' },
      ] } });
    }
    return base.fetchImpl(url, init);
  };
  const client = createC4cClient({ resolveDestination: () => DEST, fetchImpl });
  const res = await client.fetchObjectItems({ objectType: 'QUOTE', objectId: 'Q-234398' });
  const [i10, i30, i31, i32] = res.items;
  assert.equal(i10.partNumber, 'CUSTOM_PROD'); // no TSS Custom Item ID -> not priced under a made-up article
  assert.equal(i10.needsCustomId, true);
  assert.equal(i10.itemType, 'AGN');
  assert.equal(i30.partNumber, 'WEG203530-T46NK'); // placeholder replaced by the real article
  assert.equal(i30.c4cProduct, 'CUSTOM_PROD');
  assert.equal(i30.itemType, 'ZKIT');
  assert.equal(i31.partNumber, 'WEG203530-T46');
  assert.equal(i31.itemType, 'ZCOM');
  assert.equal(i32.partNumber, 'ORAR00454-N7083'); // a real product is untouched
  assert.equal(i32.needsCustomId, undefined);
});
