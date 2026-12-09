/**
 * Rule table (decision table), one per region: the way TSS's own pricing service keeps its rules. One ROW = one complete scenario:
 * the condition columns say when it applies (blank = any), the result columns say what it gives (markup %, freight & duty %,
 * an extra factor %, whether the pick charge applies). The FIRST active row whose conditions all hold decides everything for the
 * line; the build-up steps read their percentages from it (`ruleField`) and may gate on it (`when: "rule.pick === true"`).
 *
 * A condition cell is plain text, never an expression: "VN" (equals), "US,VN" (any of), "!CN" or "!US,VN" (none of), blank = any.
 * A line with no value for a field never satisfies a filled cell (negated or not) — an unknown is not "anything but CN".
 * Pure: no I/O, no eval.
 */
const { same } = require('./when');

/** The line fields a rule row may test (columns of the table). */
const RULE_CONDITION_FIELDS = Object.freeze(['ood', 'warehouse', 'stockClass', 'supplier', 'supplierCountry', 'productCategory', 'salesTerritory', 'segment', 'salesOrg', 'itemType']);
/** The percentage columns a build-up step may read (`ruleField`); `pick`, `freight`, `duty` and `tariff` are on/off switches read through `when: "rule.pick === true"` etc. */
const RULE_RESULT_FIELDS = Object.freeze(['landedCostPct', 'markupPct', 'extraFactorPct']);

function cellMatches(cell, value) {
  if (cell === undefined || cell === null || String(cell).trim() === '') return true;
  if (value === undefined || value === null || String(value).trim() === '') return false;
  let text = String(cell).trim();
  const negated = text.startsWith('!');
  if (negated) text = text.slice(1);
  const hit = text.split(',').map((v) => v.trim()).filter((v) => v !== '').some((v) => same(String(value).trim(), v));
  return negated ? !hit : hit;
}

/** First active row of `table.rows` whose conditions hold for `item`; null when none does. */
function matchRuleTable(table, item) {
  const rows = (table && table.rows) || [];
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (row.active === false) continue;
    const when = row.when || {};
    if (Object.keys(when).every((field) => cellMatches(when[field], item[field]))) return { row, index: i };
  }
  return null;
}

/** The values of the table's condition columns for this item, for the "no rule matched" message. */
function describeForRuleTable(table, item) {
  const used = new Set();
  for (const row of (table && table.rows) || []) Object.keys(row.when || {}).forEach((f) => used.add(f));
  return [...used].map((f) => `${f} = ${item[f] === undefined || item[f] === null || item[f] === '' ? '(blank)' : item[f]}`).join(', ');
}

module.exports = { RULE_CONDITION_FIELDS, RULE_RESULT_FIELDS, matchRuleTable, describeForRuleTable, cellMatches };
