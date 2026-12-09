'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Environment for a server a TEST spawns. Starts from the developer's shell (PATH etc. are needed)
 * but removes everything that points the backend at real systems or changes its behaviour —
 * API6/C4C endpoints and credentials, the AI key, live mode, production profile — so `npm test`
 * can never reach a real gateway or tenant, whatever the developer exported (the decision log
 * tells them to `export API6_MODE=live`).
 */
const STRIP = /^(API6_|C4C_|ANTHROPIC_|PRICING_|NODE_ENV$|CDS_|VCAP_|destinations$|TSS_)/;

/**
 * The config folder tests run against: the REAL region rules (config/region-config.json) and routes (config/region-route.json),
 * copied into a per-process temp folder — plus the demo suppliers/customers from srv/test/fixtures, but WITHOUT config/supplier-config.json (158 placeholder suppliers),
 * so pinned prices do not depend on the placeholder freight/duty table. One copy per test process, shared by the servers it spawns.
 */
let testDir = null;
function testConfigDir() {
  if (testDir) return testDir;
  const dir = path.join(os.tmpdir(), `tss-test-config-${process.pid}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, '..', '..', 'config', 'region-route.json'), path.join(dir, 'region-route.json'));
  // AEROSPACE holds the business's own figures: tests never price with them (aerospace-region.test.js loads a synthetic AEROSPACE instead)
  const regions = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'config', 'region-config.json'), 'utf8')).filter((d) => d.region !== 'AEROSPACE');
  fs.writeFileSync(path.join(dir, 'region-config.json'), JSON.stringify(regions));
  // the demo suppliers (ACME, X_SIL, ...) and customers the pinned tests price with — TEST DATA ONLY, never part of the app
  for (const file of ['supplier-config.json', 'party-config.json']) fs.copyFileSync(path.join(__dirname, 'fixtures', file), path.join(dir, file));
  testDir = dir;
  return dir;
}

function hermeticEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!STRIP.test(k)) env[k] = v;
  // config/ holds the real (placeholder) supplier terms; tests pin their own values, so they never load that folder.
  // the private config folder is pinned to a missing directory too: a developer's local config-private/ must never change a test
  return { ...env, API6_MODE: 'recorded', TSS_CONFIG_DIR: testConfigDir(), TSS_CONFIG_DIR_PRIVATE: path.join(os.tmpdir(), 'tss-no-private-config'), ...extra };
}

module.exports = { hermeticEnv, testConfigDir };
