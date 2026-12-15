#!/usr/bin/env node
'use strict';
// Builds the Postman collection + environments for the pricing API from docs/api/openapi.json (paths, operation names)
// and the example bodies below. Run: node scripts/build-postman.js   -> docs/api/postman/*
// The examples use recorded demo parts, so they answer in local dev; against QUA/PROD replace part numbers with real ones.
const fs = require('fs');
const path = require('path');

const spec = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'api', 'openapi.json'), 'utf8'));
const outDir = path.join(__dirname, '..', 'docs', 'api', 'postman');
fs.mkdirSync(outDir, { recursive: true });

const SCHEMA = 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json';
const json = (o) => JSON.stringify(o, null, 2);

const tests = (extra) => [
  "pm.test('HTTP 200', () => pm.response.to.have.status(200));",
  "pm.test('answers JSON', () => pm.response.to.be.json);",
  ...(extra || []),
].join('\n');

const lineChecks = [
  "const body = pm.response.json();",
  "pm.test('every line is PRICED or MISSING with a reason', () => {",
  "  (body.items || []).forEach((l) => {",
  "    pm.expect(['PRICED', 'MISSING']).to.include(l.status);",
  "    if (l.status === 'MISSING') pm.expect(l.missing && l.missing.reason).to.be.a('string');",
  "  });",
  "});",
  "pm.test('amounts are decimal strings', () => {",
  "  (body.items || []).filter((l) => l.status === 'PRICED' && l.result).forEach((l) => pm.expect(l.result.unitPrice).to.be.a('string'));",
  "});",
];

function post(name, op, payload, description, extraTests) {
  return {
    name,
    event: [{ listen: 'test', script: { type: 'text/javascript', exec: tests(extraTests).split('\n') } }],
    request: {
      method: 'POST',
      header: [{ key: 'Content-Type', value: 'application/json' }],
      url: { raw: '{{baseUrl}}/rest/pricing/' + op, host: ['{{baseUrl}}'], path: ['rest', 'pricing', op] },
      body: { mode: 'raw', raw: json({ payload }), options: { raw: { language: 'json' } } },
      description,
    },
  };
}

const price = (name, payload, description) => post(name, 'price', payload, description, lineChecks);

