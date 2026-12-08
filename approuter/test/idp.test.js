'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { applyIdentityProvider } = require('../scripts/idp');

const xsApp = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'xs-app.json'), 'utf8'));

test('pins every xsuaa route, leaves the open UI route alone, does not mutate the input', () => {
  const before = JSON.stringify(xsApp);
  const out = applyIdentityProvider(xsApp, 'sap.custom');
  assert.equal(JSON.stringify(xsApp), before);
  for (const r of out.routes) {
    if (r.authenticationType === 'xsuaa') assert.equal(r.identityProvider, 'sap.custom', r.source);
    else assert.equal('identityProvider' in r, false, `${r.source} must not carry identityProvider`);
  }
  assert.ok(out.routes.filter((r) => r.identityProvider).length >= 2); // /rest and signin-done
});

test('accepts the QUA IAS origin key', () => {
  const out = applyIdentityProvider(xsApp, 'arrafqybq.accounts.ondemand.com');
  assert.equal(out.routes[0].identityProvider, 'arrafqybq.accounts.ondemand.com');
});

test('refuses an invalid origin and a file without xsuaa routes', () => {
  assert.throws(() => applyIdentityProvider(xsApp, 'bad origin; drop'), /not a valid identity provider/);
  assert.throws(() => applyIdentityProvider(xsApp, ''), /not a valid identity provider/);
  assert.throws(() => applyIdentityProvider({ routes: [{ source: '^/(.*)$', authenticationType: 'none' }] }, 'sap.custom'), /No xsuaa route/);
});
