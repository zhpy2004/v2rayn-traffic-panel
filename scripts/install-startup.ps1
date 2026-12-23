# Install logon autostart entries and the desktop launcher shortcut
# (current user, no admin needed).
# Startup folder: watcher and tray shortcuts.
# Desktop: "启动流量面板" shortcut -> hidden idempotent launcher.
# Directories are overridable so offline tests never touch the real Startup/Desktop.
param(
    [string]$StartupDir = [Environment]::GetFolderPath('Startup'),
    [string]$DesktopDir = [Environment]::GetFolderPath('Desktop')
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$scripts = Join-Path $root 'scripts'
$wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'

$wsh = New-Object -ComObject WScript.Shell

New-Item -ItemType Directory -Force -Path $StartupDir | Out-Null

$entries = @(
    @{ Name = 'V2RayN-Traffic-Watcher.lnk'; Vbs = Join-Path $scripts 'watcher-hidden.vbs'; Desc = 'V2RayN traffic panel watcher' },
    @{ Name = 'V2RayN-Traffic-Tray.lnk'; Vbs = Join-Path $scripts 'tray-hidden.vbs'; Desc = 'V2RayN traffic panel tray icon' }
)

foreach ($e in $entries) {
    $path = Join-Path $StartupDir $e.Name
    $sc = $wsh.CreateShortcut($path)
    $sc.TargetPath = $wscript
    $sc.Arguments = "`"$($e.Vbs)`""
    $sc.WorkingDirectory = $root
    $sc.Description = $e.Desc
    $sc.Save()
    Write-Host "[OK] $path"
}

# 桌面快捷方式：启动流量面板（幂等重启看护/托盘/面板并打开页面）
New-Item -ItemType Directory -Force -Path $DesktopDir | Out-Null
$desktopPath = Join-Path $DesktopDir '启动流量面板.lnk'
$desktopSc = $wsh.CreateShortcut($desktopPath)
$desktopSc.TargetPath = $wscript
$desktopSc.Arguments = "`"$(Join-Path $scripts 'launcher-hidden.vbs')`""
$desktopSc.WorkingDirectory = $root
$desktopSc.Description = '启动 V2RayN 流量面板（看护/托盘/面板）'
$desktopSc.Save()
Write-Host "[OK] $desktopPath"

# 清理旧版本生成的单个 vbs
$legacy = Join-Path $StartupDir 'v2rayn-traffic-panel.vbs'
if (Test-Path -LiteralPath $legacy) {
    Remove-Item -LiteralPath $legacy -Force
    Write-Host "[OK] removed legacy entry: $legacy"
}

Write-Host ''
Write-Host 'Autostart and desktop shortcut installed. Activate now without signing out: double-click 启动流量面板 on the desktop or run start-watch.cmd'
