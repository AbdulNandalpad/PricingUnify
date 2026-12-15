# TSS Pricing Engine — API & MCP guide

Two ways for other applications and agents to use the engine. Both are thin: all pricing logic and all
authorization live in the backend (`srv/`).

| | Use it when | Contract |
|---|---|---|
| **REST API** | an application calls the engine (a CRM, a quoting tool, a batch job) | [`docs/api/openapi.json`](api/openapi.json) — also served at `GET /api/openapi.json` |
| **MCP server** | an AI agent (Claude Desktop, Claude Code, any MCP client) should price items, explain a price, or look up parts | [`mcp-server/README.md`](../mcp-server/README.md) |

The MCP server is a client of the REST API. An agent can therefore never do more than the credentials it is
given allow, and it is deliberately **read/calculate-only**: no config saves, no write-back to C4C.

## REST API

Base path `/rest/pricing`. JSON in, JSON out. Every action takes `{ "payload": { … } }`.

| Operation | Role | What it does |
|---|---|---|
| `POST /price` | any signed-in user | Landed cost (and selling price) for 1–500 lines |
| `POST /fetchItemAttributes` | any signed-in user | Preview supplier / country / warehouse / stock class per part, no price |
| `POST /searchC4cProducts` | any signed-in user | Part-number type-ahead (C4C product master, else local catalog) |
| `POST /fetchKitComponents` | any signed-in user | A kit's components from the ERP behind its Origin of Data, with SAP-style item numbers |
| `GET /me` | any authenticated user | Identity and roles |

Configuration is a separate admin API (`/rest/config`, PricingAdmin only) and is not part of this contract.

### Example

```bash
curl -s -X POST "$BASE/rest/pricing/price" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"payload":{
        "region":"EUROPE",
        "items":[{"partNumber":"EU-T100","quantity":10,
                  "supplier":"ACME","warehouse":"EU01",
                  "margin":{"marginPct":"20"}}]}}'
```

```json
{ "config": { "region": "EUROPE", "version": "2026.08.0", "status": "ACTIVE" },
  "region": { "value": "EUROPE", "derivedBy": "EXPLICIT" },
  "api6Mode": "recorded",
  "items": [{ "partNumber": "EU-T100", "status": "PRICED",
              "result": { "unitPrice": "157.07", "currency": "EUR", "quantity": 10,
                          "sellingPrice": "196.34", "marginPct": "20", "priceBy": "MARGIN" },
              "trace": { "costCandidate": { "...": "..." }, "steps": [ "..." ] } }] }
```

### Postman collection

`docs/api/postman/` holds a ready collection (`TSS-Pricing-API.postman_collection.json`) with a saved example answer on every request, plus
two environments (`Local-dev`, `BTP`). Import all three into Postman (or give them to an agent), pick the environment and run **Who am I** first.
Local dev signs in with Basic (`alice` / `x`); on BTP run **Get a token** (client credentials) once - the token is then sent as Bearer.
The collection is generated from `docs/api/openapi.json`: `node scripts/build-postman.js` (add `CAPTURE_URL=http://localhost:4004` with the
backend running to refresh the saved answers). It contains no configuration or write-back calls.

### Sample: price one line with a 20 % margin

Request (`POST /rest/pricing/price`):

```json
{ "payload": { "region": "EUROPE",
    "items": [ { "partNumber": "EU-T100", "quantity": 10, "supplier": "A_NBO",
                 "warehouse": "1020", "ood": "SAP", "margin": { "marginPct": "20" } } ] } }
```

Answer (trace shortened):

