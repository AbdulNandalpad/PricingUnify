# Must have before go-live

Collected from the decision log. Nothing here blocks QUA testing; everything here blocks PROD.
Owner decision 2026-12-01: first make the app work well (performance), then login and the rest below.

## 1. Login and access (decided to do later)
- [ ] **Sign-in without the identity-provider chooser** (built 2026-12-08, opt-in): Entra reaches BTP through the IAS tenants (QUA `arrafqybq`, PROD `aocwuiqnu`), already trusted in the subaccount Extension Suite TSS. Set `TSS_IDP_ORIGIN` on the approuter (QUA `arrafqybq.accounts.ondemand.com`, PROD `sap.custom`) once the IAS check (`docs/COWORK_IAS_CHECK.md`) confirms Entra is the default sign-in there. SAP ID Service stays available at subaccount level (other apps use it): decide separately whether to switch it off.
- [ ] **Role collections follow the sign-in origin.** A BTP user is identified by user name AND origin. Today the one TSS_Pricing_Admin user comes from `sap.default`; after the app is pinned to the IAS origin the same person signs in as a NEW user (origin `arrafqybq.accounts.ondemand.com` in QUA, `sap.custom` in PROD) and has NO admin role until `TSS_Pricing_Admin` is assigned to that origin's user (BTP cockpit > Security > Role Collections > the role collection > add user with the right origin). Do this at the same time as the switch.
- [ ] QUA uses IAS `arrafqybq` and the Entra app "SAP Cloud Identity Services (QA)" (assignment not required); PROD uses IAS `aocwuiqnu`, origin `sap.custom`, and the Entra "(Prod)" app which REQUIRES assignment (one user today): assign a TSS Pricing group or switch it off. Request text for the IAS admin: `docs/IAS_ADMIN_REQUEST.md`.
- [ ] (superseded by the line above, kept for reference) Entra ID as the trusted identity provider in the BTP subaccount (Security → Trust Configuration); turn the default SAP ID Service off for logon so users go straight to company sign-in; users created on first login.
- [ ] Admin access: assign `TSS_Pricing_Admin` by user email or map it from an Entra group. Viewer needs nothing (`TSS_VIEWER_FOR_ALL`).
- [ ] Test the Sign in popup inside the C4C tab with a user who has no session, in Edge and Chrome (and a strict third-party-cookie browser: if it fails, add the Storage Access API step).
- [ ] Machine access for API/MCP consumers: XSUAA client-credentials grant carrying the pricing scope; consumer apps declared in `xs-security.json`; decide a dedicated scope for the C4C facade (server-to-server).

## 2. Security
- [ ] **Write-back runs as the technical C4C user**, so any signed-in user can write onto any quote id they can name. Decide: keep write-back behind an assigned role, or check the user's own access in C4C.
- [ ] Approuter CSRF protection on `/rest` (currently off); pin `frame-ancestors` to the real C4C tenant host(s) (currently `*.crm.ondemand.com`).
- [ ] The UI's static files are served without login (so the app can load in the C4C frame and offer Sign in): confirm that is acceptable (they hold no data).
- [ ] Secrets only via environment / MTA extension descriptor; rotate the QUA C4C and API6 passwords; separate PROD credentials.

## 3. PROD environment
- [ ] Real PROD URLs and credentials: `API6_BASE_URL_PROD`, `API6_USERNAME_PROD/_PASSWORD_PROD`, `C4C_URL_PROD`, `C4C_USERNAME_PROD/_PASSWORD_PROD`; `TSS_ENVIRONMENT=PROD`, `API6_MODE_PROD=live`.
- [ ] **Real supplier terms** (freight/duty by supplier × warehouse) in `config/supplier-config.json`; the current 158 rows are placeholders. No demo data is seeded any more.
- [ ] Region rules signed off by finance (golden tests with real, verified lines in `tests/golden/`).
- [ ] Config promotion QUA → PROD = commit + deploy (no database); decide who changes config and how it is reviewed.
- [ ] C4C PROD: mashup + Pricing tab on the PROD tenant (also an Opportunity mashup); clean up QUA leftovers (old mashup CM00086, "TSS Pricing" link section); note the layout change affects every user of that master layout.

## 4. Correctness still open
- [ ] Write-back, first live check: `MainPrice` writable over OData (or recalculated by C4C), `ZMarginBI_KUT` side effects, description field length limit, header audit fields (`ExternallyPriced_SDK`…).
- [ ] Field names still missing: TSS Custom Item ID, item type / processing type on read, lead time write.
- [x] Repeatable pricing: every region honours the Additional Cost flag, so a line handed back with flag 0 stays unchanged (2026-12-02; test-pinned). Quotes written BEFORE this fix hold inflated landed costs (e.g. 7158.45 per 100) — clear the Cost cell and Calculate again to refresh them.
- [x] Additional Cost: option 3 goes out as 0, option 5 = 1 (owner 2026-12-02); with no tariff step option 4 = 1.
- [ ] Margin ≤ 30 "validate manually" warning, ZSRV/ZTOL zero picks.
- [x] Americas LCA handling: one 6.7 % for every supplier country (owner 2026-12-02, matches the gateway's "Non Local 6.7 %"); the 34 USD pick is kept (owner).
- [ ] Hardcoded C4C routing still to become config: OOD → SAP fallbacks, warehouse defaults (China is CNSHF1 since 2026-12-15), L_LCE rerouting.
- [ ] Kits: write-back of priced kit rows; recognising kits on a loaded quote; C4C kit numbering. China cost-based line value (sample pending). SPU and quote-level approval total/margin stay parked.

- [ ] PROD write-back user: the technical user C4C's AfterModify scripts skip (`_C4C_DEV_ODA` in QUA) — confirm the PROD user name and set `C4C_WRITE_USERNAME_PROD` / `C4C_WRITE_PASSWORD_PROD`; check what that user's writes still skip in PROD scripts (price flags, derived totals, operational cost component).

- [ ] **Exchange rates (China)**: rates come from an ONLINE service (default Frankfurter / ECB daily reference rates, no key) — a runtime dependency on the public internet. Before PROD: confirm outbound access from Cloud Foundry, decide whether TSS wants its own rate source (treasury feed / API6) and which rate TSS finance uses (ECB daily reference, month-end, budget rate); settings `FX_MODE` (default follows the API6 mode), `FX_BASE_URL`, `FX_CACHE_SECONDS` (3600), `FX_TIMEOUT_MS` (5000). A failed lookup = the line is MISSING (FX_RATE_MISSING), never a guessed rate.
- [ ] Rate lookups use the LATEST published rate, not the rate of the price date.

## 5. Performance and operations
- [ ] Measure a 100-line quote against the REAL gateway and C4C (our side was ~25 ms for 100 lines; lookups were chunked/parallelised 2026-12-01).
- [ ] Outbound timeouts and retry policy for API6 and C4C calls; behaviour when one is slow or down.
- [ ] Instance sizing, health checks, logging and alerting; load test with the expected number of simultaneous users.
- [ ] Persistence of UI-saved configuration (QUA edits live in memory and reset on restart) — only if edits in PROD are wanted.
