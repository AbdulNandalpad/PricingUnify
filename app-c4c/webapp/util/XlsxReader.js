sap.ui.define([], function () {
  "use strict";

  /**
   * Minimal .xlsx reader for the Import dialog (TSS's Excel upload template is an .xlsx). No library: an .xlsx is a ZIP of XML
   * files; the browser's own DecompressionStream inflates the entries, DOMParser reads the XML. Only what an import needs:
   * sheet names and the cell TEXT of every sheet (shared strings, inline strings, booleans, numbers as the file stores them).
   * Formulas are not evaluated — the cached value the file carries is read.
   */

  var enc = new TextDecoder("utf-8");

  function inflateRaw(bytes) {
    var stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
    return new Response(stream).arrayBuffer().then(function (b) { return new Uint8Array(b); });
  }

  /** name -> function returning a Promise of the entry's bytes (ZIP central directory; stored and deflated entries). */
  function unzip(buffer) {
    var bytes = new Uint8Array(buffer);
    var view = new DataView(buffer);
    var eocd = -1;
    for (var i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) { throw new Error("Not a valid .xlsx file (no ZIP directory found)."); }
    var count = view.getUint16(eocd + 10, true);
    var pos = view.getUint32(eocd + 16, true);
    var entries = {};
    for (var n = 0; n < count; n++) {
      if (view.getUint32(pos, true) !== 0x02014b50) { throw new Error("Not a valid .xlsx file (damaged ZIP directory)."); }
      var method = view.getUint16(pos + 10, true);
      var compSize = view.getUint32(pos + 20, true);
      var nameLen = view.getUint16(pos + 28, true);
      var extraLen = view.getUint16(pos + 30, true);
      var commentLen = view.getUint16(pos + 32, true);
      var localOffset = view.getUint32(pos + 42, true);
      var name = enc.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
      entries[name] = { method: method, compSize: compSize, localOffset: localOffset };
      pos += 46 + nameLen + extraLen + commentLen;
    }
    return function (name) {
      var e = entries[name];
      if (!e) { return Promise.resolve(null); }
      var lh = e.localOffset;
      var start = lh + 30 + view.getUint16(lh + 26, true) + view.getUint16(lh + 28, true);
      var data = bytes.subarray(start, start + e.compSize);
      if (e.method === 0) { return Promise.resolve(data); }
      if (e.method === 8) { return inflateRaw(data); }
      return Promise.reject(new Error("Unsupported compression in the .xlsx file."));
    };
  }

  function xml(bytes) {
    return bytes ? new DOMParser().parseFromString(enc.decode(bytes), "application/xml") : null;
  }

  function textOf(node) {
    var out = "";
    var ts = node.getElementsByTagName("t");
    for (var i = 0; i < ts.length; i++) {
      if (ts[i].parentNode && ts[i].parentNode.nodeName === "rPh") { continue; } // phonetic hint, not the text
      out += ts[i].textContent;
    }
    return out;
  }

  function colIndex(ref) {
    var letters = /^[A-Z]+/.exec(ref)[0];
    var n = 0;
    for (var i = 0; i < letters.length; i++) { n = n * 26 + letters.charCodeAt(i) - 64; }
    return n - 1;
  }

  /** Resolves with [{ name, rows: string[][] }] in workbook order. */
  function read(buffer) {
    var get;
    try { get = unzip(buffer); } catch (e) { return Promise.reject(e); }
    if (typeof DecompressionStream === "undefined") {
      return Promise.reject(new Error("This browser cannot open .xlsx files — save the sheet as CSV and import that."));
    }
    return Promise.all([get("xl/workbook.xml"), get("xl/_rels/workbook.xml.rels"), get("xl/sharedStrings.xml")]).then(function (parts) {
      var book = xml(parts[0]);
      if (!book) { throw new Error("Not an Excel workbook (xl/workbook.xml is missing)."); }
      var rels = {};
      var relNodes = xml(parts[1]).getElementsByTagName("Relationship");
      for (var r = 0; r < relNodes.length; r++) { rels[relNodes[r].getAttribute("Id")] = relNodes[r].getAttribute("Target"); }
      var shared = [];
      var sst = parts[2] ? xml(parts[2]).getElementsByTagName("si") : [];
      for (var s = 0; s < sst.length; s++) { shared.push(textOf(sst[s])); }
      var sheets = book.getElementsByTagName("sheet");
      var jobs = [];
      Array.prototype.forEach.call(sheets, function (sheet) {
        var target = rels[sheet.getAttribute("r:id")] || "";
        var path = target.charAt(0) === "/" ? target.slice(1) : "xl/" + target;
        jobs.push(get(path).then(function (bytes) { return { name: sheet.getAttribute("name"), rows: bytes ? cells(xml(bytes), shared) : [] }; }));
      });
      return Promise.all(jobs);
    });
  }

  function cells(doc, shared) {
    var rows = [];
    var rowNodes = doc.getElementsByTagName("row");
    for (var i = 0; i < rowNodes.length; i++) {
      var out = [];
      var cs = rowNodes[i].getElementsByTagName("c");
      for (var j = 0; j < cs.length; j++) {
        var c = cs[j];
        var t = c.getAttribute("t");
        var v = c.getElementsByTagName("v")[0];
        var value = "";
        if (t === "inlineStr") { value = textOf(c); }
        else if (v) {
          value = v.textContent;
          if (t === "s") { value = shared[Number(value)] || ""; }
          else if (t === "b") { value = value === "1" ? "TRUE" : "FALSE"; }
        }
        var ref = c.getAttribute("r");
        out[ref ? colIndex(ref) : j] = value;
      }
      var rowNo = Number(rowNodes[i].getAttribute("r"));
      rows[(rowNo || i + 1) - 1] = out;
    }
    for (var k = 0; k < rows.length; k++) { if (!rows[k]) { rows[k] = []; } }
    return rows;
  }

  /** The sheet an upload should come from: the first one (workbook order) whose header row has a Product ID column AND at least
   *  one filled data row; else the first one with that header. Returns { name, text } with the rows as tab-separated text. */
  function pickSheet(sheets) {
    function productCol(rows) {
      var header = rows.find(function (r) { return r && r.some(function (c) { return String(c || "").trim() !== ""; }); }) || [];
      return header.findIndex(function (c) { return /^product ?id$/i.test(String(c || "").replace(/[^a-z ]/gi, "").trim()); });
    }
    var withHeader = sheets.filter(function (s) { return productCol(s.rows) >= 0; });
    var filled = withHeader.filter(function (s) {
      var col = productCol(s.rows);
      var headerAt = s.rows.findIndex(function (r) { return r && r.some(function (c) { return String(c || "").trim() !== ""; }); });
      return s.rows.slice(headerAt + 1).some(function (r) { return r && String(r[col] || "").trim() !== ""; });
    });
    var chosen = filled[0] || withHeader[0] || sheets[0];
    if (!chosen) { return null; }
    var text = chosen.rows.map(function (r) {
      return r.map(function (c) { return String(c === undefined ? "" : c).replace(/[\t\r\n]+/g, " "); }).join("\t");
    }).join("\n");
    return { name: chosen.name, text: text };
  }

  return { read: read, pickSheet: pickSheet };
});