```json
{ "config": { "region": "EUROPE", "version": "2026.12.7", "status": "ACTIVE" },
  "region": { "value": "EUROPE", "derivedBy": "EXPLICIT" },
  "api6Mode": "recorded",
  "items": [ { "partNumber": "EU-T100", "status": "PRICED",
    "result": { "unitPrice": "121.91", "currency": "EUR", "quantity": 10,
                "sellingPrice": "152.39", "marginPct": "20", "priceBy": "MARGIN" },
    "explanation": {
      "cost": "100 EUR (Unit Cost) + 4.8% (SCM_MARKUP) + 1.35% (FREIGHT) + 6.5% (DUTY) + 6% (ANTICIPATED_COST_INCREASE) + 21 EUR per order (x 1 picks) / 10 pcs (PICK_CHARGE) = 121.91 EUR; qty 10 [config 2026.12.7, rule 2]",
      "source": "Cost from CCD (cost source order -> CCD)",
      "price": "Price = landed cost 121.91 / (1 - 20%) = 152.39 EUR (margin entered by the user)",
      "margin": "Margin 20% of the selling price (entered by the user)" },
    "trace": { "costCandidate": { "...": "..." }, "steps": [ "..." ] } } ] }
```

A line that cannot be priced is still HTTP 200: `{ "status": "MISSING", "missing": { "reason": "RATE_MISSING", "message": "..." } }`.
(Values above come from the demo data in recorded mode; live mode takes costs from the cost services.)

### Rules every caller must know

