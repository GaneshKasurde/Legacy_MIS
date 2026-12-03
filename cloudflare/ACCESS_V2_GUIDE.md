# Users & Access: owner guide and deployment checklist

This version belongs to the tally-database-loader project. Its pinned owner is `insights@lodhaglobal.com`. The separate Worker, D1 database, Cloudflare Access application, and explicit-email policy are deployed at `https://legacy-automotive-access-v2.krishvedi-private-reports.workers.dev`. The older Worker and database remain separate.

## Review locally

Run `node cloudflare/preview-access.mjs` from the project folder, then open `http://127.0.0.1:8088/?accessPreview=1`. The preview uses only fictional users and sessions and does not connect to Tally, Aiven, or Cloudflare D1.

## Owner controls

Open **Settings → Access**. Add a viewer by email. New viewers can see reports but start with exports disabled. Use the pencil to enable export formats and report pages, the shield to revoke or restore access, and the user removal icon to remove a viewer. The owner row is protected. Use **Sign-in sessions** to revoke a viewer's current application session and **Audit Log** to review events. If Cloudflare's policy update fails, the warning offers **Retry Cloudflare sign-in list**; the application still denies revoked viewers immediately.

Application export controls cannot prevent copying visible information, browser modification, or external screen capture. Print permission may allow a user to choose Save as PDF in the print dialog. Browser details in the sessions list are reported values, not proof of a physical device. Shortcut log entries are reported attempts, not verified screenshots. An export authorization log means permission was granted, not that a file finished downloading.

## Manual Tally upload

On this PC, open TallyPrime with **LEGACY AUTOMOTIVE** selected. In the local dashboard at `http://localhost:3001`, run **Scan** to save a JSON export on this computer. Then open **Settings → Cloud Deployment** and click **Publish to Cloudflare**. Publish reads those saved files; it does not query Tally or Aiven. The button is unavailable until a scan succeeds. Run Scan and Publish again whenever you want to refresh the site. If the free D1 plan pauses writes for its daily quota, publish again after the reset; the local comparison copy retains completed batches. `run-access-v2-sync.bat` is the command-line equivalent of the Publish button and also uses only the saved Scan files.

New Sales and Purchase vouchers are handled by their GUIDs, and changed accounting/inventory child rows are replaced as voucher groups. Rows missing from one Tally export are retained pending deletion confirmation. The local fictional-data tests cover these rules; a live sync still requires your manual run and review.

## Deployment record and checks

1. The new D1 database ID is `b6773a10-f57d-431f-b734-04c5be2305c5`. The Access app ID is `f417d7eb-4ee5-4388-98e9-f19e1c472f3c`; its policy ID is `07c72cf3-a150-4093-b1a3-455403cae439`. Its explicit Allow list currently contains only the pinned owner. `wrangler.access-v2.jsonc` contains these non-secret identifiers.
2. The `Access: Apps and Policies Write` token is account-scoped, broader than this one app. It must be stored only in the new Worker secret `CF_ACCESS_API_TOKEN`; rotate it by 31 October 2027. The token value is not in project files.
3. Signed-out requests to the page and API were verified to redirect to Access. The owner should sign in and check Settings → Access after the secret is saved. Add a fictional viewer, test disabled exports and then an allowed format/page combination. Check a second browser is blocked while its first session is active. Revoke the viewer and verify the old session is denied.
4. Share the new Worker URL with clients after the manual data upload and owner checks. Its `krishvedi-private-reports.workers.dev` suffix belongs to the Cloudflare account; changing that suffix would affect other Workers. A custom domain is the safe way to get a cleaner client URL.

The local test command is `node --test cloudflare/access-service.test.mjs cloudflare/access-ui.test.mjs cloudflare/sync-rules.test.mjs`.
