@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-windows.ps1"
if errorlevel 1 (
  echo.
  echo Setup needs attention. See the message above.
  pause
  exit /b 1
)
echo.
echo Setup complete. You can close this window.
pause
