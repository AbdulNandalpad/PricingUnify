const path = require('node:path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
// The SAME grammar the kernel evaluates with — a `when` that validates here is one price() can run.
const { checkWhen, RULE_CONDITION_FIELDS, hoistExceptions } = require('@tss-pricing/engine-core');

const SCHEMA_FILES = [
  'provenance.schema.json',
  'resolution-rule.schema.json',
  'build-up-element.schema.json',
  'constraint.schema.json',
  'region-config.schema.json',
  'ai-suggestion.schema.json',
  'supplier-config.schema.json',
  'region-route.schema.json',
  'party-config.schema.json',
  'connection-config.schema.json',
];

function buildAjv() {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  for (const file of SCHEMA_FILES) {
    ajv.addSchema(require(path.join('../schemas', file)));
  }
  return ajv;
}

const ajv = buildAjv();
const validators = Object.fromEntries(SCHEMA_FILES.map((f) => [f, ajv.getSchema(f)]));

class ConfigValidationError extends Error {
  constructor(message, details) {
    super(message);
    this.name = 'ConfigValidationError';
    this.details = details;
  }
}

/** Schema conformance is necessary but not sufficient — these are the non-negotiables
 *  (CLAUDE.md) that a JSON Schema alone can't express, enforced the same way the
 *  kernel itself enforces them, so a config can never pass validate() and then blow
 *  up at price() time for a reason validate() could have caught. */
function checkBusinessRules(config) {
  const errors = [];
  const seenIds = new Set();

  for (const el of config.buildUp || []) {
    if (seenIds.has(el.id)) errors.push(`Duplicate build-up element id "${el.id}".`);
    seenIds.add(el.id);
  }
  for (const c of config.constraints || []) {
    if (seenIds.has(c.id)) errors.push(`Duplicate id "${c.id}" reused by a constraint.`);
    seenIds.add(c.id);
  }

  (config.buildUp || []).forEach((el, index) => {
    if (el.type !== 'FACTOR') return;
    if (!Array.isArray(el.basis) || el.basis.length === 0) {
      errors.push(`FACTOR "${el.id}" has no declared basis — engine refuses to run without one.`);
      return;
    }
    const priorIds = new Set(config.buildUp.slice(0, index).map((e) => e.id));
    for (const basisId of el.basis) {
      if (!priorIds.has(basisId)) {
        errors.push(`FACTOR "${el.id}" basis references "${basisId}", which is not an earlier build-up step.`);
      }
    }
  });

  // Every condition must be an expression the kernel can evaluate — otherwise a saved config
  // would be accepted here and then fail every price call for the region (500 at run time).
  const whenOwners = [
    ...(config.buildUp || []).map((el) => ['build-up element', el]),
    ...(config.constraints || []).map((c) => ['constraint', c]),
    ...(config.marginRules || []).map((r) => ['margin rule', r]),
  ];
  for (const [kind, owner] of whenOwners) {
    if (owner.when === undefined) continue;
    const bad = checkWhen(owner.when);
    if (bad) errors.push(`${kind} "${owner.id}": ${bad}.`);
  }
  // An order rule checked on the SELLING price can only raise the quantity (raising the selling price is a pricing decision).
  for (const c of config.constraints || []) {
    if (c.repriceAtNewQuantity && !(c.kind === 'FLOOR' && c.mode === 'QUANTITY')) errors.push(`constraint "${c.id}": "repriceAtNewQuantity" needs kind FLOOR in QUANTITY mode.`);
    if (c.on === 'SELL_PRICE' && c.kind !== 'FLOOR') errors.push(`constraint "${c.id}": "on SELL_PRICE" needs kind FLOOR.`);
  }
  // Order-rule tables (MOLV rows): FLOOR only, every row evaluable with a numeric minimum.
  for (const c of config.constraints || []) {
    if (c.rules === undefined) continue;
    if (c.kind !== 'FLOOR') { errors.push(`constraint "${c.id}": a rules table is only for FLOOR rules.`); continue; }
    c.rules.forEach((r, i) => {
      if (r.when !== undefined) { const bad = checkWhen(r.when); if (bad) errors.push(`rules table of constraint "${c.id}", row ${i + 1}: ${bad}.`); }
      if (!(Number.isFinite(Number(r.min)) && Number(r.min) >= 0)) errors.push(`rules table of constraint "${c.id}", row ${i + 1}: min ${JSON.stringify(r.min)} must be a number of 0 or more.`);
    });
  }
  // Rules table rows: every condition must be evaluable and every rate numeric.
  for (const el of config.buildUp || []) {
    if (el.rules === undefined) continue;
    if (el.type !== 'FACTOR') { errors.push(`build-up element "${el.id}": a rules table is only for FACTOR steps.`); continue; }
    el.rules.forEach((r, i) => {
      if (r.when !== undefined) { const bad = checkWhen(r.when); if (bad) errors.push(`rules table of "${el.id}", row ${i + 1}: ${bad}.`); }
      if (r.rate !== undefined && !Number.isFinite(Number(r.rate))) errors.push(`rules table of "${el.id}", row ${i + 1}: rate ${JSON.stringify(r.rate)} is not a number.`);
    });
  }
  // RULE TABLE (decision table): unique numbers, known condition columns, sane percentages; a step that reads a rule column needs
  // the table, and a FACTOR must take its rate from ONE place (a literal, a fact, its own rows, or the rule table).
  const table = config.ruleTable;
  if (table) {
    const seenNo = new Set();
    (table.rows || []).forEach((row, i) => {
      const label = `rule table, row ${i + 1} (no. ${row.no})`;
      if (seenNo.has(row.no)) errors.push(`${label}: rule number ${row.no} is used twice.`);
      seenNo.add(row.no);
      for (const key of Object.keys(row.when || {})) {
        if (!RULE_CONDITION_FIELDS.includes(key)) errors.push(`${label}: "${key}" is not a condition column.`);
      }
      for (const [field, v] of Object.entries(row.result || {})) {
        if (!['landedCostPct', 'markupPct', 'extraFactorPct'].includes(field) || v === null || v === undefined || v === '') continue;
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n >= 1000) errors.push(`${label}: ${field} ${JSON.stringify(v)} must be a percentage of 0 or more.`);
      }
    });
  }
  for (const el of config.buildUp || []) {
    if (el.ruleField === undefined) continue;
    if (el.type !== 'FACTOR') errors.push(`build-up element "${el.id}": ruleField is only for FACTOR steps.`);
    else if (!table) errors.push(`FACTOR "${el.id}" reads rule column "${el.ruleField}" but the region has no rule table.`);
    else if (el.rate !== undefined || el.rateRef !== undefined || el.rules !== undefined) errors.push(`FACTOR "${el.id}": ruleField cannot be combined with rate, rateRef or its own rules.`);
  }

  // `timesItemField` / `timesDefault` multiply a per-order charge (the pick) by an item field — PER_LINE only.
  for (const el of config.buildUp || []) {
    if (el.timesItemField === undefined && el.timesDefault === undefined) continue;
    if (el.type !== 'PER_LINE') errors.push(`build-up element "${el.id}": timesItemField / timesDefault are only for PER_LINE steps.`);
    else if (el.timesDefault !== undefined && el.timesItemField === undefined) errors.push(`build-up element "${el.id}": timesDefault needs timesItemField.`);
  }
  for (const el of config.buildUp || []) {
    if (el.afterMargin !== undefined && el.type !== 'ADDER' && el.type !== 'PER_LINE') errors.push(`build-up element "${el.id}": afterMargin is only for ADDER / PER_LINE charges.`);
  }
  // A step flagged afterMargin is not part of the landed cost, so a factor must not take it as its basis.
  const afterIds = new Set((config.buildUp || []).filter((el) => el.afterMargin === true).map((el) => el.id));
  for (const el of config.buildUp || []) {
    if (el.type === 'FACTOR' && (el.basis || []).some((b) => afterIds.has(b))) errors.push(`FACTOR "${el.id}": its basis includes a charge flagged afterMargin (those are added after the margin, not to the landed cost).`);
  }
  {
    const seen = new Map();
    for (const [i, row] of (config.supplierTerms || []).entries()) {
      for (const key of [row.supplier, ...(row.aliases || [])]) {
        const k = String(key).trim().toLowerCase();
        if (seen.has(k) && seen.get(k) !== i) errors.push(`supplierTerms: "${key}" names two different suppliers (entries ${seen.get(k) + 1} and ${i + 1}).`);
        else seen.set(k, i);
      }
    }
  }
  if (config.costMinimum) {
    if (config.costMinimum.when !== undefined) { const bad = checkWhen(config.costMinimum.when); if (bad) errors.push(`costMinimum: ${bad}.`); }
  }
  for (const [i, add] of ((config.leadTime && config.leadTime.addWeeks) || []).entries()) {
    if (add.when !== undefined) { const bad = checkWhen(add.when); if (bad) errors.push(`leadTime addition ${i + 1}: ${bad}.`); }
  }
  for (const el of config.buildUp || []) {
    if (el.currency !== undefined && el.type !== 'ADDER' && el.type !== 'PER_LINE') errors.push(`build-up element "${el.id}": currency is only for ADDER / PER_LINE amounts.`);
  }
  // A predefined margin is a share of the SELLING price: 0 <= m < 100 (the kernel refuses anything else).
  for (const rule of config.marginRules || []) {
    const m = Number(rule.marginPct);
    if (!Number.isFinite(m) || m < 0 || m >= 100) errors.push(`margin rule "${rule.id}": marginPct ${JSON.stringify(rule.marginPct)} must be at least 0 and below 100.`);
  }

  if (!(config.buildUp || []).some((el) => el.type === 'BASE')) {
    errors.push('buildUp has no BASE element — nothing to price from.');
  }

  if (config.validTo && config.validFrom && config.validTo <= config.validFrom) {
    errors.push(`validTo (${config.validTo}) must be after validFrom (${config.validFrom}).`);
  }

  return errors;
}

