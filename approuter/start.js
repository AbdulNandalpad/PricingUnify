'use strict';

/**
 * Approuter entry point. Identical to `@sap/approuter` except for one optional step: when the
 * environment variable TSS_IDP_ORIGIN is set (MTA extension descriptor, per environment), the
 * login routes of xs-app.json are pinned to that identity provider origin key before the
 * approuter starts, so users skip XSUAA's identity-provider chooser. Unset = nothing changes.
 */
const fs = require('fs');
const path = require('path');
const { applyIdentityProvider } = require('./scripts/idp');

const origin = (process.env.TSS_IDP_ORIGIN || '').trim();
if (origin) {
  const file = path.join(__dirname, 'xs-app.json');
  const patched = applyIdentityProvider(JSON.parse(fs.readFileSync(file, 'utf8')), origin);
  fs.writeFileSync(file, JSON.stringify(patched, null, 2));
  console.log(`[idp] login routes pinned to identity provider "${origin}"`);
} else {
  console.log('[idp] TSS_IDP_ORIGIN not set: users choose the identity provider (XSUAA chooser)');
}

const approuter = require('@sap/approuter');
approuter().start();
