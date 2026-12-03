@echo off
setlocal
cd /d "%~dp0"
set "TALLY_D1_DATABASE=legacy-automotive-access-v2"
set "TALLY_WRANGLER_CONFIG=wrangler.access-v2.jsonc"
set "TALLY_MIGRATION_DIR=.migration/refresh-20261030-final"
set "TALLY_SYNC_STATE_DIR=.migration/access-v2-sync"
echo Publish the completed local Tally Scan to the NEW Legacy Automotive D1 database.
if not exist "csv\publish-meta.json" (
  echo No completed local Scan was found. Run Scan in the local dashboard first.
  exit /b 1
)
echo This command does not write to Aiven or the old D1 database.
node cloudflare\sync-tally-to-d1.mjs --apply --bootstrap-new-db --use-existing-export %*
if errorlevel 1 (
  echo Upload paused or failed. Read the message above; rerun this file to resume.
  exit /b 1
)
echo Manual upload complete.
