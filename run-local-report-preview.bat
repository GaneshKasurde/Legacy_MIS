@echo off
cd /d "%~dp0"
set "TALLY_LOCAL_REPORT_DB="
set "PORT=3002"
echo Local report preview: http://localhost:3002
echo Uses .local\tally.sqlite on this PC. Scan and testing do not contact D1.
node server\index.mjs
