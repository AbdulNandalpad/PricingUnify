/**
 * TSS Pricing Engine — Kernel entry point.
 * RULES (see /CLAUDE.md and /docs/PRICING_ENGINE_REQUIREMENTS.md):
 *  - Pure function: all facts arrive in the request; NO I/O here.
 *  - Decimal math only (decimal.js). Never float.
 *  - Every FACTOR must declare `basis` — refuse to run otherwise.
 *  - null !== 0. MISSING is a typed outcome, never a thrown exception.
 *  - Every result carries a full trace.
 */
const { price, roundTotal } = require('./kernel');
const { CONFIDENCE, BASIS, PURPOSE, resolveAccessSequence } = require('./cost');
const { ELEMENT_TYPES } = require('./elements');
const { checkWhen, evaluateWhen } = require('./when');
const { hoistExceptions } = require('./exceptions');
const { RULE_CONDITION_FIELDS, RULE_RESULT_FIELDS, matchRuleTable } = require('./rule-table');

module.exports = { price, CONFIDENCE, BASIS, PURPOSE, ELEMENT_TYPES, resolveAccessSequence, checkWhen, evaluateWhen, roundTotal, RULE_CONDITION_FIELDS, RULE_RESULT_FIELDS, matchRuleTable, hoistExceptions };
