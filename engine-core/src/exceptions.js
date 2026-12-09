/**
 * EXCEPTIONS (region-config.exceptions): the things only ONE business needs (aerospace: its own supplier terms, packaging and
 * carriage charges, a minimum order value on the cost, a quoted lead time, a fixed price unit, tooling margin, a minimum line
 * value) live in ONE group instead of being scattered through the region's configuration, so a region's main structure — the
 * common charge steps and the rules table — looks the same everywhere.
 *
 * The engine reads the merged result: `exceptions.steps` are appended to the build-up, `exceptions.constraints` and
 * `exceptions.marginRules` to the region's own lists, and the single-value options (fixedPriceUnit, costMinimum, leadTime,
 * supplierTerms) take effect as if declared at the top. Pure; the input is not changed; calling it twice is harmless
 * (the merged copy carries no `exceptions` any more).
 */
const SINGLE = ['fixedPriceUnit', 'costMinimum', 'leadTime', 'supplierTerms'];

function hoistExceptions(config) {
  const ex = config && config.exceptions;
  if (!ex || typeof ex !== 'object') return config;
  const out = { ...config };
  delete out.exceptions;
  for (const key of SINGLE) if (ex[key] !== undefined) out[key] = ex[key];
  if (Array.isArray(ex.steps)) out.buildUp = [...(config.buildUp || []), ...ex.steps];
  if (Array.isArray(ex.constraints)) out.constraints = [...(config.constraints || []), ...ex.constraints];
  if (Array.isArray(ex.marginRules)) out.marginRules = [...(config.marginRules || []), ...ex.marginRules];
  return out;
}

module.exports = { hoistExceptions };
