# Remove the logon autostart entries and desktop launcher shortcut created by install-startup.ps1.
param(
    [string]$StartupDir = [Environment]::GetFolderPath('Startup'),
    [string]$DesktopDir = [Environment]::GetFolderPath('Desktop')
)
$startup = $StartupDir
$names = @('V2RayN-Traffic-Watcher.lnk', 'V2RayN-Traffic-Tray.lnk', 'v2rayn-traffic-panel.vbs')

foreach ($name in $names) {
    $path = Join-Path $startup $name
    if (Test-Path -LiteralPath $path) {
        Remove-Item -LiteralPath $path -Force
        Write-Host "[OK] removed: $path"
    }
}

$desktopShortcut = Join-Path $DesktopDir '启动流量面板.lnk'
if (Test-Path -LiteralPath $desktopShortcut) {
    Remove-Item -LiteralPath $desktopShortcut -Force
    Write-Host "[OK] removed: $desktopShortcut"
}

Write-Host "[INFO] Autostart entries cleared."
