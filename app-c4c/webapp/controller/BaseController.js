sap.ui.define([
  "sap/ui/core/mvc/Controller",
  "sap/m/MessageToast",
  "sap/ui/core/Fragment",
  "sap/ui/model/json/JSONModel"
], function (Controller, MessageToast, Fragment, JSONModel) {
  "use strict";

  // The one message a 401 carries. It is never shown as an error bar: the screen shows the sign-in prompt instead.
  var SESSION_ENDED = "SESSION_ENDED";

  /** Shared plumbing: a fetch wrapper that speaks CAP's REST protocol (and digs the real
   *  message out of a CAP error body), plus the display formatters both views use. All
   *  numbers shown are display-rounded to 2 decimals — the engine's decimal math and the
   *  trace keep full precision. */
  return Controller.extend("com.tss.pricing.c4c.controller.BaseController", {

    SESSION_ENDED: SESSION_ENDED,

    getSession: function () {
      return this.getOwnerComponent().getModel("session");
    },

    getRouter: function () {
      return this.getOwnerComponent().getRouter();
    },

    callRest: function (path, options) {
      options = options || {};
      var that = this;
      var init = {
        method: options.method || (options.body ? "POST" : "GET"),
        // X-Requested-With: an expired session answers 401 (not a cross-origin login redirect fetch cannot follow).
        headers: { Accept: "application/json", "X-Requested-With": "XMLHttpRequest" }
      };
      if (options.body) {
        init.headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(options.body);
      }
      var startedAt = Date.now();
      return fetch(path, init).catch(function () {
        // fetch only rejects when the request never got an answer (offline, gateway down, blocked redirect).
        var e = new Error("The pricing service could not be reached. Check your connection and try again; if the problem continues your session may have expired — reload the page.");
        e.status = 0;
        throw e;
      }).then(function (res) {
        return res.text().then(function (text) {
          var data = null;
          try { data = text ? JSON.parse(text) : null; } catch (e) { /* non-JSON error body */ }
          if (res.status === 401) {
            that.getSession().setProperty("/sessionExpired", true);
            var expired = new Error(SESSION_ENDED);
            expired.status = 401;
            throw expired;
          }
          // Remember how long this took (browser round trip) next to what the server measured inside it.
          try {
            var session = that.getSession();
            var list = session.getProperty("/timings") || [];
            var d = new Date();
            list.unshift({
              when: ("0" + d.getHours()).slice(-2) + ":" + ("0" + d.getMinutes()).slice(-2) + ":" + ("0" + d.getSeconds()).slice(-2),
              op: path.replace("/rest/pricing/", "") + (res.ok ? "" : " (HTTP " + res.status + ")"),
              ms: Date.now() - startedAt,
              server: data && data.timing ? data.timing : null
            });
            session.setProperty("/timings", list.slice(0, 25));
            if (window.console && console.info) { console.info("[timing] " + path + " " + (Date.now() - startedAt) + " ms" + (data && data.timing ? " (server " + data.timing.ms + " ms)" : "")); }
          } catch (e) { /* measuring must never break a call */ }
          if (!res.ok) {
            var message = (data && data.error && data.error.message) || text || ("HTTP " + res.status);
            var err = new Error(message);
            err.status = res.status;
            throw err;
          }
          return data;
        });
      });
    },

    onReloadPage: function () { window.location.reload(); },

    /** Sign in again WITHOUT leaving the screen. Inside the C4C frame the identity provider's login page cannot be shown (it
     *  refuses to be framed), so login happens in a small popup — top-level, where it works — which tells this window when
     *  it is done. Entries on the screen are kept; a screen that never loaded (first load answered 401) reloads instead. */
    onSignIn: function () {
      var that = this;
      var bundle = this.getView().getModel("i18n").getResourceBundle();
      var popup = window.open("/app-c4c/signin-done.html", "tss-signin", "width=560,height=760");
      if (!popup) { this._message ? this._message(bundle.getText("signInPopupBlocked"), "Warning") : this.toast(bundle.getText("signInPopupBlocked")); return; }
      function onMessage(e) {
        if (e.origin !== window.location.origin || e.data !== "tss-signed-in") { return; }
        window.removeEventListener("message", onMessage);
        var session = that.getSession();
        if (!session.getProperty("/needsReload") && session.getProperty("/meLoaded") && !session.getProperty("/meError")) {
          session.setProperty("/sessionExpired", false);
          that.toast(bundle.getText("signedInAgain"));
        } else {
          window.location.reload();
        }
      }
      window.addEventListener("message", onMessage);
    },

    toast: function (text) {
      MessageToast.show(text);
    },

    /** Opens the shared calculation-trace dialog for one priced/failed line — used by the
     *  Viewer's row press and the Admin Simulate tab alike. Everything shown is read straight
     *  off the engine trace; nothing is recomputed in the UI. */
    openTraceDialog: function (view, line) {
      var that = this;
      var trace = line.trace || {};
      var cc = trace.costCandidate || null;
      // Price/cost unit: step amounts are per piece at full precision (0.02295 ...); shown per
      // price unit (x100) they are readable (2.295 ...). Display-only scaling.
      var unit = Number(line.result && line.result.priceUnit) || 1;
      var show = function (v) {
        if (v === "" || v === undefined || v === null || !Number.isFinite(Number(v))) { return ""; }
        var x = Number(v) * unit;
        var t = x.toFixed(4).replace(/0+$/, "");
        var dec = (t.split(".")[1] || "").length;
        return x.toFixed(Math.max(2, dec));
      };
      var qty = (line.result && line.result.quantity) || 1;
      var steps = (trace.steps || []).map(function (s) {
        var note = "";
        var ruleTag = (s.note && s.note.rule && s.note.rule.no !== undefined && s.note.rule.no !== null) ? " (rule " + s.note.rule.no + ")" : "";
        if (s.note && s.note.skipped && s.note.noRuleValue) {
          note = "not applied — rule " + (s.note.rule ? s.note.rule.no : "") + " gives no value for this step";
        } else if (s.note && s.note.skipped) {
          note = "not applied — when: " + JSON.stringify(s.note.when);
        } else if (s.type === "BASE" && s.note && s.note.fx) {
          note = "cost " + s.note.fx.original + " " + s.note.fx.from + " × " + s.note.fx.rate + " (" + s.note.fx.from + "/" + s.note.fx.to
            + (s.note.fx.asOf ? ", " + s.note.fx.asOf : "") + ") = the base cost in " + s.note.fx.to + " (cost currency → price currency)";
        } else if (s.type === "FACTOR" && s.note && s.note.rate !== undefined && s.note.rate !== null) {
          note = (Number(s.note.rate) * 100).toFixed(2).replace(/\.?0+$/, "") + " % of " + show(s.note.basisAmount) + ruleTag;
        } else if (s.type === "ADDER") {
          note = "flat add per piece" + (unit !== 1 ? " (" + show(s.delta) + " per " + unit + " pc)" : "")
            + " — NOT spread over the quantity; total = this × " + qty + " pcs";
        } else if (s.type === "PER_LINE" && s.note && s.note.perQuantity) {
          // Show the whole spread so the scaled number is not mistaken for a multiplication:
          // order amount ÷ quantity = per piece, × price unit = shown amount.
          var perPiece = Number(s.delta);
          var pq = Number(s.note.perQuantity);
          var perOrder = (Number.isFinite(perPiece) && Number.isFinite(pq)) ? (perPiece * pq).toFixed(2) : "";
          note = perOrder
            ? perOrder + " per order" + (s.note.times !== undefined ? " (" + s.note.times + " " + s.note.timesItemField + ")" : "") + " ÷ " + pq + " pcs = " + perPiece.toFixed(4).replace(/0+$/, "").replace(/\.$/, "")
              + " per piece" + (unit !== 1 ? " × " + unit + " = " + show(s.delta) + " per " + unit + " pc" : "")
              + " (charged once per order)"
            : "per order, ÷ quantity " + s.note.perQuantity;
        }
        // Options a region can switch on: a supplier minimum order value that raised the cost, and charges added after the margin.
        if (s.type === "BASE" && s.note && s.note.mov) {
          if (s.note.mov.applied) { note = (note ? note + "; " : "") + "raised to the supplier minimum order value " + s.note.mov.min + " ÷ " + s.note.mov.quantity + " pcs = " + s.note.mov.to + " per piece (was " + s.note.mov.from + ")"; }
          else if (s.note.mov.reason === "NOT_ON_FILE") { note = (note ? note + "; " : "") + "no supplier minimum order value on file — not applied"; }
        }
        if (s.note && s.note.afterMargin) { note = "added AFTER the margin, not part of the landed cost" + (note ? " — " + note : ""); }
        return {
          id: s.id, type: s.type,
          delta: (s.note && s.note.skipped) ? "" : show(s.delta),
          running: s.runningTotal !== undefined ? show(s.runningTotal) : "",
          note: note
        };
      });
      var finalRow = (line.result && line.result.unitPrice !== undefined)
        ? { id: "= Unit price", type: "per " + unit + " pc", delta: "", running: show(Number(line.result.unitPrice) / unit), note: "after the declared rounding" }
        : null;
      if (finalRow && unit !== 1) { steps.push(finalRow); }
      // EVERY call made for this line, in the order made: the calculated-cost call, each cost source, the fallback call. Each row keeps its own
      // request and answer (the payload sits under the row, not in one box at the end).
      var routing = trace.costRouting ? [].concat(trace.costRouting) : [];
      var routingCalls = [];
      routing.forEach(function (walk) {
        (walk && walk.calls ? walk.calls : []).forEach(function (c) {
          var parts = [];
          if (c.askedAt) { parts.push("asked at origin " + c.askedAt.ood + ", warehouse " + (c.askedAt.warehouse || "none") + " (the line was " + (c.askedAt.was.ood || "?") + " / " + (c.askedAt.was.warehouse || "no warehouse") + ")"); }
          if (c.repointed) {
            parts.push("line moved to " + c.repointed.to.ood + " / " + (c.repointed.to.warehouse || "no warehouse") + (c.repointed.to.stockClass ? ", stock type " + c.repointed.to.stockClass : "")
              + " — stock type check: " + c.repointed.stockClassCheck);
          }
          if (c.note) { parts.push(c.note); }
          routingCalls.push(Object.assign({}, c, { desc: parts.join(". "), payloadText: c.payload ? JSON.stringify(c.payload, null, 2) : "" }));
        });
      });
      var model = new JSONModel({
        partNumber: line.partNumber,
        status: line.status,
        stockClass: trace.stockClass || "",
        missing: line.missing ? (line.missing.reason
          + (line.missing.element ? " — step " + line.missing.element + (line.missing.from ? " needs the value \"" + line.missing.from + "\"" : "") : "")
          + (line.missing.detail ? " — " + line.missing.detail : "")) : "",
        candidate: cc ? {
          value: unit !== 1 ? (cc.value + " per piece = " + show(cc.value) + " per " + unit) : cc.value, currency: cc.currency, basis: cc.basis,
          system: cc.source ? cc.source.system : "", key: cc.source ? cc.source.key : "",
          field: cc.source ? cc.source.field : "", selectedBy: cc.selectedBy || ""
        } : null,
        unitNote: (line.result && line.result.priceUnit) ? ("All amounts are per " + line.result.priceUnit + " pieces (price/cost unit " + line.result.priceUnit + "). The calculation runs per piece at full precision, is multiplied by the unit, then rounded."
          + (steps.some(function (s) { return s.type === "PER_LINE"; })
            ? " A per-order charge is spread over the quantity (" + qty + "), not multiplied by it."
            : "")
          + (steps.some(function (s) { return s.type === "ADDER" && s.delta !== ""; })
            ? " A flat add is added to EVERY piece, so its total grows with the quantity (" + qty + ")."
            : "")) : "",
        routingCalls: routingCalls,
        steps: steps,
        constraints: trace.constraintPasses || [],
        configVersion: trace.configVersion || "",
        ruleText: trace.rule ? ("Rule " + (trace.rule.no !== null && trace.rule.no !== undefined ? trace.rule.no : trace.rule.id || "") + (trace.rule.description ? " — " + trace.rule.description : "")) : ""
      });

      if (!this._traceDialogPromise) {
        this._traceDialogPromise = Fragment.load({
          id: view.getId(), name: "com.tss.pricing.c4c.view.TraceDialog", controller: this
        }).then(function (dialog) {
          view.addDependent(dialog);
          return dialog;
        });
      }
      this._traceDialogPromise.then(function (dialog) {
        dialog.setModel(model, "trace");
        dialog.open();
        that._traceDialog = dialog;
      });
    },

    onCloseTrace: function () {
      if (this._traceDialog) { this._traceDialog.close(); }
    },

    formatter: {
      fmt2: function (value) {
        if (value === null || value === undefined || value === "") { return ""; }
        var n = Number(value);
        return Number.isFinite(n) ? n.toFixed(2) : String(value);
      },

      /** Status contract from the owner spec: OK (Success) / FALLBACK (Warning) / MISSING (Error). */
      statusText: function (status, confidence) {
        if (!status) { return ""; }
        if (status === "PRICED") {
          return (confidence === "FALLBACK" || confidence === "STALE") ? "FALLBACK" : "OK";
        }
        if (status === "BLOCKED") { return "FALLBACK"; }
        return "MISSING";
      },

      statusState: function (status, confidence) {
        if (!status) { return "None"; }
        if (status === "PRICED") {
          return (confidence === "FALLBACK" || confidence === "STALE") ? "Warning" : "Success";
        }
        if (status === "BLOCKED") { return "Warning"; }
        return "Error";
      },

      /** "0.047" -> "= 4.70 %" — the live hint next to an editable FACTOR rate. */
      ratePct: function (rate) {
        var n = Number(rate);
        return Number.isFinite(n) && rate !== "" && rate !== null ? "= " + (n * 100).toFixed(2) + " %" : "";
      }
    }
  });
});
