sap.ui.define([
  "./BaseController",
  "sap/ui/model/json/JSONModel",
  "sap/ui/model/Filter",
  "sap/ui/model/FilterOperator",
  "sap/ui/core/Fragment",
  "../util/XlsxReader",
  "../util/Tabular"
], function (BaseController, JSONModel, Filter, FilterOperator, Fragment, XlsxReader, Tabular) {
  "use strict";

  function joinSeq(arr) { return Array.isArray(arr) ? arr.join(", ") : ""; }
  function parseSeq(text) {
    var parts = String(text || "").split(",").map(function (s) { return s.trim(); }).filter(Boolean);
    return parts.length ? parts : null;
  }
  function whenToText(when) {
    if (!when) { return ""; }
    return Array.isArray(when) ? when.join(" && ") : String(when);
  }
  function textToWhen(text) {
    var trimmed = String(text || "").trim();
    if (!trimmed) { return undefined; }
    var parts = trimmed.split("&&").map(function (s) { return s.trim(); }).filter(Boolean);
    return parts.length > 1 ? parts : parts[0];
  }

  /**
   * PricingAdmin's workspace. Every edit goes through srv's saveRegionConfig, which re-runs
   * the config-model validator (schema + business rules like FACTOR-needs-basis) — a 422
   * surfaces inline, the store stays untouched, and a successful save IS the activate step
   * (new effective-dated version, old one superseded; there is no separate draft stage yet).
   * Three tabs only: Region rules (incl. version history), Suppliers, Connections.
   */
  return BaseController.extend("com.tss.pricing.c4c.controller.Admin", {

    onInit: function () {
      var today = new Date().toISOString().slice(0, 10);
      var vm = new JSONModel({
        busy: false, message: "", messageType: "Information",
        selectedRegion: "EUROPE",
        sheet: { seqDefault: "", seqMTS: "", seqNonMTS: "", stockRules: [], stockRuleDefault: "NonMTS", stockMap: [], buildUp: [], constraintCount: 0, version: "", validFrom: today, loaded: null },
        versions: [],
        connections: null,
        suppliers: { list: [], doc: null, isNew: false, versionCount: 0 },
        terms: { rows: [], count: 0, suppliers: 0, baseline: {} }
      });
      this.getView().setModel(vm, "vm");

      this.getRouter().getRoute("admin").attachPatternMatched(this._onShown, this);
      this._reloadAll();
    },

    _vm: function () { return this.getView().getModel("vm"); },

    _onShown: function () { this._reloadAll(); },

    /** Pricing rules are code: download every config document as JSON, save each kind under config/<kind>.json,
     *  commit and deploy (config/README.md). */
    onExportConfig: function () {
      var that = this;
      this.callRest("/rest/config/exportConfig").then(function (res) {
        var blob = new Blob([JSON.stringify(res.documents, null, 2)], { type: "application/json" });
        var a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "pricing-config-" + res.environment + "-" + new Date().toISOString().slice(0, 10) + ".json";
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
        that._message(that.getView().getModel("i18n").getResourceBundle().getText("exportConfigDone", [res.environment]), "Success");
      }).catch(function (err) { that._message(err.message, "Error"); });
    },

    _message: function (text, type) {
      if (text === this.SESSION_ENDED) { return; } // a 401: the sign-in prompt already says it
      this._vm().setProperty("/message", text);
      this._vm().setProperty("/messageType", type || "Information");
    },
    onCloseMessage: function () { this._message(""); },

    _reloadAll: function () {
      this._loadSheet();
      this._loadVersions();
      this._loadConnections();
      this._loadSuppliers();
      this._loadTerms();
    },

    // ---- Suppliers: freight / duty RATES per supplier x destination warehouse ----
    // Shown and typed as percentages (0.6 = 0.6 %), stored as ratios (0.006). Every save is a
    // new effective-dated version (validated server-side, provenance stamped by the server).
    _ratioToPct: function (r) {
      if (r === undefined || r === null || r === "") { return ""; }
      var n = Number(r);
      return Number.isFinite(n) ? String(parseFloat((n * 100).toPrecision(12))) : String(r);
    },
    _pctToRatio: function (p) {
      var t = String(p === undefined || p === null ? "" : p).trim();
      if (t === "") { return null; }
      var n = Number(t);
      return Number.isFinite(n) ? String(parseFloat((n / 100).toPrecision(12))) : t;
    },
    _loadSuppliers: function () {
      var vm = this._vm();
      return this.callRest("/rest/config/listSuppliers").then(function (res) {
        vm.setProperty("/suppliers/list", (res.suppliers || []).map(function (d) {
          var codes = Object.keys(d.warehouses || {});
          return { supplier: d.supplier, supplierCountry: d.supplierCountry || "", molv: d.molv === null || d.molv === undefined ? "" : String(d.molv),
            warehouseCount: codes.length, warehouseText: codes.join(", "), version: d.version };
        }));
      }).catch(function () { /* the tab shows its empty state; other tabs are unaffected */ });
    },
    onSupplierSelect: function (oEvent) {
      var item = oEvent.getParameter("listItem") || oEvent.getSource();
      var ctx = item && item.getBindingContext("vm");
      if (ctx) { this._openSupplier(ctx.getObject().supplier); }
    },
    onSupplierSearch: function (oEvent) {
      var q = String(oEvent.getParameter("newValue") !== undefined ? oEvent.getParameter("newValue") : oEvent.getParameter("query") || "").trim();
      var binding = this.byId("suppliersTable").getBinding("items");
      if (!binding) { return; }
      binding.filter(q ? [new Filter({
        filters: ["supplier", "supplierCountry", "warehouseText"].map(function (f) { return new Filter(f, FilterOperator.Contains, q); }),
        and: false
      })] : []);
    },
    formatSuppliersCount: function (text, count) { return String(text || "").replace("{0}", count || 0); },
    _supplierDialog: function () {
      var view = this.getView();
      if (!this._supplierDialogPromise) {
        this._supplierDialogPromise = Fragment.load({ id: view.getId(), name: "com.tss.pricing.c4c.view.SupplierDialog", controller: this })
          .then(function (dialog) { view.addDependent(dialog); return dialog; });
      }
      return this._supplierDialogPromise;
    },
    _showSupplierDialog: function () { return this._supplierDialog().then(function (d) { d.open(); return d; }); },
    onCloseSupplierDialog: function () { this._supplierDialog().then(function (d) { d.close(); }); },
    onSupplierDialogClosed: function () { this._vm().setProperty("/suppliers/doc", null); },
    _openSupplier: function (id) {
      var that = this;
      var vm = this._vm();
      var today = new Date().toISOString().slice(0, 10);
      return Promise.all([
        this.callRest("/rest/config/getEffectiveSupplierConfig?supplier=" + encodeURIComponent(id)),
        this.callRest("/rest/config/listSupplierConfigVersions?supplier=" + encodeURIComponent(id)).catch(function () { return { versions: [] }; })
      ]).then(function (r) {
        var d = r[0];
        var n = (r[1].versions || []).length + 1;
        vm.setProperty("/suppliers/isNew", false);
        vm.setProperty("/suppliers/doc", {
          supplier: d.supplier, supplierCountry: d.supplierCountry || "", molv: d.molv === null || d.molv === undefined ? "" : String(d.molv),
          currentVersion: d.version, version: today + "-r" + n, validFrom: today,
          warehouses: Object.keys(d.warehouses || {}).map(function (code) {
            var w = d.warehouses[code] || {};
            return { code: code, freightPct: that._ratioToPct(w.freight), dutyPct: that._ratioToPct(w.duty), tariffPct: that._ratioToPct(w.tariff) };
          })
        });
        return that._showSupplierDialog();
      }).catch(function (err) { that._message(String(err.message || err), "Error"); });
    },
    onNewSupplier: function () {
      var vm = this._vm();
      var today = new Date().toISOString().slice(0, 10);
      vm.setProperty("/suppliers/isNew", true);
      vm.setProperty("/suppliers/doc", { supplier: "", supplierCountry: "", molv: "", currentVersion: "", version: today + "-r1", validFrom: today, warehouses: [{ code: "", freightPct: "", dutyPct: "", tariffPct: "" }] });
      this._showSupplierDialog();
    },
    onAddWarehouse: function () {
      var vm = this._vm();
      var rows = vm.getProperty("/suppliers/doc/warehouses");
      rows.push({ code: "", freightPct: "", dutyPct: "", tariffPct: "" });
      vm.setProperty("/suppliers/doc/warehouses", rows);
    },
    onRemoveWarehouse: function (oEvent) {
      var vm = this._vm();
      var idx = Number(oEvent.getSource().getBindingContext("vm").getPath().split("/").pop());
      var rows = vm.getProperty("/suppliers/doc/warehouses");
      rows.splice(idx, 1);
      vm.setProperty("/suppliers/doc/warehouses", rows);
    },
    onSaveSupplier: function () {
      var that = this;
      var vm = this._vm();
      var d = vm.getProperty("/suppliers/doc");
      var id = String(d.supplier || "").trim(); // exact-match key: a stray space would create a ghost supplier
      if (!id) { this._message("Enter a supplier ID first.", "Warning"); return; }
      var warehouses = {};
      d.warehouses.forEach(function (w) {
        var code = String(w.code || "").trim();
        if (!code) { return; }
        warehouses[code] = { freight: that._pctToRatio(w.freightPct), duty: that._pctToRatio(w.dutyPct) };
        var tariff = that._pctToRatio(w.tariffPct);
        if (tariff !== null && tariff !== undefined && tariff !== "") { warehouses[code].tariff = tariff; }
      });
      var payload = { supplier: id, version: d.version, validFrom: d.validFrom || undefined, supplierCountry: String(d.supplierCountry || "").trim() || null,
        molv: String(d.molv || "").trim() || null, warehouses: warehouses };
      vm.setProperty("/busy", true);
      this.callRest("/rest/config/saveSupplierConfig", { body: { payload: payload } })
        .then(function (saved) {
          that._message(that.getView().getModel("i18n").getResourceBundle().getText("supplierSaved", [id, saved.version]), "Success");
          that.onCloseSupplierDialog();
          return Promise.all([that._loadSuppliers(), that._loadTerms()]);
        })
        .catch(function (err) { that._message(String(err.message || err), "Error"); })
        .finally(function () { vm.setProperty("/busy", false); });
    },


    // ---- Freight & duty TABLE: every supplier x destination warehouse on one sheet ----
    // Percentages as typed (0.6 = 0.6 %). Rows can be edited here, imported from Excel/CSV (merged into the table, nothing is
    // saved until Save) and exported as CSV. Save sends the whole table: a supplier whose rows changed gets a new effective-dated
    // version, an unchanged one is left alone (server: importSupplierTerms).
    _termKey: function (r) { return String(r.supplier || "").trim() + "\u0001" + String(r.warehouse || "").trim(); },
    _termSig: function (r) { return [r.supplierCountry, r.freightPct, r.dutyPct, r.tariffPct].map(function (v) { return String(v === undefined || v === null ? "" : v).trim(); }).join("|"); },

    _loadTerms: function () {
      var that = this;
      var vm = this._vm();
      return this.callRest("/rest/config/listSuppliers").then(function (res) {
        var rows = [];
        (res.suppliers || []).forEach(function (d) {
          var codes = Object.keys(d.warehouses || {});
          if (codes.length === 0) { rows.push({ supplier: d.supplier, supplierCountry: d.supplierCountry || "", warehouse: "", freightPct: "", dutyPct: "", tariffPct: "" }); }
          codes.forEach(function (code) {
            var w = d.warehouses[code] || {};
            rows.push({ supplier: d.supplier, supplierCountry: d.supplierCountry || "", warehouse: code, freightPct: that._ratioToPct(w.freight), dutyPct: that._ratioToPct(w.duty), tariffPct: that._ratioToPct(w.tariff) });
          });
        });
        rows.sort(function (a, b) { return a.supplier.localeCompare(b.supplier) || a.warehouse.localeCompare(b.warehouse); });
        var baseline = {};
        rows.forEach(function (r) { baseline[that._termKey(r)] = that._termSig(r); });
        vm.setProperty("/terms/baseline", baseline);
        vm.setProperty("/terms/rows", rows);
        that._countTerms();
      }).catch(function () { /* non-admin or backend down: the tab shows its empty state */ });
    },

    _countTerms: function () {
      var rows = this._vm().getProperty("/terms/rows") || [];
      var base = this._vm().getProperty("/terms/baseline") || {};
      var that = this;
      var names = {};
      var changed = 0;
      rows.forEach(function (r) {
        if (String(r.supplier || "").trim()) { names[String(r.supplier).trim()] = true; }
        if (base[that._termKey(r)] !== that._termSig(r)) { changed++; }
      });
      var removed = Object.keys(base).filter(function (k) { return !rows.some(function (r) { return that._termKey(r) === k; }); }).length;
      this._vm().setProperty("/terms/count", rows.length);
      this._vm().setProperty("/terms/suppliers", Object.keys(names).length);
      this._vm().setProperty("/terms/pending", changed + removed);
    },

    onTermEdited: function () { this._countTerms(); },

    formatTermsCount: function (text, count, suppliers, pending) {
      return String(text || "").replace("{0}", count || 0).replace("{1}", suppliers || 0).replace("{2}", pending || 0);
    },

    onTermSearch: function (oEvent) {
      var q = String(oEvent.getParameter("newValue") !== undefined ? oEvent.getParameter("newValue") : oEvent.getParameter("query") || "").trim();
      var binding = this.byId("termsTable").getBinding("items");
      binding.filter(q ? new Filter({ filters: [
        new Filter("supplier", FilterOperator.Contains, q), new Filter("warehouse", FilterOperator.Contains, q), new Filter("supplierCountry", FilterOperator.Contains, q)
      ], and: false }) : []);
    },

    onAddTermRow: function () {
      var vm = this._vm();
      var rows = vm.getProperty("/terms/rows");
      rows.unshift({ supplier: "", supplierCountry: "", warehouse: "", freightPct: "", dutyPct: "", tariffPct: "" });
      vm.setProperty("/terms/rows", rows);
      this._countTerms();
    },

    onRemoveTermRow: function (oEvent) {
      var vm = this._vm();
      var row = oEvent.getSource().getBindingContext("vm").getObject();
      var rows = vm.getProperty("/terms/rows");
      rows.splice(rows.indexOf(row), 1);
      vm.setProperty("/terms/rows", rows);
      this._countTerms();
    },

    onExportTerms: function () {
      var rows = [["Supplier", "Supplier country", "Warehouse", "Freight %", "Duty %", "Tariff %"]].concat((this._vm().getProperty("/terms/rows") || []).map(function (r) {
        return [r.supplier, r.supplierCountry, r.warehouse, r.freightPct, r.dutyPct, r.tariffPct];
      }));
      var blob = new Blob(["﻿" + Tabular.toCsv(rows)], { type: "text/csv;charset=utf-8" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "freight-duty-terms-" + new Date().toISOString().slice(0, 10) + ".csv";
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    },

    onImportTerms: function () {
      var that = this;
      var input = document.createElement("input");
      input.type = "file";
      input.accept = ".xlsx,.csv,.txt,.tsv";
      input.addEventListener("change", function () {
        var file = input.files && input.files[0];
        if (!file) { return; }
        var reader = new FileReader();
        var done = function (cells) { that._mergeTermRows(cells, file.name); };
        if (/\.xlsx$/i.test(file.name)) {
          reader.onload = function () {
            XlsxReader.read(reader.result).then(function (sheets) {
              var chosen = sheets.find(function (s) {
                var head = (s.rows.find(function (r) { return r && r.some(function (c) { return String(c || "").trim() !== ""; }); }) || []).map(Tabular.squash);
                return head.indexOf("supplier") >= 0 && head.some(function (h) { return h.indexOf("warehouse") === 0; });
              });
              if (!chosen) { throw new Error(that.getView().getModel("i18n").getResourceBundle().getText("termsNoSheet")); }
              done(chosen.rows);
            }).catch(function (err) { that._message(String((err && err.message) || err), "Warning"); });
          };
          reader.readAsArrayBuffer(file);
        } else {
          reader.onload = function () { done(Tabular.parse(String(reader.result || ""))); };
          reader.readAsText(file);
        }
      });
      input.click();
    },

    /** Rows of cells (header first) -> merged into the table by supplier + warehouse; nothing is saved yet. */
    _mergeTermRows: function (cells, fileName) {
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var vm = this._vm();
      var headerAt = cells.findIndex(function (r) { return r && r.some(function (c) { return String(c || "").trim() !== ""; }); });
      var head = (cells[headerAt] || []).map(Tabular.squash);
      var col = function () {
        for (var a = 0; a < arguments.length; a++) { var i = head.indexOf(arguments[a]); if (i >= 0) { return i; } }
        return -1;
      };
      var cSup = col("supplier", "supplierid"), cCountry = col("suppliercountry", "country"), cWh = col("warehouse", "warehouseid", "warehousecode");
      var cF = col("freight", "freightpct", "freightpercent"), cD = col("duty", "dutypct", "dutypercent"), cT = col("tariff", "tariffpct", "tariffpercent");
      if (cSup < 0 || cWh < 0 || cF < 0 || cD < 0) { this._message(bundle.getText("termsNoColumns"), "Warning"); return; }
      var rows = vm.getProperty("/terms/rows") || [];
      var byKey = {};
      var that = this;
      rows.forEach(function (r) { byKey[that._termKey(r)] = r; });
      var added = 0, changed = 0, same = 0, read = 0;
      cells.slice(headerAt + 1).forEach(function (c) {
        var supplier = String(c[cSup] === undefined ? "" : c[cSup]).trim();
        if (!supplier) { return; }
        read++;
        var incoming = { supplier: supplier, supplierCountry: cCountry >= 0 ? String(c[cCountry] === undefined ? "" : c[cCountry]).trim() : "",
          warehouse: String(c[cWh] === undefined ? "" : c[cWh]).trim(), freightPct: String(c[cF] === undefined ? "" : c[cF]).trim(), dutyPct: String(c[cD] === undefined ? "" : c[cD]).trim(),
          tariffPct: cT >= 0 ? String(c[cT] === undefined ? "" : c[cT]).trim() : undefined };
        var key = that._termKey(incoming);
        var hit = byKey[key];
        if (!hit) { if (incoming.tariffPct === undefined) { incoming.tariffPct = ""; } rows.push(incoming); byKey[key] = incoming; added++; return; }
        if (!incoming.supplierCountry) { incoming.supplierCountry = hit.supplierCountry; }
        if (incoming.tariffPct === undefined) { incoming.tariffPct = hit.tariffPct; } // a sheet without a tariff column leaves tariffs alone
        if (that._termSig(hit) === that._termSig(incoming)) { same++; return; }
        hit.supplierCountry = incoming.supplierCountry; hit.freightPct = incoming.freightPct; hit.dutyPct = incoming.dutyPct; hit.tariffPct = incoming.tariffPct;
        changed++;
      });
      vm.setProperty("/terms/rows", rows);
      this._countTerms();
      this._message(bundle.getText("termsImported", [read, fileName, added, changed, same]), read ? "Information" : "Warning");
    },

    onSaveTerms: function () {
      var that = this;
      var vm = this._vm();
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var rows = (vm.getProperty("/terms/rows") || []).filter(function (r) { return String(r.supplier || "").trim(); });
      if (rows.length === 0) { this._message(bundle.getText("termsNothing"), "Warning"); return; }
      vm.setProperty("/busy", true);
      this.callRest("/rest/config/importSupplierTerms", { body: { payload: { rows: rows } } })
        .then(function (res) {
          that._message(bundle.getText("termsSaved", [res.created, (res.unchanged || []).length]), "Success");
          return Promise.all([that._loadTerms(), that._loadSuppliers()]);
        })
        .catch(function (err) { that._message(String((err && err.message) || err), "Error"); })
        .finally(function () { vm.setProperty("/busy", false); });
    },

    _loadConnections: function () {
      var that = this;
      this.callRest("/rest/config/getConnections")
        .then(function (conn) {
          conn.api6.sourceRows = Object.keys(conn.api6.costSources || {}).map(function (system) {
            var src = conn.api6.costSources[system];
            return { system: system, kind: src.kind, path: src.endpoint || "", ood: src.originOfData || "", currency: src.currency || "", appliesTo: src.appliesTo || "", requestorId: src.requestorId || "" };
          });
          conn.api6.kitRows = Object.keys(conn.api6.kitEndpoints || {}).map(function (ood) {
            return { ood: ood, path: conn.api6.kitEndpoints[ood] };
          });
          conn.c4c.fieldRows = Object.keys(conn.c4c.fieldMap || {})
            .filter(function (key) { return typeof conn.c4c.fieldMap[key] === "string"; })
            .map(function (key) { return { ours: key, theirs: conn.c4c.fieldMap[key] }; });
          conn.newVersion = "";
          that._vm().setProperty("/connections", conn);
        })
        .catch(function () { /* non-admin or backend down — tab simply stays empty */ });
    },

    onAddSource: function () {
      var rows = this._vm().getProperty("/connections/api6/sourceRows") || [];
      rows.push({ system: "", kind: "ITEM_COSTS", path: "", ood: "", currency: "", appliesTo: "", requestorId: "" });
      this._vm().setProperty("/connections/api6/sourceRows", rows);
    },

    onRemoveSource: function (oEvent) {
      var index = Number(oEvent.getSource().getBindingContext("vm").getPath().split("/").pop());
      var rows = this._vm().getProperty("/connections/api6/sourceRows");
      rows.splice(index, 1);
      this._vm().setProperty("/connections/api6/sourceRows", rows);
    },

    onAddKitEndpoint: function () {
      var rows = this._vm().getProperty("/connections/api6/kitRows") || [];
      rows.push({ ood: "", path: "" });
      this._vm().setProperty("/connections/api6/kitRows", rows);
    },

    onRemoveKitEndpoint: function (oEvent) {
      var index = Number(oEvent.getSource().getBindingContext("vm").getPath().split("/").pop());
      var rows = this._vm().getProperty("/connections/api6/kitRows");
      rows.splice(index, 1);
      this._vm().setProperty("/connections/api6/kitRows", rows);
    },

    /** Endpoints/paths/field names only — the schema server-side rejects anything that
     *  could smuggle a credential into config. A save is a new version, applied to the
     *  very next outbound call (no restart). */
    onSaveConnections: function () {
      var that = this;
      var vm = this._vm();
      var conn = vm.getProperty("/connections");
      if (!conn) { return; }

      var costSources = {};
      (conn.api6.sourceRows || []).forEach(function (row) {
        var name = (row.system || "").trim();
        var isCall = row.kind === "PRICE_CALL"; // answered by the older price call: no path of its own
        if (!name || (!isCall && !(row.path || "").trim())) { return; }
        var src = { kind: row.kind || "ITEM_COSTS" };
        if (!isCall) { src.endpoint = row.path.trim(); }
        if (src.kind === "ITEM_COSTS" && (row.ood || "").trim()) { src.originOfData = row.ood.trim(); }
        if ((row.currency || "").trim()) { src.currency = row.currency.trim().toUpperCase(); }
        if ((row.requestorId || "").trim()) { src.requestorId = row.requestorId.trim(); }
        if (row.appliesTo === "MTS" || row.appliesTo === "NonMTS") { src.appliesTo = row.appliesTo; }
        costSources[name] = src;
      });
      var kitEndpoints = {};
      (conn.api6.kitRows || []).forEach(function (row) {
        if ((row.ood || "").trim() && (row.path || "").trim()) { kitEndpoints[row.ood.trim()] = row.path.trim(); }
      });
      var fieldMap = {};
      (conn.c4c.fieldRows || []).forEach(function (row) {
        if ((row.theirs || "").trim()) { fieldMap[row.ours] = row.theirs.trim(); }
      });

      var payload = {
        version: (conn.newVersion || "").trim() || undefined,
        api6: {
          mode: conn.api6.mode || "recorded",
          baseUrl: (conn.api6.baseUrl || "").trim() || null,
          costSources: costSources,
          legacyPriceCall: conn.api6.legacyPriceCall !== false,
          kitEndpoint: (conn.api6.kitEndpoint || "").trim() || null,
          kitRequestorId: (conn.api6.kitRequestorId || "").trim() || null,
          kitEndpoints: kitEndpoints,
          priceListEndpoint: (conn.api6.priceListEndpoint || "").trim() || null,
          biPriceListEndpoint: (conn.api6.biPriceListEndpoint || "").trim() || null,
          // The rest of the request mapping is not edited here — passed through so a save never drops it;
          // only the default item type is editable (it decides whether the gateway finds a cost).
          requestMapping: Object.assign({}, conn.api6.requestMapping || {}, { defaultItemTypeDesc: String(conn.api6.itemTypeDesc === undefined ? "" : conn.api6.itemTypeDesc).trim() }),
        },
        c4c: {
          url: (conn.c4c.url || "").trim() || null,
          servicePath: (conn.c4c.servicePath || "").trim() || null,
          fieldMap: fieldMap,
        },
      };

      vm.setProperty("/busy", true);
      this.callRest("/rest/config/saveConnections", { body: { payload: payload } })
        .then(function (saved) {
          that._message(that.getView().getModel("i18n").getResourceBundle().getText("connectionsSaved", [saved.version]), "Success");
          that._loadConnections();
        })
        .catch(function (err) { that._message(String(err.message || err), "Error"); })
        .finally(function () { vm.setProperty("/busy", false); });
    },

    onRegionSelect: function () {
      this._loadSheet();
      this._loadVersions();
    },

    _loadSheet: function () {
      var that = this;
      var vm = this._vm();
      var region = vm.getProperty("/selectedRegion");
      vm.setProperty("/busy", true);
      this.callRest("/rest/config/getEffectiveConfig?region=" + region + "&salesOrg=*")
        .then(function (config) {
          var seq = config.costAccessSequence;
          var isObj = seq && !Array.isArray(seq);
          var today = new Date().toISOString().slice(0, 10);
          vm.setProperty("/sheet", {
            loaded: config,
            seqDefault: isObj ? joinSeq(seq["*"]) : joinSeq(seq),
            seqMTS: isObj ? joinSeq(seq.MTS) : "",
            seqNonMTS: isObj ? joinSeq(seq.NonMTS) : "",
            buildUp: (config.buildUp || []).map(function (el) {
              return {
                id: el.id, type: el.type,
                rate: el.rate !== undefined ? String(el.rate) : "",
                rateRef: el.rateRef || "",
                amount: el.amount !== undefined ? String(el.amount) : "",
                amountRef: el.amountRef || "",
                basisText: Array.isArray(el.basis) ? el.basis.join(", ") : (el.basis || ""),
                whenText: whenToText(el.when),
                afterMargin: el.afterMargin === true,
                ruleField: el.ruleField || "",
                ruleFieldLabel: el.ruleField ? (that.getView().getModel("i18n").getResourceBundle().getText("ruleFromTable") + ": " + ({ landedCostPct: "freight & duty %", markupPct: "markup %", extraFactorPct: "extra factor %" }[el.ruleField] || el.ruleField)) : "",
                _orig: el
              };
            }),
            // RULE TABLE (decision table): one row = one scenario; blue columns = when it applies, orange = what it gives.
            // optional calculations a region can switch on (supplier MOV on the cost, quoted lead time)
            // EXCEPTIONS: what only this region needs (aerospace), kept in one group of the configuration; shown here, kept untouched on save
            exceptionsText: (function () {
              var ex = config.exceptions;
              if (!ex) { return ""; }
              var parts = [];
              if ((ex.steps || []).length) { parts.push("Charges: " + ex.steps.map(function (s) { return s.id; }).join(", ")); }
              if ((ex.supplierTerms || []).length) { parts.push("Own supplier terms: " + ex.supplierTerms.length); }
              if (ex.costMinimum) { parts.push("Minimum order value on the cost"); }
              if (ex.leadTime) { parts.push("Quoted lead time"); }
              if (ex.fixedPriceUnit !== undefined) { parts.push("Fixed price unit " + ex.fixedPriceUnit); }
              if ((ex.constraints || []).length) { parts.push("Order rules: " + ex.constraints.map(function (x) { return x.id; }).join(", ")); }
              if ((ex.marginRules || []).length) { parts.push("Margin rules: " + ex.marginRules.map(function (x) { return x.id; }).join(", ")); }
              return parts.join(" · ");
            }()),
            costMinMin: config.costMinimum && config.costMinimum.min !== undefined ? String(config.costMinimum.min) : "",
            costMinRef: (config.costMinimum && config.costMinimum.minRef) || "",
            ltOn: !!config.leadTime,
            ltBaseField: (config.leadTime && config.leadTime.baseField) || "",
            ltRoundUp: !!(config.leadTime && config.leadTime.roundUp),
            ltAdds: ((config.leadTime && config.leadTime.addWeeks) || []).map(function (a) {
              var kind = a.weeks !== undefined ? "weeks" : (a.itemField ? "itemField" : "weeksRef");
              return { label: a.label || "", kind: kind, value: String(a[kind]), whenText: whenToText(a.when) };
            }),
            hasRuleTable: !!config.ruleTable,
            // a condition column is shown only when some rule of this region uses it; "Condition" in the toolbar shows the others
            showCond: (function () {
              var flags = {};
              ["ood", "warehouse", "stockClass", "supplierCountry", "supplier", "salesTerritory", "productCategory", "segment", "salesOrg", "itemType"].forEach(function (k) {
                flags[k] = ((config.ruleTable && config.ruleTable.rows) || []).some(function (r) { return !!(r.when && r.when[k]); });
              });
              return flags;
            }()),
            // only the result columns the region's steps really read are shown (Europe's freight and duty come from the supplier, so no freight column there)
            showFd: (config.buildUp || []).some(function (el) { return el.ruleField === "landedCostPct"; }),
            showMarkup: (config.buildUp || []).some(function (el) { return el.ruleField === "markupPct"; }),
            showExtra: (config.buildUp || []).some(function (el) { return el.ruleField === "extraFactorPct"; }),
            showPick: (config.buildUp || []).some(function (el) { return JSON.stringify(el.when || "").indexOf("rule.pick") >= 0; }),
            showFreight: (config.buildUp || []).some(function (el) { return JSON.stringify(el.when || "").indexOf("rule.freight") >= 0; }),
            showDuty: (config.buildUp || []).some(function (el) { return JSON.stringify(el.when || "").indexOf("rule.duty") >= 0; }),
            showTariff: (config.buildUp || []).some(function (el) { return JSON.stringify(el.when || "").indexOf("rule.tariff") >= 0; }),
            ruleRows: ((config.ruleTable && config.ruleTable.rows) || []).map(function (r) {
              var w = r.when || {};
              var res = r.result || {};
              var pct = function (v) { return v === undefined || v === null ? "" : String(v); };
              return {
                no: String(r.no), active: r.active !== false, description: r.description || "",
                ood: w.ood || "", warehouse: w.warehouse || "", stockClass: w.stockClass || "", supplierCountry: w.supplierCountry || "",
                supplier: w.supplier || "", salesTerritory: w.salesTerritory || "", productCategory: w.productCategory || "",
                segment: w.segment || "", salesOrg: w.salesOrg || "", itemType: w.itemType || "",
                landedCostPct: pct(res.landedCostPct), markupPct: pct(res.markupPct), extraFactorPct: pct(res.extraFactorPct),
                extraFactorLabel: res.extraFactorLabel || "", pick: res.pick === true,
                freight: res.freight === true, duty: res.duty === true, tariff: res.tariff === true
              };
            }),
            // RULES TABLES: a factor whose rate depends on conditions lists rows; the first row that holds decides the rate.
            ruleTables: (config.buildUp || []).filter(function (el) { return Array.isArray(el.rules); }).map(function (el) {
              return {
                stepId: el.id,
                rules: el.rules.map(function (r) {
                  return { id: r.id || "", label: r.label || "", whenText: whenToText(r.when), ratePct: that._ratioToPct(r.rate), rateRef: r.rateRef || "" };
                })
              };
            }),
            // ORDER RULES (MOLV) with a rules table: minimum order line value per supplier / category, in its own currency.
            molvTables: (config.constraints || []).filter(function (k) { return Array.isArray(k.rules); }).map(function (k) {
              return {
                stepId: k.id,
                rules: k.rules.map(function (r) {
                  return { id: r.id || "", label: r.label || "", whenText: whenToText(r.when), min: r.min === undefined ? "" : String(r.min), currency: r.currency || "" };
                })
              };
            }),
            // MINIMUM ORDER VALUE (MOLV) behaviour per rule: raise the price or the quantity, what it is checked on, and whether the line is priced again at the new quantity.
            floorRules: (config.constraints || []).filter(function (k) { return k.kind === "FLOOR"; }).map(function (k) {
              return { id: k.id, whenText: whenToText(k.when), mode: k.mode === "QUANTITY" ? "QUANTITY" : "PRICE", on: k.on === "SELL_PRICE" ? "SELL_PRICE" : "COST", reprice: !!k.repriceAtNewQuantity };
            }),
            // STOCK TYPE: how a part becomes MTS / Non-MTS. Rules (origin of data + strategy group) first, then the raw ERP code map.
            stockRules: ((config.stockClassRules && config.stockClassRules.rules) || []).map(function (r) { return { ood: r.ood, strategyCode: r.strategyCode, stockClass: r.stockClass }; }),
            stockRuleDefault: (config.stockClassRules && config.stockClassRules.default) || "NonMTS",
            stockMap: Object.keys(config.stockClassMap || {}).map(function (raw) { return { raw: raw, stockClass: config.stockClassMap[raw] }; }),
            constraintCount: (config.constraints || []).length,
            version: today + "-r1",
            validFrom: today
          });
        })
        .catch(function (err) { that._message(String(err.message || err), "Error"); })
        .finally(function () { vm.setProperty("/busy", false); });
    },

    _loadVersions: function () {
      var that = this;
      var region = this._vm().getProperty("/selectedRegion");
      this.callRest("/rest/config/listVersions?region=" + region + "&salesOrg=*")
        .then(function (res) {
          that._vm().setProperty("/versions", (res.versions || []).map(function (v) {
            var p = v.provenance || {};
            return {
              version: v.version, status: v.status, validFrom: v.validFrom || "", validTo: v.validTo,
              authoredBy: p.authoredBy || p.approvedBy || "", authoredAt: (p.authoredAt || "").slice(0, 19).replace("T", " "),
              source: p.source || ""
            };
          }));
        })
        .catch(function () { that._vm().setProperty("/versions", []); });
    },

    onAddStockRule: function () {
      var rows = this._vm().getProperty("/sheet/stockRules");
      rows.push({ ood: "", strategyCode: "", stockClass: "MTS" });
      this._vm().setProperty("/sheet/stockRules", rows);
    },
    onRemoveStockRule: function (oEvent) {
      var index = Number(oEvent.getSource().getBindingContext("vm").getPath().split("/").pop());
      var rows = this._vm().getProperty("/sheet/stockRules");
      rows.splice(index, 1);
      this._vm().setProperty("/sheet/stockRules", rows);
    },
    onAddStockMap: function () {
      var rows = this._vm().getProperty("/sheet/stockMap");
      rows.push({ raw: "", stockClass: "NonMTS" });
      this._vm().setProperty("/sheet/stockMap", rows);
    },
    onRemoveStockMap: function (oEvent) {
      var index = Number(oEvent.getSource().getBindingContext("vm").getPath().split("/").pop());
      var rows = this._vm().getProperty("/sheet/stockMap");
      rows.splice(index, 1);
      this._vm().setProperty("/sheet/stockMap", rows);
    },

    onAddStep: function () {
      var buildUp = this._vm().getProperty("/sheet/buildUp");
      buildUp.push({ id: "", type: "ADDER", rate: "", rateRef: "", amount: "", amountRef: "", basisText: "", whenText: "", _orig: null });
      this._vm().setProperty("/sheet/buildUp", buildUp);
      this._openStep("/sheet/buildUp/" + (buildUp.length - 1));
    },

    // ---- charges: a read-only list; the editor opens in a dialog ----
    _text: function (key, args) { return this.getView().getModel("i18n").getResourceBundle().getText(key, args); },
    formatStepName: function (id) { return String(id || "").replace(/_/g, " "); },
    formatStepType: function (type) {
      return this._text({ BASE: "typeBase", FACTOR: "typeFactor", ADDER: "typeAdder", PER_LINE: "typePerLine" }[type] || "typeBase");
    },
    formatStepValue: function (type, rate, rateRef, amount, amountRef, ruleLabel, basis) {
      if (type === "BASE") { return this._text("stepValCost"); }
      var pctText = "";
      if (ruleLabel) { pctText = ruleLabel; }
      else if (rate !== "" && rate !== undefined && Number.isFinite(Number(rate))) { pctText = String(parseFloat((Number(rate) * 100).toPrecision(10))) + " %"; }
      else if (rateRef) { pctText = this._text("stepValField", [rateRef]); }
      var amtText = "";
      if (amount !== "" && amount !== undefined) { amtText = String(amount); }
      else if (amountRef) { amtText = this._text("stepValField", [amountRef]); }
      if (type === "FACTOR") { return basis && pctText ? this._text("stepOfBasis", [pctText, String(basis).replace(/_/g, " ")]) : pctText; }
      return amtText ? this._text(type === "PER_LINE" ? "stepPerOrder" : "stepPerPiece", [amtText]) : "";
    },
    _openStep: function (path) {
      var view = this.getView();
      if (!this._stepDialogPromise) {
        this._stepDialogPromise = Fragment.load({ id: view.getId(), name: "com.tss.pricing.c4c.view.StepDialog", controller: this })
          .then(function (d) { view.addDependent(d); return d; });
      }
      return this._stepDialogPromise.then(function (d) { d.bindElement({ path: path, model: "vm" }); d.open(); });
    },
    onEditStep: function (oEvent) { this._openStep(oEvent.getSource().getBindingContext("vm").getPath()); },
    onCloseStepDialog: function () { this._stepDialogPromise.then(function (d) { d.close(); }); },

    // ---- version history: a dialog, not a card ----
    onShowVersions: function () {
      var view = this.getView();
      if (!this._versionDialogPromise) {
        this._versionDialogPromise = Fragment.load({ id: view.getId(), name: "com.tss.pricing.c4c.view.VersionDialog", controller: this })
          .then(function (d) { view.addDependent(d); return d; });
      }
      return this._versionDialogPromise.then(function (d) { d.open(); });
    },
    onCloseVersionDialog: function () { this._versionDialogPromise.then(function (d) { d.close(); }); },

    // ---- Freight/duty rows open the supplier's details (minimum order value, country, remove warehouses) ----
    onOpenSupplierFromTerm: function (oEvent) {
      var row = oEvent.getSource().getBindingContext("vm").getObject();
      var id = String(row.supplier || "").trim();
      if (id) { this._openSupplier(id); }
    },

    onAddLeadTimeRow: function () {
      var rows = this._vm().getProperty("/sheet/ltAdds");
      rows.push({ label: "", kind: "weeks", value: "", whenText: "" });
      this._vm().setProperty("/sheet/ltAdds", rows);
    },
    onRemoveLeadTimeRow: function (oEvent) {
      var rows = this._vm().getProperty("/sheet/ltAdds");
      rows.splice(Number(oEvent.getSource().getBindingContext("vm").getPath().split("/").pop()), 1);
      this._vm().setProperty("/sheet/ltAdds", rows);
    },
    onRemoveStep: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("vm");
      var index = Number(ctx.getPath().split("/").pop());
      var buildUp = this._vm().getProperty("/sheet/buildUp");
      buildUp.splice(index, 1);
      this._vm().setProperty("/sheet/buildUp", buildUp);
    },

    // ---- rule table (one row per scenario): add / remove / reorder; the first ACTIVE row that fits a line decides ----
    _ruleRowIndex: function (oEvent) {
      return Number(oEvent.getSource().getBindingContext("vm").getPath().split("/").pop());
    },
    onShowCond: function (oEvent) {
      var key = oEvent.getParameter("item").data("cond");
      if (key) { this._vm().setProperty("/sheet/showCond/" + key, true); }
    },

    onAddRuleRow: function () {
      var rows = this._vm().getProperty("/sheet/ruleRows");
      // the system gives every new rule the next number nobody uses in this region (the number is never typed, so it can never be used twice)
      var next = rows.reduce(function (max, r) { var n = Number(r.no); return Number.isFinite(n) && n > max ? n : max; }, 0) + 1;
      rows.push({ no: String(next), active: true, description: "", ood: "", warehouse: "", stockClass: "", supplierCountry: "", supplier: "", salesTerritory: "", productCategory: "", segment: "", salesOrg: "", itemType: "",
        landedCostPct: "", markupPct: "", extraFactorPct: "", extraFactorLabel: "", pick: false, freight: false, duty: false, tariff: false });
      this._vm().setProperty("/sheet/ruleRows", rows);
    },
    onCopyRuleRow: function (oEvent) {
      // a copy sits right under the original with the next free number; edit what differs. A copy is checked AFTER the original,
      // so it only wins where the original does not fit: move it up if it should be checked first.
      var rows = this._vm().getProperty("/sheet/ruleRows");
      var i = this._ruleRowIndex(oEvent);
      var next = rows.reduce(function (max, r) { var n = Number(r.no); return Number.isFinite(n) && n > max ? n : max; }, 0) + 1;
      var copy = JSON.parse(JSON.stringify(rows[i]));
      copy.no = String(next);
      copy.description = copy.description ? copy.description + " (copy)" : "(copy)";
      rows.splice(i + 1, 0, copy);
      this._vm().setProperty("/sheet/ruleRows", rows);
      this._message(this.getView().getModel("i18n").getResourceBundle().getText("ruleCopied", [rows[i].no, next]), "Information");
    },
    onRemoveRuleRow: function (oEvent) {
      var rows = this._vm().getProperty("/sheet/ruleRows");
      rows.splice(this._ruleRowIndex(oEvent), 1);
      this._vm().setProperty("/sheet/ruleRows", rows);
    },
    onMoveRuleRowUp: function (oEvent) {
      var rows = this._vm().getProperty("/sheet/ruleRows");
      var i = this._ruleRowIndex(oEvent);
      if (i > 0) { rows.splice(i - 1, 0, rows.splice(i, 1)[0]); this._vm().setProperty("/sheet/ruleRows", rows); }
    },
    onMoveRuleRowDown: function (oEvent) {
      var rows = this._vm().getProperty("/sheet/ruleRows");
      var i = this._ruleRowIndex(oEvent);
      if (i < rows.length - 1) { rows.splice(i + 1, 0, rows.splice(i, 1)[0]); this._vm().setProperty("/sheet/ruleRows", rows); }
    },

    // ---- rules tables: add / remove / reorder rows (order matters: the first row that holds wins) ----
    _ruleRows: function (oEvent) {
      var ctx = oEvent.getSource().getBindingContext("vm");
      var parts = ctx.getPath().split("/"); // /sheet/ruleTables/<t>/rules/<r>
      var tablePath = parts.slice(0, 4).join("/");
      return { tablePath: tablePath, index: Number(parts[5]), rules: this._vm().getProperty(tablePath + "/rules") };
    },
    onAddRule: function (oEvent) {
      var path = oEvent.getSource().getBindingContext("vm").getPath();
      var rules = this._vm().getProperty(path + "/rules");
      rules.push({ id: "", label: "", whenText: "", ratePct: "", rateRef: "", min: "", currency: "" });
      this._vm().setProperty(path + "/rules", rules);
    },
    onRemoveRule: function (oEvent) {
      var r = this._ruleRows(oEvent);
      r.rules.splice(r.index, 1);
      this._vm().setProperty(r.tablePath + "/rules", r.rules);
    },
    onMoveRuleUp: function (oEvent) {
      var r = this._ruleRows(oEvent);
      if (r.index > 0) { r.rules.splice(r.index - 1, 0, r.rules.splice(r.index, 1)[0]); this._vm().setProperty(r.tablePath + "/rules", r.rules); }
    },
    onMoveRuleDown: function (oEvent) {
      var r = this._ruleRows(oEvent);
      if (r.index < r.rules.length - 1) { r.rules.splice(r.index + 1, 0, r.rules.splice(r.index, 1)[0]); this._vm().setProperty(r.tablePath + "/rules", r.rules); }
    },

    onSaveSheet: function () {
      var that = this;
      var vm = this._vm();
      var sheet = vm.getProperty("/sheet");
      var loaded = sheet.loaded;
      if (!loaded) { return; }

      // Copy-forward: start from the loaded config, replace what the sheet edits. A save is
      // always a brand-new effective-dated version — never an in-place mutation.
      var seqDefault = parseSeq(sheet.seqDefault);
      var seqMTS = parseSeq(sheet.seqMTS);
      var seqNonMTS = parseSeq(sheet.seqNonMTS);
      var costAccessSequence;
      if (seqMTS || seqNonMTS) {
        costAccessSequence = {};
        if (seqMTS) { costAccessSequence.MTS = seqMTS; }
        if (seqNonMTS) { costAccessSequence.NonMTS = seqNonMTS; }
        if (seqDefault) { costAccessSequence["*"] = seqDefault; }
      } else if (seqDefault) {
        costAccessSequence = seqDefault;
      }

      var doc = Object.assign({}, loaded, {
        version: (sheet.version || "").trim(),
        validFrom: (sheet.validFrom || "").trim() || undefined,
        validTo: null,
        buildUp: sheet.buildUp.map(function (row) {
          var el = Object.assign({}, row._orig || {});
          el.id = (row.id || "").trim();
          el.type = row.type;
          ["rate", "rateRef", "amount", "amountRef"].forEach(function (key) {
            var value = (row[key] || "").trim();
            if (value) { el[key] = value; } else { delete el[key]; }
          });
          var basis = parseSeq(row.basisText);
          if (basis) { el.basis = basis; } else { delete el.basis; }
          var when = textToWhen(row.whenText);
          if (when !== undefined) { el.when = when; } else { delete el.when; }
          if (row.afterMargin && (row.type === "ADDER" || row.type === "PER_LINE")) { el.afterMargin = true; } else { delete el.afterMargin; }
          // A step with a rules table takes its rate from the rows (the single rate cell stays empty).
          var table = (sheet.ruleTables || []).filter(function (t) { return t.stepId === row.id; })[0];
          if (table) {
            el.rules = table.rules.map(function (r) {
              var rule = {};
              if ((r.rateRef || "").trim()) { rule.rateRef = r.rateRef.trim(); } else { rule.rate = that._pctToRatio(r.ratePct); }
              if ((r.id || "").trim()) { rule.id = r.id.trim(); }
              if ((r.label || "").trim()) { rule.label = r.label.trim(); }
              var w = textToWhen(r.whenText);
              if (w !== undefined) { rule.when = w; }
              return rule;
            });
            delete el.rate; delete el.rateRef;
          }
          return el;
        })
      });
      // optional calculations (off = the field is left out again)
      var cmMin = String(sheet.costMinMin || "").trim();
      var cmRef = String(sheet.costMinRef || "").trim();
      if (cmMin || cmRef) { doc.costMinimum = cmMin ? { min: cmMin } : { minRef: cmRef }; } else { delete doc.costMinimum; }
      if (sheet.ltOn) {
        var lt = { addWeeks: (sheet.ltAdds || []).filter(function (a) { return String(a.value || "").trim(); }).map(function (a) {
          var add = {};
          if ((a.label || "").trim()) { add.label = a.label.trim(); }
          add[a.kind] = String(a.value).trim();
          var w = textToWhen(a.whenText);
          if (w !== undefined) { add.when = w; }
          return add;
        }) };
        if ((sheet.ltBaseField || "").trim()) { lt.baseField = sheet.ltBaseField.trim(); }
        if (sheet.ltRoundUp) { lt.roundUp = true; }
        doc.leadTime = lt;
      } else { delete doc.leadTime; }
      // order rules: carried forward, with their MOLV rows as edited here
      doc.constraints = (loaded.constraints || []).map(function (k) {
        var table = (sheet.molvTables || []).filter(function (t) { return t.stepId === k.id; })[0];
        var floor = (sheet.floorRules || []).filter(function (f) { return f.id === k.id; })[0];
        var out = Object.assign({}, k);
        if (floor) {
          // price mode = no field (the default); the quantity-only options are dropped again when the rule goes back to price mode
          if (floor.mode === "QUANTITY") { out.mode = "QUANTITY"; } else { delete out.mode; }
          if (floor.on === "SELL_PRICE") { out.on = "SELL_PRICE"; } else { delete out.on; }
          if (floor.mode === "QUANTITY" && floor.reprice) { out.repriceAtNewQuantity = true; } else { delete out.repriceAtNewQuantity; }
        }
        if (!table) { return out; }
        out.rules = table.rules.map(function (r) {
          var rule = { min: String(r.min === undefined || r.min === null ? "" : r.min).trim().replace(",", ".") };
          if ((r.id || "").trim()) { rule.id = r.id.trim(); }
          if ((r.label || "").trim()) { rule.label = r.label.trim(); }
          var w = textToWhen(r.whenText);
          if (w !== undefined) { rule.when = w; }
          if ((r.currency || "").trim()) { rule.currency = r.currency.trim().toUpperCase(); }
          return rule;
        });
        return out;
      });
      if (costAccessSequence) { doc.costAccessSequence = costAccessSequence; } else { delete doc.costAccessSequence; }
      // the rule table: every row as typed (empty condition cell = any; a percentage is kept as typed so a typo is refused, never silently blanked)
      if (sheet.hasRuleTable) {
        var seen = {};
        var rows = [];
        for (var i = 0; i < (sheet.ruleRows || []).length; i += 1) {
          var r = sheet.ruleRows[i];
          var no = String(r.no === undefined || r.no === null ? "" : r.no).trim();
          if (!/^\d+$/.test(no) || seen[no]) {
            that._message(that.getView().getModel("i18n").getResourceBundle().getText("ruleNumberInvalid", [i + 1]), "Error");
            return;
          }
          seen[no] = true;
          var when = {};
          ["ood", "warehouse", "stockClass", "supplierCountry", "supplier", "salesTerritory", "productCategory", "segment", "salesOrg", "itemType"].forEach(function (k) {
            var v = String(r[k] || "").trim();
            if (v) { when[k] = v; }
          });
          var result = {};
          ["landedCostPct", "markupPct", "extraFactorPct"].forEach(function (k) {
            var v = String(r[k] === undefined || r[k] === null ? "" : r[k]).trim().replace(",", ".");
            if (v !== "") { result[k] = v; }
          });
          if ((r.extraFactorLabel || "").trim()) { result.extraFactorLabel = r.extraFactorLabel.trim(); }
          result.pick = !!r.pick;
          result.freight = !!r.freight; result.duty = !!r.duty; result.tariff = !!r.tariff;
          var out = { no: Number(no), description: (r.description || "").trim() || ("Rule " + no), when: when, result: result };
          if (!r.active) { out.active = false; }
          rows.push(out);
        }
        doc.ruleTable = { rows: rows };
      }
      // stock type rules + raw-code map (both optional: no rows = the field is left out)
      var stockRules = (sheet.stockRules || []).filter(function (r) { return (r.ood || "").trim() && (r.strategyCode || "").trim(); })
        .map(function (r) { return { ood: r.ood.trim(), strategyCode: r.strategyCode.trim(), stockClass: r.stockClass === "MTS" ? "MTS" : "NonMTS" }; });
      if (stockRules.length) { doc.stockClassRules = { rules: stockRules, default: sheet.stockRuleDefault === "MTS" ? "MTS" : "NonMTS" }; } else { delete doc.stockClassRules; }
      var stockMap = {};
      (sheet.stockMap || []).forEach(function (r) { if ((r.raw || "").trim()) { stockMap[r.raw.trim()] = r.stockClass === "MTS" ? "MTS" : "NonMTS"; } });
      if (Object.keys(stockMap).length) { doc.stockClassMap = stockMap; } else { delete doc.stockClassMap; }
      delete doc.provenance; // server stamps HUMAN/<user> itself — never trusted from the payload

      vm.setProperty("/busy", true);
      this.callRest("/rest/config/saveRegionConfig", { body: { payload: doc } })
        .then(function (saved) {
          that._message(that.getView().getModel("i18n").getResourceBundle().getText("savedAsVersion", [saved.version]), "Success");
          that._reloadAll();
        })
        .catch(function (err) { that._message(String(err.message || err), "Error"); })
        .finally(function () { vm.setProperty("/busy", false); });
    },

    onOpenPricing: function () {
      this.getRouter().navTo("pricing");
    }
  });
});
