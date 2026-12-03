# Cloudflare Worker and D1 deployment

For automated setup of a new dealership with its own link, database and Access policy, see [Separate company sites](COMPANY_SETUP.md).

This project runs the dashboard and its Express API in a Cloudflare Worker. Static files and images are uploaded as Worker assets. The Worker reads and writes the `tally-database` D1 database directly. No Docker image or Cloudflare Container is used.

## Current migration state

The currently published Worker still uses `tally-database`. A refreshed 45-table, 140,432-row snapshot finished importing into the separate `tally-database-refresh-20261030` D1 database on 30 October 2026. Cloudflare's free daily row-read limit blocked the remote count check after import. The verified-count marker is therefore absent, and direct sync refuses writes until the count check passes after the midnight UTC reset. Do not bind the new database or remove Aiven until the row-count check, direct Tally sync, and live dashboard checks pass.

The D1 database is `tally-database` (`cb4948c9-84aa-4549-a21f-69ba1d61aaa7`) in Cloudflare account `6296b01bac6c1ccf4056a183d7dfb09a`.
The published Worker address is `https://tally-database-loader.krishvedi-private-reports.workers.dev`.

## Prepare and test

From the project root:

```powershell
npm install --prefix cloudflare
npm run dev --prefix cloudflare
```

The local Worker runs at `http://127.0.0.1:8787`. Local development uses a separate local D1 database; it does not change production D1. `predev` copies the dashboard and images to a generated, ignored asset directory.

## Deploy

Sign in with `npm run login --prefix cloudflare` on the Cloudflare account above. The production Worker uses Cloudflare Access for sign-in, with a policy named `Tally dashboard approved users` covering the four addresses in `server/allowlist.json`. Cloudflare Access sends the login codes. The Worker validates Access JWTs using `TEAM_DOMAIN` and `POLICY_AUD` in `wrangler.jsonc`, then checks the signed-in address and role in D1. No Kinde, Gmail, Aiven, or Render credentials are needed by the production Worker. Keep secrets out of the browser settings and repository.

Then run:

```powershell
npm run deploy --prefix cloudflare
```

Deployment builds Worker assets automatically. After deployment, sign in with an approved address and check the dashboard, sales, accounting, images, and Settings → Cloud Deployment connection check. Recheck D1 counts with `npm run verify-d1 --prefix cloudflare`. AI insights use the Workers AI binding; the browser does not need an AI key. Cloudflare Access manages sign-in sessions, so the old in-app session and login history controls are hidden in production.

## Tally scanning

The original scan command launches a local Tally sync process and expects a Tally server reachable from that machine. A Cloudflare Worker cannot launch that process or reach a private Tally installation. The Worker returns a clear error for its scan endpoints.

`run-cloudflare-sync.bat` is the new local connector. Keep TallyPrime and the `LEGACY AUTOMOTIVE` company open on this PC, then start it from this project folder after the refreshed D1 import is verified. It exports directly from Tally to local JSON, compares with the imported snapshot, and writes only changed Tally masters and voucher groups to D1 every 15 minutes. It does not contact Aiven. A local state file records completed D1 batches so a free-plan quota stop can resume after the UTC reset. It keeps older D1 rows that are absent from a single Tally export until deletion can be confirmed. The PC, TallyPrime, and this command window must stay running for automatic sync.

Before enabling writes, check the planned changes with `npm run sync-tally-d1-dry-run --prefix cloudflare -- --use-existing-export` after a fresh direct export. The initial dry run on 30 October 2026 found 15 changed records or voucher groups compared with the frozen snapshot. The refreshed D1 import must be complete before `run-cloudflare-sync.bat` can write.

The legacy `run.bat` command still syncs Tally into Aiven MySQL. Its local `config.json` must use `"ssl": { "ca": "aiven-ca.pem" }` with the certificate in the project root. This connection now verifies the CA certificate. Running `run.bat` does not refresh the Cloudflare D1 transaction data.

The dashboard's **Tally Opening Stock** and **Tally Closing Stock** cards are a separate, direct StockItem snapshot. From the PC where TallyPrime is running, open the configured company and run `npm run sync-tally-stock --prefix cloudflare`. This reads Tally for the period beginning at `tally.fromdate` in the local `config.json` and ending today (India time), then updates only three aggregate stock rows in D1: All, Vehicles, and Accessories. Pass an end date with `npm run sync-tally-stock --prefix cloudflare -- YYYY-MM-DD` if needed. The script checks the open company and refuses empty or incomplete exports. It does not refresh vouchers or the other dashboard figures. The cards show the snapshot dates and remain fixed when the dashboard month filter changes.

## Migration commands

The migration source is the local `config.json` and `aiven-ca.pem`. The export bundle is in ignored `cloudflare/.migration`.

```powershell
npm run audit-aiven --prefix cloudflare
npm run export-aiven --prefix cloudflare
npm run import-d1 --prefix cloudflare
npm run verify-d1 --prefix cloudflare
```

`import-d1` refuses to overwrite a populated target. Do not rerun the import against production without first making a deliberate recovery plan.
