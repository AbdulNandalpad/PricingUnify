# Cost sources — how the app reaches the API6 cost services

**One table, one row per source system.** Connections tab (Administration) or `config/connection-config.json`:

| Source | Type | Endpoint | Origin of Data |
|---|---|---|---|
| `ERP` | Item cost (ERP) | `/core/item/rest/v1/getListItemCosts` | `SAP` |
| `JDE_E1` | Item cost (ERP) | `/core/item/rest/v1/getListItemCosts` | `SMA` |
| `FS` | Item cost (ERP) | `/core/item/rest/v1/getListItemCosts` | `IN` |
| `JDE_CHINA` | Item cost (ERP) | `/core/item/rest/v1/getListItemCosts` | `CN` |
| `CCP` | Cost calculator (CCP) | `/backend/costcalculator/v1` | — |
| `PRICE_LIST` | Supplier price list | `/backend/supplier_price_list/v1/.../get_price` | — |

**The source name is the word used in a region's cost source order** (Region rules → cost source order, e.g. Europe MTS:
`C4C, ERP, CCP, PRICE_LIST`). The order stays pricing config; the table only says *how to reach* each name.

## Types (the shape of the request/answer)

- **Item cost** — API6 `getListItemCosts`. SAP, JDE E1, Fourth Shift and JDE China are the **same service**; only the Origin of Data differs, so they are four rows with the same path. The line's article, warehouse and quantity go in; `cost.cost` and `cost.currency.code` come out. (The answer also carries freight/duty/obsolescence; they are shown in the trace but not used — rates come from the region rules / supplier table / API6 rate service.)
- **Cost calculator (CCP)** — `costcalculator`: supplier, article, quantity and the dimensions/material typed in the line popup (MORE panel). If the answer gives a currency *symbol* (₹), only ₹ € £ are understood; set the row's currency otherwise.
- **Supplier price list** — Databricks `get_price`: supplier, article, quantity → `unit_price` + `currency` (its `proposed_qty` / `molv` are shown in the trace; our own MOLV rules decide quantities).

## How a line is priced

1. A cost typed in C4C always wins (as before).
2. Otherwise the line walks **its own order** (stock class decides which). Each listed source is asked, in order; the first with a cost wins and the rest are not asked. Lines at the same step asking the same source go out in **one call**.
3. A source name in the order with no row here is skipped. A line **no listed source had a cost for** still goes to the older `getPriceList` call, so nothing stops working while endpoints are missing. Untick **"Also use the old Price list call"** (Connections) once every source the regions need is listed.
4. The trace of every line shows the order, each call (request, answer, or why nothing was found).

## Adding the next source (API6 delivers an endpoint)

Add a row — name (as in the order), type, path, Origin of Data — save. It applies to the very next calculation. No code, no deploy in QUA; for PROD put the same row in `config/connection-config.json`.

Still waiting on API6: Non-MTS cost from SAP/CCD (name `CCD`), Non-MTS from E1, E1 landed-cost attributes, Non-MTS incl. MROQ from E1, Fourth Shift and JDE China **Non-MTS**, lead times. Until then those lines fall back to the old call.

## Not covered here

`getCustomerAgreedPrices` (agreed customer price for SAP and JP) is a **price**, not a cost: it is not a cost source and is not wired in.
