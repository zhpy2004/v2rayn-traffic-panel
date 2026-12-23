# Remove the logon autostart entries created by install-startup.ps1.
param(
    [string]$StartupDir = [Environment]::GetFolderPath('Startup')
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

Write-Host "[INFO] Autostart entries cleared."
