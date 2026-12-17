@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-windows.ps1" -EntryScript start-aster.mjs
if errorlevel 1 (
  echo Aster setup needs attention. Check the message above.
  pause
  exit /b 1
)
