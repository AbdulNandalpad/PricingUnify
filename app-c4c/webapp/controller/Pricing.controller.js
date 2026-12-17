sap.ui.define([
  "./BaseController",
  "sap/ui/model/json/JSONModel",
  "sap/ui/core/Fragment",
  "sap/ui/model/Filter",
  "sap/ui/model/FilterOperator",
  "sap/m/MessageBox",
  "sap/m/Menu",
  "sap/m/MenuItem",
  "sap/m/Dialog",
  "sap/m/Button",
  "sap/m/TextArea",
  "sap/m/MessageToast",
  "sap/m/ProgressIndicator",
  "sap/m/Text",
  "sap/m/VBox",
  "com/tss/pricing/c4c/util/XlsxReader"
], function (BaseController, JSONModel, Fragment, Filter, FilterOperator, MessageBox, Menu, MenuItem, Dialog, Button, TextArea, MessageToast, ProgressIndicator, Text, VBox, XlsxReader) {
  "use strict";

  /**
   * The Viewer screen: pricing only, no config anywhere. Items are entered manually until the
   * Phase 5 C4C adapter auto-fills them from the host object (the table and actions stay the
   * same then). "Fetch Costs" resolves item attributes + costs; "Calculate Prices" (QUOTE
   * only) additionally fills Price and Margin %. An OPPORTUNITY is cost-only end to end —
   * srv already refuses to return a price for it, the UI just mirrors that.
   */
  var BUILD = "2026-12-17-write-countdown";
  // A write request holds 50 "units" of work: a new item (about 3-4 s in C4C) weighs 5, an updated one (about 1-1.5 s) weighs 2 —
  // i.e. ten new items or twenty-five updates per request, a mix fills it by weight. (Whole numbers: no floating point surprises.)
  var WRITE_UNITS_PER_REQUEST = 50, WRITE_UNITS_CREATE = 5, WRITE_UNITS_UPDATE = 2;
  // Fixed time estimate shown as a countdown (measured on QUA: a new item ~3.6 s incl. its share of the request, an update ~0.7 s,
  // ~2 s extra per request) = about 6 minutes for 100 new lines. It is NOT recalculated while writing, so it does not jump around.
  var WRITE_SECONDS_CREATE = 3.6, WRITE_SECONDS_UPDATE = 0.7, WRITE_SECONDS_PER_REQUEST = 2; // shown at the top of Timings: tells which build is really deployed
  var SPEC_FIELDS = ["easyText", "quotedLeadTime", "productSubCategory", "discountPct", "mtoFlag", "mtsMtcFlag", "expectedAnnualQty", "dimensionUom",
      "length", "insideDia", "outsideDia", "thickness", "width", "nato", "militaryUse", "institutionalApproval", "matCode", "matType",
      "qualityCharCode", "lotSize", "requestedSupplierLevel", "initialSampling", "sampleQuantity", "shoreHardness"];

    return BaseController.extend("com.tss.pricing.c4c.controller.Pricing", {

    onInit: function () {
      var vm = new JSONModel({
        header: { account: "", currency: "" },
        customer: null,
        items: [],
        busy: false,
        hasResults: false,
        showAdvanced: false, detailIndex: 0, narrow: false, wide: false, xwide: false,
        itemCount: 0, kitCount: 0, search: "", shownCount: 0, writableCount: 0, visibleRows: 10,
        // C4C's own item (processing) types — the code is what the gateway receives, the label is what the user reads.
        itemTypes: [
          { key: "AGN", text: "AGN - Product" }, { key: "ZCOM", text: "ZCOM - Kit Components" }, { key: "ZKIT", text: "ZKIT - Kit" },
          { key: "ZPRB", text: "ZPRB - Price Break" }, { key: "ZSMP", text: "ZSMP - Sample" }, { key: "ZSRV", text: "ZSRV - Service" }, { key: "ZTOL", text: "ZTOL - Tool" }
        ],
        selectedCount: 0, selectedWritableCount: 0,
        orderTotal: "",
        message: "",
        messageType: "Information"
      });
      vm.setProperty("/itemTypes", vm.getProperty("/itemTypes").map(function (t) { return Object.assign({}, t, { label: t.text.replace(/^\w+ - /, "") }); }));
      // Narrow frame (C4C iframe, small laptop): UoM and Per leave the grid so nothing scrolls sideways; they stay in the line popup.
      var applyWidth = function () {
        var w = window.innerWidth;
        vm.setProperty("/narrow", w < 1400);
        vm.setProperty("/wide", w >= 1900);   // origin, warehouse, supplier, description join the grid
        vm.setProperty("/xwide", w >= 2500);  // + customer part no., TSS item ID, picks, additional cost, supplier name — C4C's full order
      };
      window.addEventListener("resize", applyWidth);
      var ctl = this;
      var fitOnResize = function () { ctl._fitRowsSoon(); };
      window.addEventListener("resize", fitOnResize);
      applyWidth();
      // Overlapping async calls (load -> enrich -> enrich) each hold the grid busy; it only
      // frees when the LAST one finishes — a plain boolean cleared early under a running call.
      vm.busyStart = function () { this._busyN = (this._busyN || 0) + 1; this.setProperty("/busy", true); };
      vm.busyEnd = function () { this._busyN = Math.max(0, (this._busyN || 1) - 1); this.setProperty("/busy", this._busyN > 0); };
      // Background look-ups (supplier / stock type / warehouse / description) must NOT freeze the grid: the quote shows at once,
      // the cells fill in, and only Calculate / Write Back wait for them (they need those values).
      vm.setProperty("/enriching", false);
      vm.enrichStart = function () { this._enrN = (this._enrN || 0) + 1; this.setProperty("/enriching", true); };
      vm.enrichEnd = function () { this._enrN = Math.max(0, (this._enrN || 1) - 1); this.setProperty("/enriching", this._enrN > 0); };
      this.getView().setModel(vm, "vm");
      // "Needs attention" state (chips, grouped problems): its own model so the work snapshot is not triggered by every refresh.
      this.getView().setModel(new JSONModel({ chip: "all", group: "", groupLabel: "", all: 0, attention: 0, ok: 0, groups: [], open: !(function () { try { return window.top !== window.self; } catch (e) { return true; } })(), title: "", labelAll: "", labelAttention: "", labelOk: "" }), "prob");
      this._addRow();
      // Inside the C4C frame dialogs open near the top of the frame (see style.css), not centred in a frame taller than the visible page.
      try { if (window.top !== window.self) { document.body.classList.add("tssEmbedded"); } } catch (e) { document.body.classList.add("tssEmbedded"); }

      // Opened from C4C with a quote/opportunity: load it straight away (no extra click) — the
      // host already told us which object this is. Standalone (no objectId) waits for a search.
      var session = this.getSession();
      // Keep the screen's work in this browser tab (see _saveSnapshot): shortly after every change, and at once when the frame is hidden or unloaded.
      var that = this;
      vm.attachPropertyChange(function () { that._saveSnapshot(false); });
      window.addEventListener("pagehide", function () { that._saveSnapshot(true); });
      document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") { that._saveSnapshot(true); } });
      if (session.getProperty("/hostContext") && session.getProperty("/objectId")) {
        this._loadObject(session.getProperty("/objectId"));
        this._watchC4cItems();
      }
    },

    /** The C4C Products tab and this screen are two views of the same items. When this tab is shown again (C4C keeps the frame
     *  loaded while another tab is open) the item numbers C4C holds are compared with the app's own: a C4C item that is gone
     *  there disappears here too; an item added there is announced (Reload brings it in). Cheap read, at most every 20 s. */
    _watchC4cItems: function () {
      var that = this;
      try { if (window.top !== window.self) { document.body.classList.add("tssEmbedded"); } } catch (e) { document.body.classList.add("tssEmbedded"); } // cross-origin parent = framed
      // Showing the tab again is the real signal (short gap); focus / pointer / visibility fire all the time -> at most once a minute
      // (each check is a 1.6-2.6 s read of C4C, measured).
      var check = function () { that._syncWithC4c(60000); };
      // C4C needs 15-20 s to finish saving a change made in its Products tab, so a check made right when the tab is shown can still
      // see the old items: two follow-up checks (20 s and 45 s later) catch it, only while the tab stays visible.
      var checkShown = function () {
        that._syncWithC4c(8000);
        (that._followUps || []).forEach(clearTimeout);
        that._followUps = [20000, 45000].map(function (ms) {
          return setTimeout(function () { if (window.innerWidth >= 50 && document.visibilityState !== "hidden") { that._syncWithC4c(10000); } }, ms);
        });
      };
      document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible") { check(); } });
      window.addEventListener("focus", check);
      // Switching to this tab in C4C does not focus the frame and fires no visibility event (C4C hides the pane, it does not leave
      // the page). What does happen: the frame gets a size again (resize), and the pointer enters it (mouseenter).
      var lastWidth = window.innerWidth;
      window.addEventListener("resize", function () {
        if (lastWidth < 50 && window.innerWidth >= 50) { that._lastSync = 0; checkShown(); } // was hidden (0 wide), shown again
        lastWidth = window.innerWidth;
      });
      document.documentElement.addEventListener("mouseenter", check);
      try {
        // A hidden tab pane (display:none) fires neither of the above in every browser: its frame simply gets a size again.
        var seen = false;
        new IntersectionObserver(function (entries) {
          var visible = entries.some(function (e) { return e.isIntersecting; });
          if (visible && seen === false) { seen = true; return; }
          if (visible) { checkShown(); } else { seen = true; }
        }).observe(document.body);
      } catch (e) { /* no IntersectionObserver: focus / visibility cover it */ }
    },

    _syncWithC4c: function (minGapMs) {
      var that = this;
      var session = this.getSession();
      var vm = this._vm();
      var objectId = session.getProperty("/objectId");
      if (!objectId || !session.getProperty("/hostContext") || session.getProperty("/sessionExpired")) { return; }
      if (vm.getProperty("/busy") || vm.getProperty("/enriching") || this._syncing) { return; }
      var now = Date.now();
      if (this._lastSync && now - this._lastSync < (minGapMs || 60000)) { return; }
      this._lastSync = now;
      this._syncing = true;
      this.callRest("/rest/pricing/listC4cItemIds", { body: { payload: { objectType: session.getProperty("/objectType"), objectId: objectId } } })
        .then(function (res) {
          if (!res || res.status !== "OK") { return; } // not connected / not reachable: nothing to compare, say nothing
          var bundle = that.getView().getModel("i18n").getResourceBundle();
          var c4cIds = (res.itemIds || []).map(String);
          var rows = vm.getProperty("/items");
          var gone = rows.filter(function (r) { return r.fromC4c && !r.parentItemNo && String(r.itemNo || "").trim() !== "" && c4cIds.indexOf(String(r.itemNo).trim()) < 0; });
          var known = rows.map(function (r) { return String(r.itemNo || "").trim(); });
          var added = c4cIds.filter(function (id) { return known.indexOf(id) < 0; });
          if (gone.length > 0) {
            var kept = rows.filter(function (r) { return gone.indexOf(r) < 0; });
            if (kept.length === 0) { kept.push(that._newRow()); }
            vm.setProperty("/items", that._renumber(kept));
            vm.setProperty("/hasResults", false);
            vm.setProperty("/orderTotal", "");
            that._updateWritable();
          }
          var text = [];
          if (gone.length > 0) { text.push(bundle.getText("syncRemoved", [gone.length, gone.map(function (r) { return r.itemNo; }).join(", ")])); }
          if (added.length > 0) { text.push(bundle.getText("syncAdded", [added.length, added.slice(0, 8).join(", ")])); }
          if (text.length > 0) { that._message(text.join(" "), "Warning"); }
        })
        .catch(function () { /* a failed background check is not worth a message */ })
        .finally(function () { that._syncing = false; });
    },

    /** Opening-time trace for the Timings list: where the time between "page requested" and "screen shown" went, from the browser's own
     *  resource timings — the UI5 libraries (downloaded from ui5.sap.com), this app's own files, and the first REST calls. */
    _recordOpening: function (op) {
      try {
        var res = performance.getEntriesByType("resource");
        var group = function (label, test) {
          var l = res.filter(function (e) { return test(e.name); });
          if (l.length === 0) { return null; }
          var start = Math.min.apply(null, l.map(function (e) { return e.startTime; }));
          var end = Math.max.apply(null, l.map(function (e) { return e.responseEnd; }));
          return { label: label + " (first request at " + Math.round(start) + " ms)", calls: l.length, ms: Math.round(end - start), maxMs: Math.round(Math.max.apply(null, l.map(function (e) { return e.duration; }))) };
        };
        var own = location.origin + "/app-c4c/";
        var phases = [
          group("UI5 libraries from ui5.sap.com", function (n) { return n.indexOf("ui5.sap.com") >= 0 || (n.indexOf(location.origin) !== 0 && /\/resources\//.test(n)); }),
          group("this app's own files", function (n) { return n.indexOf(own) === 0; }),
          group("REST calls", function (n) { return n.indexOf(location.origin + "/rest/") === 0; })
        ].filter(Boolean);
        var session = this.getSession();
        var list = session.getProperty("/timings") || [];
        var d = new Date();
        list.unshift({
          when: ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2) + ":" + ("0" + d.getSeconds()).slice(-2),
          op: op, ms: Math.round(performance.now()), server: null, phases: phases
        });
        session.setProperty("/timings", list.slice(0, 25));
      } catch (e) { /* measuring must never break the screen */ }
    },

    /** One line in the Timings list for what the USER waits for (press -> result on screen), next to the per-call lines. */
    _recordStep: function (op, startedAt) {
      try {
        var session = this.getSession();
        var list = session.getProperty("/timings") || [];
        var d = new Date();
        list.unshift({
          when: ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2) + ":" + ("0" + d.getSeconds()).slice(-2),
          op: "▶ " + op, ms: Date.now() - startedAt, server: null, phases: []
        });
        session.setProperty("/timings", list.slice(0, 40));
      } catch (e) { /* measuring must never break the screen */ }
    },

    onAfterRendering: function () {
      if (this._openingRecorded) { return; }
      this._openingRecorded = true;
      this._recordOpening("Opening the app — page start to screen shown");
    },

    _newRow: function () {
      return {
        itemNo: 0, partNumber: "", description: "", quantity: "1", uom: "", itemType: "AGN", priceUnit: "100", // C4C item types: default AGN (Product), the user can choose // C4C's own default: prices and costs are per 100 pieces
        stockClassSel: "", stockClassHow: "", supplier: "", productCategory: "", pricingType: "COST_PLUS",
        customerPartNumber: "", customItemId: "", ood: "", warehouse: "", picks: "1", leadTime: "", additionalCost: "1", // C4C's own defaults on a new line: 1 pick, Additional Cost 1

        priceBreak: false, alternativeToLine: "", altInvalid: false, parentItemNo: "", perKitQty: "", fromC4c: false, stale: false, // parentItemNo/perKitQty: a kit COMPONENT row (ZCOM) points at its header (ZKIT) and holds the quantity in ONE kit; // fromC4c: itemNo is C4C's own ItemID; stale: inputs changed after the last calculation
        supplierExternalId: "", supplierName: "",
        sourceErp: "", cost: "", landedCost: "", price: "", marginPct: "", lineValue: "",
        priceBy: "", marginNote: "", quotedLeadTime: "", incoterm: "", statusNote: "", missingReason: "", costManual: false, stored: null, currency: "", priceCurrency: "", spu: "", spuLarge: "", spuUom: "", spuWarn: "", rfq: false, // stored: what C4C holds as the line's priced cost {landed, flag, qty, clean, flags} — decides hand-back vs fresh cost (see _storedDecision)
         // priceBy: "MARGIN" | "PRICE" = what the user typed last; costManual = a typed cost replaces the fetched one
        // The Excel upload template's remaining columns (shown in the line popup, uploadable, written to C4C item properties)
        easyText: "", quotedLeadTime: "", productSubCategory: "", discountPct: "", mtoFlag: false, mtsMtcFlag: false,
        expectedAnnualQty: "", dimensionUom: "", length: "", insideDia: "", outsideDia: "", thickness: "", width: "",
        nato: false, militaryUse: false, institutionalApproval: false,
        matCode: "", matType: "", qualityCharCode: "", lotSize: "", requestedSupplierLevel: "", initialSampling: "", sampleQuantity: "", shoreHardness: "",
        status: "", confidence: "", line: null
      };
    },

    /** The template columns that live in the line popup, as a `spec` object for the write-back (blank / unticked = absent). */
    _specOf: function (row) {
      var spec = {};
      SPEC_FIELDS.forEach(function (k) {
        var v = row[k];
        if (v === true) { spec[k] = true; }
        else if (v !== false && v !== undefined && v !== null && String(v).trim() !== "") { spec[k] = String(v).trim(); }
      });
      return spec;
    },

    _vm: function () { return this.getView().getModel("vm"); },

    /** C4C line numbering: 10, 20, 30, … starting at 10. Lines that already carry a number
     *  (loaded from C4C with its own ItemID, or numbered earlier) KEEP it — removing a line
     *  never renumbers the rest, so "Alt. line" links and C4C's own IDs stay valid. Only
     *  lines without a number get the next free multiple of 10. */
    _renumber: function (items) {
      var max = 0;
      items.forEach(function (row) {
        var n = parseInt(row.itemNo, 10);
        if (n > max) { max = n; }
      });
      items.forEach(function (row) {
        if (!(parseInt(row.itemNo, 10) > 0)) {
          max = Math.floor(max / 10) * 10 + 10;
          row.itemNo = String(max);
        }
      });
      this._vm().setProperty("/itemCount", items.length);
      // Any change to the line list invalidates index-based row selection — reset it so
      // "Remove selected" never acts on lines the user didn't tick.
      var table = this.byId("itemTable");
      if (table) { table.clearSelection(); }
      this._vm().setProperty("/selectedCount", 0);
      this._vm().setProperty("/itemCount", items.length);
      this._vm().setProperty("/kitCount", items.filter(function (r) { return r.itemType === "ZKIT"; }).length);
      // The TSS Custom Item ID column is only in the grid while a line really needs it (its product is the CUSTOM_PROD placeholder);
      // otherwise the field stays among the additional fields of the line popup.
      var marker = (this._vm().getProperty("/customProductId") || "CUSTOM_PROD").toUpperCase();
      this._vm().setProperty("/showCustomId", items.some(function (r) { return !!r.c4cProduct || (r.partNumber || "").trim().toUpperCase() === marker; }));
      var that = this;
      this._vm().setProperty("/writableCount", items.filter(function (r) { return r.line && r.line.status === "PRICED" && !r.stale && !that._isKitRow(r); }).length);
      this._refreshProblems();
      return items;
    },

    /** Row selectors / the header checkbox -> drives the visibility of "Remove selected". */
    /** Search over the lines already in the grid (product, description, supplier, customer part, item no.). */
    onSearchItems: function (oEvent) {
      var q = String(oEvent.getParameter("newValue") !== undefined ? oEvent.getParameter("newValue") : oEvent.getParameter("query") || "").trim();
      this._vm().setProperty("/search", q);
      this._applyRowFilters(false);
    },

    /** The grid's filters: the search text, the chip (All / Needs attention / Priced) and one problem group chosen in the panel — together. */
    _applyRowFilters: function (onlyIfChanged) {
      var table = this.byId("itemTable");
      var binding = table && table.getBinding("rows");
      if (!binding) { return; }
      var q = this._vm().getProperty("/search") || "";
      var prob = this._probModel();
      var chip = prob.getProperty("/chip");
      var group = prob.getProperty("/group");
      // Re-applying a filter on every refresh would reset the user's ticked lines: only when the matching lines really changed.
      var rows = this._vm().getProperty("/items") || [];
      var sig = chip + "|" + group + "|" + q + "|" + rows.map(function (r) { return (chip === "all" || r.problemKind === chip) && (!group || r.problemKey === group) ? 1 : 0; }).join("");
      if (onlyIfChanged && sig === this._filterSig) { return; }
      this._filterSig = sig;
      var filters = [];
      if (q) {
        var contains = function (path) { return new Filter(path, FilterOperator.Contains, q); };
        filters.push(new Filter({
          filters: [contains("partNumber"), contains("description"), contains("supplier"), contains("supplierName"), contains("customerPartNumber"), contains("productCategory"),
            new Filter({ path: "itemNo", test: function (v) { return String(v).indexOf(q) !== -1; } })],
          and: false
        }));
      }
      if (chip !== "all") { filters.push(new Filter("problemKind", FilterOperator.EQ, chip)); }
      if (group) { filters.push(new Filter("problemKey", FilterOperator.EQ, group)); }
      binding.filter(filters);
    },

    // ---- Needs attention (owner 2026-12-15): every line gets a state, the grid a colour bar and filter chips, and a panel groups the problems
    // with the usual fix per group. Display only: nothing here changes a price, and every reason is the engine's / lookup's own.
    _probModel: function () { return this.getView().getModel("prob"); },

    /** What is wrong with a line, if anything: { key, severity } — priority: unknown product, not priced, changed since the calculation,
     *  data still missing after the lookups, SPU warning. */
    _problemOf: function (row, lookupsDone, enriching) {
      if (row.partInvalid) { return { key: "invalid", severity: "Error" }; }
      // C4C refused to write this line: valid only while the line is as it was when C4C refused it
      if (row.writeError && row.writeErrorSig === this._writeSig(row)) { return { key: "writefail", severity: "Error" }; }
      // no record at the origin(s) tried: valid only while the product and the origin are the ones it was found for
      if (row.noRecord && row.noRecordFor === (row.partNumber || "").trim() + "|" + (row.ood || "").trim()) { return { key: "norecord:" + (row.otherOods || "-"), severity: "Error" }; }
      if (row.line && row.line.status !== "PRICED" && !row.stale) { return { key: "missing:" + ((row.line.missing && row.line.missing.reason) || "?"), severity: "Error" }; }
      if (row.stale) { return { key: "stale", severity: "Warning" }; }
      if (!row.line && lookupsDone && !enriching && !this._isKitRow(row)) {
        var has = function (v) { return (v === undefined || v === null ? "" : String(v)).trim() !== ""; };
        var custom = this._isCustomRow(row); // a placeholder article has no record to look up: its supplier is the user's to type
        if (!custom && !has(row.supplier)) { return { key: "nosupplier", severity: "Warning" }; }
        if (!row.stockClassSel) { return { key: "nostock", severity: "Warning" }; }
        if (!has(row.warehouse)) { return { key: "nowh", severity: "Warning" }; }
      }
      if (row.spuWarn) { return { key: "spu", severity: "Warning" }; }
      return null;
    },

    _refreshProblems: function () {
      var that = this;
      clearTimeout(this._probTimer);
      this._probTimer = setTimeout(function () { that._doRefreshProblems(); }, 120);
    },

    _doRefreshProblems: function () {
      var that = this;
      var vm = this._vm();
      var prob = this._probModel();
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var rows = vm.getProperty("/items") || [];
      var lookupsDone = !!this._lookupsDone;
      var enriching = !!vm.getProperty("/enriching");
      var groups = {};
      var all = 0, attention = 0, ok = 0;
      var LABEL = { invalid: "problemInvalid", writefail: "problemWriteFail", stale: "problemStale", nosupplier: "problemNoSupplier", nostock: "problemNoStock", nowh: "problemNoWarehouse", spu: "problemSpu" };
      var FIX = { invalid: ["remove", "problemFixRemove"], writefail: ["remove", "problemFixRemove"], stale: ["calc", "problemFixCalc"], nosupplier: ["lookup", "problemFixLookup"], nostock: ["lookup", "problemFixLookup"], nowh: ["lookup", "problemFixLookup"] };
      rows.forEach(function (row) {
        if (!(row.partNumber || "").trim()) { row.problemKey = ""; row.problemKind = ""; row.rowHighlight = ""; return; }
        all++;
        var p = that._problemOf(row, lookupsDone, enriching);
        var priced = that._isPricedCurrent(row);
        row.problemKey = p ? p.key : "";
        row.problemKind = p ? "attention" : (priced ? "ok" : "todo");
        row.rowHighlight = p ? p.severity : (row.itemType === "ZKIT" ? "Information" : (priced ? "Success" : "None"));
        if (p) {
          attention++;
          var g = groups[p.key] = groups[p.key] || { key: p.key, severity: p.severity, count: 0, parts: [], reason: p.key === "writefail" ? (row.writeError || "") : p.key.indexOf("norecord:") === 0 ? (row.noRecordText || "") : (row.missingReason || "") };
          g.count++;
          if (g.parts.length < 4) { g.parts.push(row.partNumber); }
        } else if (priced) { ok++; }
      });
      var list = Object.keys(groups).map(function (k) {
        var g = groups[k];
        var base = k === "writefail" ? bundle.getText("problemWriteFail", [(g.reason || "").slice(0, 160)]) : k.indexOf("norecord:") === 0 ? g.reason : k.indexOf("missing:") === 0
          ? ((g.reason || "").replace(/\s*\[[A-Z_]+\]$/, "").split(/\.\s/)[0].replace(/\.$/, "") || bundle.getText("problemMissingGeneric"))
          : bundle.getText(LABEL[k] || "problemMissingGeneric");
        var fix = k.indexOf("norecord:") === 0 ? ["remove", "problemFixRemove"] : FIX[k];
        return {
          key: k, severity: g.severity, count: g.count,
          text: g.count + (g.count === 1 ? " line: " : " lines: ") + base,
          label: base,
          parts: g.parts.join(", ") + (g.count > g.parts.length ? " … +" + (g.count - g.parts.length) : ""),
          fix: fix ? fix[0] : "", fixText: fix ? bundle.getText(fix[1]) : ""
        };
      }).sort(function (a, b) { return (a.severity === b.severity ? 0 : (a.severity === "Error" ? -1 : 1)) || b.count - a.count; });
      prob.setProperty("/all", all);
      prob.setProperty("/attention", attention);
      prob.setProperty("/ok", ok);
      prob.setProperty("/groups", list);
      prob.setProperty("/title", bundle.getText("problemTitle", [attention]));
      prob.setProperty("/labelAll", bundle.getText("filterAll", [all]));
      prob.setProperty("/labelAttention", bundle.getText("filterAttention", [attention]));
      prob.setProperty("/labelOk", bundle.getText("filterPriced", [ok]));
      // a chip / group that no longer has any line falls back to "All"
      var group = prob.getProperty("/group");
      if (group && !groups[group]) { prob.setProperty("/group", ""); prob.setProperty("/groupLabel", ""); }
      var chip = prob.getProperty("/chip");
      if ((chip === "attention" && attention === 0) || (chip === "ok" && ok === 0)) { prob.setProperty("/chip", "all"); prob.setProperty("/group", ""); prob.setProperty("/groupLabel", ""); }
      vm.refresh(true); // the colour bars read the row fields set above
      this._applyRowFilters(true);
      this._fitRowsSoon(); // the panel above the grid may have appeared / disappeared
    },

    onChipChange: function (oEvent) {
      var prob = this._probModel();
      prob.setProperty("/chip", oEvent.getParameter("item").getKey());
      prob.setProperty("/group", "");
      prob.setProperty("/groupLabel", "");
      this._applyRowFilters(false);
    },

    onProblemShow: function (oEvent) {
      var g = oEvent.getSource().getBindingContext("prob").getObject();
      var prob = this._probModel();
      prob.setProperty("/chip", "attention");
      prob.setProperty("/group", g.key);
      prob.setProperty("/groupLabel", g.label);
      this._applyRowFilters(false);
    },

    onProblemPanelToggle: function () { this._fitRowsSoon(); },

    onProblemClear: function () {
      var prob = this._probModel();
      prob.setProperty("/chip", "all");
      prob.setProperty("/group", "");
      prob.setProperty("/groupLabel", "");
      this._applyRowFilters(false);
    },

    /** The usual fix for a group of lines: remove unknown products, calculate the changed ones, or look the missing data up again. */
    onProblemFix: function (oEvent) {
      var g = oEvent.getSource().getBindingContext("prob").getObject();
      var items = this._vm().getProperty("/items");
      var rows = items.filter(function (r) { return r.problemKey === g.key && (r.partNumber || "").trim(); });
      if (rows.length === 0) { return; }
      if (g.fix === "remove") { this._removeWithC4c(rows); return; }
      if (g.fix === "lookup") { this._freshLookups = true; this._enrichFromProductMaster(true); return; }
      if (g.fix === "calc") {
        // a kit component is calculated with its kit: its header stands for it
        var only = [];
        rows.forEach(function (r) {
          var row = r.parentItemNo ? items.filter(function (h) { return h.itemNo === r.parentItemNo && h.itemType === "ZKIT"; })[0] || r : r;
          if (only.indexOf(row) < 0) { only.push(row); }
        });
        this._calculateRows(only);
      }
    },

    onRowsUpdated: function () {
      var binding = this.byId("itemTable").getBinding("rows");
      this._vm().setProperty("/shownCount", binding ? binding.getLength() : 0);
      this._fitRowsSoon();
    },

    /** The grid fills the frame it is given (owner 2026-12-15: a tall C4C frame left the lower half blank): as many rows as fit between the
     *  top of the grid and the bottom of the frame - never fewer than 5, never more than there are lines (nothing blank inside the grid).
     *  The page's own scroll is not used for the grid any more; more lines scroll inside the grid. */
    _fitRowsSoon: function () {
      var that = this;
      clearTimeout(this._fitTimer);
      this._fitTimer = setTimeout(function () { that._fitRows(); }, 80);
    },
    _fitRows: function () {
      var table = this.byId("itemTable");
      var dom = table && table.getDomRef();
      if (!dom) { return; }
      var vm = this._vm();
      // the UI5 page section that scrolls this screen (not an inner container of the grid) - or the window
      var box = dom.closest(".sapMPageEnableScrolling") || null;
      var boxTop = box ? box.getBoundingClientRect().top : 0;
      var boxScroll = box ? box.scrollTop : 0;
      var viewport = box ? box.clientHeight : window.innerHeight;
      var topInView = dom.getBoundingClientRect().top - boxTop + boxScroll; // where the grid starts inside the scrolling area
      var ROW = 44, HEADER = 40, SCROLLBAR = 16, BOTTOM = 24;
      var fit = Math.floor((viewport - topInView - HEADER - SCROLLBAR - BOTTOM) / ROW);
      var lines = (vm.getProperty("/search") || this._probModel().getProperty("/chip") !== "all") ? vm.getProperty("/shownCount") : vm.getProperty("/itemCount");
      var rows = Math.max(5, Math.min(fit, Math.max(Number(lines) || 0, 5)));
      if (!(rows > 0)) { rows = 5; }
      if (rows !== vm.getProperty("/visibleRows")) { vm.setProperty("/visibleRows", rows); }
    },

    onSelectionChange: function () {
      this._vm().setProperty("/selectedCount", this.byId("itemTable").getSelectedIndices().length);
      this._updateWritable();
    },

    /** The rows the user ticked (row objects, resolved through the table's binding so a search filter cannot shift them).
     *  A ticked kit component stands for its whole kit (a kit is calculated and written as one). Empty = nothing ticked. */
    _selectedRows: function () {
      var table = this.byId("itemTable");
      if (!table) { return []; }
      var all = this._vm().getProperty("/items");
      var out = [];
      table.getSelectedIndices().forEach(function (i) {
        var ctx = table.getContextByIndex(i);
        var row = ctx ? ctx.getObject() : null;
        if (!row) { return; }
        if (row.parentItemNo) { row = all.find(function (r) { return r.itemNo === row.parentItemNo && r.itemType === "ZKIT"; }) || null; }
        if (row && out.indexOf(row) < 0) { out.push(row); }
      });
      return out;
    },

    _addRow: function () {
      var items = this._vm().getProperty("/items");
      items.push(this._newRow());
      this._vm().setProperty("/items", this._renumber(items));
    },

    onAddRow: function () { this._addRow(); },

    // ---- Add-item dialog: type-ahead against C4C's product master (local recorded catalog
    // until a C4C connection exists — the dialog says which answered), optional quantity
    // breaks generating extra lines with Price break + Alternative line set by default,
    // mirroring how the C4C Products tab models them. ----

    onOpenAddItem: function () {
      var that = this;
      var view = this.getView();
      this._vm().setProperty("/addItem", {
        partNumber: "", description: "", quantity: "1",
        withBreaks: false, breakQtys: "10, 25, 50", isKit: false,
        suggestions: [], sourceNote: "", searching: false
      });
      if (!this._addItemDialogPromise) {
        this._addItemDialogPromise = Fragment.load({
          id: view.getId(), name: "com.tss.pricing.c4c.view.AddItemDialog", controller: this
        }).then(function (dialog) { view.addDependent(dialog); return dialog; });
      }
      this._addItemDialogPromise.then(function (dialog) { that._addItemDialog = dialog; dialog.open(); });
    },

    onCloseAddItem: function () {
      if (this._suggestTimer) { clearTimeout(this._suggestTimer); this._suggestTimer = null; } // a pending search must not reopen the popup on a closed dialog
      if (this._addItemDialog) { this._addItemDialog.close(); }
    },

    onAddItemSuggest: function (oEvent) {
      var that = this;
      // The server already filters (C4C startswith / local-catalog substring) — the Input's
      // own client-side starts-with filter would hide substring matches, so disable it.
      var input = oEvent.getSource();
      input.setFilterFunction(function () { return true; });
      var value = (oEvent.getParameter("suggestValue") || "").trim();
      if (this._suggestTimer) { clearTimeout(this._suggestTimer); }
      if (value.length < 2) { this._vm().setProperty("/addItem/suggestions", []); return; }
      this._suggestTimer = setTimeout(function () {
        that._vm().setProperty("/addItem/searching", true);
        that.callRest("/rest/pricing/searchC4cProducts", {
          body: { payload: { query: value, region: that.getSession().getProperty("/region") } }
        })
          .then(function (res) {
            var bundle = that.getView().getModel("i18n").getResourceBundle();
            if (res.status !== "OK") {
              // A failed search is said, not silent — the dialog's note line shows why.
              that._vm().setProperty("/addItem/suggestions", []);
              that._vm().setProperty("/addItem/sourceNote", res.message || res.status || "");
              return;
            }
            that._vm().setProperty("/addItem/suggestions", res.products || []);
            that._vm().setProperty("/addItem/sourceNote",
              (res.note ? res.note + " " : "") +
              (res.source === "C4C" ? bundle.getText("addItemSourceC4c")
                : res.source === "LOCAL_CATALOG" ? bundle.getText("addItemSourceLocal") : ""));
            // The popup only opens on its own if items exist when the suggest event fires;
            // ours arrive asynchronously, so open it explicitly once they're in.
            if ((res.products || []).length > 0 && that._addItemDialog && that._addItemDialog.isOpen()) {
              setTimeout(function () { if (that._addItemDialog.isOpen()) { input.showItems(function () { return true; }); } }, 0);
            }
          })
          .catch(function (err) { that._vm().setProperty("/addItem/sourceNote", String((err && err.message) || err)); }) // typing stays possible
          .finally(function () { that._vm().setProperty("/addItem/searching", false); });
      }, 300);
    },

    onAddItemSuggestionPicked: function (oEvent) {
      var item = oEvent.getParameter("selectedItem");
      if (!item) { return; }
      this._vm().setProperty("/addItem/partNumber", item.getKey());
      if (item.getAdditionalText()) { this._vm().setProperty("/addItem/description", item.getAdditionalText()); }
    },

    onConfirmAddItem: function () {
      var that = this;
      var vm = this._vm();
      var add = vm.getProperty("/addItem");
      var part = (add.partNumber || "").trim();
      if (!part) { return; }
      // The product must exist in C4C's product master: an unknown one is refused here, in the dialog, not added as a line.
      vm.setProperty("/addItem/checking", true);
      vm.setProperty("/addItem/error", "");
      var custom = part.toUpperCase() === (vm.getProperty("/customProductId") || "CUSTOM_PROD").toUpperCase();
      (custom ? Promise.resolve({ unknown: [] }) : this._verifyParts([part]))
        .then(function (check) {
          if (check.unknown.length > 0) {
            var bundle = that.getView().getModel("i18n").getResourceBundle();
            vm.setProperty("/addItem/error", bundle.getText("productNotInSystem", [part]));
            return;
          }
          that._addItemConfirmed();
        })
        .catch(function (err) { that._enrichmentFailed(err); that._addItemConfirmed(); }) // the check itself failed: not a reason to block the user
        .finally(function () { vm.setProperty("/addItem/checking", false); });
    },

    /** Which of these parts C4C's product master does not know. `unchecked` = C4C could not be asked (not connected / error): then nothing is
     *  refused (the line can still be added) — we never claim a product is missing when we could not look. Found parts are remembered for
     *  20 minutes on this computer (same cache the description lookup uses). */
    _verifyParts: function (parts) {
      var that = this;
      var session = this.getSession();
      var region = session.getProperty("/region");
      var toAsk = [];
      parts.forEach(function (p) { if (toAsk.indexOf(p) < 0 && !that._lookupCacheGet("P|" + region + "|" + p)) { toAsk.push(p); } });
      if (toAsk.length === 0) { return Promise.resolve({ unknown: [], unchecked: false }); }
      return this.callRest("/rest/pricing/fetchC4cProductDetails", {
        body: { payload: { partNumbers: toAsk, region: region, salesOrg: session.getProperty("/salesOrg") } }
      }).then(function (res) {
        if (res.status !== "OK" || !Array.isArray(res.unknown)) { return { unknown: [], unchecked: true, message: res.message || res.status }; }
        toAsk.forEach(function (p) { if (res.products && res.products[p]) { that._lookupCachePut("P|" + region + "|" + p, res.products[p]); } });
        return { unknown: res.unknown, unchecked: false };
      });
    },

    _addItemConfirmed: function () {
      var vm = this._vm();
      var add = vm.getProperty("/addItem");
      var part = (add.partNumber || "").trim();

      var items = vm.getProperty("/items").filter(function (row) { return (row.partNumber || "").trim() !== "" || row.line; });
      var main = this._newRow();
      main.partNumber = part;
      main.description = add.description || "";
      main.quantity = String(Number(add.quantity) || 1);
      items.push(main);
      this._renumber(items);
      var mainLineNo = main.itemNo; // C4C-style number (10, 20, …) the break lines point back at

      var breakCount = 0;
      if (add.isKit) { main.itemType = "ZKIT"; }
      if (add.withBreaks && !add.isKit) {
        var mainQty = Number(main.quantity);
        String(add.breakQtys || "").split(",")
          .map(function (s) { return Number(s.trim()); })
          .filter(function (n) { return Number.isFinite(n) && n > 0 && n !== mainQty; })
          .forEach(function (qty) {
            var breakRow = Object.assign({}, main);
            breakRow.quantity = String(qty);
            // C4C's own modeling of a quantity break: an extra line flagged Price break,
            // pointing back at the main line — both set by default, per the owner.
            breakRow.priceBreak = true;
            breakRow.alternativeToLine = String(mainLineNo);
            breakRow.line = null;
            breakRow.itemNo = 0; // gets its own next number (not a copy of the main line's)
            items.push(breakRow);
            breakCount++;
          });
      }

      vm.setProperty("/items", this._renumber(items));
      vm.setProperty("/hasResults", false);
      vm.setProperty("/orderTotal", "");
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      this._message(breakCount > 0 ? bundle.getText("addItemDoneBreaks", [part, breakCount]) : bundle.getText("addItemDone", [part]), "Success");
      this.onCloseAddItem();
      if (add.isKit) { this._explodeKit(main); return; } // fetches the components, then enriches them
      this._enrichFromProductMaster(); // stock type, supplier, description — filled as soon as the line is added
    },

    /** A priced line whose inputs changed no longer matches its result: mark it outdated so it
     *  is neither shown as current nor written back until it is calculated again. */
    /** Alt. line must point at an existing line (a quantity break / alternative OF that line). */
    onAltEdited: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("vm");
      var vm = this._vm();
      var row = ctx.getObject();
      var val = String(row.alternativeToLine || "").trim();
      var items = vm.getProperty("/items");
      var ok = val === "" || items.some(function (r, i) { return String(r.itemNo) === val && ("/items/" + i) !== ctx.getPath(); });
      vm.setProperty(ctx.getPath() + "/alternativeToLine", val);
      vm.setProperty(ctx.getPath() + "/altInvalid", !ok);
      this.onRowEdited(oEvent);
    },

    /** Price break ticked: it is a break OF the nearest line above that is not itself a break (C4C's own modeling) — Alt. is filled in unless the user already set it. */
    onBreakToggled: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("vm");
      var vm = this._vm();
      var row = ctx.getObject();
      if (oEvent.getParameter("selected") && !(row.alternativeToLine || "").trim()) {
        var idx = Number(ctx.getPath().split("/").pop());
        var items = vm.getProperty("/items");
        for (var i = idx - 1; i >= 0; i--) {
          if (!items[i].priceBreak && !items[i].parentItemNo && items[i].itemNo) {
            vm.setProperty(ctx.getPath() + "/alternativeToLine", String(items[i].itemNo));
            vm.setProperty(ctx.getPath() + "/altInvalid", false);
            break;
          }
        }
      }
      this.onRowEdited(oEvent);
    },

    /** Product typed into a line: must exist in C4C's product master. An unknown one is marked red on the line, said in a message, and
     *  left out of Calculate and Write Back until it is corrected (never silently priced). C4C not reachable = not marked. */
    onProductEdited: function (oEvent) {
      var that = this;
      var ctx = oEvent.getSource().getBindingContext("vm");
      var vm = this._vm();
      var row = ctx.getObject();
      var part = (row.partNumber || "").trim();
      vm.setProperty(ctx.getPath() + "/partInvalid", false);
      this.onRowEdited(oEvent);
      var marker = (vm.getProperty("/customProductId") || "CUSTOM_PROD").toUpperCase();
      if (!part || part.toUpperCase() === marker) { return; }
      this._verifyParts([part]).then(function (check) {
        if ((row.partNumber || "").trim() !== part) { return; } // edited again while C4C answered
        if (check.unknown.indexOf(part) >= 0) {
          vm.setProperty(ctx.getPath() + "/partInvalid", true);
          var bundle = that.getView().getModel("i18n").getResourceBundle();
          that._message(bundle.getText("productNotInSystemTyped", [part]), "Error");
          that._updateWritable();
        }
        that._refreshProblems();
      }).catch(function () { /* the check is best effort: not reaching C4C never marks a product */ });
    },

    onRowEdited: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("vm");
      if (!ctx) { return; }
      var row = ctx.getObject();
      if (row.line && !row.stale) { this._vm().setProperty(ctx.getPath() + "/stale", true); }
      if (row.itemType === "ZKIT") { this._staleKitComponents(row); }
      this._refreshCustomIdColumn();
      this._updateWritable();
      // CUSTOM_PROD typed by hand: the origin and warehouse of the quoting region are filled in (blank cells only), once per line.
      if (this._isCustomRow(row) && (!(row.ood || "").trim() || !(row.warehouse || "").trim()) && !row.customDefaulted) {
        row.customDefaulted = true;
        this._enrichFromProductMaster();
      }
    },

    /** A line for the CUSTOM_PROD placeholder article (loaded from C4C with a TSS Custom Item ID, or typed by hand). */
    _isCustomRow: function (r) {
      var marker = (this._vm().getProperty("/customProductId") || "CUSTOM_PROD").toUpperCase();
      return !!r.c4cProduct || (r.partNumber || "").trim().toUpperCase() === marker;
    },

    /** Show the TSS Custom Item ID column again after a product was typed (e.g. CUSTOM_PROD) or changed. */
    _refreshCustomIdColumn: function () {
      var marker = (this._vm().getProperty("/customProductId") || "CUSTOM_PROD").toUpperCase();
      this._vm().setProperty("/showCustomId", this._vm().getProperty("/items").some(function (r) { return !!r.c4cProduct || (r.partNumber || "").trim().toUpperCase() === marker; }));
    },

    _staleKitComponents: function (header) {
      var vm = this._vm();
      var items = vm.getProperty("/items");
      items.forEach(function (r, i) { if (r.parentItemNo && r.parentItemNo === header.itemNo && r.line) { vm.setProperty("/items/" + i + "/stale", true); } });
    },

    /** Quantity edited: on a kit header the components follow (component quantity = kit quantity x quantity per kit, as SAP's BOM explosion does). */
    onQtyChange: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("vm");
      var row = ctx.getObject();
      row.qtyNote = ""; // a typed quantity is the user's own again
      this._refreshSpu(row);
      ctx.getModel().setProperty(ctx.getPath() + "/spuWarn", row.spuWarn);
      if (row.itemType === "ZKIT") { this._syncKitQuantities(row); }
      this.onRowEdited(oEvent);
    },

    _syncKitQuantities: function (header) {
      var vm = this._vm();
      var items = vm.getProperty("/items");
      var headerQty = Number(header.quantity);
      items.forEach(function (r, i) {
        if (r.parentItemNo && r.parentItemNo === header.itemNo) {
          var total = Number(r.perKitQty) * headerQty;
          vm.setProperty("/items/" + i + "/quantity", Number.isFinite(total) && total > 0 ? String(parseFloat(total.toPrecision(12))) : r.quantity);
        }
      });
    },

    /** Kit headers and components are not written back yet: how C4C stores a priced kit (ZKIT + ZCOM items) is not mapped. */
    _isKitRow: function (row) { return row.itemType === "ZKIT" || !!row.parentItemNo; },

    /** A line carries calculated values (cost, price, margin, texts) only while it is priced and still matches its inputs. */
    _isPricedCurrent: function (row) { return !!(row.line && row.line.status === "PRICED" && !row.stale); },

    /** Lines that can be written back: every line with a product that is not part of a kit — calculated or not. A line without a
     *  (current) calculation is written as an item only (product, quantity, …); calculated lines also carry cost, price and margin. */
    _writableRows: function (only) {
      var that = this;
      return (only || this._vm().getProperty("/items")).filter(function (row) {
        return (row.partNumber || "").trim() && !row.partInvalid && !that._isKitRow(row);
      });
    },
    _updateWritable: function () {
      var vm = this._vm();
      var selected = this._selectedRows();
      vm.setProperty("/writableCount", this._writableRows().length);
      this._refreshProblems();
      // With lines ticked, Write Back (and Calculate) act on those lines only
      vm.setProperty("/selectedWritableCount", selected.length ? this._writableRows(selected).length : 0);
    },

    /** Item type changed. Choosing ZKIT (a kit header) fetches its components from the ERP behind the
     *  line's Origin of Data and lists them under it, numbered 11, 12, 13 …; choosing anything else
     *  removes components a header no longer owns. */
    onItemTypeChange: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("vm");
      var row = ctx.getObject();
      if (row.itemType === "ZKIT") {
        if ((row.partNumber || "").trim()) { this._explodeKit(row); }
      } else {
        var items = this._vm().getProperty("/items");
        var kept = items.filter(function (r) { return !(r.parentItemNo && r.parentItemNo === row.itemNo); });
        if (kept.length !== items.length) { this._vm().setProperty("/items", this._renumber(kept)); }
      }
      this.onRowEdited(oEvent);
    },

    /** Toolbar "Get Kit": fetch the components of the ticked kit headers (or of every kit header when none is ticked),
     *  one after the other — each fetch renumbers the lines. */
    onGetKits: function () {
      var that = this;
      var all = this._vm().getProperty("/items").filter(function (r) { return r.itemType === "ZKIT" && (r.partNumber || "").trim(); });
      var table = this.byId("itemTable");
      var ticked = ((table && table.getSelectedIndices()) || []).map(function (i) {
        var ctx = table.getContextByIndex(i); var row = ctx && ctx.getObject();
        return row && row.parentItemNo ? all.find(function (h) { return h.itemNo === row.parentItemNo; }) : row;
      }).filter(function (r) { return r && r.itemType === "ZKIT"; });
      var kits = ticked.length ? ticked : all;
      if (!kits.length) { this._message(this.getView().getModel("i18n").getResourceBundle().getText("getKitNone"), "Warning"); return; }
      kits.reduce(function (p, k) { return p.then(function () { return that._explodeKit(k); }); }, Promise.resolve());
    },

    onRefetchKit: function (oEvent) {
      this._explodeKit(oEvent.getSource().getBindingContext("vm").getObject());
    },

    /** Fetch one kit header's components (OOD-routed endpoint, srv) and list them under it. Typed outcomes
     *  are shown as they are — a kit with no endpoint answer is never given invented components. */
    _explodeKit: function (header) {
      var that = this;
      var vm = this._vm();
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var part = (header.partNumber || "").trim();
      if (!part) { return Promise.resolve(); }
      // Numbers used by every OTHER line (the header's current components are about to be replaced, so they do not count).
      var used = vm.getProperty("/items")
        .filter(function (r) { return !(r.parentItemNo && r.parentItemNo === header.itemNo); })
        .map(function (r) { return r.itemNo; });
      vm.busyStart();
      return this.callRest("/rest/pricing/fetchKitComponents", {
        body: { payload: { region: this.getSession().getProperty("/region"), usedItemNos: used,
          kits: [{ partNumber: part, ood: (header.ood || "").trim() || undefined, itemNo: header.itemNo }] } }
      })
        .then(function (res) {
          var kit = (res.kits || [])[0] || {};
          if (kit.status !== "OK") {
            that._message(bundle.getText("kitExplodeFailed", [part, kit.message || kit.status || "?"]), "Warning");
            return;
          }
          var items = vm.getProperty("/items").filter(function (r) { return !(r.parentItemNo && r.parentItemNo === header.itemNo); });
          var at = items.indexOf(header);
          if (at < 0) { return; }
          var headerQty = Number(header.quantity) || 1;
          if (!(header.ood || "").trim() && kit.ood) { header.ood = kit.ood; }
          var parts = kit.components.map(function (c) {
            var row = that._newRow();
            row.itemType = "ZCOM";
            row.parentItemNo = header.itemNo;
            row.itemNo = c.itemNo === null || c.itemNo === undefined ? "" : String(c.itemNo);
            row.partNumber = c.partNumber;
            row.description = c.description || "";
            row.uom = c.uom || "";
            row.perKitQty = String(c.quantity);
            row.quantity = String(parseFloat((Number(c.quantity) * headerQty).toPrecision(12)));
            row.priceUnit = header.priceUnit;
            row.ood = (header.ood || "").trim();
            return row;
          });
          items.splice.apply(items, [at + 1, 0].concat(parts));
          vm.setProperty("/items", that._renumber(items));
          vm.setProperty("/orderTotal", "");
          that._message(bundle.getText("kitExploded", [part, parts.length, kit.ood]), "Success");
          return that._enrichFromProductMaster(); // description, supplier, stock type, warehouse for the components
        })
        .catch(function (err) { that._message(String(err.message || err), "Error"); })
        .finally(function () { vm.busyEnd(); });
    },

    /** The user picks the stock class by hand — it always wins over any automatic value. */
    onStockClassChange: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("vm");
      var row = this._vm().getProperty(ctx.getPath());
      this._vm().setProperty(ctx.getPath() + "/stockClassHow", row.stockClassSel ? "Chosen by you" : "");
      this.onRowEdited(oEvent);
    },

    onRemoveRow: function (oEvent) {
      this._removeRowAt(oEvent.getSource().getBindingContext("vm").getPath());
    },

    _removeRowAt: function (path) {
      var index = Number(path.split("/").pop());
      var items = this._vm().getProperty("/items");
      var gone = items[index];
      if (!gone) { return; }
      if (gone.parentItemNo) { return; } // a component belongs to its kit — remove the kit instead
      var doomed = [gone];
      if (gone.itemType === "ZKIT") { doomed = doomed.concat(items.filter(function (r) { return r.parentItemNo === gone.itemNo; })); }
      this._removeWithC4c(doomed);
    },

    /** Remove every selected line at once — the table's row selectors (and the select-all
     *  checkbox in its header) feed this, so "select all + Remove selected" clears the grid. */
    onRemoveSelected: function () {
      var table = this.byId("itemTable");
      var selected = table.getSelectedIndices();
      if (selected.length === 0) { return; }
      var items = this._vm().getProperty("/items");
      // Selected indices are positions in the (possibly search-FILTERED) table, not in the array:
      // resolve each to the row it shows and remove that row by identity.
      var doomed = selected.map(function (i) { var c = table.getContextByIndex(i); return c ? c.getObject() : null; }).filter(Boolean);
      // A kit header takes its components with it; a component selected without its header stays (it belongs to its kit).
      var headerNos = doomed.filter(function (r) { return r.itemType === "ZKIT"; }).map(function (r) { return r.itemNo; });
      doomed = doomed.filter(function (r) { return !r.parentItemNo || headerNos.indexOf(r.parentItemNo) >= 0; });
      items.forEach(function (row) { if (row.parentItemNo && headerNos.indexOf(row.parentItemNo) >= 0 && doomed.indexOf(row) === -1) { doomed.push(row); } });
      this._removeWithC4c(doomed);
    },

    /** Lines that already exist in C4C are also deleted THERE (the Products tab and this screen must show the same items) — but
     *  only after the user has been told so and confirmed; lines that exist only in the app just go. */
    _removeWithC4c: function (doomed) {
      var that = this;
      var session = this.getSession();
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var objectId = session.getProperty("/objectId");
      var inC4c = objectId ? doomed.filter(function (r) { return r.fromC4c && String(r.itemNo || "").trim() !== "" && !r.parentItemNo; }) : [];
      if (inC4c.length === 0) { this._removeLocally(doomed); return; }
      var list = inC4c.slice(0, 8).map(function (r) { return r.itemNo + " " + (r.partNumber || ""); }).join(", ") + (inC4c.length > 8 ? ", …" : "");
      MessageBox.warning(bundle.getText("deleteInC4cConfirm", [inC4c.length, objectId, list]), {
        title: bundle.getText("deleteInC4cTitle"),
        actions: [bundle.getText("deleteInC4cAction"), MessageBox.Action.CANCEL],
        emphasizedAction: MessageBox.Action.CANCEL,
        onClose: function (action) {
          if (action === MessageBox.Action.CANCEL || action === null) { return; }
          var vm = that._vm();
          vm.busyStart();
          that.callRest("/rest/pricing/deleteC4cItems", { body: { payload: { objectType: session.getProperty("/objectType"), objectId: objectId, itemIds: inC4c.map(function (r) { return String(r.itemNo); }) } } })
            .then(function (res) {
              if (res && res.status === "OK") {
                that._removeLocally(doomed);
                that._message(bundle.getText("deletedInC4c", [res.deleted || 0]) + (res.alreadyGone && res.alreadyGone.length ? " " + bundle.getText("deletedAlreadyGone", [res.alreadyGone.length]) : ""), "Success");
              } else {
                that._message((res && (res.message || res.status)) || "C4C did not delete the items.", res && (res.status === "C4C_CONFLICT" || res.status === "C4C_LOCKED") ? "Warning" : "Error");
              }
            })
            .catch(function (err) { that._message(String(err.message || err), "Error"); })
            .finally(function () { vm.busyEnd(); });
        }
      });
    },

    _removeLocally: function (doomed) {
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var items = this._vm().getProperty("/items");
      var before = items.length;
      items = items.filter(function (row) { return doomed.indexOf(row) === -1; });
      var removed = before - items.length;
      if (items.length === 0) { items.push(this._newRow()); }
      this.byId("itemTable").clearSelection();
      this._vm().setProperty("/items", this._renumber(items));
      this._vm().setProperty("/hasResults", false);
      this._vm().setProperty("/orderTotal", "");
      this._updateWritable();
      if (removed > 0 && !(this._vm().getProperty("/message") && /C4C/.test(this._vm().getProperty("/message")))) { this._message(bundle.getText("removedLines", [removed]), "Success"); }
    },

    /** Fill blank Description / UoM / Stock class from the C4C product master — a convenience
     *  pass after a quote load or an import. Only ever fills blanks (never overwrites a value
     *  already there). Stock class arrives as a raw ERP code resolved by srv through the
     *  region's own stock-class map; anything unresolved is reported, never guessed. A typed
     *  non-OK outcome (C4C not connected, lookup error) just skips it. Returns a promise so a
     *  caller keeps the grid busy until it's done. */
    _enrichFromProductMaster: function (force) {
      // The two lookups do not depend on each other (supplier / stock type / warehouse vs description / UoM / category), so
      // they run side by side: one round trip of waiting instead of two. Runs in the background (see enrichStart).
      var vm = this._vm();
      var fresh = !!this._freshLookups; // "Reload from C4C" asks C4C again instead of using the server's few-minute cache
      this._freshLookups = false;
      var t0 = Date.now();
      var lineCount = vm.getProperty("/items").filter(function (r) { return (r.partNumber || "").trim(); }).length;
      var that = this;
      vm.enrichStart();
      return Promise.all([this._enrichFromOriginOfData(fresh, force), this._enrichFromProductDetails(fresh)])
        .finally(function () {
          vm.enrichEnd();
          that._lookupsDone = true; // from now on a line still without supplier / stock type / warehouse really has none
          that._refreshProblems();
          if (lineCount > 0) { that._recordStep("Lines ready — supplier / stock type / warehouse / description lookups (" + lineCount + " line" + (lineCount === 1 ? "" : "s") + (fresh ? ", fresh" : "") + ")", t0); }
        });
    },

    /** Supplier ID / external ID / name and the warehouse's stock class from C4C's custom
     *  Origin of Data object (the same lookup C4C's own Supplier Information does), per line:
     *  needs the line's Origin of Data. Fills only BLANK cells — a user's entry always wins.
     *  Ambiguous suppliers / unmapped stock classes are reported, never guessed. */
    _enrichFromOriginOfData: function (fresh, force) {
      var that = this;
      var vm = this._vm();
      var rows = vm.getProperty("/items");
      var lines = [];
      var targets = []; // the row OBJECTS asked about: lines may be removed or reordered while C4C answers, an index would then fill the wrong line
      var cacheKeys = [];
      var notes = {};
      var session = this.getSession();
      var region = session.getProperty("/region");
      rows.forEach(function (r) {
        if (!(r.partNumber || "").trim()) { return; }
        if (!force && (r.supplier || "").trim() && (r.supplierExternalId || "").trim() && r.stockClassSel && (r.warehouse || "").trim()) { return; }
        var line = { partNumber: r.partNumber.trim(), ood: (r.ood || "").trim(), warehouse: (r.warehouse || "").trim() };
        // A custom-product line (the CUSTOM_PROD placeholder) has no record in C4C: it gets the quoting region's own origin and
        // custom-product warehouse (Americas SMA / LG01, Europe SAP / 1020, China CN / CNSHF1, India IN / LCI - config), blank cells only.
        if (that._isCustomRow(r)) { line.custom = true; }
        var key = ["O", region, line.partNumber, line.ood, line.warehouse, line.custom ? "custom" : ""].join("|");
        // Looked up in the last minutes on this computer: the answer is reused at once instead of asking C4C again every time the
        // quote is opened ("Reload from C4C" always asks again).
        var hit = fresh ? null : that._lookupCacheGet(key);
        if (hit) { that._fillFromOrigin(r, hit, notes); return; }
        lines.push(line);
        targets.push(r);
        cacheKeys.push(key);
      });
      var finish = function () {
        vm.setProperty("/items", vm.getProperty("/items"));
        that._reportOriginNotes(notes);
      };
      if (lines.length === 0) { finish(); return Promise.resolve(); }
      return this.callRest("/rest/pricing/fetchC4cOriginOfData", {
        body: { payload: { items: lines, region: region, salesOrg: session.getProperty("/salesOrg"), fresh: !!fresh } }
      })
        .then(function (res) {
          if (res.status !== "OK") {
            // Say why nothing was filled in, instead of leaving empty cells unexplained.
            that._message((res.message || res.status) + " — supplier, stock type and origin could not be looked up.", "Warning");
            finish();
            return;
          }
          res.results.forEach(function (o, k) {
            var r = targets[k];
            if (!r) { return; }
            that._fillFromOrigin(r, o, notes);
            that._lookupCachePut(cacheKeys[k], o);
          });
          finish();
        })
        .catch(function (err) { that._enrichmentFailed(err); });
    },

    /** SPU (ship pack unit) check, owner 2026-12-02: when the part has an SPU and the quantity is below it, the user sees a warning —
     *  the price is not touched. The small SPU is the pack the quantity is compared with (the large one only when there is no small). */
    _refreshSpu: function (row) {
      var spu = Number(row.spu) > 0 ? Number(row.spu) : (Number(row.spuLarge) > 0 ? Number(row.spuLarge) : 0);
      var qty = Number(row.quantity);
      var below = spu > 0 && Number.isFinite(qty) && qty > 0 && qty < spu && !row.parentItemNo;
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      row.spuWarn = below ? bundle.getText("spuWarn", [qty, spu, row.spuUom || ""]) : "";
    },
    /** One line's answer from the Origin-of-Data lookup into its BLANK cells (a user's entry always wins). */
    _fillFromOrigin: function (r, o, notes) {
      // The part has no supplier / warehouse record at this line's origin nor at any fallback origin: the line cannot be completed or priced.
      // Remembered on the line (valid while its product and origin stay as they are) and reported in ONE message with a one-click remove.
      var bundleNR = this.getView().getModel("i18n").getResourceBundle();
      if (o.noRecord) {
        var tried = (o.triedOods && o.triedOods.length ? o.triedOods : [o.ood || r.ood || "—"]).join(", ");
        var other = (o.otherOods || []).join(", ");
        r.noRecord = true;
        r.noRecordFor = (r.partNumber || "").trim() + "|" + ((r.ood || o.ood || "").trim());
        r.otherOods = other;
        r.noRecordText = other ? bundleNR.getText("problemNoRecord", [tried, other]) : bundleNR.getText("problemNoRecordNowhere", [tried]);
        (notes.__norecord = notes.__norecord || []).push(r.partNumber);
      } else { r.noRecord = false; r.noRecordFor = ""; r.noRecordText = ""; }
      // A line that had no Origin of Data gets its region's own (shown in the column).
      if (o.ood && !(r.ood || "").trim()) { r.ood = o.ood; }
      if (r.noRecord) { r.noRecordFor = (r.partNumber || "").trim() + "|" + (r.ood || "").trim(); }
      if (o.oodFallback) {
        // The part has no record at the origin the quote's region uses (e.g. SMA): the line moves to the fallback origin (SAP) and takes
        // ITS warehouse too (the old warehouse code means nothing there). Said on screen, never silent.
        r.warehouse = o.warehouse || "";
        r.oodNote = o.oodFallback.from + " → " + o.oodFallback.to;
        (notes.__moved = notes.__moved || []).push(r.partNumber + " (" + o.oodFallback.from + " → " + o.oodFallback.to + ")");
        if (!r.stockClassSel || !/^(Chosen by you|Imported)/.test(r.stockClassHow || "")) { r.stockClassSel = ""; r.stockClassHow = ""; }
      }
      if (o.warehouse && !(r.warehouse || "").trim()) { r.warehouse = o.warehouse; }
      // Ship pack unit of the part at this Origin of Data: only a WARNING when the quantity is below it (no price effect).
      if (o.spu) { r.spu = o.spu.qty ? String(o.spu.qty) : ""; r.spuLarge = o.spu.large ? String(o.spu.large) : ""; r.spuUom = o.spu.uom || ""; }
      this._refreshSpu(r);
      if (o.supplier) {
        if (!(r.supplier || "").trim()) { r.supplier = o.supplier.id || ""; }
        if (!(r.supplierExternalId || "").trim()) { r.supplierExternalId = o.supplier.externalId || ""; }
        if (!(r.supplierName || "").trim()) { r.supplierName = o.supplier.name || ""; }
      } else if (o.noRecord) {
        // said once, together, by the no-record message
      } else if (o.supplierNote === "NO_SUPPLIER_IN_C4C") {
        notes[r.partNumber + ": no supplier record in C4C for origin " + (o.ood || "—") + " (right region / Origin of data?)"] = true;
      } else if (o.supplierNote) {
        notes[r.partNumber + ": " + o.supplierNote] = true;
      }
      if (!r.stockClassSel) {
        if (o.stockClass) {
          r.stockClassSel = o.stockClass;
          r.stockClassHow = o.stockClassBy === "RULE:DEFAULT" ? "Set by the stock-class rule (no special strategy group)"
            : (o.stockClassBy ? "Set by the stock-class rule " + o.stockClassBy.replace("RULE:", "") : "Read from C4C");
        } else if (o.stockClassNote) {
          notes[r.partNumber + ": stock class " + o.stockClassNote] = true;
          // A strategy group overrides the plain stock class: hold the line back so a fallback cannot fill in a stock class C4C would not use.
          if (/^STRATEGY_GROUP_RULE_PENDING/.test(o.stockClassNote)) { r.stockClassHold = true; }
        }
      }
    },

    _reportOriginNotes: function (notes) {
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var moved = notes.__moved || [];
      var keys = Object.keys(notes).filter(function (k) { return k !== "__moved" && k !== "__norecord"; });
      // One message: a line moved to another origin is said together with the warnings (the message strip holds one text, a later
      // warning used to replace the "moved" information so the user never saw that the origin had been changed).
      var movedText = "";
      if (moved.length > 0) {
        var shownMoved = moved.slice(0, 4).join(", ") + (moved.length > 4 ? " … +" + (moved.length - 4) + " more" : "");
        movedText = bundle.getText("originMoved", [moved.length, shownMoved]);
      }
      // Parts that exist at no origin this quote can use (e.g. only at SMA on a China quote): one clear sentence + a one-click remove.
      var noRec = notes.__norecord || [];
      var noRecText = "";
      if (noRec.length > 0) {
        var shownNR = noRec.slice(0, 4).join(", ") + (noRec.length > 4 ? " … +" + (noRec.length - 4) : "");
        noRecText = bundle.getText("originNoRecord", [noRec.length, shownNR]);
        this._probModel().setProperty("/open", true); // the panel below holds the same lines with their Remove button
      }
      if (keys.length === 0) {
        if (movedText || noRecText) { this._message([movedText, noRecText].filter(Boolean).join(" "), noRecText ? "Warning" : "Information"); this._vm().setProperty("/messageRemove", noRec.length > 0); }
        return;
      }
      // Group by reason so a 27-line quote reads as 2-3 short sentences, not one wall of text.
      var byReason = {};
      keys.forEach(function (k) {
        var i = k.indexOf(": ");
        var part = i < 0 ? k : k.slice(0, i);
        var reason = i < 0 ? "" : k.slice(i + 2);
        (byReason[reason] = byReason[reason] || []).push(part);
      });
      var text = Object.keys(byReason).map(function (reason) {
        var parts = byReason[reason];
        var shown = parts.slice(0, 4).join(", ") + (parts.length > 4 ? " … +" + (parts.length - 4) + " more" : "");
        return (reason || "see lines") + " — " + parts.length + " line" + (parts.length === 1 ? "" : "s") + " (" + shown + ")";
      }).join("; ");
      this._message((movedText ? movedText + " " : "") + (noRecText ? noRecText + " " : "") + bundle.getText("originOfDataNotes", [text]), "Warning");
      this._vm().setProperty("/messageRemove", noRec.length > 0);
    },

    // Master data (supplier / stock class / warehouse / product text) changes rarely, and a quote is opened many times: the answers
    // are kept in this browser for 20 minutes. Best effort only — storage can be blocked (then every opening asks C4C, as before).
    LOOKUP_TTL_MS: 20 * 60 * 1000,
    _lookupCacheGet: function (key) {
      try {
        var all = JSON.parse(window.localStorage.getItem("tssLookups") || "{}");
        var e = all[key];
        return e && Date.now() - e.t < this.LOOKUP_TTL_MS ? e.v : null;
      } catch (e) { return null; }
    },
    _lookupCachePut: function (key, value) {
      try {
        var all = JSON.parse(window.localStorage.getItem("tssLookups") || "{}");
        var now = Date.now();
        Object.keys(all).forEach(function (k) { if (now - all[k].t >= 20 * 60 * 1000) { delete all[k]; } });
        var keys = Object.keys(all);
        if (keys.length > 800) { keys.sort(function (a, b) { return all[a].t - all[b].t; }).slice(0, keys.length - 800).forEach(function (k) { delete all[k]; }); }
        all[key] = { t: now, v: value };
        window.localStorage.setItem("tssLookups", JSON.stringify(all));
      } catch (e) { /* storage blocked or full: nothing is lost, just not remembered */ }
    },

    /** Enrichment is a convenience — the grid stays usable — but a failure is SAID, never an empty cell with no reason. */
    _enrichmentFailed: function (err) {
      if (err && err.status === 401) { return; } // not signed in: the sign-in prompt covers it
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      this._message(bundle.getText("enrichFailed", [String((err && err.message) || err)]), "Warning");
    },

    _enrichFromProductDetails: function (fresh) {
      var that = this;
      var vm = this._vm();
      var session = this.getSession();
      var region = session.getProperty("/region");
      var fill = function (r, p) {
        if (!p) { return; }
        if (that._noRealDescription(r) && p.description) { r.description = p.description; }
        if (!(r.uom || "").trim() && p.uom) { r.uom = p.uom; }
        if (!(r.productCategory || "").trim() && p.productCategory) { r.productCategory = p.productCategory; }
      };
      var needy = vm.getProperty("/items").filter(function (r) {
        return (r.partNumber || "").trim() && (that._noRealDescription(r) || !(r.uom || "").trim() || !(r.productCategory || "").trim());
      });
      var parts = [];
      needy.forEach(function (r) {
        var part = r.partNumber.trim();
        var hit = fresh ? null : that._lookupCacheGet("P|" + region + "|" + part);
        if (hit) { fill(r, hit); } else if (parts.indexOf(part) < 0) { parts.push(part); }
      });
      vm.setProperty("/items", vm.getProperty("/items"));
      if (parts.length === 0) { return Promise.resolve(); }
      return this.callRest("/rest/pricing/fetchC4cProductDetails", {
        body: { payload: { partNumbers: parts, region: region, salesOrg: session.getProperty("/salesOrg"), fresh: !!fresh } }
      })
        .then(function (res) {
          if (res.status !== "OK") { return; }
          var items = vm.getProperty("/items");
          items.forEach(function (r) { fill(r, res.products[(r.partNumber || "").trim()]); });
          parts.forEach(function (part) { if (res.products[part]) { that._lookupCachePut("P|" + region + "|" + part, res.products[part]); } });
          vm.setProperty("/items", items);
        })
        .catch(function (err) { that._enrichmentFailed(err); });
    },

    /** C4C quote items carry the product id in their description when nobody typed a text: that counts as "no description". */
    _noRealDescription: function (r) {
      var d = (r.description || "").trim();
      return d === "" || d === (r.partNumber || "").trim();
    },

    _message: function (text, type) {
      if (text === this.SESSION_ENDED) { return; } // a 401: the sign-in prompt already says it
      this._vm().setProperty("/message", text);
      this._vm().setProperty("/messageRemove", false); // only the no-record message offers the remove action (set right after by its reporter)
      this._vm().setProperty("/messageType", type || "Information");
      this._fitRowsSoon();
    },

    onCloseMessage: function () { this._message(""); },

    /** One click: remove every line the part of which has no record at the origins tried (the group the panel shows, same action). */
    onRemoveNoRecord: function () {
      var rows = (this._vm().getProperty("/items") || []).filter(function (r) { return (r.problemKey || "").indexOf("norecord:") === 0 && (r.partNumber || "").trim(); });
      if (rows.length === 0) { return; }
      this._removeWithC4c(rows);
    },

    /** "Timings": what each call took, as the browser saw it (whole round trip) and as the server measured it (and which
     *  C4C / API6 calls inside it). Newest first. Meant for finding where the seconds go — nothing here is stored. */
    onShowTimings: function () {
      var list = this.getSession().getProperty("/timings") || [];
      var build = "App build: " + BUILD + " (chunked write with progress; import: all upload-template columns)\n\n";
      var text = build + (list.length === 0 ? "Nothing measured yet — load a quote, calculate or write back first." : list.map(function (t) {
        var head = t.when + "  " + t.op + "  —  " + (t.ms / 1000).toFixed(1) + " s" + (t.phases ? "" : " in the browser");
        if (t.server) {
          head += ", " + (t.server.ms / 1000).toFixed(1) + " s on the server (the rest is network / sign-in gateway: " + Math.max(0, t.ms - t.server.ms) + " ms)";
        }
        var calls = ((t.server && t.server.calls) || t.phases || []).map(function (c) {
          return "      " + c.label + "  " + c.calls + "x  " + c.ms + " ms" + (c.calls > 1 ? " (slowest " + c.maxMs + ")" : "") + (c.failed ? "  FAILED " + c.failed : "");
        });
        return [head].concat(calls).join("\n");
      }).join("\n\n"));
      var area = new TextArea({ value: text, editable: false, rows: 18, width: "100%", growing: false });
      area.addStyleClass("timingsText");
      var dialog = new Dialog({
        title: "Timings — where the time goes (newest first)",
        contentWidth: "44rem",
        stretchOnPhone: true,
        resizable: true,
        draggable: true,
        content: [area],
        buttons: [
          new Button({ text: "Copy", icon: "sap-icon://copy", type: "Emphasized", press: function () {
            var done = function (ok) { MessageToast.show(ok ? "Timings copied" : "Could not copy — select the text and press Ctrl+C"); };
            if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).then(function () { done(true); }, function () { done(false); }); }
            else { area.selectText(0, text.length); done(false); }
          } }),
          new Button({ text: "Close", press: function () { dialog.close(); } })
        ],
        afterClose: function () { dialog.destroy(); }
      });
      this.getView().addDependent(dialog);
      dialog.open();
    },

    /** C4C's own rule (retrivePriceBI, 2026-12): the Additional Cost option is added only when the line is NEW, the option was CHANGED
     *  (flag A / 5, or changed here), or the cost is empty (a quantity change clears it). Otherwise the stored or typed cost is handed
     *  back 1:1 — the flag still shows what was chosen, it is a record, not an instruction. A cost typed TOGETHER with an option
     *  change is the base cost and the option goes on top of it.
     *  handBack = the cost is final (nothing added again); dropStored = the stored cost is stale and a fresh one is fetched. */
    _storedDecision: function (row) {
      var st = row.stored;
      var flagNow = String(row.additionalCost || "").trim();
      if (!st) { return { handBack: false, dropStored: false }; }
      var letters = st.flags || "";
      var optionChanged = /[AR]/.test(letters) || flagNow !== st.flag;
      var qtyChanged = /Q/.test(letters) || Number(row.quantity) !== st.qty;
      var isNew = /N/.test(letters);
      if (row.costManual) {
        // typed cost: alone = handed back 1:1; together with a changed option = base cost + option on top
        return { handBack: !(optionChanged || isNew), dropStored: false };
      }
      if (qtyChanged || optionChanged || isNew) { return { handBack: false, dropStored: true }; }
      return { handBack: true, dropStored: false };
    },

    /** One grid row as a pricing item (what the engine receives for an ordinary line). */
    _rowToItem: function (row) {
      var item = { partNumber: (row.partNumber || "").trim(), quantity: Number(row.quantity) || 1, pricingType: row.pricingType || "COST_PLUS" };
      // A line typed by hand with the CUSTOM_PROD placeholder is priced under its TSS Custom Item ID (quote loads already do this on
      // the server); without an id it stays the placeholder and answers "no cost" — never a made-up article.
      var marker = (this._vm().getProperty("/customProductId") || "CUSTOM_PROD").toUpperCase();
      if (item.partNumber.toUpperCase() === marker && (row.customItemId || "").trim()) { item.partNumber = row.customItemId.trim(); }
      if (item.partNumber.toUpperCase() === marker) { item.unresolvedCustom = true; } // placeholder article: no cost service knows it, its cost is typed
      if (String(row.priceUnit || "").trim() !== "") { item.priceUnit = Number(row.priceUnit); }
      // Step 2 of the flow (after Fetch Costs): what the user typed decides the selling price.
      //   typed Price  -> manualPrice (margin is then derived)   typed Margin % -> margin on the landed cost
      //   typed Cost   -> replaces the fetched cost (explicit manual cost; the build-up still applies per Additional Cost)
      if (row.priceBy === "PRICE" && String(row.price || "").trim() !== "") { item.manualPrice = Number(row.price); }
      else if (row.priceBy === "MARGIN" && String(row.marginPct || "").trim() !== "") { item.margin = { marginPct: Number(row.marginPct) }; }
      var decision = this._storedDecision(row);
      // A cost typed by the user (e.g. on a CUSTOM_PROD line, where there is nothing to fetch) has no currency yet: it is taken to be in
      // the line's price currency, else the quote's currency, until a calculation reports the real one.
      var typedCurrency = (row.currency || row.priceCurrency || this._vm().getProperty("/header/currency") || "").trim();
      var costOf = function (value) { return { value: String(parseFloat((Number(value) / (Number(row.priceUnit) || 1)).toPrecision(12))), currency: row.currency || typedCurrency }; };
      if (row.costManual && String(row.cost || "").trim() !== "" && typedCurrency) {
        item.hostCost = costOf(row.cost); // a typed cost
      } else if (decision.handBack && row.stored && row.currency) {
        item.hostCost = costOf(row.stored.landed); // the stored cost already contains the add-ons of the flag: handed back as it is
      }
      if ((row.itemType || "").trim()) { item.itemType = row.itemType.trim(); }
      // The pick charge is per pick: a blank field is 0 picks (C4C's own rule), never a silent 1.
      // The currency the line is priced in (a starting value from the quote's currency, editable per line): the engine converts the
      // COST currency to it before calculating — the document currency itself plays no other part.
      var priceCur = String(row.priceCurrency || "").trim() || String(this._vm().getProperty("/header/currency") || "").trim();
      if (priceCur) { item.priceCurrency = priceCur.toUpperCase(); }
      var picksTyped = String(row.picks === undefined || row.picks === null ? "" : row.picks).trim();
      item.picks = picksTyped === "" ? 0 : Number(picksTyped);
      if (row.stockClassSel) { item.stockClass = row.stockClassSel; }
      if ((row.incoterm || "").trim()) { item.incoterm = row.incoterm.trim().toUpperCase(); } // shipping terms: read only by a region whose carriage depends on it
      if ((row.leadTime || "").trim()) { item.leadTimeWeeks = row.leadTime.trim(); } // the supplier lead time (weeks): used only by a region that declares a lead-time calculation
      if ((row.supplier || "").trim()) { item.supplier = row.supplier.trim(); }
      if ((row.supplierExternalId || "").trim()) { item.supplierExternalId = row.supplierExternalId.trim(); }
      if ((row.productCategory || "").trim()) { item.productCategory = row.productCategory.trim(); }
      if ((row.ood || "").trim()) { item.ood = row.ood.trim(); }
      if ((row.warehouse || "").trim()) { item.warehouse = row.warehouse.trim(); }
      var spec = this._specOf(row); // dimensions and material: read by the cost services that need them (CCP)
      if (Object.keys(spec).length) { item.spec = spec; }
      if ((row.additionalCost || "").trim() !== "") { item.additionalCost = decision.handBack ? "0" : String(row.additionalCost).trim(); } // the line KEEPS its flag; "0" only goes out when nothing is to be added again
      return item;
    },

    /** Rows with a part number, in table order, plus the row indexes they came from — results zip back by
     *  position, never by guessing (blank rows are skipped, order is preserved). A kit header travels with
     *  its components inside it (quantity = quantity in ONE kit; the engine scales by the header quantity);
     *  component rows are never sent on their own, so a kit is never priced twice. */
    _payloadItems: function (fillPrices, only) {
      var that = this;
      var rows = this._vm().getProperty("/items");
      var payloadItems = [];
      var rowIndexes = [];
      var componentRowIndexes = []; // parallel to payloadItems: the component rows of each kit header
      rows.forEach(function (row, i) {
        if (!(row.partNumber || "").trim() || row.parentItemNo || row.partInvalid) { return; } // a product C4C does not know is never priced
        if (only && only.indexOf(row) < 0) { return; } // selective calculation: only the ticked lines (a kit header takes its components along)
        var item = that._rowToItem(row);
        var compIdx = [];
        if (row.itemType === "ZKIT") {
          // The header has no price of its own to type except a margin (pushed down to its components).
          delete item.manualPrice; delete item.hostCost;
          var comps = [];
          rows.forEach(function (r, k) {
            if (r.parentItemNo && r.parentItemNo === row.itemNo && (r.partNumber || "").trim()) {
              var c = that._rowToItem(r);
              delete c.manualPrice; delete c.margin; delete c.hostCost;
              c.quantity = Number(r.perKitQty) || 1;
              comps.push(c);
              compIdx.push(k);
            }
          });
          if (comps.length) { item.components = comps; }
        }
        payloadItems.push(item);
        rowIndexes.push(i);
        componentRowIndexes.push(compIdx);
      });
      return { payloadItems: payloadItems, rowIndexes: rowIndexes, componentRowIndexes: componentRowIndexes };
    },

    /** The user typed in Cost / Price / Margin %: remember WHAT they typed, it drives the next Calculate Prices. */
    onCostEdit: function (e) { e.getSource().getBindingContext("vm").getModel().setProperty(e.getSource().getBindingContext("vm").getPath() + "/costManual", true); },
    onPriceEdit: function (e) { e.getSource().getBindingContext("vm").getModel().setProperty(e.getSource().getBindingContext("vm").getPath() + "/priceBy", "PRICE"); },
    onMarginEdit: function (e) { e.getSource().getBindingContext("vm").getModel().setProperty(e.getSource().getBindingContext("vm").getPath() + "/priceBy", "MARGIN"); },

    /** ONE action for both host objects (owner 2026-11-27): an OPPORTUNITY gets its cost, a QUOTE cost AND price/margin. */
    onCalculate: function () {
      var that = this;
      var fillPrices = this.getSession().getProperty("/objectType") !== "OPPORTUNITY";
      var pressed = Date.now();
      var ticked = this._selectedRows();
      this._calculateRows(ticked.length ? ticked : undefined); // lines ticked = calculate just those (e.g. after typing a cost, price or margin on one line)
    },

    /** Calculate `only` (row objects) or, without it, every line. Waits for the background customer read when it is still running. */
    _calculateRows: function (only) {
      var that = this;
      var fillPrices = this.getSession().getProperty("/objectType") !== "OPPORTUNITY";
      var pressed = Date.now();
      if (!this._customerPending) { this._runPricing(fillPrices, pressed, only); return; }
      // The customer (country, price group, class, Origin of Data) is still being read in the background: wait for it, the pricing call needs it.
      var vm = this._vm();
      vm.busyStart();
      var go = function () { vm.busyEnd(); that._recordStep("Calculate waited for the customer read to finish", pressed); that._runPricing(fillPrices, Date.now(), only); };
      this._customerPending.then(go, go);
    },

    /** Why a line is MISSING, in plain words with what to do about it (the engine's typed reason stays in brackets at the end, for support).
     *  A line can have a cost and still be MISSING: the cost was found, a LATER step (a freight / duty rate, a rule, a stock type ...) was not. */
    _explainMissing: function (row, line) {
      var m = line.missing || {};
      var has = function (v) { return v !== undefined && v !== null && String(v).trim() !== ""; };
      var supplier = has(row.supplier) ? row.supplier : "no supplier entered";
      var where = "supplier " + supplier + ", warehouse " + (has(row.warehouse) ? row.warehouse : "none") + ", origin " + (has(row.ood) ? row.ood : "none");
      var rateName = function (from, element) { var n = String(from || element || "").replace(/^item\./, ""); return n || "rate"; };
      var text;
      switch (m.reason) {
        case "NO_CANDIDATES": text = "No cost was found from any cost source for this part. Check the origin of data / warehouse / supplier, type a cost yourself, or raise an RFQ."; break;
        case "RATE_MISSING": {
          var viaService = line.trace && line.trace.landedCostRates && line.trace.landedCostRates.source === "API6";
          text = "The cost was found, but the " + rateName(m.from, m.element) + " rate is not on file for " + where + " (step " + (m.element || "?") + "). "
            + (viaService ? "The landed-cost service returned none for it. Check supplier and warehouse." : "Enter the supplier, or add that supplier's rate for this warehouse in Administration → Freight/duty.");
          break;
        }
        case "AMOUNT_MISSING": text = "The cost was found, but step " + (m.element || "?") + " needs the value \"" + (m.from || "?") + "\" and there is none for " + where + "."; break;
        case "NO_RULE_MATCHED": text = "No rule of this region's rules table fits the line" + (m.detail ? " (" + m.detail + ")" : "") + ". Check origin, warehouse, stock type and supplier, or add a rule in Administration → Region rules."; break;
        case "STOCK_CLASS_UNRESOLVED": text = "The stock type (MTS / Non-MTS) is unknown for this part" + (m.detail ? " (" + m.detail + ")" : "") + ". Pick it in the Stock type column."; break;
        case "MULTIPLIER_MISSING": text = "The number of picks is empty and the region has no default for it. Enter the picks (0 for none)."; break;
        case "FX_RATE_MISSING": text = "No exchange rate was available" + (m.pair ? " for " + m.pair : "") + (m.detail ? " (" + m.detail + ")" : "") + ". Try again later."; break;
        case "QUANTITY_INVALID": text = "The quantity is empty or not a number above 0."; break;
        case "PRICE_UNIT_INVALID": text = "The price/cost unit is not a number above 0."; break;
        case "ADDITIONAL_COST_UNRESOLVED": text = "The Additional Cost option is not known to this region" + (m.detail ? " (" + m.detail + ")" : "") + "."; break;
        case "CONFIDENCE_BLOCKED_BY_PURPOSE": text = "The only cost found is an estimate, which a binding quote does not accept."; break;
        case "MARGIN_INVALID": case "MANUAL_PRICE_INVALID": case "MANUAL_PRICE_BELOW_CHARGES": text = (m.detail || "The typed price or margin cannot be used.") + " Correct the Price or Margin % cell."; break;
        default: text = (m.detail ? m.detail : "The line could not be priced") + (m.element ? " (step " + m.element + (m.from ? ", needs \"" + m.from + "\"" : "") + ")" : "") + ".";
      }
      return text + (m.reason ? " [" + m.reason + "]" : "");
    },

    /** Display-only order summary (sum of (price||landed cost) x rule-adjusted qty, per
     *  currency) — plain Number math, deliberately: the engine owns all real pricing math. */
    _orderTotal: function (rows) {
      var totals = {};
      rows.forEach(function (row) {
        if (!row.line || row.line.status !== "PRICED" || row.parentItemNo) { return; } // components are inside their header's value
        var perUnit = Number(row.line.result.priceUnit) || 1; // price/cost unit: the amount is per N pieces
        var unit = Number(row.price) / perUnit; // order total = selling price x qty; cost is never summed here
        var qty = Number(row.line.result.quantity);
        var currency = row.line.result.currency;
        if (!Number.isFinite(unit) || !Number.isFinite(qty) || !currency) { return; }
        totals[currency] = (totals[currency] || 0) + unit * qty;
      });
      var parts = Object.keys(totals).map(function (currency) {
        return totals[currency].toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " " + currency;
      });
      if (parts.length === 0) { return ""; }
      return this.getView().getModel("i18n").getResourceBundle().getText("orderTotal", [parts.join(" · ")]);
    },

    /** Fill one grid row from one engine line (an ordinary line, a kit header, or a kit component). Returns
     *  { priced, withMargin } so the caller can summarize. Display only — every number comes from the engine. */
    _applyLine: function (row, line) {
      var counts = { priced: 0, withMargin: 0, qtyRaised: 0, moved: 0 };
      row.line = line;
      row.status = line.status;
      row.missingReason = line.status === "PRICED" ? "" : this._explainMissing(row, line);
      row.stale = false;
      // No cost from any source: remember it so the write-back can say "check Create RFQ and raise an RFQ" (C4C's RFQ checkbox is a transient
      // field that cannot be ticked over OData — owner 2026-12-02). A cost found later clears it.
      row.rfq = line.status !== "PRICED" && !!line.missing && line.missing.reason === "NO_CANDIDATES";

      var cc = (line.trace && line.trace.costCandidate) || null;
      row.confidence = cc ? cc.confidence : "";
      row.sourceErp = cc && cc.source ? cc.source.system : "";
      var rowUnit = Number(row.priceUnit) || 1; // what was sent for this line
      // The cost candidate is per piece; show it per price unit, like the landed cost / price.
      row.cost = cc ? (rowUnit === 1 ? cc.value : String(parseFloat((Number(cc.value) * rowUnit).toPrecision(12)))) : "";
      if (line.trace && line.trace.stockClass && !row.stockClassSel) { row.stockClassSel = line.trace.stockClass; row.stockClassHow = "Resolved by the calculation"; }
      // Cost found at ANOTHER origin (a fallback such as JDE China -> SAP): the line now belongs to that origin, so the cells show it
      // (the rules, the supplier terms and the stock-type rules were applied for it). Never silent: the trace names the source.
      var moved = line.trace && line.trace.repointed;
      if (moved) {
        row.ood = moved.to.ood || row.ood;
        row.warehouse = moved.to.warehouse || row.warehouse;
        if (moved.to.stockClass) { row.stockClassSel = moved.to.stockClass; row.stockClassHow = "Cost found at " + moved.to.ood + " (" + moved.source + "): stock type decided there"; }
        counts.moved = 1;
      }
      if (line.status === "PRICED") {
        counts.priced = 1;
        var amount = line.result.landedCost !== undefined ? line.result.landedCost : line.result.unitPrice;
        row.landedCost = amount;
        row.quotedLeadTime = line.result.leadTime
          ? (line.result.leadTime.weeks !== null ? line.result.leadTime.weeks + " weeks (" + line.result.leadTime.parts.map(function (p) { return p.label + " " + p.weeks; }).join(" + ") + ")"
            : "not calculated: " + line.result.leadTime.reason)
          : "";
        row.currency = line.result.currency || row.currency;
        // Line value is ALWAYS selling price x quantity (owner rule) — never cost. No selling
        // price yet (cost only, or an opportunity) = blank. A cost-based line value exists in C4C
        // only for China / the sales-quote layout: a later item.
        var lv = line.result.sellingPrice !== undefined ? Number(line.result.sellingPrice) / rowUnit * Number(line.result.quantity) : NaN;
        row.lineValue = Number.isFinite(lv)
          ? lv.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
          : "";
        if (line.result.sellingPrice !== undefined) {
          // The engine did the margin math on the fetched cost: selling price + the margin it implies.
          // Works on the FIRST call too: a typed margin/price, or the region's predefined margin rule.
          row.price = line.result.sellingPrice;
          row.marginPct = line.result.marginPct;
          row.marginNote = line.result.priceBy === "DEFAULT_RULE" ? ("Predefined margin (region rule " + line.result.marginRule + ")") : "";
          // Charges added after the margin (a region option): say what the margin is on the FINAL price, not only the nominal one.
          if (line.result.effectiveMarginPct !== undefined) {
            row.marginNote = (row.marginNote ? row.marginNote + ". " : "") + "Margin on the final price: " + line.result.effectiveMarginPct + " % (charges added after the margin: "
              + line.result.afterMarginCharges + ")";
          }
          counts.withMargin = 1;
        } else if (row.priceBy === "") {
          row.price = ""; row.marginPct = ""; row.marginNote = ""; // nothing typed and no predefined rule: cost only
        }
        // Fetch Costs (or no margin/price typed yet) leaves whatever the user typed untouched.
        // A minimum-order-value rule that raises the QUANTITY: the grid shows the quantity the line is really priced at (and
        // would be written with), and says why. Kit components follow their header's quantity, so they are left alone.
        row.qtyNote = "";
        var resultQty = Number(line.result.quantity);
        if (!row.parentItemNo && row.itemType !== "ZKIT" && Number.isFinite(resultQty) && resultQty > Number(row.quantity)) {
          var rep = line.trace && line.trace.repricing;
          row.qtyNote = this.getView().getModel("i18n").getResourceBundle().getText(rep ? "qtyRaisedRepriced" : "qtyRaised", [row.quantity, resultQty, rep ? rep.passes.length : 0]);
          row.qtyOriginal = row.quantity; // C4C still holds this quantity until the line is written (used to recognise the line after a reload)
          row.quantity = String(resultQty);
          counts.qtyRaised = 1;
        }
      } else {
        row.landedCost = "";
        row.lineValue = "";
      }
      return counts;
    },

    /** A kit header has no cost candidate of its own: its Cost column is the roll-up of its components
     *  (their per-piece cost x quantity in one kit, per the header's price unit). Display only. */
    _applyKitHeaderCost: function (row, components) {
      var unit = Number(row.priceUnit) || 1;
      var sum = 0;
      var any = false;
      components.forEach(function (c) {
        var cc = c.trace && c.trace.costCandidate;
        if (cc && Number.isFinite(Number(cc.value))) { sum += Number(cc.value) * Number(c.perKitQuantity); any = true; }
      });
      row.cost = any ? String(parseFloat((sum * unit).toPrecision(12))) : "";
    },

    _runPricing: function (fillPrices, pressedAt, only) {
      var that = this;
      var t0 = pressedAt || Date.now();
      var session = this.getSession();
      var vm = this._vm();
      var built = this._payloadItems(fillPrices, only);
      if (built.payloadItems.length === 0) {
        this._message(this.getView().getModel("i18n").getResourceBundle().getText("noItemsToPrice"), "Warning");
        return;
      }

      var payload = {
        region: session.getProperty("/region"),
        salesOrg: session.getProperty("/salesOrg"),
        hostSystem: "C4C",
        hostObjectType: session.getProperty("/objectType"),
        hostObjectId: session.getProperty("/objectId") || undefined,
        items: built.payloadItems
      };
      // Customer header read from the C4C customer master (when this quote was loaded from C4C).
      var cust = vm.getProperty("/customer");
      if (cust) {
        payload.customerId = cust.customerId || undefined;
        payload.customerOod = cust.originOfData || undefined;
        payload.customer = {
          salesTerritory: cust.salesTerritory, countryCode: cust.countryCode, currency: cust.currency,
          priceGroup: cust.priceGroup, classCode: cust.classCode, segmentCode: cust.segmentCode
        };
      }

      vm.busyStart();
      this._message("");

      // Two-call contract (same as production C4C integration): resolve item attributes first,
      // then price with them visible. The attributes call only fills what the user left unset.
      this.callRest("/rest/pricing/fetchItemAttributes", { body: { payload: payload } })
        .then(function (attrRes) {
          var rows = vm.getProperty("/items");
          built.rowIndexes.forEach(function (rowIndex, j) {
            var row = rows[rowIndex];
            var attrs = (attrRes.attributes || {})[built.payloadItems[j].partNumber];
            if (!attrs) { return; }
            if (!row.supplier && attrs.supplier) { row.supplier = attrs.supplier; }
            if (!row.stockClassSel && attrs.stockClass) { row.stockClassSel = attrs.stockClass; row.stockClassHow = "From the part's classification"; }
          });
          vm.setProperty("/items", rows);
          // Re-build the payload so freshly resolved attributes flow into pricing too.
          var rebuilt = that._payloadItems(fillPrices, only);
          return that.callRest("/rest/pricing/price", { body: { payload: Object.assign({}, payload, { items: rebuilt.payloadItems, includeTiming: true }) } })
            .then(function (res) { return { res: res, rowIndexes: rebuilt.rowIndexes, componentRowIndexes: rebuilt.componentRowIndexes }; });
        })
        .then(function (zip) {
          var res = zip.res;
          var rows = vm.getProperty("/items");
          var priced = 0;
          var pricedWithMargin = 0;
          var qtyRaised = 0;
          var movedCount = 0;
          // A region that always quotes per one unit (aerospace) overrides the unit the screen sent: show the lines per that unit too.
          var fixedUnit = res.config && res.config.fixedPriceUnit;
          if (fixedUnit) { rows.forEach(function (r) { if (r.partNumber) { r.priceUnit = String(fixedUnit); } }); }
          (res.items || []).forEach(function (line, j) {
            var row = rows[zip.rowIndexes[j]];
            if (!row) { return; }
            var counts = that._applyLine(row, line);
            priced += counts.priced;
            pricedWithMargin += counts.withMargin;
            qtyRaised += counts.qtyRaised;
            movedCount += counts.moved;
            if (row.itemType === "ZKIT") {
              // The header shows the roll-up of its components; each component row shows its own result.
              var comps = (line.trace && line.trace.components) || [];
              that._applyKitHeaderCost(row, comps);
              (zip.componentRowIndexes[j] || []).forEach(function (rowIdx, k) {
                if (rows[rowIdx] && comps[k]) { that._applyLine(rows[rowIdx], comps[k]); }
              });
            }
          });
          vm.setProperty("/items", rows);
          vm.setProperty("/hasResults", priced > 0);
          vm.setProperty("/orderTotal", that._orderTotal(rows));
          that._updateWritable();
          that._saveSnapshot(true);
          if (res.region && res.region.value) { that.getSession().setProperty("/region", res.region.value); }
          var bundle = that.getView().getModel("i18n").getResourceBundle();
          // "priced" only when a selling price really came out of it; a run that gave costs (no margin / price typed) says "costed" - a line with its
          // cost found is not "not priced".
          var summary = (fillPrices && pricedWithMargin > 0)
            ? bundle.getText("pricedSummary", [priced, (res.items || []).length, pricedWithMargin])
            : bundle.getText("costedSummary", [priced, (res.items || []).length]);
          var recorded = res.api6Mode === "recorded";
          if (priced > 0 && pricedWithMargin === 0) { summary += " " + bundle.getText("enterMarginHint"); }
          if (qtyRaised > 0) { summary += " " + bundle.getText("qtyRaisedSummary", [qtyRaised]); }
          if (movedCount > 0) { summary += " " + bundle.getText("movedSummary", [movedCount]); }
          var rfqLines = vm.getProperty("/items").filter(function (r) { return r.rfq; }).length;
          if (rfqLines > 0) { summary += " " + bundle.getText("rfqSummary", [rfqLines]); }
          var spuLines = vm.getProperty("/items").filter(function (r) { return !!r.spuWarn; }).length;
          if (spuLines > 0) { summary += " " + bundle.getText("spuSummary", [spuLines]); }
          // Lines left MISSING: say WHY in words, grouped (a line can have a cost and still be missing a later step, e.g. a freight rate).
          var groups = {};
          vm.getProperty("/items").forEach(function (r) {
            if (!r.line || r.line.status === "PRICED" || !r.line.missing || r.parentItemNo) { return; }
            var g = groups[r.line.missing.reason || "?"] = groups[r.line.missing.reason || "?"] || { rows: [], text: r.missingReason };
            g.rows.push(r.partNumber);
          });
          var why = Object.keys(groups).slice(0, 3).map(function (k) {
            var g = groups[k];
            return g.rows.length + " × " + g.text.replace(/\s*\[[A-Z_]+\]$/, "") + " (" + g.rows.slice(0, 3).join(", ") + (g.rows.length > 3 ? " …" : "") + ")";
          });
          // the reasons are listed, grouped, in the "Needs attention" panel above the grid (and in each line's Status tooltip) - not repeated here
          void why;
          if (recorded) { summary += " " + bundle.getText("recordedModeNote"); }
          that._message(summary, (priced === (res.items || []).length && !recorded) ? "Success" : "Warning");
        })
        .catch(function (err) { that._message(String(err.message || err), "Error"); })
        .finally(function () { vm.busyEnd(); that._recordStep("Calculate — press to results on screen (" + built.payloadItems.length + " line" + (built.payloadItems.length === 1 ? "" : "s") + ")", t0); });
    },

    /** Write the priced, still-current lines back to the C4C object. Asks first (it changes
     *  the host system), matches C4C items by their own item number, and reports the result. */
    onWriteBack: function () {
      var that = this;
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var session = this.getSession();
      var objectId = session.getProperty("/objectId") || "";
      var ticked = this._selectedRows(); // lines ticked = write back just those; nothing ticked = every line
      var lines = this._writableRows(ticked.length ? ticked : undefined);
      if (lines.length === 0) { return; }
      if (!objectId) { this._message(bundle.getText("writeBackNeedsObject"), "Warning"); return; }
      var allRows = ticked.length ? ticked : this._vm().getProperty("/items");
      var withValues = lines.filter(function (r) { return that._isPricedCurrent(r); }).length;
      this._writeLeftOut = allRows.filter(function (r) { return (r.partNumber || "").trim() && that._isKitRow(r); })
        .map(function (r) { return r.itemNo + " " + r.partNumber; });
      var kitRows = this._writeLeftOut.length;

      MessageBox.confirm(bundle.getText(ticked.length ? "writeBackConfirmSel" : "writeBackConfirm", [lines.length, objectId, withValues, lines.length - withValues]) + (kitRows ? " " + bundle.getText("writeBackKitSkipped") : ""), {
        title: bundle.getText("writeBack"),
        actions: [bundle.getText("writeBack"), MessageBox.Action.CANCEL],
        emphasizedAction: bundle.getText("writeBack"),
        onClose: function (action) { if (action !== MessageBox.Action.CANCEL) { that._doWriteBack(lines, objectId); } }
      });
    },

    /** After a write-back the lines C4C CREATED are C4C items: they take C4C's own item numbers (and the lines that point at them
     *  — price breaks / alternatives — follow), so a second Write Back UPDATES them instead of creating duplicates. */
    _adoptC4cItemNumbers: function (written) {
      if (!Array.isArray(written) || written.length === 0) { return; }
      var vm = this._vm();
      var rows = vm.getProperty("/items");
      var renamed = {};
      written.forEach(function (w) { if (w.created && w.itemId && w.lineNo && w.itemId !== w.lineNo) { renamed[w.lineNo] = w.itemId; } });
      rows.forEach(function (r) {
        var hit = written.find(function (w) { return w.created && w.itemId && String(r.itemNo) === w.lineNo && !r.fromC4c; });
        if (hit) { r.fromC4c = true; }
      });
      rows.forEach(function (r) {
        if (!r.fromC4c) { return; }
        if (renamed[String(r.itemNo)] && written.some(function (w) { return w.created && w.lineNo === String(r.itemNo); })) { r.itemNo = renamed[String(r.itemNo)]; }
        if (r.alternativeToLine && renamed[String(r.alternativeToLine)]) { r.alternativeToLine = renamed[String(r.alternativeToLine)]; }
      });
      vm.setProperty("/items", rows);
    },

    /** A line that was written with its calculation is, in C4C's terms, priced and clean: the stored cost contains the add-ons of the
     *  flag. The flag stays (only the one-time actions 5 / 13 / 14 are written as 0, like C4C) and the line now behaves like one that
     *  was loaded from C4C: unchanged = the stored cost is handed back, a changed quantity / option = a fresh cost. */
    _afterWritten: function (row) {
      if (!this._isPricedCurrent(row)) { return; }
      if (/^(5|13|14)$/.test(String(row.additionalCost || "").trim())) { row.additionalCost = "0"; }
      if (row.landedCost && row.currency) {
        row.stored = { landed: String(row.landedCost), currency: row.currency, flag: String(row.additionalCost || "").trim(), qty: Number(row.quantity), clean: true, flags: "" };
        row.costManual = false;
      }
    },

    /** What write-back needs of a calculation trace — not the API6 request/answer copies (costRouting) or the constraint list, which made
     *  a 50-line request larger than the server's body limit ("request entity too large"). */
    _slimTrace: function (trace) {
      if (!trace) { return trace; }
      return { configVersion: trace.configVersion, costCandidate: trace.costCandidate, steps: trace.steps, stockClass: trace.stockClass };
    },

    /** One grid row as the write-back item the server expects. Built when its chunk is sent, so it carries the item numbers
     *  adopted from earlier chunks (price-break / alternative links follow C4C's numbers). */
    _writeItemOf: function (row) {
      var priced = this._isPricedCurrent(row); // not calculated / changed since: the item is written without cost, price and margin
      return {
        partNumber: (row.partNumber || "").trim(),
        itemId: row.fromC4c ? row.itemNo : undefined, // C4C's own item number: price-break lines share a product
        create: !row.fromC4c,                         // built in this app, not an item of the C4C object yet -> C4C gets a NEW item
        lineNo: String(row.itemNo),
        uom: row.uom,
        ood: row.ood,
        warehouse: row.warehouse,
        picks: row.picks,
        customerPartNumber: row.customerPartNumber,
        itemType: row.itemType,
        tssItemId: row.customItemId || undefined,
        spec: this._specOf(row),
        priceBreak: !!row.priceBreak,
        alternativeToLine: row.alternativeToLine,
        quantity: row.quantity,
        noCost: row.rfq && !priced ? true : undefined,
        additionalCost: row.additionalCost,
        trace: priced ? this._slimTrace(row.line.trace) : undefined, // the texts are built from the cost candidate, steps and config version only
        result: priced ? row.line.result : undefined,
        cost: priced ? row.cost : undefined,
        landedCost: priced ? row.landedCost : undefined,
        price: priced ? (row.price || undefined) : undefined,
        marginPct: priced ? (row.marginPct || undefined) : undefined,
        priceUnit: row.priceUnit || undefined,
        pricingType: priced ? row.pricingType : undefined,
        currency: priced && row.line.result ? row.line.result.currency : undefined
      };
    },

    /** What was last written for a line, ignoring the numbers C4C may renumber: pressing Write Back again skips lines whose signature is unchanged. */
    _writeSig: function (row) {
      var it = this._writeItemOf(row);
      delete it.itemId; delete it.create; delete it.lineNo; delete it.alternativeToLine;
      return JSON.stringify(it);
    },

    /** A line that points at another line of this write (price break / alternative) goes AFTER it: the chunks are separate requests,
     *  and C4C only accepts the link once the main line exists. Otherwise the grid order is kept. */
    _orderForWrite: function (rows) {
      var byNo = {};
      rows.forEach(function (r) { byNo[String(r.itemNo)] = r; });
      var out = [], seen = new Set();
      var place = function (r, depth) {
        if (seen.has(r)) { return; }
        seen.add(r);
        var target = r.alternativeToLine ? byNo[String(r.alternativeToLine)] : null;
        if (target && target !== r && depth < 100) { place(target, depth + 1); }
        out.push(r);
      };
      rows.forEach(function (r) { place(r, 0); });
      return out;
    },

    /** The lines C4C did not accept, each with C4C's own reason, in one dialog (the same lines also stay red in the grid / panel). */
    _showRefused: function (refused) {
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var esc = function (s) { return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); };
      var items = refused.map(function (r) {
        return "<li><strong>" + bundle.getText("writeRefusedLine", [esc(r.itemNo), esc(r.part)]) + "</strong><br>" + esc(r.reason) + "</li>";
      }).join("");
      MessageBox.warning(bundle.getText("writeRefusedIntro", [refused.length]), {
        title: bundle.getText("writeRefusedTitle"),
        details: "<ul>" + items + "</ul>",
        styleClass: "sapUiSizeCompact"
      });
    },

    /** Small requests, each far below the gateway's timeout: a new item costs C4C about 3-4 s, an update about 1-1.5 s, so a chunk
     *  is ten new items or twenty-five updates (a mix fills a chunk by weight). More lines = more chunks, never a longer request. */
    _chunkForWrite: function (rows) {
      var that = this;
      var chunks = [], cur = [], weight = 0;
      rows.forEach(function (r) {
        // a line C4C refused before and that did not change since goes alone: it must not make a group of good lines fail again
        if (r.writeError && r.writeErrorSig === that._writeSig(r)) {
          if (cur.length) { chunks.push(cur); cur = []; weight = 0; }
          chunks.push([r]);
          return;
        }
        cur.push(r);
        weight += r.fromC4c ? WRITE_UNITS_UPDATE : WRITE_UNITS_CREATE;
        if (weight >= WRITE_UNITS_PER_REQUEST) { chunks.push(cur); cur = []; weight = 0; }
      });
      if (cur.length) { chunks.push(cur); }
      return chunks;
    },

    /** Modal progress while lines are written: percentage of lines done, what is being written now, elapsed time and an estimate
     *  of the rest (from the measured speed so far). Returns { update(done, total, next), close() }. */
    _openWriteProgress: function (total, estimateSeconds) {
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var started = Date.now();
      var state = { done: 0, next: 0 };
      var bar = new ProgressIndicator({ percentValue: 0, displayValue: bundle.getText("writeProgressLines", [0, total, 0]), showValue: true, state: "Information", width: "100%", displayOnly: true });
      var now = new Text({ text: "" });
      var eta = new Text({ text: "" });
      var stay = new Text({ text: bundle.getText("writeProgressStay") });
      now.addStyleClass("sapUiTinyMarginTop");
      eta.addStyleClass("sapUiTinyMarginTop");
      stay.addStyleClass("sapUiSmallMarginTop");
      var mmss = function (ms) { var s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ":" + ("0" + (s % 60)).slice(-2); };
      var draw = function () {
        var pct = total ? Math.round(state.done / total * 100) : 0;
        bar.setPercentValue(pct);
        bar.setDisplayValue(bundle.getText("writeProgressLines", [state.done, total, pct]));
        now.setText(state.next ? bundle.getText("writeProgressNow", [state.done + 1, Math.min(total, state.done + state.next)]) : "");
        // countdown from the fixed estimate; it holds at 0:01 while the write is still running, so the user never sees a number that grows
        var left = Math.max(1000, estimateSeconds * 1000 - (Date.now() - started));
        eta.setText(bundle.getText("writeProgressEstimate", [mmss(estimateSeconds * 1000), mmss(left)]));
      };
      var dialog = new Dialog({
        title: bundle.getText("writeProgressTitle"),
        contentWidth: "30rem",
        stretchOnPhone: true,
        escapeHandler: function () { /* not closable while the write runs */ },
        content: [new VBox({ items: [bar, now, eta, stay] }).addStyleClass("sapUiSmallMargin")]
      });
      this.getView().addDependent(dialog);
      dialog.open();
      draw();
      var timer = setInterval(draw, 1000);
      return {
        update: function (done, _total, next) { state.done = done; state.next = next; draw(); },
        close: function () { clearInterval(timer); dialog.attachEventOnce("afterClose", function () { dialog.destroy(); }); dialog.close(); }
      };
    },

    _doWriteBack: function (lines, objectId) {
      var that = this;
      var t0 = Date.now();
      var session = this.getSession();
      var vm = this._vm();
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      // Lines this run already wrote and that did not change since (same calculation, not outdated) are not written twice —
      // e.g. pressing Write Back again after a stop continues with the rest.
      var already = lines.filter(function (r) { return r.writtenSig && r.writtenSig === that._writeSig(r); });
      var todo = this._orderForWrite(lines.filter(function (r) { return already.indexOf(r) < 0; }));
      // a refusal from an earlier run is tried again only if the line changed since (the chunking keeps a known-refused line alone)
      lines.forEach(function (r) { if (r.writeError && r.writeErrorSig !== that._writeSig(r)) { r.writeError = ""; r.writeErrorSig = ""; } });
      if (todo.length === 0) { this._message(bundle.getText("writeBackNothingNew", [already.length]), "Information"); return; }
      var chunks = this._chunkForWrite(todo);
      vm.busyStart();
      var estimate = chunks.length * WRITE_SECONDS_PER_REQUEST + todo.reduce(function (sum, r) { return sum + (r.fromC4c ? WRITE_SECONDS_UPDATE : WRITE_SECONDS_CREATE); }, 0);
      var progress = this._openWriteProgress(todo.length, estimate);
      // done = lines handled (written or refused: drives the progress), ok = lines really written in C4C, refused = lines C4C did not accept
      var tally = { done: 0, ok: 0, written: 0, created: 0, warnings: [], refused: [] };
      var failedNos = {}; // item numbers (as sent) of the lines C4C did not accept in this run: a line that belongs to one of them is not sent
      var objectType = session.getProperty("/objectType");

      var send = function (rows) {
        return that.callRest("/rest/pricing/writeBackToC4C", {
          body: { payload: { objectType: objectType, objectId: objectId, items: rows.map(function (row) { return that._writeItemOf(row); }) } }
        });
      };
      var reasonOf = function (res) { return String((res && (res.reason || res.message)) || "").replace(/^Line\s+\d+:\s*/i, "").trim(); };
      var accept = function (rows, res) {
        that._adoptC4cItemNumbers(res.items);
        rows.forEach(function (row) {
          that._afterWritten(row);
          row.writtenSig = that._writeSig(row);
          row.writeError = ""; row.writeErrorSig = "";
        });
        that._saveSnapshot(true); // each written chunk is kept at once: a frame rebuilt mid-write must not lose which lines are already in C4C
        tally.done += rows.length;
        tally.ok += rows.length;
        tally.written += res.written || 0;
        tally.created += res.created || 0;
        tally.noCost = (tally.noCost || 0) + (res.noCost || 0);
        if (res.warning) { tally.warnings.push(res.warning); }
      };
      var refuse = function (row, reason) {
        row.writeError = reason || bundle.getText("writeRefusedNoReason");
        row.writeErrorSig = that._writeSig(row);
        failedNos[String(row.itemNo)] = true;
        tally.refused.push({ itemNo: String(row.itemNo), part: (row.partNumber || "").trim(), reason: row.writeError });
        tally.done += 1;
      };
      // A line that belongs to a line C4C did not accept (price break / alternative) is not sent: C4C would only refuse it for that.
      var withoutOrphans = function (rows) {
        return rows.filter(function (row) {
          if (row.alternativeToLine && failedNos[String(row.alternativeToLine)]) { refuse(row, bundle.getText("writeRefusedBecauseMain", [row.alternativeToLine])); return false; }
          return true;
        });
      };
      // C4C refused a whole group (one line is enough: the group is saved as one unit and nothing of it was saved): try the lines one by
      // one, so every line C4C accepts is written and every line it refuses is named with C4C's own reason.
      var isolate = function (rows, i, before) {
        if (i >= rows.length) {
          // every line refused for the same reason (a wrong field name, a missing right ...) = not about the lines: stop instead of asking N times
          var mine = tally.refused.slice(before);
          var norm = function (r) { return r.reason.replace(/"[^"]*"/g, "?").replace(/\d+/g, "#"); };
          if (rows.length >= 3 && mine.length === rows.length && mine.every(function (r) { return norm(r) === norm(mine[0]); })) {
            return Promise.resolve({ status: "C4C_ERROR", message: bundle.getText("writeRefusedAll", [mine[0].reason]) });
          }
          return Promise.resolve(null);
        }
        var row = rows[i];
        if (row.alternativeToLine && failedNos[String(row.alternativeToLine)]) { withoutOrphans([row]); progress.update(tally.done, todo.length, 1); return isolate(rows, i + 1, before); }
        progress.update(tally.done, todo.length, 1);
        return send([row]).then(function (res) {
          if (res && res.status === "OK") { accept([row], res); return isolate(rows, i + 1, before); }
          if (res && res.status === "C4C_ERROR") { refuse(row, reasonOf(res)); return isolate(rows, i + 1, before); }
          that._adoptC4cItemNumbers(res && res.items);
          return res || { status: "C4C_ERROR", message: "No answer." }; // conflict / locked / not set up: stops the run as before
        });
      };

      // One request per chunk, one after the other (C4C refuses parallel creates on one quote). Returns null when every chunk
      // was handled, else the answer that stopped the run. A refused chunk is retried line by line, the run goes on.
      var step = function (i) {
        if (i >= chunks.length) { return Promise.resolve(null); }
        var chunk = withoutOrphans(chunks[i]);
        if (chunk.length === 0) { return step(i + 1); }
        progress.update(tally.done, todo.length, chunk.length);
        return send(chunk).then(function (res) {
          if (res && res.status === "OK") { accept(chunk, res); return step(i + 1); }
          if (res && res.status === "C4C_ERROR") {
            that._adoptC4cItemNumbers(res.items);
            if (chunk.length === 1) { refuse(chunk[0], reasonOf(res)); return step(i + 1); }
            return isolate(chunk, 0, tally.refused.length).then(function (stopped) { return stopped || step(i + 1); });
          }
          that._adoptC4cItemNumbers(res && res.items);
          return res || { status: "C4C_ERROR", message: "No answer." };
        });
      };

      var partial = function () { return tally.ok > 0 ? " " + bundle.getText("writeBackPartial", [tally.ok, todo.length]) : ""; };
      var refusedNote = function () { return tally.refused.length ? " " + bundle.getText("writeRefusedSummary", [tally.refused.length]) : ""; };
      step(0)
        .then(function (stopped) {
          if (stopped) {
            if (stopped.status === "C4C_NOT_CONFIGURED" || stopped.status === "C4C_CREDENTIALS_MISSING") { that._message(stopped.message, "Warning"); }
            else if (stopped.status === "C4C_CONFLICT") { that._message(bundle.getText("writeBackConflict") + partial() + refusedNote(), "Error"); }
            else if (stopped.status === "C4C_LOCKED") { that._message(stopped.message + partial() + refusedNote(), "Warning"); }
            else { that._message(stopped.message + partial() + refusedNote(), "Error"); }
            if (tally.refused.length) { that._showRefused(tally.refused); }
            return;
          }
          var updated = Math.max(0, tally.written - tally.created);
          var done = bundle.getText("writeBackDone", [tally.written]) + " " + bundle.getText("writeBackCounts", [tally.created, updated]);
          if (already.length) { done += " " + bundle.getText("writeBackAlready", [already.length]); }
          var noValues = todo.filter(function (r) { return !that._isPricedCurrent(r) && !r.writeError; }).length;
          if (noValues) { done += " " + bundle.getText("writeBackNoValues", [noValues]); }
          var left = that._writeLeftOut || [];
          if (left.length) { done += " " + bundle.getText("writeBackLeftOut", [left.length, left.slice(0, 3).join(", ") + (left.length > 3 ? " …" : "")]); }
          var refreshHint = tally.ok > 0 ? " " + bundle.getText("writeBackRefreshHint") : "";
          var warning = tally.warnings.join(" ");
          // Lines without a cost: C4C's RFQ checkbox is transient (not in OData), so the user is told what to do there.
          if (tally.noCost) { warning = (warning ? warning + " " : "") + bundle.getText("writeBackNoCostConfirm", [tally.noCost]); }
          if (tally.refused.length) { that._message(done + refusedNote() + (warning ? " " + warning : "") + refreshHint, tally.ok > 0 ? "Warning" : "Error"); that._showRefused(tally.refused); }
          else if (warning || left.length) { that._message(done + (warning ? " " + warning : "") + refreshHint, "Warning"); }
          else { that._message(done + refreshHint, "Success"); }
          that._lastSync = Date.now();
        })
        .catch(function (err) {
          // 502/503/504 = the gateway gave up waiting, but the server may well have finished that chunk: say so, never imply it failed.
          if (err && (err.status === 502 || err.status === 503 || err.status === 504)) { that._message(bundle.getText("writeBackTimedOut") + partial(), "Warning"); }
          else { that._message(String(err.message || err) + partial(), "Error"); }
        })
        .finally(function () {
          progress.close();
          vm.busyEnd();
          that._recordStep("Write Back — confirm to result message (" + lines.length + " line" + (lines.length === 1 ? "" : "s") + ", " + chunks.length + " request" + (chunks.length === 1 ? "" : "s") + ")", t0);
        });
    },

    /** Load a quote/opportunity's items straight from C4C (fetchC4cObject) — the
     *  "replace the C4C Products tab" flow. Typed non-OK outcomes show honestly: not
     *  configured / credentials missing / object not found — items are never invented. */
    onLoadObject: function () {
      this._loadObject((this.byId("objectSearch").getValue() || "").trim());
    },

    onReloadObject: function () {
      var that = this;
      var objectId = this.getSession().getProperty("/objectId");
      var localOnly = this._vm().getProperty("/items").filter(function (r) { return (r.partNumber || "").trim() && !r.fromC4c; }).length;
      var go = function () {
        that._freshLookups = true; // the user asked to reload: do not serve supplier/warehouse rows from the few-minute cache
        that._skipSnapshot = true; // and what the app kept is not merged back: the quote is what C4C holds now
        that._loadObject(objectId);
      };
      if (localOnly === 0) { go(); return; }
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      MessageBox.confirm(bundle.getText("reloadReplaces", [localOnly]), {
        title: bundle.getText("reloadObject"),
        actions: [bundle.getText("reloadObject"), MessageBox.Action.CANCEL],
        emphasizedAction: bundle.getText("reloadObject"),
        onClose: function (action) { if (action !== MessageBox.Action.CANCEL) { go(); } }
      });
    },

    // ---- Keeping the work when the frame is reloaded --------------------------------------------------------------------------
    // C4C may rebuild the frame when another tab is opened and the user comes back. Everything on the screen — lines, their
    // calculation, typed values, lines not yet in C4C — is therefore kept in this browser tab (sessionStorage: gone when the tab is
    // closed) and put back on opening, MERGED with what C4C holds now: a line comes back with its calculation only if C4C still has
    // the same item with the same product and quantity; a line deleted in C4C is not brought back; lines that exist only in the
    // app stay (and a line a write that was cut off had already created in C4C is recognised, so it is never created twice).
    SNAPSHOT_TTL_MS: 12 * 60 * 60 * 1000,

    _snapshotKey: function () {
      var s = this.getSession();
      var id = s.getProperty("/objectId");
      return id ? "tssSnap|" + s.getProperty("/objectType") + "|" + id : "";
    },

    /** Save the screen's lines now (`now`) or shortly after the last change. Does nothing until the first load has finished,
     *  so the blank starting screen can never overwrite what was kept. */
    _saveSnapshot: function (now) {
      var that = this;
      if (!this._snapshotReady) { return; }
      clearTimeout(this._snapTimer);
      var run = function () {
        var key = that._snapshotKey();
        if (!key) { return; }
        try {
          var items = that._vm().getProperty("/items").filter(function (r) { return (r.partNumber || "").trim(); });
          if (items.length === 0) { window.sessionStorage.removeItem(key); return; }
          var body = { v: 1, t: Date.now(), items: items };
          try { window.sessionStorage.setItem(key, JSON.stringify(body)); }
          catch (e) { window.sessionStorage.setItem(key, JSON.stringify(body, function (k, v) { return k === "payload" ? undefined : v; })); } // too big: leave out the API6 request/answer copies
          // old snapshots of other quotes: only a few are kept, none older than the limit
          var mine = key;
          var all = [];
          for (var i = 0; i < window.sessionStorage.length; i++) {
            var k = window.sessionStorage.key(i);
            if (k && k.indexOf("tssSnap|") === 0 && k !== mine) {
              var m = /"t":(\d+)/.exec((window.sessionStorage.getItem(k) || "").slice(0, 40));
              all.push({ k: k, t: m ? Number(m[1]) : 0 });
            }
          }
          all.sort(function (a, b) { return b.t - a.t; });
          all.forEach(function (e, idx) { if (idx >= 5 || Date.now() - e.t > that.SNAPSHOT_TTL_MS) { window.sessionStorage.removeItem(e.k); } });
        } catch (e) { /* storage blocked or full: the screen then simply does not keep its state */ }
      };
      if (now) { run(); } else { this._snapTimer = setTimeout(run, 1500); }
    },

    _clearSnapshot: function () {
      try { var key = this._snapshotKey(); if (key) { window.sessionStorage.removeItem(key); } } catch (e) { /* ignore */ }
    },

    _readSnapshot: function () {
      try {
        var key = this._snapshotKey();
        var raw = key ? window.sessionStorage.getItem(key) : null;
        if (!raw) { return null; }
        var snap = JSON.parse(raw);
        if (!snap || snap.v !== 1 || !Array.isArray(snap.items) || Date.now() - snap.t > this.SNAPSHOT_TTL_MS) { window.sessionStorage.removeItem(key); return null; }
        return snap;
      } catch (e) { return null; }
    },

    /** Put the kept work back on the lines C4C just delivered. Returns { rows, calculated, local }. */
    _mergeSnapshot: function (c4cRows) {
      var snap = this._readSnapshot();
      var out = { rows: c4cRows, calculated: 0, local: 0 };
      if (!snap) { return out; }
      var up = function (v) { return String(v || "").trim().toUpperCase(); };
      var rows = c4cRows.slice();
      var snapByNo = {};
      snap.items.forEach(function (s) { if (String(s.itemNo || "").trim()) { snapByNo[String(s.itemNo).trim()] = s; } });
      var sameQty = function (r, s) { var a = Number(r.quantity); return a === Number(s.quantity) || (s.qtyOriginal !== undefined && a === Number(s.qtyOriginal)); };
      var claimed = new Set();
      var restoredAt = new Set();
      // 1. the same C4C item (number, product, quantity) comes back with everything the app had on it
      rows.forEach(function (r, i) {
        var s = snapByNo[String(r.itemNo).trim()];
        if (s && s.fromC4c && !claimed.has(s) && up(s.partNumber) === up(r.partNumber) && sameQty(r, s)) {
          claimed.add(s); restoredAt.add(i);
          rows[i] = Object.assign({}, s);
          if (s.line) { out.calculated += 1; }
        }
      });
      // 2. lines that only existed in the app: kept — unless a write that was cut off had already created them in C4C
      var renamed = {};
      var locals = [];
      snap.items.forEach(function (s) {
        if (claimed.has(s) || s.fromC4c || !(s.partNumber || "").trim()) { return; } // fromC4c and not claimed = changed or deleted in C4C: C4C wins
        var hit = -1;
        rows.forEach(function (r, i) {
          if (hit < 0 && !restoredAt.has(i) && !snapByNo[String(r.itemNo).trim()] && up(r.partNumber) === up(s.partNumber) && Number(r.quantity) === Number(s.quantity)) { hit = i; }
        });
        if (hit >= 0) {
          renamed[String(s.itemNo)] = String(rows[hit].itemNo);
          rows[hit] = Object.assign({}, s, { itemNo: rows[hit].itemNo, fromC4c: true });
          restoredAt.add(hit);
          if (s.line) { out.calculated += 1; }
        } else { locals.push(Object.assign({}, s)); }
      });
      var max = 0;
      rows.forEach(function (r) { var n = parseInt(r.itemNo, 10); if (n > max) { max = n; } });
      var used = {};
      rows.forEach(function (r) { used[String(r.itemNo)] = true; });
      locals.forEach(function (l) {
        if (used[String(l.itemNo)] || !(parseInt(l.itemNo, 10) > 0)) {
          max = Math.floor(max / 10) * 10 + 10;
          renamed[String(l.itemNo)] = String(max);
          l.itemNo = String(max);
        }
        used[String(l.itemNo)] = true;
      });
      var fix = function (r) {
        if (r.alternativeToLine && renamed[String(r.alternativeToLine)]) { r.alternativeToLine = renamed[String(r.alternativeToLine)]; }
        if (r.parentItemNo && renamed[String(r.parentItemNo)]) { r.parentItemNo = renamed[String(r.parentItemNo)]; }
      };
      rows.forEach(fix);
      locals.forEach(fix);
      var headers = {};
      rows.concat(locals).forEach(function (r) { if (r.itemType === "ZKIT") { headers[String(r.itemNo)] = true; } });
      locals = locals.filter(function (l) { return !l.parentItemNo || headers[String(l.parentItemNo)]; }); // a kit component without its kit is dropped
      out.local = locals.length;
      out.rows = rows.concat(locals);
      return out;
    },

    /** "Refresh": starts the screen over WITHOUT reading the quote's items from C4C — sign-in is checked again, the customer and the
     *  lookups (supplier / stock type / warehouse / SPU / description) are asked fresh, messages are cleared. The lines, typed values
     *  and calculations stay as they are; a calculation is marked outdated only when the customer data it used has changed. */
    onRefreshApp: function () {
      var that = this;
      var session = this.getSession();
      var vm = this._vm();
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var objectId = session.getProperty("/objectId");
      this._saveSnapshot(true);
      vm.setProperty("/message", "");
      vm.busyStart();
      fetch("/rest/pricing/me", { headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" } })
        .then(function (res) { session.setProperty("/sessionExpired", res.status === 401); })
        .catch(function () { /* offline: the next call says so */ })
        .then(function () {
          if (session.getProperty("/sessionExpired")) { return null; }
          return objectId ? that._readCustomer(objectId, true) : null;
        })
        .then(function (res) {
          if (res && res.status === "OK" && res.customer) {
            var before = JSON.stringify(vm.getProperty("/customer") || null);
            vm.setProperty("/customer", res.customer);
            if (before !== JSON.stringify(res.customer) && before !== "null") {
              vm.getProperty("/items").forEach(function (r) { if (r.line) { r.stale = true; } });
              vm.setProperty("/items", vm.getProperty("/items"));
              vm.setProperty("/hasResults", false);
              that._updateWritable();
              that._message(bundle.getText("refreshCustomerChanged"), "Warning");
            }
          }
          that._freshLookups = true;
          return that._enrichFromProductMaster(true);
        })
        .then(function () { if (!vm.getProperty("/message")) { that._message(bundle.getText("refreshed"), "Success"); } })
        .catch(function (err) { that._enrichmentFailed(err); })
        .finally(function () { vm.busyEnd(); that._saveSnapshot(false); });
    },

    _loadObject: function (value) {
      var that = this;
      if (!value) { return; }
      var vm = this._vm();
      var fresh = !!this._freshLookups; // "Reload from C4C": the customer is asked of C4C again too, not taken from the server's cache
      this._lastSync = Date.now();
      this._lookupsDone = false; // the new lines have not been looked up yet: no "missing supplier" until they have
      vm.busyStart();
      // The customer read starts NOW, side by side with the items (measured on QUA: the account + price-group reads take ~2.4 s
      // and used to start only after the items had arrived). Calculate / Write Back wait for it (enrichStart).
      vm.setProperty("/message", ""); // a warning about the previous content of this screen must not outlive it
      var customerRead = this._readCustomer(value, fresh);
      var customerApplied = false;
      var applyCustomer = function (regionFromItems) {
        if (customerApplied) { return; }
        customerApplied = true;
        // Not shown as "Looking up…" (an empty quote has nothing to look up) and it does not block the buttons: only Calculate needs the
        // customer, and it waits for this promise when pressed (onCalculate).
        that._customerPending = customerRead
          .then(function (res) {
            if (!res) { return; }
            if (res.status !== "OK") { if (res.message) { that._message(res.message, "Warning"); } return; }
            vm.setProperty("/customer", res.customer || null);
            // The sales organisation decides the region whichever call delivers it; the customer's Origin of Data only when nothing else did.
            if (res.region && res.region.value && (!regionFromItems || String(res.region.derivedBy || "").indexOf("SALES_ORG:") === 0)) { that._setRegion(res.region); }
          })
          .then(function () { that._customerPending = null; }, function () { that._customerPending = null; });
      };
      // Step 1 of 2: the items only. The customer read is the slowest part of opening a quote (4+ s) and nothing on screen
      // waits for it, so it follows in the background (_readCustomer, started in parallel); Calculate waits for it (see enrichStart).
      this.callRest("/rest/pricing/fetchC4cObject", {
        body: { payload: { objectType: this.getSession().getProperty("/objectType"), objectId: value, withCustomer: false, fresh: fresh } }
      })
        .then(function (res) {
          var bundle = that.getView().getModel("i18n").getResourceBundle();
          if (res.status === "OK") {
            that.getSession().setProperty("/objectId", value);
            vm.setProperty("/header", { account: res.header.account || "", currency: res.header.currency || "" });
            vm.setProperty("/customer", res.customer || null);
            if (res.customProductId) { vm.setProperty("/customProductId", res.customProductId); }
            var rows = (res.items || []).map(function (it) {
              var row = that._newRow();
              row.itemNo = (it.itemId || "").trim(); // keep C4C's own item number (blank -> auto)
              row.fromC4c = row.itemNo !== ""; // write-back matches these lines to C4C by item number
              row.partNumber = it.partNumber || "";
              row.itemType = (it.itemType || "").trim() || row.itemType; // AGN / ZKIT / ZCOM as C4C has it (blank = the default AGN)
              row.customItemId = (it.customItemId || "").trim();
              if (it.c4cProduct) { row.c4cProduct = it.c4cProduct; row.needsCustomId = !!it.needsCustomId; } // placeholder product (CUSTOM_PROD)
              row.description = it.description || "";
              // OData decimals come as '50000.00000000000000' — normalize for the grid.
              row.quantity = Number.isFinite(Number(it.quantity)) && Number(it.quantity) > 0 ? String(Number(it.quantity)) : "1";
              row.uom = it.uom || row.uom;
              row.customerPartNumber = (it.customerPartNumber || "").trim();
              row.ood = (it.ood || "").trim();
              row.warehouse = (it.warehouse || "").trim();
              row.picks = Number.isFinite(Number(it.picks)) && it.picks !== "" ? String(Number(it.picks)) : (it.picks || "");
              row.leadTime = (it.leadTime || "").trim();
              row.additionalCost = (it.additionalCost || "").trim() || row.additionalCost; // blank in C4C = its default (1)
              row.supplier = (it.supplier || "").trim();
              row.productCategory = (it.productCategory || "").trim();
              row.priceBreak = !!it.priceBreak;
              row.alternativeToLine = (it.alternativeToLine || "").trim();
              // What an earlier calculation left on the C4C item: shown again (cost already landed, price, margin). The Additional Cost
              // the user chose STAYS as it is in C4C (the flag is the record of how the cost was built, never reset to 0); whether the
              // stored cost already contains its add-ons is C4C's own price state (ZIsPriceFetch_KUT / ZPriceFlags_KUT, see
              // _storedDecision): an unchanged line hands the stored cost back 1:1, a changed one is recalculated from a fresh cost.
              if (it.saved) {
                var sv = it.saved;
                var unit = Number(sv.priceUnit) > 0 ? Number(sv.priceUnit) : 100;
                row.priceUnit = String(unit);
                row.currency = (sv.costCurrency || sv.priceCurrency || "").trim();
                row.priceCurrency = (sv.priceCurrency || "").trim();
                if (sv.landedCost) {
                  row.cost = String(Number(sv.landedCost)); row.landedCost = String(Number(sv.landedCost));
                  var ps = it.priceState || null;
                  row.stored = { landed: row.cost, currency: row.currency, flag: String(row.additionalCost || "").trim(), qty: Number(row.quantity),
                    clean: ps ? !!ps.clean : true, flags: ps ? String(ps.flags || "") : "" };
                }
                if (sv.price) {
                  row.price = String(Number(sv.price));
                  var savedLv = Number(sv.price) / unit * Number(row.quantity);
                  if (Number.isFinite(savedLv) && savedLv > 0) { row.lineValue = savedLv.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
                }
                if (sv.marginPct !== "" && Number.isFinite(Number(sv.marginPct))) { row.marginPct = String(Number(sv.marginPct)); row.priceBy = "MARGIN"; }
                row.statusNote = "Saved in C4C";
              }
              return row;
            });
            // A kit loaded from C4C: its ZCOM lines follow the ZKIT header in C4C's own numbering (31, 32 ... under 30). They become the
            // header's components exactly as if the app had fetched them (quantity per kit = line quantity / kit quantity), so the
            // existing kit calculation applies; the components are NOT fetched again.
            var kitHeader = null;
            rows.forEach(function (row) {
              if (row.itemType === "ZKIT") { kitHeader = row; return; }
              if (row.itemType === "ZCOM" && kitHeader) {
                row.parentItemNo = kitHeader.itemNo;
                var kq = Number(kitHeader.quantity) || 1;
                row.perKitQty = String(parseFloat((Number(row.quantity) / kq).toPrecision(12)));
                if (!row.ood) { row.ood = kitHeader.ood; }
              } else { kitHeader = null; }
            });
            var noId = rows.filter(function (r) { return r.needsCustomId; });
            if (noId.length) {
              that._message(bundle.getText("customIdMissing", [noId.map(function (r) { return r.itemNo; }).join(", "), noId[0].c4cProduct]), "Warning");
            }
            // The work kept in this browser tab (frame rebuilt by C4C, tab switched, ...) comes back on the lines C4C delivered.
            var merged = that._skipSnapshot ? { rows: rows, calculated: 0, local: 0 } : that._mergeSnapshot(rows);
            if (that._skipSnapshot) { that._clearSnapshot(); }
            that._skipSnapshot = false;
            rows = merged.rows;
            if (rows.length === 0) { rows.push(that._newRow()); }
            vm.setProperty("/items", that._renumber(rows));
            vm.setProperty("/hasResults", merged.calculated > 0);
            vm.setProperty("/orderTotal", merged.calculated > 0 ? that._orderTotal(rows) : "");
            if (merged.calculated > 0) { that._updateWritable(); }
            if (merged.calculated > 0 || merged.local > 0) { that._message(bundle.getText("restoredSession", [merged.calculated, merged.local]), "Information"); }
            that._snapshotReady = true;
            if (!that._itemsRecorded) { that._itemsRecorded = true; that._recordOpening("Opening the app — page start to items on screen"); }
            // The items' Origin of Data resolves the pricing region via region-route (e.g.
            // SMA -> AMERICAS) — set it so the right region config prices this quote.
            if (res.region && res.region.value) { that._setRegion(res.region); }
            // "N items loaded ... region set" is a standalone confirmation; inside the C4C tab the quote is simply there, so it stays quiet
            // (warnings and errors still show).
            if (!that.getSession().getProperty("/embedded")) {
              that._message(bundle.getText("c4cLoaded", [res.items.length, value]) +
                (res.region && res.region.value ? " " + bundle.getText("c4cRegionSet", [res.region.value]) : ""), "Success");
            }
            that._enrichFromProductMaster(); // background: the quote is already on screen, supplier / stock type / warehouse fill in
            applyCustomer(!!(res.region && res.region.value));
          } else if (res.status === "C4C_NOT_CONFIGURED" || res.status === "C4C_CREDENTIALS_MISSING") {
            that._message(res.message, "Warning");
          } else {
            that._message(res.message || res.status, "Error");
          }
        })
        .catch(function (err) {
          if (err && err.status === 401) { that.getSession().setProperty("/needsReload", true); } // the quote never loaded: reload after signing in
          that._message(String(err.message || err), "Error");
        })
        .finally(function () { applyCustomer(true); vm.busyEnd(); }); // whatever happened to the items, the customer read is settled and its indicator released
    },

    /** The pricing region of a quote opened from C4C, with HOW it was decided (shown as the tag's tooltip): the quote's sales
     *  organisation (TSS China -> CHINA), else the Origin of Data of its lines / the customer. */
    _setRegion: function (region) {
      var session = this.getSession();
      session.setProperty("/region", region.value);
      var by = String(region.derivedBy || "");
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var tip = by.indexOf("SALES_ORG:") === 0 ? bundle.getText("regionTipSalesOrg", [by.slice(10), region.entityLabel || region.value])
        : bundle.getText("regionTipOod", [by.replace("ROUTE:", "")]) + (region.note ? " " + region.note : "");
      session.setProperty("/regionTip", tip);
    },

    /** Step 2 of opening a quote: the customer master (country, territory, class, price group, Origin of Data), read while the
     *  quote is already on screen. The pricing call needs it, so Calculate / Write Back wait (enrichStart) until it is here.
     *  The pricing region comes from the lines' Origin of Data when they have one; only if they have none does the customer's
     *  own decide it. */
    /** The customer master (country, territory, class, price group, Origin of Data): asked for as soon as a quote is opened, in
     *  parallel with its items. Resolves to the answer (or null after a failure that was already reported). Never rejects. */
    _readCustomer: function (objectId, fresh) {
      var that = this;
      return this.callRest("/rest/pricing/fetchC4cObject", {
        body: { payload: { objectType: this.getSession().getProperty("/objectType"), objectId: objectId, customerOnly: true, fresh: !!fresh } }
      }).catch(function (err) { that._enrichmentFailed(err); return null; });
    },

    // ---- Excel/CSV import: paste from Excel (tab-separated) or upload a CSV export of the
    // C4C Products tab — columns are matched by the C4C screen's own header names, extra
    // columns are ignored, so the original list is usable as-is. ----

    onOpenImport: function () {
      var that = this;
      var view = this.getView();
      this._vm().setProperty("/importText", "");
      if (!this._importDialogPromise) {
        this._importDialogPromise = Fragment.load({
          id: view.getId(), name: "com.tss.pricing.c4c.view.ImportDialog", controller: this
        }).then(function (dialog) { view.addDependent(dialog); return dialog; });
      }
      this._importDialogPromise.then(function (dialog) { that._importDialog = dialog; dialog.open(); });
    },

    onCloseImport: function () {
      if (this._importDialog) { this._importDialog.close(); }
    },

    onPickImportFile: function () {
      var that = this;
      var input = document.createElement("input");
      input.type = "file";
      input.accept = ".xlsx,.csv,.txt,.tsv";
      input.addEventListener("change", function () {
        var file = input.files && input.files[0];
        if (!file) { return; }
        var reader = new FileReader();
        if (/\.xlsx$/i.test(file.name)) {
          // TSS's upload template is an .xlsx: read the sheet with the Product ID column (first one that has lines) as text
          reader.onload = function () {
            XlsxReader.read(reader.result).then(function (sheets) {
              var picked = XlsxReader.pickSheet(sheets);
              if (!picked || !picked.text.trim()) { throw new Error("The workbook has no sheet with rows to import."); }
              that._vm().setProperty("/importText", picked.text);
              MessageToast.show(that.getView().getModel("i18n").getResourceBundle().getText("importSheetRead", [picked.name]));
            }).catch(function (err) { that._message(String((err && err.message) || err), "Warning"); });
          };
          reader.readAsArrayBuffer(file);
          return;
        }
        reader.onload = function () { that._vm().setProperty("/importText", String(reader.result || "")); };
        reader.readAsText(file);
      });
      input.click();
    },

    onRunImport: function () {
      var that = this;
      var vm = this._vm();
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var rows = this._importRows(vm.getProperty("/importText") || "");
      if (rows.length === 0) { this._message(bundle.getText("importNone"), "Warning"); return; }
      var marker = (vm.getProperty("/customProductId") || "CUSTOM_PROD").toUpperCase();
      var parts = rows.map(function (r) { return r.partNumber.trim(); }).filter(function (p) { return p.toUpperCase() !== marker; });
      vm.busyStart();
      // Products C4C does not know are not imported; the others are, and the message names what was left out.
      this._verifyParts(parts)
        .catch(function (err) { that._enrichmentFailed(err); return { unknown: [], unchecked: true }; })
        .then(function (check) {
          var bad = {};
          check.unknown.forEach(function (p) { bad[p] = true; });
          var kept = rows.filter(function (r) { return !bad[r.partNumber.trim()]; });
          if (kept.length > 0) {
            vm.setProperty("/items", that._renumber(kept));
            vm.setProperty("/hasResults", false);
            vm.setProperty("/orderTotal", "");
          }
          var missing = check.unknown;
          var missingText = missing.length > 0 ? " " + bundle.getText("importNotInSystem", [missing.length, missing.slice(0, 8).join(", ") + (missing.length > 8 ? " … +" + (missing.length - 8) : "")]) : "";
          if (kept.length > 0) {
            that.onCloseImport();
            that._message(bundle.getText("importDone", [kept.length]) + missingText, missing.length > 0 ? "Warning" : "Success");
            that._enrichFromProductMaster();
          } else {
            that._message(bundle.getText("importNone") + missingText, "Error");
          }
        })
        .finally(function () { vm.busyEnd(); });
    },

    _importRows: function (text) {
      var that = this;
      var lines = text.split(/\r?\n/).filter(function (l) { return l.trim() !== ""; });
      if (lines.length === 0) { return []; }
      var delim = lines[0].indexOf("\t") >= 0 ? "\t" : (lines[0].indexOf(";") >= 0 && lines[0].indexOf(",") < 0 ? ";" : ",");

      function parseLine(line) {
        if (delim === "\t") { return line.split("\t").map(function (s) { return s.trim(); }); }
        var out = [], cur = "", quoted = false;
        for (var i = 0; i < line.length; i++) {
          var ch = line[i];
          if (ch === '"') { quoted = !quoted; }
          else if (ch === delim && !quoted) { out.push(cur.trim()); cur = ""; }
          else { cur += ch; }
        }
        out.push(cur.trim());
        return out;
      }

      // Header names as the C4C Products tab, TSS's Excel upload template ("Standard Template" and "SAP Template" sheets) and our own
      // grid spell them. Matching ignores case, spaces and punctuation ("No.ofPicks" = "No. of picks" = "no of picks").
      var squash = function (h) { return String(h || "").toLowerCase().replace(/[^a-z0-9]/g, ""); };
      var HEADER_SOURCE = {
        itemNo: ["Line", "Line No", "Item No", "Item", "Item ID"],
        partNumber: ["Product ID", "Product", "Part Number", "PartNumber"],
        description: ["Product Description", "Description"],
        quantity: ["Quantity", "Qty"],
        uom: ["UoM", "Unit", "Quantity UoM"],
        itemType: ["Item Type", "Item Type Description", "Processing Type", "ItemTypeDesc"],
        priceUnit: ["Price/Cost Unit", "Price Cost Unit", "Price Unit", "Cost Unit", "Price per"],
        customerPartNumber: ["Customer Part Number", "Customer Part No"],
        customItemId: ["TSS Item ID", "TSS Custom Item ID", "Custom Item ID"],
        ood: ["Origin of Data", "Data Origin", "OOD"],
        warehouse: ["Warehouse ID", "Warehouse"],
        picks: ["No. of picks", "No of picks", "Picks"],
        leadTime: ["Lead Time (weeks)", "Lead Time Weeks", "Lead Time"],
        quotedLeadTime: ["Quoted Lead Time", "QuotedLeadTimeweeks", "Quoted Lead Time (weeks)"],
        additionalCost: ["Additional Cost", "Addl Cost", "Add Cost"],
        supplier: ["Supplier", "Supplier ID"],
        supplierExternalId: ["Supplier External ID", "Supplier Ext. ID", "Supplier Ext ID"],
        supplierName: ["Supplier Name"],
        supplierCountry: ["Supplier Country"],
        productCategory: ["Product Category", "Category"],
        stockClassSel: ["Stock class", "MTS/MTC"],
        pricingType: ["Pricing Type"],
        priceBreak: ["Price Break", "Price Break Flag"],
        alternativeToLine: ["Alternative to Line", "Alternative Line"],
        marginPct: ["Cal. Margin", "Cal. Margin (%)", "Margin %", "Margin", "Margin pct", "Margin percent", "Item Margin %"],
        price: ["Price", "Manual Price ZPRM"],
        cost: ["Cost amount", "Cost", "Manual Cost ZC4C"],
        currencyPrice: ["Price Currency", "Price currency", "Manual Price ZPRM Curr"],
        currencyCost: ["Cost Currency", "Manual Cost ZC4C Curr"],
        easyText: ["Easy Text to Print", "EasyTexttoPrint"],
        discountPct: ["Discount(%)", "DiscountPercentage", "ZMDI Manual Discount"],
        mtoFlag: ["MTO"],
        mtsMtcFlag: ["MTSorMTC"],
        productSubCategory: ["Product Sub Category", "ProductSubCategory"],
        expectedAnnualQty: ["Expected Annual Quantity"],
        dimensionUom: ["DimensionUOM"],
        length: ["Length"], insideDia: ["InsideDia", "Inside Diameter"], outsideDia: ["OutsideDia", "Outside Diameter"],
        thickness: ["Thickness"], width: ["Width"],
        nato: ["NATO"], militaryUse: ["MilitaryUse", "Military Use"],
        matCode: ["MatCode", "Material Code"], matType: ["MatType", "Material Type"],
        qualityCharCode: ["QualityCharCode"], lotSize: ["LotSize", "Lot Size"],
        requestedSupplierLevel: ["RequestedSupplierLevel"], initialSampling: ["InitialSampling"],
        sampleQuantity: ["SampleQuantity"], institutionalApproval: ["InstitutionalApproval"], shoreHardness: ["ShoreHardness"]
        // "Not to Use", "Line value" (calculated), "Won reason", "Quantity Available" … are left out on purpose: read nothing, send nothing
      };
      var HEADER_MAP = {};
      Object.keys(HEADER_SOURCE).forEach(function (field) { HEADER_SOURCE[field].forEach(function (h) { HEADER_MAP[squash(h)] = field; }); });
      var BOOL_FIELDS = { priceBreak: 1, mtoFlag: 1, mtsMtcFlag: 1, nato: 1, militaryUse: 1, institutionalApproval: 1 };
      var firstCells = parseLine(lines[0]).map(function (h) { return HEADER_MAP[squash(h)]; });
      var hasHeader = firstCells.some(Boolean);
      var fields = hasHeader ? firstCells : ["partNumber", "quantity"];
      var rows = [];
      for (var i = hasHeader ? 1 : 0; i < lines.length; i++) {
        var vals = parseLine(lines[i]);
        var row = that._newRow();
        var typed = {}; // what the sheet itself carried (a cell left blank keeps the app's default)
        fields.forEach(function (field, j) {
          if (!field || vals[j] === undefined || vals[j] === "") { return; }
          var value = vals[j];
          if (field === "stockClassSel") {
            value = value === "MTS" ? "MTS" : (/^non.?mts$/i.test(value) ? "NonMTS" : "");
            if (!value) { return; } // raw ERP codes stay auto — the backend normalizes via config
            row.stockClassHow = "Imported";
          }
          if (field === "itemType") {
            // "AGN - Product" / "agn" / "Product" -> the code; only C4C's known item types are taken, anything else keeps the AGN default
            var code = String(value).split(" - ")[0].trim().toUpperCase();
            var byName = { PRODUCT: "AGN", SAMPLE: "ZSMP", SERVICE: "ZSRV", TOOL: "ZTOL", KIT: "ZKIT" }[code];
            code = byName || code;
            if (["AGN", "ZCOM", "ZKIT", "ZPRB", "ZSMP", "ZSRV", "ZTOL"].indexOf(code) === -1) { return; }
            value = code;
          }
          if (field === "pricingType") { value = /price.?list/i.test(value) ? "PRICE_LIST" : "COST_PLUS"; }
          if (BOOL_FIELDS[field]) { value = /^(x|true|yes|✓|1)$/i.test(String(value).trim()); }
          if (field === "additionalCost") {
            // the template's dropdown texts or codes -> C4C's code, exactly as TSS's upload flow maps them (default 1)
            var ac = String(value).trim(), acm = /^([0-9])(\s*-.*)?$/.exec(ac);
            var acText = { "nothing to add": "0", "landed cost & markup": "1", "no landed cost and pick": "3", "landed cost & markup, no tariff": "4" }[ac.toLowerCase().replace(/\s+/g, " ")];
            value = acm ? (["0", "1", "3", "4"].indexOf(acm[1]) >= 0 ? acm[1] : "1") : (acText || "1");
          }
          if (field === "itemNo") {
            if (!/^\d+$/.test(String(value).trim())) { return; } // the template's Line = multiples of 10; the alternative-to link points at it
            value = String(Number(String(value).trim()));
          }
          if (field === "marginPct") {
            // a typed margin (0 <= m < 100, as % of the selling price) decides the price on this line, like typing it in the grid
            value = String(value).replace("%", "").replace(",", ".").trim();
            var m = Number(value);
            if (!Number.isFinite(m) || m < 0 || m >= 100) { return; }
          }
          if (field === "price" || field === "cost") { value = String(value).replace(",", ".").trim(); if (!Number.isFinite(Number(value))) { return; } }
          if (field === "currencyPrice" || field === "currencyCost") { value = String(value).trim().toUpperCase(); }
          typed[field] = true;
          row[field] = value;
        });
        // What the sheet typed decides the price, like typing it in the grid: a price wins over a margin (the engine's own rule).
        if (typed.price && Number(row.price) > 0) { row.priceBy = "PRICE"; }
        else if (typed.marginPct) { row.priceBy = "MARGIN"; row.price = ""; }
        else { row.price = ""; }
        // A cost on the sheet is an explicit manual cost; it needs its currency (the sheet's own, price currency as the fallback).
        row.currency = row.currencyCost || row.currencyPrice || "";
        delete row.currencyCost; delete row.currencyPrice;
        if (typed.cost && Number(row.cost) > 0) { row.costManual = true; } else { row.cost = ""; }
        if (typed.itemNo) { row.fromC4c = false; }
        if ((row.partNumber || "").trim()) { rows.push(row); }
      }
      return rows; // not applied here: onRunImport checks the products against C4C first
    },

    onRegionChange: function () {
      this._vm().setProperty("/hasResults", false);
    },

    onOpenAdmin: function () {
      this.getRouter().navTo("admin");
    },


    /** ⋯ menu at the start of every line: add a quantity break / an alternative (C4C's own modeling: an extra line,
     *  Price break flag + "alternative to line" pointing back at the main line), fetch kit components, remove. */
    onOpenRowMenu: function (oEvent) {
      var that = this;
      var btn = oEvent.getSource();
      var path = btn.getBindingContext("vm").getPath();
      var row = btn.getBindingContext("vm").getObject();
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      if (this._rowMenu) { this._rowMenu.destroy(); }
      var menu = new Menu();
      if (!row.parentItemNo) {
        menu.addItem(new MenuItem({ text: bundle.getText("menuAddBreak"), icon: "sap-icon://add", press: function () { that._addLinkedRow(path, "BREAK"); } }));
        menu.addItem(new MenuItem({ text: bundle.getText("menuAddAlternative"), icon: "sap-icon://duplicate", press: function () { that._addLinkedRow(path, "ALTERNATIVE"); } }));
        if (row.itemType === "ZKIT") {
          menu.addItem(new MenuItem({ text: bundle.getText("kitRefetch"), icon: "sap-icon://refresh", press: function () { that._explodeKit(that._vm().getProperty(path)); } }));
        }
        menu.addItem(new MenuItem({ text: bundle.getText("removeItem"), icon: "sap-icon://delete", startsSection: true, press: function () { that._removeRowAt(path); } }));
      } else {
        menu.addItem(new MenuItem({ text: bundle.getText("kitComponentNoRemove"), enabled: false }));
      }
      this._rowMenu = menu;
      this.getView().addDependent(menu);
      menu.openBy(btn);
    },

    /** A quantity break or an alternative of the line at `path`, placed right under it (and its other breaks). */
    _addLinkedRow: function (path, kind) {
      var vm = this._vm();
      var items = vm.getProperty("/items");
      var index = Number(path.split("/").pop());
      var from = items[index];
      // A break/alternative of a break belongs to the same MAIN line.
      var mainNo = from.alternativeToLine ? Number(from.alternativeToLine) : from.itemNo;
      var main = items.filter(function (r) { return r.itemNo === mainNo; })[0] || from;
      var row = Object.assign({}, main, {
        itemNo: 0, line: null, stale: false, status: "", confidence: "", cost: "", landedCost: "", price: "", marginPct: "", lineValue: "",
        sourceErp: "", marginNote: "", priceBy: "", costManual: false, parentItemNo: "", perKitQty: "", fromC4c: false, alternativeToLine: String(mainNo),
        priceBreak: kind === "BREAK"
      });
      if (kind === "BREAK") { row.quantity = ""; } else { row.partNumber = ""; row.description = ""; }
      // insert after the main line's last linked row
      var at = items.indexOf(main);
      items.forEach(function (r, i) { if (r === main || Number(r.alternativeToLine) === mainNo) { at = i; } });
      items.splice(at + 1, 0, row);
      vm.setProperty("/items", this._renumber(items));
      vm.setProperty("/hasResults", false);
      vm.setProperty("/orderTotal", "");
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      this._message(bundle.getText(kind === "BREAK" ? "breakAdded" : "alternativeAdded", [mainNo]), "Information");
    },

    /** Line popup (WHAT / WHERE / WHY) bound to one line; ← → step through the lines without closing it. */
    onOpenLineDetails: function (oEvent) {
      var that = this;
      var view = this.getView();
      var index = Number(oEvent.getSource().getBindingContext("vm").getPath().split("/").pop());
      if (!this._lineDialogPromise) {
        this._lineDialogPromise = Fragment.load({ id: view.getId(), name: "com.tss.pricing.c4c.view.LineDetails", controller: this })
          .then(function (dialog) { view.addDependent(dialog); return dialog; });
      }
      this._lineDialogPromise.then(function (dialog) { that._lineDialog = dialog; that._showDetailAt(index); dialog.open(); });
    },

    _showDetailAt: function (index) {
      var vm = this._vm();
      var max = vm.getProperty("/items").length - 1;
      index = Math.max(0, Math.min(index, max));
      vm.setProperty("/detailIndex", index);
      vm.setProperty("/sourcing", { loading: false, message: "", type: "Information", origins: [], reason: "" }); // asked again only when the section is opened
      this._lineDialog.bindElement({ path: "/items/" + index, model: "vm" });
    },
    /** "Where this part is sourced": asked of C4C ONLY when the user opens the section (never while lines load or are calculated),
     *  for the line shown in the popup. Stepping to another line clears it; opening again asks again for that line. */
    onSourcingExpand: function (oEvent) {
      if (!oEvent.getParameter("expand")) { return; }
      var that = this;
      var vm = this._vm();
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var row = vm.getProperty("/items/" + vm.getProperty("/detailIndex"));
      if (!row) { return; }
      var part = (row.partNumber || "").trim();
      if (!part) { vm.setProperty("/sourcing", { loading: false, message: bundle.getText("sourcingNoPart"), type: "Information", origins: [], reason: "" }); return; }
      vm.setProperty("/sourcing", { loading: true, message: "", type: "Information", origins: [], reason: "", part: part });
      this.callRest("/rest/pricing/fetchC4cPartSourcing", {
        body: { payload: { partNumber: part, ood: row.ood, warehouse: row.warehouse, supplier: row.supplier } }
      }).then(function (res) {
        // The popup may have moved to another line while C4C was answering: that answer is no longer wanted.
        var cur = vm.getProperty("/sourcing") || {};
        if (cur.part !== part) { return; }
        if (res.status !== "OK") { vm.setProperty("/sourcing", { loading: false, message: res.message || res.status, type: "Warning", origins: [], reason: "", part: part }); return; }
        var origins = res.origins || [];
        var used = origins.filter(function (o) { return o.used; })[0];
        var reason = "";
        if (row.oodNote && /→/.test(row.oodNote)) {
          var ft = row.oodNote.split("→");
          reason = bundle.getText("sourcingReasonMoved", [ft[0].trim(), ft[1].trim()]);
        } else if (used) {
          reason = bundle.getText("sourcingReasonUses", [used.ood]);
          var pref = used.warehouses.filter(function (w) { return w.preferred && w.used; })[0];
          if (pref) { reason += " " + bundle.getText("sourcingReasonPreferred", [pref.id]); }
        } else if ((row.ood || "").trim() && origins.length) {
          reason = bundle.getText("sourcingReasonNoRecord", [row.ood]);
        }
        vm.setProperty("/sourcing", { loading: false, message: origins.length ? "" : bundle.getText("sourcingNone"), type: "Information", origins: origins, reason: reason, part: part });
      }).catch(function (err) {
        vm.setProperty("/sourcing", { loading: false, message: String((err && err.message) || err), type: "Warning", origins: [], reason: "", part: part });
      });
    },
    onDetailsPrev: function () { this._showDetailAt(this._vm().getProperty("/detailIndex") - 1); },
    onDetailsNext: function () { this._showDetailAt(this._vm().getProperty("/detailIndex") + 1); },
    onCloseDetails: function () {
      if (this._lineDialog) { this._lineDialog.close(); }
    },
    onDetailsClosed: function () { this._updateWritable(); }, // runs for every way of closing (X, Escape)

    onShowTrace: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("vm");
      var row = ctx.getObject();
      if (!row.line) { return; }
      this.openTraceDialog(this.getView(), row.line);
    }
  });
});
