@echo off
setlocal
cd /d "%~dp0.."

if not exist web\dist\index.html (
  echo [StageDesk] Building web workbench first...
  call npm --prefix web install || exit /b 1
  call npm run build || exit /b 1
)

echo [StageDesk] Starting remote access proxy on http://127.0.0.1:3311 ...
node scripts\remote-workbench-proxy.mjs
