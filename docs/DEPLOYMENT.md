# Deploying srv/ to Cloud Foundry

**I have no `cf` CLI, no BTP credentials, and no VCAP env vars in this sandbox** — I can't
run any of this myself. Everything below is prepared for you to run, based on how CAP +
XSUAA on BTP CF normally works; it hasn't been exercised against a real subaccount. If a
step errors, paste me the output and we'll fix it together.

Scope of this pass: get `srv/` (the CAP backend) reachable on CF with real XSUAA auth, so
SAP Build Apps (or anything else) can call it. `app/` (the React dev console) stays local
for now — the "screens" work is happening in Build Apps, a separate app model that doesn't
touch this repo.

## Why we push the whole repo root, not `srv/` alone

`srv/` depends on `@tss-pricing/engine-core`, `@tss-pricing/config-model`, and
`@tss-pricing/api6-client` via npm workspaces (symlinks resolved from the repo root's
`node_modules`). If you `cf push` from inside `srv/`, the buildpack's `npm install` won't
see the workspace and those packages won't resolve. `manifest.yml` instead pushes `path: .`
(the repo root) with `command: node srv/server.js` — the buildpack's `npm install` at the
root resolves workspaces correctly, and `.cfignore` strips out local `node_modules/`,
`.git/`, and other things the buildpack doesn't need uploaded.

`srv/server.js` already `chdir`s to the repo root on boot (a fix from an earlier local-dev
issue), so this also matches how it runs locally — the CAP project root is always the repo
root, never `srv/` itself.

## Steps

**1. Prereqs**
- `cf` CLI installed and you're logged in: `cf login` (or `cf login --sso` if your org
  requires it), with the right org/space targeted (`cf target -o <org> -s <space>`).
- Your subaccount is entitled to the **XSUAA** service (Security → Trust and entitlements
  in BTP cockpit, if `cf create-service` below fails with "service not found").

**2. Create the XSUAA service instance** (from `srv/xs-security.json`, already in the repo):
```bash
cf create-service xsuaa application tss-pricing-xsuaa -c srv/xs-security.json
```

**3. Push**
```bash
cf push
```
This uses `manifest.yml` at the repo root — Node.js buildpack, `node srv/server.js`,
bound to the `tss-pricing-xsuaa` service, `NODE_ENV=production` (which flips
`cds.requires.auth` to `kind: xsuaa` per the `[production]` override in the root
`package.json`).

**4. Verify it's up**
```bash
cf apps                                   # note the deployed route
curl https://<your-route>/health          # -> {"status":"UP"}
```
Hitting `/rest/pricing/price` will now correctly 401/403 without a real XSUAA-issued JWT —
the mocked `alice`/`bob` users only exist in local dev.

**5. Get a token to test with**

Two different shapes, pick based on who's calling:

- **A real human user** (e.g. testing from a browser / Postman with SSO): needs a role
  collection assigned in BTP cockpit (Security → Role Collections) built from the
  `PricingViewer`/`PricingAdmin` role templates in `xs-security.json`, mapped to your
  identity provider's users. This is the path for anything driven by a logged-in person.
- **A technical/service client** (e.g. SAP Build Apps calling server-side, not as a
  specific user): `cf create-service-key tss-pricing-xsuaa tss-pricing-key`, then
  `cf service-key tss-pricing-xsuaa tss-pricing-key` for `clientid`/`clientsecret`/
  `url`, and do an OAuth2 client-credentials token request against
  `<xsuaa-url>/oauth/token`. **Note:** a plain client-credentials token has no user, so
  it won't automatically satisfy `@requires: 'PricingAdmin'` unless the XSUAA client is
  explicitly granted that authority — if you hit 403s here, this is the thing to check
  first (BTP cockpit → your XSUAA instance → clients).

**6. Connect SAP Build Apps**

In BTP cockpit, the clean way is a **Destination** pointing at the CF route from step 4,
auth type `OAuth2ClientCredentials` against the `tss-pricing-xsuaa` service (same shape as
`api6-client`'s `btpDestinationAuth` — just in the other direction: Build Apps calling in,
instead of us calling out to API6). Build Apps then consumes that Destination as its data
source. This part happens in BTP cockpit / Build Apps itself — outside anything I can do
from here.

## Known limitations, still true after this deploy

- **No database, by decision** — see "Persistence: none" at the end of this document: the rules are data files in the repo (`config/*.json`), PROD is read-only.
- **CORS is off in production** (`[production]: { cors: false }` in the root
  `package.json`). Fine if Build Apps calls server-side; if you see CORS errors from a
  browser-based caller, that config is where to loosen it (or, better long-term: front
  this with an approuter so the UI and API are same-origin — not set up yet).