- **Amounts are decimal strings**, never floats. Do not parse them into binary floating point for math.
- **`unitPrice` is the landed cost** (cost + the region's configured add-ons). A **selling price** appears only
  when a `margin`, a `manualPrice`, or a region's predefined margin rule applies.
- **Optional region calculations** (off unless a region's configuration switches them on; most regions use none). A region may mark charges
  (packaging, carriage, pick, tooling) as *added after the margin*: they are then NOT part of `unitPrice` (the landed cost) and the line carries
  `afterMarginCharges` and `effectiveMarginPct` (the margin on the final price) next to the selling price (`price = landed ÷ (1 − margin) + charges`).
  A region may raise the cost per piece to a supplier minimum order value (shown on the BASE step of the trace) and may calculate a quoted
  `leadTime` (`weeks` + `parts`; send the supplier lead time as `leadTimeWeeks`). An OPPORTUNITY never carries the price-side fields.
- **Amounts are per `priceUnit` pieces** (C4C uses 100). The engine calculates per piece at full precision and
  scales just before rounding.
- **`priceCurrency`** = the currency the line is priced in. Europe converts the cost's currency to it (online rates, never a guess; a missing rate is a typed `MISSING(FX_RATE_MISSING)` naming the pair) and then calculates in it; blank = no conversion.
- **`picks`** = the line's number of picks: the pick charge is charged per pick (21 EUR x 2 picks = 42 EUR, spread over the quantity). Omitted = the region's declared default (1), `0` = no pick charge; China has no pick and ignores it.
- **`hostCost`** `{value, currency}` = a cost per piece the caller already holds (a typed cost, or a custom product with no cost source). It is used instead of any cost source and the region's add-ons are applied on top as usual (`additionalCost: 0` hands it back unchanged); supplier, warehouse and stock class still decide freight and duty on it.
- **Regions**: `EUROPE`, `AMERICAS`, `CHINA`, `INDIA` and `AEROSPACE` (its own configuration). Each region keeps its charges in the same steps and ONE rule table (first matching row wins); `trace.rule` names the row that decided the line.
- **Order rules show up in the result**: a minimum order value in quantity mode returns a `quantity` larger than requested (and `trace.repricing` when the region prices the line again at the new quantity); in price mode a minimum line value on the selling price sets `priceFloorRaised`. A rule that could not be checked is listed in `trace.constraintSkipped` with the reason.
- **Cost sources (live mode)**: each region lists, per stock class, the cost services to ask in order (Connections → Cost services); the first answer wins and `trace.costRouting` shows every call. A line can be moved to another Origin of Data by that fallback (e.g. China → SAP): `trace.repointed` says so. The ERP services are asked **as the signed-in user** (the part of the login name before the `@`); an agent or application that calls with the signed-in user's own token (the MCP server in HTTP mode forwards it) is asked as that same person. Only a shared identity (MCP stdio with environment credentials, or a client-credentials token) is asked as the technical identity the token carries — if an ERP rejects that, a user mapping for those calls is still to be configured.
- **A line is `PRICED` or `MISSING`.** MISSING is a normal `200` answer with `missing.reason`
  (`NO_CANDIDATES`, `NO_RULE_MATCHED`, `STOCK_CLASS_UNRESOLVED`, `RATE_MISSING`, …) — never an HTTP error and never a guess.
  One bad line does not fail the others.
- **`hostObjectType: "OPPORTUNITY"` is cost-only**: `landedCost` is returned, never a price or margin.
- **`api6Mode: "recorded"`** means costs came from demo data, not the live cost gateway. Treat such results as
  non-binding.
- **`explanation` says it in words** (each PRICED line, not a kit header): `cost` (base cost, every applied step, unit, quantity, skipped steps, config version), `source` (where the base cost came from) and — QUOTE only, and only when a selling price exists — `price` and `margin`. An OPPORTUNITY gets `cost` and `source` only. These are the same texts the C4C write-back records on the item.
- **The trace is the explanation**: cost source and why it was chosen, each step with rate and running total,
  skipped steps with the unmet condition, rules applied, config version.
- Explicit values always win over automatic resolution (`stockClass`, `supplierCountry`, `region`, …).
- **Kits (sales BOMs), any region, modeled on standard SAP SD.** A line with `components` (or `itemType: "ZKIT"` and no components) is a kit header.
  Components are fetched from the ERP behind the header's Origin of Data through API6 `getKitComponents` — one common endpoint (API6 routes to the ERP by Origin of Data) unless an admin has given that Origin of Data its own individual endpoint (Connections). Only part number and quantity are used; the answer's `usage` (S/O) and `itemShortNumber` are ignored and every component is priced.
  Component quantity = kit quantity × quantity in one kit, and each component is priced at its real total quantity. Pricing is at **header level**: the
  header's cost, price and margin are the roll-up of its components, and a margin on the header applies to every component. Item numbers follow SAP's
  sub-item rule (header 10 → components 11, 12, 13 → next item 20). A price typed on the header is refused; a kit whose components cannot all be priced is MISSING.
- Limit: 500 lines per request (kit components count). Larger → `413`; split the request.

### Status codes

`200` priced run (check each line) · `400` malformed request · `401` no/invalid credentials ·
`403` missing role · `413` too many lines · `422` no effective configuration for region / sales org / date.

### Authentication

| Environment | How |
|---|---|
| Local dev | HTTP Basic with the mocked users: `alice` (PricingViewer), `bob` (PricingAdmin + PricingViewer), `carol` (no role); password `x`. Start with `npm run start:srv` (port 4004). |
| BTP | XSUAA bearer token. Every signed-in user may use the pricing API (no role assignment needed); only `PricingAdmin` is granted individually. If `TSS_VIEWER_FOR_ALL=false` is set, the `PricingViewer` scope is required again. **Interactive users** get it from their role collection through the approuter. **Machine clients** (another app, a scheduled job, the MCP server in shared mode) use the OAuth2 client-credentials grant against the XSUAA instance and call the **srv URL directly**; the token must carry `PricingViewer`, which means the client has to be granted that scope (`grant-as-authority-to-apps` on the scope plus `authorities` on the consumer's own XSUAA instance, or a service key created with that authority). |

> **Not yet exercised on BTP.** The role/scope model and `xs-security.json` are in place and the service-level
> enforcement is test-pinned locally, but the machine-client grant above has not been set up or tested against a
> real subaccount, and `xs-security.json` declares no consumer apps yet. The security review also recommends a
> dedicated scope for the C4C facade (server-to-server) calls — an owner decision, not yet made.

## MCP server

Tools: `price_items`, `explain_price`, `get_item_attributes`, `search_products`, `get_kit_components`, `whoami`; with `--admin`,
read-only `get_region_config` and `list_suppliers`. Resource `pricing://guide`. See
[`mcp-server/README.md`](../mcp-server/README.md) for installation and client configuration.
