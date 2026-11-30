@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-windows.ps1" -NewAccount
if errorlevel 1 (
  echo.
  echo Account setup needs attention. See the message above.
  pause
  exit /b 1
)
echo.
echo Complete the new account login in the LBank window and confirm it in the dashboard.
echo Trading starts only when you press Start.
pause
