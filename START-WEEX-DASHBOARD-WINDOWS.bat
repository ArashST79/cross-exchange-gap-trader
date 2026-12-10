@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-windows.ps1" -EntryScript start-weex-dashboard.mjs
if errorlevel 1 (
  echo WEEX dashboard needs attention. Check the message above.
  pause
  exit /b 1
)
