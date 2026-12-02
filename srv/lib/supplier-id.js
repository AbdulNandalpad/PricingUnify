'use strict';
/**
 * C4C only holds the first 5 characters of a supplier code (its own script truncates GlobalSupplierCode to 5 for the
 * price service: "A_CDH_CX" is "A_CDH" in C4C). Everything keyed by supplier — terms, rules — uses that short id.
 * A longer id that is itself on file (an exact document) is left alone, so nothing already configured stops matching.
 */
const SUPPLIER_ID_LENGTH = 5;

function shortSupplierId(id) {
  return String(id === undefined || id === null ? '' : id).trim().slice(0, SUPPLIER_ID_LENGTH);
}

/** The id to use for a line: the id as given when a document exists for it, else its short form. */
function resolveSupplierId(id, hasExact) {
  const raw = String(id === undefined || id === null ? '' : id).trim();
  if (!raw || raw.length <= SUPPLIER_ID_LENGTH) return raw;
  return hasExact && hasExact(raw) ? raw : raw.slice(0, SUPPLIER_ID_LENGTH);
}

module.exports = { SUPPLIER_ID_LENGTH, shortSupplierId, resolveSupplierId };
