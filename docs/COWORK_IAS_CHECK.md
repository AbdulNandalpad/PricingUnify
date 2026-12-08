# Cowork brief 2: is Microsoft Entra the sign-in behind the SAP Cloud Identity Services (IAS) tenant?

Context (from the first check): the BTP subaccount "Extension Suite TSS" (subdomain `tss-kyma-v1xh2l0j`) trusts three
identity providers: `sap.default` (SAP ID Service), "Arrafqybq Test IAS" (origin `arrafqybq.accounts.ondemand.com`) and
"Custom IAS tenant" (origin `sap.custom`, IAS tenant `aocwuiqnu.accounts.ondemand.com`). The Entra apps
"SAP Cloud Identity Services (Prod)" and "(QA)" have SAML reply URLs on `*.accounts.ondemand.com`.
We want to know whether signing in through the IAS tenant `aocwuiqnu` ends at the normal Microsoft sign-in (no extra
password screen) so that TSS Pricing can send users there directly.

This is a **read-only check**. Change nothing, click no Save / Create / Delete, copy no secret, certificate or token.
If a page needs rights you do not have, write "no access" and continue.

## Part A: the IAS admin console of tenant aocwuiqnu

Open `https://aocwuiqnu.accounts.ondemand.com/admin`. If you cannot sign in, write "no access" and do only Part B.

1. **Identity Providers > Corporate Identity Providers**: list every entry (name, type such as Microsoft Azure AD / SAML 2.0 / OIDC,
   whether it is the default). Is there one for Microsoft Entra ID? Open it (read only): note the Entra tenant ID in its
   metadata / issuer URL and compare with `0f861177-7722-4f06-8db9-3384e5321a9f`.
2. In that provider: "Identity Federation" settings. Is "Create users during authentication" (just-in-time) on? Which
   attribute identifies the user (email, login name)? Is "Use Identity Authentication user store" or "Use Microsoft as user store"?
3. **Applications & Resources > Applications**: find the application that represents the BTP subaccount
   (search "BTP", "TSS", "tss-kyma", "Extension Suite", "XSUAA"). Open it (read only) and note: type (SAML 2.0 / OIDC),
   the SAML assertion consumer URL or redirect URI (does it contain `tss-kyma-v1xh2l0j.authentication.eu10.hana.ondemand.com`?).
4. In that application > **Authentication and Access > Conditional Authentication** (or "Default Identity Provider"):
   which identity provider is the default? Is the Entra provider the default, or the IAS local login page?
5. Same application > **Subject Name Identifier** and **Default Attributes**: which attribute is sent as the user id
   (email or login name)? Is `email` / `groups` among the attributes?
6. **Users & Authorizations > User Management**: does a user "Martin Slawik" exist (search by last name)? Which "User Type" or
   source (corporate / local)? Only existence and source, no personal data.
7. Repeat items 3 to 5 for the other tenant `arrafqybq.accounts.ondemand.com` only if you can open it quickly (it is called "Test").

## Part B: which IAS tenant is "Prod" and which is "QA"

In Entra: **Enterprise applications > "SAP Cloud Identity Services (Prod)"** and **"(QA)"**. Open Single sign-on > SAML:
note the Identifier (Entity ID) and Reply URL of each (the `*.accounts.ondemand.com` host only). Which one belongs to
`aocwuiqnu` and which to `arrafqybq`? Note "Assignment required" and whether a groups or email claim is sent.

## Part C: do other apps depend on SAP ID Service in this subaccount?

BTP cockpit > subaccount Extension Suite TSS (global account `GA_TREL_63382324_Doc.Compl., RISE BTP, AI`) > Cloud Foundry > Spaces > dev > Applications:
the 18 apps. Without opening anything: list their names. Then Security > Users: how many users have origin `sap.default`
(SAP ID Service)? We need this to know whether turning SAP ID Service off for logon in the whole subaccount would lock out
other people, which is why we prefer to pin only our own app.

## Part E: other Entra apps that may already be usable (my user's apps)

Goal: find an existing Entra app we could reuse instead of creating a new one. Entra admin center (entra.microsoft.com), signed in as me.

1. **App registrations > Owned applications** AND **All applications** (search the whole tenant, not only the first page):
   list every app whose name contains BTP, SAP, IAS, TSS, C4C, Pricing, MCP, Copilot, Approuter, XSUAA or Kyma.
   For each, note in one line: name, application (client) ID, supported account types, and whether any redirect URI / reply URL
   contains `hana.ondemand.com`, `accounts.ondemand.com`, `authentication.` or `cfapps.`.
2. **Enterprise applications > All applications**, filter "Application type = Enterprise applications" and also look at the
   apps where I am listed under Users and groups (or open https://myapps.microsoft.com and list the tiles).
   For each SAP / BTP / C4C related one: name, Single sign-on mode (SAML / OIDC / none), and "Assignment required".
3. For the two apps "SAP Cloud Identity Services (Prod)" and "(QA)": which users and groups are assigned (counts, names of groups),
   is "Assignment required" on, and is there a group that contains all TSS Pricing users or all TSS sales users? (If assignment
   is required and only individual users are assigned, TSS Pricing users must be added there too, so note how assignment is
   managed: by group or by hand, and who is allowed to do it.)
4. Is there any app that uses **client credentials** (client secret or certificate, no user sign-in) and exposes an API
   (Expose an API) which could serve our API/MCP consumers? Note name, the Application ID URI and scopes/app roles only.
5. Anything named for TSS Pricing or this project (approuter URL contains `tss-btp-c4c`)? Note if yes.

Report this as a table: App | Type (registration or enterprise) | Purpose as far as you can tell | BTP/IAS address in
redirect URIs (yes/no) | Usable for our login / for machine access / not usable. Finish with one line: the best candidate, or "nothing reusable".

## Part D: report

Answer with Yes / No / Not sure plus one line of evidence:

1. Is there a Microsoft Entra corporate identity provider in IAS tenant `aocwuiqnu`, in the TSS Entra tenant?
2. Is it the default identity provider of the BTP application in IAS (so IAS sends users to Microsoft without its own login screen)?
3. Is the BTP application in IAS connected to subaccount `tss-kyma-v1xh2l0j` (ACS / redirect URL matches)?
4. Which attribute is the user id (email or login name), and does it match the user ids that already exist in BTP for origin `sap.custom`?
5. Are users created automatically on first login (just-in-time), or must each user be created in IAS first?
6. Does Martin Slawik exist in IAS, and where does he come from?
7. Which IAS tenant is Prod and which is QA, and is `aocwuiqnu` the Prod one?
8. How many BTP users use `sap.default`, and which apps would a change to SAP ID Service affect?
9. Any blocker (no rights, conditional access, assignment required without groups).
10. Part E: is there an existing Entra app we can reuse for login or for machine access, and which one?

Finish with one line: **"Pin TSS Pricing to sap.custom: safe" / "Safe after these changes: ..." / "Not safe: ..." / "Cannot tell"**.
