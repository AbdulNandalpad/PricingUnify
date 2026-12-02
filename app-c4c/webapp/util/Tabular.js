sap.ui.define([], function () {
  "use strict";

  /** Pasted/CSV text -> rows of cells. The delimiter (tab, semicolon or comma) is taken from the header line; "quoted ""cells""" may hold the delimiter. */
  function parse(text) {
    var src = String(text || "").replace(/^﻿/, "");
    var first = src.split(/\r?\n/)[0] || "";
    var delim = [["\t", 0], [";", 0], [",", 0]].map(function (d) { d[1] = first.split(d[0]).length - 1; return d; })
      .sort(function (a, b) { return b[1] - a[1]; })[0];
    var d = delim[1] > 0 ? delim[0] : ",";
    var rows = [], row = [], cell = "", quoted = false;
    for (var i = 0; i < src.length; i++) {
      var c = src[i];
      if (quoted) {
        if (c === '"' && src[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') { quoted = false; }
        else { cell += c; }
      } else if (c === '"') { quoted = true; }
      else if (c === d) { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && src[i + 1] === "\n") { i++; }
        row.push(cell); cell = "";
        if (row.some(function (x) { return String(x).trim() !== ""; })) { rows.push(row); }
        row = [];
      } else { cell += c; }
    }
    row.push(cell);
    if (row.some(function (x) { return String(x).trim() !== ""; })) { rows.push(row); }
    return rows;
  }

  /** Cells -> CSV text (comma, quoted where needed). */
  function toCsv(rows) {
    return rows.map(function (r) {
      return r.map(function (v) {
        var t = v === undefined || v === null ? "" : String(v);
        return /[",\r\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
      }).join(",");
    }).join("\r\n");
  }

  /** Header text -> lowercase letters and digits only, so "Freight %", "freight_pct" and "FREIGHT" compare alike. */
  function squash(s) { return String(s === undefined || s === null ? "" : s).toLowerCase().replace(/[^a-z0-9]/g, ""); }

  return { parse: parse, toCsv: toCsv, squash: squash };
});
