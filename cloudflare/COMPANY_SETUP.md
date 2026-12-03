# Separate company sites

Each new company gets a subdomain in the existing Cloudflare zone, a Worker that uses the shared reporting code, its own D1 database, and its own Cloudflare Access application and email allowlist. Legacy Automotive already has a site and its slug is reserved.

## Set up the operator account

Use Node.js 24 and install the existing Cloudflare dependencies with `npm ci --prefix cloudflare`. Configure a Cloudflare Zero Trust team with the Email One-time PIN identity provider. Set these environment variables in the operator's shell or secret manager:

| Variable | Purpose |
|---|---|
| `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_ZONE_ID` | Account and active zone that will host the company sites |
| `CLOUDFLARE_ZONE_NAME` | Optional zone name, defaults to `peepal360.in` |
| `CF_ACCESS_TEAM_DOMAIN` | Your team's HTTPS `cloudflareaccess.com` address |
| `CLOUDFLARE_API_TOKEN` | Operator token with D1, Worker, Worker domain, Access application and policy permissions, and zone/DNS and identity-provider read permissions |
| `CF_ACCESS_POLICY_TOKEN` | Separate Access policy token installed as a Worker secret. This is used when the owner edits the company user list. |

Keep tokens out of the profile JSON. Scope both credentials to the relevant account or zone and use the narrowest available Access policy permissions.

## Register a new company

1. Copy `cloudflare/company.example.json` to `.local/company-vogue.json` and enter the real owner email and Tally host. Keep the Tally name as it appears in TallyPrime.
2. Inspect the planned domain and resources with `node cloudflare/provision-company.mjs .local/company-vogue.json`.
3. On the Tally computer, load only the company you are registering. Run `node cloudflare/provision-company.mjs .local/company-vogue.json --apply` from the project root. The command checks the name and GUID from Tally before making any Cloudflare changes.

The setup creates the D1 database from the empty reporting schema. It configures Access for the specified owner, deploys the Worker with its D1 binding, installs the separate policy secret, then attaches the hostname. The hostname is enabled after Access is configured. The Worker checks its hostname, sign-in audience, company database identity, and user membership on every request.

The local checkpoint and generated Wrangler configuration are in `.local/companies/<slug>/`. Use the same input profile to resume after a step fails. If an operation created a resource but the process stopped before recording its ID, the command reports the conflict so the operator can verify that resource. The command never takes over an unrelated site just because its name matches.

## Scan and publish from the Tally PC

1. Open `run-local-company.bat` for Vogue, or run `run-local-company.bat <registered-slug>` for another registered company. The local dashboard opens on port 3003. Pass a different port as the second argument to run another company at the same time.
2. Open only the registered company in TallyPrime. On the local dashboard, use **Test Connection**, select the reporting dates, and run **Scan**. Scan checks the company's Tally ID and saves the data in `.local/companies/<slug>/tally.sqlite`.
3. Review the scanned reports locally. In **Settings → Cloud Deployment**, confirm the selected snapshot and click **Approve & publish to [company]**. The local operator needs Wrangler sign-in with access to the registered Cloudflare account and permission to write D1 data. The publisher checks the company identity in the destination database before writing and marks the snapshot ready after the upload finishes.
4. Sign in to the company's hosted link. **Reports awaiting first publish** is shown until the first completed snapshot is available. Legacy Automotive uses its usual local dashboard and publish destination.
