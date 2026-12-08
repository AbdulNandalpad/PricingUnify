const path = require('node:path');

// CAP resolves its project root (and reads the "cds" config) from process.cwd() — force it
// to the repo root regardless of how this script was invoked (`node srv/server.js` from
// the repo root, `npm start --workspace=srv` from srv/, etc.), so the model (srv/*.cds)
// and the cds config in the root package.json are always found consistently.
process.chdir(path.join(__dirname, '..'));

// Must run before anything requires '@tss-pricing/*' (see lib/internal-packages.js — Cloud Foundry relocates node_modules).
require('./lib/internal-packages').install();

const { loadConfigFiles, privateConfigDir } = require('./lib/config-files');

// Config as code: config/<kind>.json (exported from QUA, committed, deployed) is applied on top of the seed.
const loaded = loadConfigFiles();
if (!loaded.files.includes('region-config.json')) console.error('[config] WARNING: no region-config.json found in the config folder — NO region can be priced. The region rules live in config/region-config.json (see config/README.md).');
if (loaded.files.length) console.log(`[config] applied ${loaded.applied} document(s) from config/ (${loaded.skipped} already present): ${loaded.files.join(', ')}`);
// Private folder (not in git): confidential per-business data, applied on top. Missing folder = nothing to do.
const privateLoaded = loadConfigFiles(privateConfigDir());
if (privateLoaded.files.length) console.log(`[config] applied ${privateLoaded.applied} document(s) from the private config folder: ${privateLoaded.files.join(', ')}`);

// Serve the SAPUI5 app (app-c4c/webapp) same-origin at /app-c4c in local dev, so the UI can
// call /rest/* with no CORS and CAP's mocked basic auth just works in the browser. In CF the
// approuter owns routing/auth and serves the html5 module instead (Phase 4) — this mount is
// a dev convenience, not the deployment path.
const cds = require('@sap/cds');
cds.on('bootstrap', (app) => {
  const express = require('express');
  app.use('/app-c4c', express.static(path.join(__dirname, '..', 'app-c4c', 'webapp')));
  // The public API contract (OpenAPI 3). Schema only — no data, no credentials; it is the
  // document other applications and agent frameworks generate clients from. Served by srv
  // itself (the approuter exposes /rest/* and the UI only).
  app.get('/api/openapi.json', (_req, res) => res.sendFile(path.join(__dirname, '..', 'docs', 'api', 'openapi.json')));
});

require('@sap/cds/server')();
