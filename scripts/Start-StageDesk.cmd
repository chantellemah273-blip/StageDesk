@echo off
setlocal
cd /d "%~dp0.."

if not exist node_modules (
  echo [StageDesk] Installing server dependencies...
  call npm install || exit /b 1
)
if not exist web\node_modules (
  echo [StageDesk] Installing web dependencies...
  call npm --prefix web install || exit /b 1
)
if not exist web\dist\index.html (
  echo [StageDesk] Building web workbench...
  call npm run build || exit /b 1
)

echo [StageDesk] Starting gateway on http://127.0.0.1:3308 ...
node server\server.mjs
