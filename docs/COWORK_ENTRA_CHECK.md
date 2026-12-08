# Cowork brief: can the Entra app "ARZ-TSS-SAPBTP-MCP" give TSS Pricing single sign-on?

Goal: users open TSS Pricing (in the C4C tab or directly) and sign in with their normal company (Entra ID) account,
**without ever seeing the SAP BTP / SAP ID Service login screen**.

This is a **read-only check**. Do not change, save, create or delete anything. Do not copy or write down any secret value,
client secret, certificate or token (only note whether one exists and when it expires). If a page needs rights you do not
have, write "no access" and move on.

## Part A: Entra admin center (entra.microsoft.com), app "ARZ-TSS-SAPBTP-MCP"

Look in **both** places, they are different objects:

**A1. App registrations > ARZ-TSS-SAPBTP-MCP**
1. Overview: Application (client) ID, Directory (tenant) ID, Supported account types (single tenant or multi tenant).
2. Authentication: list every platform and every Redirect URI / Reply URL. Does any URI contain
   `hana.ondemand.com` or `authentication.` (a BTP address)? Does any contain `/oauth/callback` or `/login/callback`?
   Is "Allow public client flows" on?
3. Certificates & secrets: does a client secret or certificate exist? Expiry date only. No values.
4. API permissions: list them (for example Microsoft Graph: openid, profile, email, User.Read, GroupMember.Read.All).
   Is admin consent granted?
5. Expose an API: is there an Application ID URI and any scopes?
6. App roles: any roles defined?
7. Token configuration: are optional claims `email`, `groups`, `upn` set? Is a groups claim configured?
8. Manifest is not needed.

**A2. Enterprise applications > ARZ-TSS-SAPBTP-MCP**
1. Properties: "Assignment required?", "Visible to users?", Enabled for users to sign in.
2. Single sign-on: which method is configured (SAML, OIDC/OAuth, or "not configured")?
   If SAML: Entity ID (Identifier), Reply URL (ACS), Sign-on URL, which attributes and claims are sent.
3. Users and groups: who is assigned (count, and are there groups).
4. Sign-in logs (last 7 days, filter by this application): are there any sign-ins, from which client or resource?
   Note two or three example entries (date, user type, result, application type), no personal names needed.
5. Conditional Access: is any policy applied to this app (just yes/no and the policy name)?

**A3. Other apps**
Search App registrations and Enterprise applications for "BTP", "SAP", "TSS" and "MCP". List the names and, for each,
whether its redirect URIs or SAML settings point to a SAP BTP address. We want to know whether an app already exists that
is set up for BTP logon.

**A4. Groups**
Is there an Entra group that could hold pricing administrators (any group with "pricing" or "TSS" in its name)?
Just note names and member counts.

## Part B: SAP BTP cockpit (the subaccount where tss-pricing-srv runs)

Cockpit > Global account > the subaccount that holds the apps `tss-pricing-approuter` and `tss-pricing-srv`.
Write down the subaccount name, region and subdomain.

**B1. Security > Trust Configuration**
1. List every trust configuration: name, origin key, type (SAML or OIDC), status.
2. For each one: "Available for User Logon" (on/off) and "Show on Login Page" (on/off).
3. Is "SAP ID Service" (sap.default) listed? Is it available for user logon?
4. Is any entry pointing at Microsoft (look for `login.microsoftonline.com`, `sts.windows.net` or a tenant ID in the
   metadata / discovery URL)? If yes, does its tenant ID match the Directory (tenant) ID from A1?
5. If Entra is there: which Entra application is it using (client ID or SAML entity)? Does it match ARZ-TSS-SAPBTP-MCP?
   Do not open "Edit". Reading the detail page is enough.

**B2. Security > Role Collections**
1. Do the role collections `TSS_Pricing_Viewer` and `TSS_Pricing_Admin` exist?
2. Open `TSS_Pricing_Admin`: users and any rule-based mapping (Identity Provider, attribute, value). Do not edit.

**B3. Security > Users**
List the identity providers (origins) of the existing users. Are there users with origin of the Entra trust?

## Part C: What a user actually sees (needs no admin rights)

Open a **private/incognito window** (no existing BTP or Microsoft session) and go to the approuter URL of
`tss-pricing-approuter` (BTP cockpit > Subaccount > Cloud Foundry > Spaces > the space > Applications > the approuter > Application Routes),
then add `/app-c4c/index.html`. Press F12 > Network and note what happens when the app calls the server (a sign-in request).
Report in one sentence each:
1. Which login page appears first: SAP ID Service, an "Identity Provider" chooser (list the choices), the Microsoft
   login directly, or something else? Take a screenshot.
2. After choosing or signing in: does it return to the app?
3. Repeat with a browser that already has a Microsoft work session: is sign-in silent (no screen)?

(If you can open the C4C QUA tab "Pricing APP" with a user with no BTP session, also report what shows in the tab. Do not click
Write Back or Calculate.)

## Part D: Report back

Answer these ten questions with Yes / No / Not sure plus one line of evidence:

1. Is ARZ-TSS-SAPBTP-MCP an app for BTP logon (SAML or OIDC redirect to a BTP address), or an app for something else
   (for example an MCP server or agent API)?
2. Is it single tenant in the TSS tenant?
3. Is there already a trust configuration for Microsoft/Entra in the TSS Pricing subaccount?
4. If yes: is it using this app, and is it "Available for User Logon"?
5. Is SAP ID Service still available for user logon / shown on the login page?
6. Is "Assignment required" on, and who or which groups are assigned?
7. Is a groups claim or email claim configured (needed for admin role mapping)?
8. Does a client secret or certificate exist, and does it expire soon?
9. In the private window, what is the first login screen?
10. Anything that looks like a blocker (no rights, conditional access, app only for another subaccount).

Finish with one line: **"Reusable as is" / "Reusable with changes (list them)" / "Create a new app registration" / "Cannot tell"**.

Do not make any change. Do not paste secrets. Screenshots of settings pages are welcome (blur secrets if any show).
