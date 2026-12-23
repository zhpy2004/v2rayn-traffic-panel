@echo off
setlocal
cd /d "%~dp0"

echo Removing logon autostart entries and desktop shortcut, stopping watcher/tray/panel, and restoring the system proxy...
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\uninstall-panel.ps1"
if errorlevel 1 (
  echo.
  echo [FAILED] Uninstall did not finish cleanly.
  pause
  exit /b 1
)

echo.
echo Done. System proxy restored from the pre-capture backup (uninstall is the only flow that restores it).
pause
