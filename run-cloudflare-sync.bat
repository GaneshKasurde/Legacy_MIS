@echo off
cd /d "%~dp0"
echo Keep TallyPrime open with LEGACY AUTOMOTIVE selected.
echo New and edited vouchers will be checked every 15 minutes.
node cloudflare\sync-tally-to-d1.mjs --apply --watch
