# Restore the Windows system proxy from data/proxy-original.json.
# Standalone: works even when the panel process is not running.
# Also clears the panel's captured marker (SQLite meta['proxy.original']) and the
# on-disk backup first, so the always-on recapture guard will not fight the restore.
param(
    [string]$Root = (Split-Path -Parent $PSScriptRoot),
    [switch]$SkipRegistry
)
$ErrorActionPreference = 'Stop'
$dataDir = Join-Path $Root 'data'
$file = Join-Path $dataDir 'proxy-original.json'
$db = Join-Path $dataDir 'traffic.db'
$key = 'HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings'

if (-not (Test-Path $file)) {
    Write-Host "No backup found: $file" -ForegroundColor Yellow
    Write-Host "Nothing to restore."
    exit 1
}

$b = Get-Content $file -Raw | ConvertFrom-Json

# Clear the marker before any slow registry/WinINet work so the panel guard stops
# immediately (and a later panel start does not think the proxy is still captured).
if (Test-Path $db) {
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
        Write-Error "node not found; cannot clear panel proxy marker in $db"
        exit 1
    }
    $clearScript = Join-Path $PSScriptRoot 'clear-proxy-marker.mjs'
    & $nodeCmd.Source --disable-warning=ExperimentalWarning $clearScript $db
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to clear panel proxy marker in $db"
        exit 1
    }
}

if ($SkipRegistry) {
    Write-Host "SkipRegistry: skipping registry restore and WinINet notify (marker cleared only)."
} else {
    & reg.exe add $key /v ProxyServer /t REG_SZ /d "$($b.server)" /f | Out-Null
    $enableValue = if ($b.enabled) { '1' } else { '0' }
    & reg.exe add $key /v ProxyEnable /t REG_DWORD /d $enableValue /f | Out-Null
    if ($b.override) {
        & reg.exe add $key /v ProxyOverride /t REG_SZ /d "$($b.override)" /f | Out-Null
    }
    if ($b.autoConfig) {
        & reg.exe add $key /v AutoConfigURL /t REG_SZ /d "$($b.autoConfig)" /f | Out-Null
    }

    Add-Type -Namespace WinInet -Name Native -MemberDefinition @'
[DllImport("wininet.dll", SetLastError = true)]
public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);
'@
    [void][WinInet.Native]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
    [void][WinInet.Native]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
}

if (Test-Path $file) {
    Remove-Item -LiteralPath $file -Force
}

Write-Host "System proxy restored to: $($b.server) (enabled=$($b.enabled))" -ForegroundColor Green
