@echo off
setlocal
cd /d "%~dp0"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Install Node.js 22.18 or newer, then open START-DARKEX.cmd again.
  pause
  exit /b 1
)
node.exe scripts/start-darkex.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
pause
