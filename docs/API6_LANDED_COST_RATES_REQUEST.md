# Request to API6: landed-cost rates (freight and duty) from SAP

Draft for the API6 team — 2026-12-02. Status: **proposal, nothing is built on either side yet.**

## Why

TSS Pricing adds freight and duty to the part cost as **percentages of (cost + markup)**. Today those percentages are typed
into a table in the app (supplier × destination warehouse). SAP already holds the same numbers as purchasing **condition
records**, so the app should read them from SAP through API6 instead of keeping its own copy.

Source (Trelleborg deck "Pricing in PROC with SAP", Ezziddien Sarris, Nov 2022): the landed-cost estimates are the condition
types **ZFR1 / ZFR2 / ZFR3** (freight) and **ZCU1 / ZCU2 / ZCU3** (customs, i.e. duty). "The surcharge varies per receiving
plant and supplier." They are internal estimates (not sent to the supplier), valid for MTS and MTO.

| SAP condition | Calculation type | We need it for |
|---|---|---|
| ZFR1 / ZCU1 | Percentage | **Phase 1 (now)** — freight % / duty % |
| ZFR2 / ZCU2 | Fixed value | later, only if SAP really uses them |
| ZFR3 / ZCU3 | Value per quantity | later, only if SAP really uses them |

Agreed with the business (2026-12-02): for C4C only the **percentage** conditions are used now; the interface should leave room
for the other calculation types and for certificate surcharges (ZC01, ZCER, ZQSP) later. Minimum order value (ZMOV / ZMVS) is
**not** part of this request — it is still being discussed.

## Update 2026-12-02: the Americas use this endpoint — and tariff joins freight and duty

The business confirmed that for the **Americas** freight, duty **and tariff** come from a service and are not stored by us. The app is
built for it: the answer may carry a third condition, `tariff` (same shape as `freight` / `duty`, e.g. condition type `ZTAR`), and
`region-config.landedCostRates = { source: 'API6', fields: ['freight','duty','tariff'] }` makes the Americas read all three from this
endpoint only (no table, no recorded part facts). A condition API6 has no record for is `null`: the step then answers a typed
MISSING — never 0. Until API6 provides it the app runs in recorded mode (`landedCostRates` in the region's recorded scenario).
The endpoint path is `connection-config.api6.landedCostEndpoint` (default `/core/item/rest/v1/getLandedCostRates`).

## What we ask API6 to provide

One endpoint, called once per pricing run with all supplier / plant pairs of the quote (up to 500 lines, usually a few dozen
distinct pairs):

`POST /core/item/rest/v1/getLandedCostRates` (path is configurable on our side; same gateway and credentials as `getPriceList`
and `getKitComponents`)

### Request

```json
{
  "requestorId": "FS",
  "validOn": "2026-12-02",
  "items": [
    { "supplierCode": "X_SIL", "supplierExternalId": "0001025396", "plant": "1020" },
    { "supplierCode": "X_TUI", "supplierExternalId": "113955",     "plant": "LG01" }
  ]
}
```

- `supplierCode` is the C4C supplier ID (`GlobalSupplierCode`); `supplierExternalId` is the C4C external account ID. API6 maps
  whichever it needs to the SAP vendor number. **Open: which of the two maps to the SAP vendor?**
- `plant` is the SAP **receiving plant** = the warehouse code on our line (1020, 1030, LG01, …) — confirmed 2026-12-02.
- `validOn` is the pricing date; only condition records valid on that date apply.

### Answer

```json
{
  "status": { "statusCode": "SUCCESS", "faultMessage": [] },
  "landedCostList": [
    {
      "supplierCode": "X_SIL",
      "plant": "1020",
      "freight": { "conditionType": "ZFR1", "calculationType": "PERCENT", "value": "0.60", "validFrom": "2026-01-01", "validTo": "9999-12-31" },
      "duty":    { "conditionType": "ZCU1", "calculationType": "PERCENT", "value": "0.40", "validFrom": "2026-01-01", "validTo": "9999-12-31" }
    },
    {
      "supplierCode": "X_TUI",
      "plant": "LG01",
      "freight": null,
      "duty": { "conditionType": "ZCU1", "calculationType": "PERCENT", "value": "2.50", "validFrom": "2025-06-01", "validTo": "9999-12-31" }
    }
  ]
}
```

Rules we rely on:

1. **`value` for `PERCENT` is the percentage as SAP stores it** (`0.60` = 0.6 %), as a string, not a fraction.
2. `freight` / `duty` is `null` when no valid record exists for that supplier and plant. We then fall back to our own table and
   say so on the line; we never assume 0.
3. If several records could apply, return the one SAP's access sequence would pick (most specific match) and state its
   `conditionType`. One answer per supplier and plant.
4. `calculationType` is `PERCENT`, `FIXED` or `PER_QUANTITY`. For `FIXED` add `currency`; for `PER_QUANTITY` add `currency` and
   `perQuantity` (the quantity the value refers to; SAP prices per 100 pieces). We will not apply types we do not support yet; the
   line will say so.
5. A supplier or plant API6 cannot map is **not** a failure of the whole call: return the other entries and omit that one (or
   return it with both conditions `null`).
6. Request-level faults use `status.statusCode != "SUCCESS"` and `faultMessage[]`, as `getPriceList` does.

## How API6 gets the data (API6's choice, the contract is the same)

- **Live from SAP:** the S/4HANA service `API_PURGPRCGCONDITIONRECORD_SRV` (purchasing condition records, entity
  `A_PurgPrcgConditionRecord` with validity and scales; communication scenario SAP_COM_0294). Info-record conditions are also
  reachable through `API_INFORECORD_PROCESS_SRV`. *Field names and filters must be checked in SAP's API reference; they were not
  verified here.*
- **From the BI extract** that already carries the purchasing info records (the "CCD" cost source): add the ZFR1 / ZCU1 condition
  records to the nightly load and serve them from there. Simpler and faster at price time; the rates can be one load old.

Either is fine for us. Please tell us which and how fresh the data will be.

## What we need to know from API6

- Expected response time for ~50 supplier/plant pairs, and whether a request may carry 500 lines.
- Whether the same endpoint can later also return certificate surcharges (ZC01 for MTS, ZCER for MTO by quality code, ZQSP quick
  seal) — they are separate conditions and are not part of this phase.
- The SAP vendor identifier API6 expects (supplier code or external account ID).

## What TSS Pricing does with the answer

- A setting chooses the source: **table only** (today), or **API6 first, table as fallback**.
- Per line, the calculation shows where freight and duty came from (SAP condition type and validity, or the table), so it is
  never silent.
- Nothing changes for lines without supplier and warehouse, or when the setting stays on "table only".