const folders = [
  {
    name: '1. Start here',
    item: [
      {
        name: 'Who am I (GET /me)',
        event: [{ listen: 'test', script: { type: 'text/javascript', exec: tests([
          "const me = pm.response.json();",
          "pm.test('has roles', () => pm.expect(me.roles).to.have.property('PricingViewer'));",
        ]).split('\n') } }],
        request: {
          method: 'GET', header: [],
          url: { raw: '{{baseUrl}}/rest/pricing/me', host: ['{{baseUrl}}'], path: ['rest', 'pricing', 'me'] },
          description: 'Identity and roles of the caller. Run this first: it proves the credentials work.',
        },
      },
    ],
  },
  {
    name: '2. Price',
    item: [
      price('Europe - cost + 20 % margin', {
        region: 'EUROPE',
        items: [{ partNumber: 'EU-T100', quantity: 10, supplier: 'A_NBO', warehouse: '1020', ood: 'SAP', margin: { marginPct: '20' } }],
      }, 'Landed cost plus a selling price from a typed margin. unitPrice is the landed cost; sellingPrice appears because a margin was given.'),
      price('Europe - two picks, Non-MTS', {
        region: 'EUROPE',
        items: [{ partNumber: 'EU-T100', quantity: 10, supplier: 'A_NBO', warehouse: '1020', ood: 'SAP', picks: 2 }],
      }, 'The pick charge is per pick (21 EUR x 2), spread over the quantity.'),
      price('Europe - price in another currency', {
        region: 'EUROPE',
        items: [{ partNumber: 'EU-USD01', quantity: 10, priceCurrency: 'EUR' }],
      }, 'Cost in USD, priced in EUR: the base cost is converted first (rate, date and source on the BASE step of the trace).'),
      price('Europe - typed cost (custom product)', {
        region: 'EUROPE',
        items: [{ partNumber: 'CUSTOM-1', quantity: 10, supplier: 'A_NBO', warehouse: '1020', ood: 'SAP', stockClass: 'NonMTS', hostCost: { value: '100', currency: 'EUR' } }],
      }, 'A cost typed by the user instead of one fetched from a cost source; freight/duty/pick/markup are still applied on top.'),
      price('Opportunity - cost only', {
        region: 'EUROPE', hostObjectType: 'OPPORTUNITY',
        items: [{ partNumber: 'EU-T100', quantity: 10, supplier: 'A_NBO', warehouse: '1020', ood: 'SAP' }],
      }, 'OPPORTUNITY = cost only: landedCost is returned, never a price or a margin.'),
      price('China - one region per call', {
        region: 'CHINA',
        items: [{ partNumber: 'CN-T100', quantity: 5, ood: 'CN', stockClass: 'MTS' }],
      }, 'One request prices one region. One request prices one region; send a second request for another region.'),
      price('Price a kit (components given)', {
        region: 'CHINA',
        items: [{ partNumber: 'CN-K001', quantity: 1, itemType: 'ZKIT', components: [{ partNumber: 'CN-K001-A', quantity: 2 }, { partNumber: 'CN-K001-B', quantity: 1 }] }],
      }, 'A kit header: the header carries the roll-up of its components.'),
    ],
  },
  {
    name: '3. Look up',
    item: [
      post('Preview item attributes (no price)', 'fetchItemAttributes', {
        region: 'EUROPE', items: [{ partNumber: 'EU-T100', quantity: 10, supplier: 'A_NBO', warehouse: '1020', ood: 'SAP' }],
      }, 'Resolved supplier, supplier country, warehouse and stock class per part - nothing is priced.'),
      post('Search products (type-ahead)', 'searchC4cProducts', { query: 'EU-T', region: 'EUROPE' },
        'At least 2 characters. Answers from the C4C product master, or the local catalog (source says which).'),
      post('Kit components', 'fetchKitComponents', { region: 'CHINA', kits: [{ partNumber: 'PQ0301400-T46NK', ood: 'CN', itemNo: 10 }] },
        'Components of a kit from the ERP behind its Origin of Data, with SAP-style item numbers (11, 12, ...).'),
    ],
  },
  {
    name: '4. Contract',
    item: [
      {
        name: 'OpenAPI document (no login)',
        event: [{ listen: 'test', script: { type: 'text/javascript', exec: tests(["pm.test('is OpenAPI', () => pm.expect(pm.response.json().openapi).to.be.a('string'));"]).split('\n') } }],
        request: { method: 'GET', header: [], auth: { type: 'noauth' }, url: { raw: '{{baseUrl}}/api/openapi.json', host: ['{{baseUrl}}'], path: ['api', 'openapi.json'] }, description: 'The machine-readable contract.' },
      },
    ],
  },
  {
    name: '5. Get a token (BTP, machine client)',
    item: [
      {
        name: 'XSUAA client-credentials token',
        event: [{ listen: 'test', script: { type: 'text/javascript', exec: [
          "pm.test('token received', () => pm.response.to.have.status(200));",
          "const t = pm.response.json().access_token;",
          "if (t) { pm.environment.set('token', t); }",
        ] } }],
        request: {
          method: 'POST',
          header: [{ key: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
          auth: { type: 'noauth' },
          url: { raw: '{{xsuaaUrl}}/oauth/token', host: ['{{xsuaaUrl}}'], path: ['oauth', 'token'] },
          body: { mode: 'urlencoded', urlencoded: [
            { key: 'grant_type', value: 'client_credentials' },
            { key: 'client_id', value: '{{clientId}}' },
            { key: 'client_secret', value: '{{clientSecret}}' },
          ] },
          description: 'Only for a BTP deployment. Stores the token in the environment variable `token`; every other request then sends it as Bearer. The client needs the PricingViewer scope (see docs/API.md, Authentication). Keep clientSecret in the environment only - never commit it.',
        },
      },
    ],
  },
];

const collection = {
  info: {
    name: 'TSS Pricing Engine API',
    description: 'Landed cost and price calculation. Every amount is a decimal STRING. A line is PRICED or MISSING with a typed reason - MISSING is a normal 200 answer. Read-only / calculate-only: no configuration or write-back calls are included on purpose. Generated from docs/api/openapi.json by scripts/build-postman.js. Guide: docs/API.md.',
    schema: SCHEMA,
  },
  // One collection-level script handles both ways of signing in: a `token` (BTP) sends Bearer, otherwise Basic with username/password (local dev).
  event: [{ listen: 'prerequest', script: { type: 'text/javascript', exec: [
    "const token = pm.environment.get('token');",
    "if (token) {",
    "  pm.request.headers.upsert({ key: 'Authorization', value: 'Bearer ' + token });",
    "} else if (pm.environment.get('username')) {",
    "  const basic = btoa(pm.environment.get('username') + ':' + (pm.environment.get('password') || ''));",
    "  pm.request.headers.upsert({ key: 'Authorization', value: 'Basic ' + basic });",
    "}",
  ] } }],
  variable: [{ key: 'baseUrl', value: 'http://localhost:4004' }],
  item: folders,
};

const env = (name, values) => ({
  id: name.toLowerCase().replace(/\W+/g, '-'), name, _postman_variable_scope: 'environment',
  values: Object.entries(values).map(([key, value]) => ({ key, value, enabled: true, type: key.match(/secret|password|token/i) ? 'secret' : 'default' })),
});

// Saved example answers: with CAPTURE_URL set (a local backend, e.g. http://localhost:4004) every request is sent once and its answer is
// stored on the request as a Postman example; the trace is shortened to its first steps so the file stays readable.
async function capture(items, base, auth) {
  for (const i of items) {
    if (i.item) { await capture(i.item, base, auth); continue; }
    if (!i.request.url.raw.startsWith('{{baseUrl}}') || /openapi|oauth/.test(i.request.url.raw)) continue;
    const r = i.request;
    const res = await fetch(r.url.raw.replace('{{baseUrl}}', base), { method: r.method, headers: { 'Content-Type': 'application/json', Authorization: auth }, body: r.body ? r.body.raw : undefined });
    const j = await res.json();
    (j.items || []).forEach((l) => { if (l.trace && Array.isArray(l.trace.steps)) { l.trace = { ...l.trace, steps: l.trace.steps.slice(0, 4), '...': 'trace shortened in this example' }; delete l.trace.costRouting; } });
    i.response = [{ name: 'Example answer', originalRequest: r, status: 'OK', code: res.status, _postman_previewlanguage: 'json', header: [{ key: 'Content-Type', value: 'application/json' }], body: json(j) }];
  }
}

const write = (f, o) => fs.writeFileSync(path.join(outDir, f), json(o) + '\n');
(async () => {
  if (process.env.CAPTURE_URL) { await capture(folders, process.env.CAPTURE_URL, 'Basic ' + Buffer.from('alice:x').toString('base64')); }
  write('TSS-Pricing-API.postman_collection.json', collection);
  finish();
})();
function finish() {
  write('Local-dev.postman_environment.json', env('TSS Pricing - local dev', { baseUrl: 'http://localhost:4004', username: 'alice', password: 'x', token: '' }));
  write('BTP.postman_environment.json', env('TSS Pricing - BTP', { baseUrl: 'https://<srv-url>', xsuaaUrl: 'https://<subdomain>.authentication.<region>.hana.ondemand.com', clientId: '', clientSecret: '', token: '' }));
  console.log('written to ' + path.relative(process.cwd(), outDir) + ' (' + spec.info.title + ' ' + spec.info.version + ')');
}
