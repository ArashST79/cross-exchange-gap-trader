@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-windows.ps1" -EntryScript start-weex.mjs
if errorlevel 1 (
  echo.
  echo WEEX Chrome setup needs attention. See the message above.
  pause
  exit /b 1
)
echo.
echo Sign in to WEEX in Chrome. This launcher never starts trading.
pause