- **API6 and the AI pipeline are still in recorded/unconfigured mode** — `API6_MODE`,
  `API6_BASE_URL`, and `ANTHROPIC_API_KEY` are all `cf set-env` variables you can add
  whenever those credentials are ready; no code changes needed either way.

---

## MTA deployment (approuter + UI) — added 2026-11-24

The repo now also carries an MTA descriptor (`mta.yaml`) covering three modules: the CAP
backend (`tss-pricing-srv`), the SAPUI5 UI (`tss-pricing-app-c4c`, staged into the
approuter at build time — no html5-apps-repo service needed), and the approuter
(`tss-pricing-approuter`: XSUAA login, serves the UI at `/app-c4c`, proxies `/rest/*` to
srv with the token forwarded).

```bash
npm install -g mbt            # SAP's MTA build tool
mbt build                     # produces mta_archives/tss-pricing-engine_1.0.0.mtar
cf deploy mta_archives/tss-pricing-engine_1.0.0.mtar
```

The approuter URL is the app URL (its welcome file is the UI). C4C embeds it as an iframe
mashup; the approuter is configured for that: session cookie `SameSite=None; Secure`
(`COOKIES` env), and `Content-Security-Policy: frame-ancestors 'self'
https://*.crm.ondemand.com` in place of the default X-Frame-Options.

The URL parameters C4C should pass into the iframe: `objectType=QUOTE|OPPORTUNITY`,
`objectId=<host object id>`, optional `mode=admin` (PricingAdmins only) and
`sap-theme=<ui5 theme>`.

Same caveat as everything else in this runbook: written ready-to-run but **not yet
exercised against a real BTP org** from the dev sandbox (no `cf`/`mbt` here). The plain
`cf push` path via `manifest.yml` still works for the backend alone.


---

## QUA -> PROD (one switch) — added 2026-11-26

Everything environment-specific hangs off **one setting, `TSS_ENVIRONMENT`** (default `QUA`; `PROD` for production).
It selects which API6 gateway, which C4C tenant and which credentials every outbound call uses; the Pricing screen shows
the environment as a badge (green QUA / red PROD) and the Admin → Connections tab says it too.

| What | QUA | PROD |
|---|---|---|
| API6 gateway URL | built in: `https://apimqua.tss.trelleborg.com` | **none built in** — set `API6_BASE_URL_PROD` (or the Connections tab) |
| C4C tenant URL | built in: `https://my352500.crm.ondemand.com` | **none built in** — set `C4C_URL_PROD` (or the Connections tab) |
| API6 credentials (Basic) | `API6_USERNAME_QUA` / `API6_PASSWORD_QUA` (or the unsuffixed `API6_USERNAME` / `API6_PASSWORD`) | `API6_USERNAME_PROD` / `API6_PASSWORD_PROD` **only** |
| C4C write-back user (`_C4C_DEV_ODA` by default in QUA) | `C4C_WRITE_PASSWORD_QUA` (or unsuffixed); user override `C4C_WRITE_USERNAME` | `C4C_WRITE_USERNAME_PROD` / `C4C_WRITE_PASSWORD_PROD` **only** |
| C4C technical user | `C4C_USERNAME_QUA` / `C4C_PASSWORD_QUA` (or unsuffixed; user defaults to `Tss.integration`) | `C4C_USERNAME_PROD` / `C4C_PASSWORD_PROD` **only** |
| Mode | `API6_MODE` (`recorded` until you set `live`) — `API6_MODE_PROD` overrides it for PROD | |

Safety rules built in:
- **No cross-environment credentials.** The unsuffixed variables count for QUA only, so a PROD run can never pick up QUA
  credentials (nor send them to the PROD gateway). PROD URLs are never guessed: until they are set, Connections shows them as missing and a live call answers a typed failure naming the variable.
- **Connections-tab settings belong to the environment they were saved under** (server-stamped). After switching `TSS_ENVIRONMENT`, URLs saved under QUA are ignored and the tab says so until you save again.
- Credentials are never stored in config, only in the environment / BTP destination.

Switching to PROD = set the `*_PROD` variables (`cf set-env` or the MTA/deployment descriptor), set `TSS_ENVIRONMENT=PROD`,
set `API6_MODE_PROD=live`, restart. Nothing in code or pricing config changes: region rules, suppliers and margins are
the same configuration in both (note: config is still in-memory, so PROD needs the same rules re-entered or seeded until persistence exists).
Run `npm test` unchanged — tests scrub every `TSS_*`/`API6_*`/`C4C_*` variable and never reach a real system.


---

## Persistence: none — pricing rules are code (owner decision 2026-11-26)

There is **no database** and none is needed: only one person maintains the pricing rules, and the results of a pricing
session are written to C4C (write-back), which then holds them.

- The rules live in the repo as `config/<kind>.json` files — the four region configurations (`region-config.json`), the Origin-of-Data -> region routes (`region-route.json`) and the supplier terms (`supplier-config.json`) — applied on boot
  (`config/README.md`). A deploy therefore reproduces exactly the same rules every time.
