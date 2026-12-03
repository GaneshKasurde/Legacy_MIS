@echo off
setlocal
cd /d "%~dp0"
set "TALLY_LOCAL_COMPANY=%~1"
if not defined TALLY_LOCAL_COMPANY set "TALLY_LOCAL_COMPANY=vogue-motocorp"
set "PORT=%~2"
if not defined PORT set "PORT=3003"
echo Opening %TALLY_LOCAL_COMPANY% on http://127.0.0.1:%PORT%
node server\index.mjs
if errorlevel 1 pause
