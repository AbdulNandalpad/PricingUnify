const { store } = require('./store');
const environment = require('./environment');

/**
 * What the service seeds from CODE is DEMO DATA ONLY (demo suppliers and customers, QUA only).
 * All pricing rules — region configurations (rules tables, rates, stock-class rules, default warehouses, Additional Cost
 * map, order rules, currency) and the Origin-of-Data -> region routes — live in DATA FILES under config/ (owner decision
 * 2026-12-02: "remove region seeds in the config"): config/region-config.json and config/region-route.json, applied on
 * every boot by lib/config-files.js. Change them in QUA (Admin), Export configuration, commit the file, deploy.
 */
const HUMAN_PROVENANCE = { source: 'HUMAN', authoredBy: 'seed@tss.example', authoredAt: '2026-08-01T00:00:00Z' };

function seed() {
  if (environment.seedDemo()) seedSupplierConfigs(); // demo suppliers: QUA only (real terms come from config/supplier-config.json)
  if (environment.seedDemo()) seedPartyConfigs();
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