- **QUA is editable** (Admin screens) for experiments; edits live in memory and are lost on restart. **PROD is read-only**
  (`TSS_CONFIG_EDIT` overrides): every save answers 409 with the way to change it.
- **Promotion QUA -> PROD:** edit in QUA -> Admin -> *Export configuration* -> save each kind as `config/<kind>.json` ->
  commit -> `cf push` / `mbt build && cf deploy`. Version history and audit trail = git history.
- Demo suppliers/customers are seeded in QUA only; PROD gets real supplier terms from `config/supplier-config.json`.
- Connections settings are per environment: in PROD set URLs/modes/credentials through environment variables
  (`API6_BASE_URL_PROD`, `API6_MODE_PROD`, ...), see "QUA -> PROD" above. A `connection-config` document is stamped with the
  environment it was saved in and applies only there.
- Because PROD never changes its own config, it can run **more than one instance** without caches drifting apart.
  QUA keeps 1 instance (in-memory edits would differ between instances).
- Trade-offs accepted: no live editing in PROD; a rate change is a commit + deploy; pending AI suggestions are not kept
  across restarts. If business users ever need to edit rules in PROD, a database (e.g. Postgres) can be added behind the
  same store later without changing the config model.


---

## Deploying QUA from SAP Business Application Studio (step by step)

Why the MTA path and not a plain `cf push`: the UI needs the approuter in front of the backend (the browser cannot send
the XSUAA token itself), so three things are deployed together: backend, approuter + UI, XSUAA. The MTA does all of it,
including the two role collections. `manifest.yml` / `cf push` deploys the backend alone.

1. **Get the code** (BAS terminal): `git clone -b claude/pricingunify-project-setup-h23cn3 https://github.com/AbdulNandalpad/PricingUnify.git && cd PricingUnify`
2. **Log in:** `cf login` (or `cf login -a <api-endpoint> --sso`), then `cf target -o <org> -s <space>`. Check `cf services`
   shows nothing named `tss-pricing-xsuaa` yet (the deploy creates it; XSUAA must be entitled in the subaccount).
3. **Secrets file:** `cp qua.mtaext.example qua.mtaext`, fill in the API6 and C4C credentials. It is git-ignored.
4. **Build:** `mbt build` (creates `mta_archives/tss-pricing-engine_1.0.0.mtar`).
5. **Deploy:** `cf deploy mta_archives/tss-pricing-engine_1.0.0.mtar -e qua.mtaext`.
6. **Roles:** BTP cockpit -> Security -> Role Collections: `TSS_Pricing_Admin` (you) and `TSS_Pricing_Viewer` (users) already
   exist; add your user (and your IdP user) to them. Without a role every call answers 403.
7. **Open:** `cf apps` -> the `tss-pricing-approuter` URL. Add `?objectType=QUOTE&objectId=<quote id>` to try a C4C quote;
   `?mode=admin` opens the Admin screen. Header badge should read **QUA**; Admin -> Connections shows API6 "live" and
   "credentials set".
8. **Check the backend:** `curl https://<tss-pricing-srv route>/health` -> `{"status":"UP"}`.
9. **C4C mashup:** embed the approuter URL as an iframe (the approuter already sends `SameSite=None` cookies and a
   `frame-ancestors https://*.crm.ondemand.com` policy).

If it fails: `cf logs tss-pricing-srv --recent` and `cf logs tss-pricing-approuter --recent`. Typical causes: XSUAA not
entitled (step 2), role collection not assigned (step 6), a typo in the `.mtaext` (the Connections tab shows what the
service actually received), or the first login showing a redirect-URI error (then add the approuter URL pattern under
`oauth2-configuration.redirect-uris` in `srv/xs-security.json` and redeploy).
Changing rules later: edit in QUA, Export configuration, commit under `config/`, rebuild and deploy (see "Persistence: none").


---

## Who may use what (access model, 2026-11-27)

- **Everyone who can sign in is a Viewer** — no role has to be assigned to the ~1200 users. They can use the pricing screen and
  the pricing API.
- **Admin is an explicit grant:** add only the people who maintain the rules to the role collection `TSS_Pricing_Admin`
  (BTP cockpit -> Security -> Role Collections). Everything under Admin (rules, suppliers, connections, export) requires it.
- To go back to "Viewer only by assignment": set `TSS_VIEWER_FOR_ALL=false` (then assign `TSS_Pricing_Viewer`).
- Who can *sign in* at all is decided by the identity provider trusted by the subaccount, not by this app.
- Note: write-back to C4C uses the technical integration user, so any Viewer can write a priced result onto a quote
  they can name — C4C's own per-user authorizations do not apply to that call. See the decision log for the open question.