function validateAgainst(schemaFile, doc) {
  const validateFn = validators[schemaFile];
  const valid = validateFn(doc);
  if (!valid) {
    throw new ConfigValidationError(`${schemaFile} validation failed`, validateFn.errors);
  }
}

function validateRegionConfig(config) {
  validateAgainst('region-config.schema.json', config);
  const businessErrors = checkBusinessRules(hoistExceptions(config)); // the exceptions group is checked exactly like the rest
  if (businessErrors.length > 0) {
    throw new ConfigValidationError('RegionPricingConfig failed business-rule validation', businessErrors);
  }
  return true;
}

function validateAiSuggestion(suggestion) {
  validateAgainst('ai-suggestion.schema.json', suggestion);
  return true;
}

function validateSupplierConfig(config) {
  validateAgainst('supplier-config.schema.json', config);
  if (config.validTo && config.validFrom && config.validTo <= config.validFrom) {
    throw new ConfigValidationError('SupplierConfig failed business-rule validation', [
      `validTo (${config.validTo}) must be after validFrom (${config.validFrom}).`,
    ]);
  }
  return true;
}

function checkValidToAfterValidFrom(label, config) {
  if (config.validTo && config.validFrom && config.validTo <= config.validFrom) {
    throw new ConfigValidationError(`${label} failed business-rule validation`, [
      `validTo (${config.validTo}) must be after validFrom (${config.validFrom}).`,
    ]);
  }
}

function validateRegionRoute(route) {
  validateAgainst('region-route.schema.json', route);
  checkValidToAfterValidFrom('RegionRoute', route);
  return true;
}

function validatePartyConfig(config) {
  validateAgainst('party-config.schema.json', config);
  checkValidToAfterValidFrom('PartyConfig', config);
  return true;
}

function validateConnectionConfig(config) {
  validateAgainst('connection-config.schema.json', config);
  checkValidToAfterValidFrom('ConnectionConfig', config);
  // A live mode without a base URL would make every outbound call fail at runtime — refuse
  // the save instead, same philosophy as the FACTOR-basis rule.
  if (config.api6 && config.api6.mode === 'live' && !(config.api6.baseUrl && String(config.api6.baseUrl).trim())) {
    throw new ConfigValidationError('ConnectionConfig failed business-rule validation', [
      'api6.mode "live" requires api6.baseUrl.',
    ]);
  }
  return true;
}

module.exports = {
  validateRegionConfig,
  validateAiSuggestion,
  validateSupplierConfig,
  validateRegionRoute,
  validatePartyConfig,
  validateConnectionConfig,
  ConfigValidationError,
};
