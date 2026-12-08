'use strict';

/**
 * Pins the approuter's login routes to ONE identity provider of the BTP trust configuration
 * (the origin key, e.g. "sap.custom" for the PROD IAS tenant, "arrafqybq.accounts.ondemand.com"
 * for the QUA one). Without it XSUAA shows its identity-provider chooser (SAP ID Service, the
 * two IAS tenants). With it, users go straight to that provider.
 *
 * Only routes that authenticate with xsuaa get the property: the approuter must not have an
 * identityProvider on routes with authenticationType "none". Pure function, no I/O.
 */
const ORIGIN_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

function applyIdentityProvider(xsApp, origin) {
  if (typeof origin !== 'string' || !ORIGIN_PATTERN.test(origin)) {
    throw new Error(
      `TSS_IDP_ORIGIN "${origin}" is not a valid identity provider origin key (letters, digits, dot, dash, underscore).`,
    );
  }
  const copy = JSON.parse(JSON.stringify(xsApp));
  let pinned = 0;
  for (const route of copy.routes || []) {
    if (route.authenticationType === 'xsuaa') {
      route.identityProvider = origin;
      pinned += 1;
    }
  }
  if (pinned === 0) throw new Error('No xsuaa route found in xs-app.json: nothing to pin the identity provider on.');
  return copy;
}

module.exports = { applyIdentityProvider, ORIGIN_PATTERN };
