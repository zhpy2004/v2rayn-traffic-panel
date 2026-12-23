@echo off
setlocal
cd /d "%~dp0"
title V2RayN Traffic Panel

rem System proxy is always captured on startup and kept on 127.0.0.1:10810.
rem Only uninstall-autostart.cmd restores the original system proxy.
set TRAFFIC_OPEN=1

node --disable-warning=ExperimentalWarning src\server.js

echo.
echo Panel exited. System proxy stays on 127.0.0.1:10810 (only uninstall restores it).
echo If you cannot browse now, restart the panel with start-watch.cmd or start.cmd.
pause
