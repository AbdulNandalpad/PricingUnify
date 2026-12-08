# Request to the IAS admin: let TSS Pricing users sign in through Microsoft without any extra screen

Why: users of the TSS Pricing app (BTP subaccount "Extension Suite TSS", subdomain `tss-kyma-v1xh2l0j`) currently see a choice of
identity providers (SAP ID Service and two IAS tenants). We want them to go straight to the normal company sign-in (Microsoft Entra).
We will pin only our own app to the IAS tenant; no other app in the subaccount is touched, and SAP ID Service stays as it is.

Environments:

| Environment | IAS tenant | BTP trust (origin key) | Entra app |
|---|---|---|---|
| QUA (do this first) | arrafqybq.accounts.ondemand.com | `arrafqybq.accounts.ondemand.com` ("Arrafqybq Test IAS") | SAP Cloud Identity Services (QA), assignment not required |
| PROD (later) | aocwuiqnu.accounts.ondemand.com | `sap.custom` ("Custom IAS tenant") | SAP Cloud Identity Services (Prod), assignment REQUIRED, one user assigned today |

Please check, and change where needed, in the IAS admin console of the tenant (start with arrafqybq):

1. **Corporate identity provider.** Identity Providers > Corporate Identity Providers: is Microsoft Entra ID (tenant
   `0f861177-7722-4f06-8db9-3384e5321a9f`) configured there? Is it enabled?
2. **Default identity provider of the BTP application.** Applications & Resources > Applications: open the application that
   represents the BTP subaccount (its ACS/redirect URL contains `tss-kyma-v1xh2l0j.authentication.eu10.hana.ondemand.com`).
   Authentication and Access > Conditional Authentication (default identity provider): please set the Entra corporate identity
   provider as the default, so users are NOT shown IAS's own e-mail/password page.
3. **User id.** Subject Name Identifier / attributes: the BTP users of this trust use the e-mail address (name@trelleborg.com). Please
   confirm IAS sends the e-mail (not a generated id) as the user name, so existing and new users match.
4. **New users.** Identity Federation of the Entra provider: are users created on first login? (If not, each user must exist in IAS first.)
5. **Entra assignment (PROD only).** In Entra the app "SAP Cloud Identity Services (Prod)" requires assignment and has one user.
   Before PROD go-live either assign the TSS Pricing users (a group is best) or switch "Assignment required" off.

Reply with: yes/no for 1 to 4, anything you changed, and whether users now go straight to Microsoft without an IAS screen
(test in a private window against the tenant's login page).

After this, on our side: set `TSS_IDP_ORIGIN` for the approuter (QUA `arrafqybq.accounts.ondemand.com`, PROD `sap.custom`) and redeploy.
