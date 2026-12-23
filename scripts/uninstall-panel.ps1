# Uninstall flow (internal, called by uninstall-autostart.cmd):
#   1. remove logon autostart entries and the desktop launcher shortcut
#   2. stop watcher
#   3. stop tray
#   4. stop panel via /api/shutdown (non-uninstall shutdown keeps system proxy)
#   5. restore system proxy from backup, clear SQLite marker and backup file
# Parameters allow offline tests to use temp dirs / fake panel port / fake stop
# scripts and avoid touching real processes or the real registry.
param(
    [string]$Root = (Split-Path -Parent $PSScriptRoot),
    [string]$StartupDir = [Environment]::GetFolderPath('Startup'),
    [string]$DesktopDir = [Environment]::GetFolderPath('Desktop'),
    [string]$PanelUrl = 'http://127.0.0.1:8787',
    [switch]$SkipRegistry,
    [string]$StopWatcherScript = (Join-Path $PSScriptRoot 'stop-watcher.ps1'),
    [string]$StopTrayScript = (Join-Path $PSScriptRoot 'stop-tray.ps1')
)
$ErrorActionPreference = 'Stop'

Write-Host 'Uninstalling traffic panel: remove autostart, stop background processes, restore system proxy.'

Write-Host 'Step 1/5: Removing logon autostart entries and desktop shortcut...'
& (Join-Path $PSScriptRoot 'uninstall-startup.ps1') -StartupDir $StartupDir -DesktopDir $DesktopDir

Write-Host 'Step 2/5: Stopping the background watcher...'
& $StopWatcherScript
if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
    Write-Error "Watcher stop script failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host 'Step 3/5: Stopping the tray icon...'
& $StopTrayScript
if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
    Write-Error "Tray stop script failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}

Write-Host 'Step 4/5: Stopping the panel (system proxy is kept until step 5)...'
try {
    Invoke-RestMethod -Method Post -Uri ($PanelUrl.TrimEnd('/') + '/api/shutdown') -TimeoutSec 5 | Out-Null
    Write-Host 'Panel stopped.'
} catch {
    Write-Host 'Panel was not running or did not respond.'
}

Write-Host 'Step 5/5: Restoring system proxy from backup and clearing capture marker...'
$restoreScript = Join-Path $PSScriptRoot 'restore-proxy.ps1'
if ($SkipRegistry) {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $restoreScript -Root $Root -SkipRegistry
} else {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $restoreScript -Root $Root
}
if ($LASTEXITCODE -ne 0) {
    Write-Error "System proxy restore failed with exit code $LASTEXITCODE"
    exit $LASTEXITCODE
}
Write-Host 'Uninstall flow complete.'
