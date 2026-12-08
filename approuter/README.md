# approuter

SAP approuter in front of the pricing backend and the SAPUI5 UI:

- `^/rest/*` → the `srv-api` destination (CAP backend), XSUAA token forwarded.
- `^/app-c4c/*` → static `resources/` (the staged copy of `app-c4c/webapp` — run
  `npm run stage` here, or let the MTA build do it).
- Welcome file is the UI, so the approuter URL *is* the app URL.

## C4C iframe support (set as env in mta.yaml / manifest)

- `COOKIES={"SameSite":"None"}` — session cookie `SameSite=None; Secure`, required inside a
  cross-site iframe.
- `SEND_XFRAMEOPTIONS=false` + `httpHeaders` with
  `Content-Security-Policy: frame-ancestors 'self' https://*.crm.ondemand.com` — only C4C
  (and the approuter's own origin) may frame the app.

`csrfProtection` is off on the REST route for now — the UI does not fetch/replay
x-csrf-tokens yet; harden when the app goes beyond pilot use.

## Single sign-on without the identity-provider chooser (optional)

`start.js` is the approuter entry point. When the environment variable `TSS_IDP_ORIGIN` is set
(per environment, in the MTA extension descriptor), every xsuaa login route of `xs-app.json`
gets `identityProvider: <origin key>` before the approuter starts, so XSUAA sends users straight
to that trust configuration (our IAS tenant, which signs in with Entra) instead of showing its
chooser (SAP ID Service, the IAS tenants). The open UI route is not touched. Unset = unchanged.

| Environment | IAS tenant | `TSS_IDP_ORIGIN` |
|---|---|---|
| QUA | arrafqybq | `arrafqybq.accounts.ondemand.com` |
| PROD | aocwuiqnu | `sap.custom` |

The origin key is shown in BTP cockpit > Security > Trust Configuration. Only this app is
affected; the other apps in the subaccount keep their own login. Tests: `npm test` here.

Not exercised against a real CF org from the sandbox (no cf CLI/credentials here) — same
status as the rest of the deployment artifacts, see `docs/DEPLOYMENT.md`.
