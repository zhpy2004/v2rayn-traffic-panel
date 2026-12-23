# INTERNAL restore used ONLY by the uninstall flow (uninstall-panel.ps1).
# Restores the Windows system proxy from data/proxy-original.json (falling back to
# SQLite meta['proxy.original']), clears the panel capture marker and removes the
# on-disk backup. Standalone: works even when the panel process is not running.
param(
    [string]$Root = (Split-Path -Parent $PSScriptRoot),
    [switch]$SkipRegistry,
    # Test seams: override reg.exe with a fake script and/or skip the WinINet notify,
    # so offline tests can exercise exact registry restore semantics without touching
    # the real HKCU registry or shell notifications.
    [string]$RegExe = 'reg.exe',
    [switch]$SkipNotify
)
$ErrorActionPreference = 'Stop'
$dataDir = Join-Path $Root 'data'
$file = Join-Path $dataDir 'proxy-original.json'
$db = Join-Path $dataDir 'traffic.db'
$key = 'HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings'

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$clearScript = Join-Path $PSScriptRoot 'clear-proxy-marker.mjs'
$backupRaw = $null

if (Test-Path -LiteralPath $file) {
    $backupRaw = Get-Content -LiteralPath $file -Raw -Encoding UTF8
} elseif (Test-Path -LiteralPath $db) {
    if (-not $nodeCmd) {
        Write-Error "node not found; cannot read panel proxy backup from $db"
        exit 1
    }
    $marker = & $nodeCmd.Source --disable-warning=ExperimentalWarning $clearScript --read $db
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to read panel proxy marker from $db"
        exit 1
    }
    if ($marker) { $backupRaw = ($marker -join "`n").Trim() }
}

if (-not $backupRaw) {
    Write-Host "No proxy backup found: $file" -ForegroundColor Yellow
    Write-Host "Nothing to restore."
    exit 0
}

$b = $backupRaw | ConvertFrom-Json

# Clear the marker before any slow registry/WinINet work so the panel guard stops
# immediately (and a later panel start does not think the proxy is still captured).
if (Test-Path -LiteralPath $db) {
    if (-not $nodeCmd) {
        Write-Error "node not found; cannot clear panel proxy marker in $db"
        exit 1
    }
    & $nodeCmd.Source --disable-warning=ExperimentalWarning $clearScript $db
    if ($LASTEXITCODE -ne 0) {
        Write-Error "Failed to clear panel proxy marker in $db"
        exit 1
    }
}

$enableValue = if ($b.enabled) { '1' } else { '0' }
# Exact backup semantics: missing/empty values are absences, not empty strings.
# Capture always merges the loopback bypass list into ProxyOverride, so restoring
# an empty/missing original override must delete the value instead of leaving the
# panel's bypass list behind. Same for a missing AutoConfigURL.
$serverValue = if ($null -ne $b.server) { [string]$b.server } else { '' }
$overrideValue = if ($null -ne $b.override) { [string]$b.override } else { '' }
$autoConfigValue = if ($null -ne $b.autoConfig) { [string]$b.autoConfig } else { '' }
$overrideLabel = if ($overrideValue) { $overrideValue } else { '<delete>' }
$autoConfigLabel = if ($autoConfigValue) { $autoConfigValue } else { '<delete>' }
Write-Host "Target: ProxyServer=$serverValue ProxyEnable=$enableValue ProxyOverride=$overrideLabel AutoConfigURL=$autoConfigLabel"

if ($SkipRegistry) {
    Write-Host "SkipRegistry: skipping registry restore and WinINet notify (marker cleared only)."
} else {
    & $RegExe add $key /v ProxyServer /t REG_SZ /d "$serverValue" /f | Out-Null
    & $RegExe add $key /v ProxyEnable /t REG_DWORD /d $enableValue /f | Out-Null
    if ($overrideValue) {
        & $RegExe add $key /v ProxyOverride /t REG_SZ /d "$overrideValue" /f | Out-Null
    } else {
        & $RegExe delete $key /v ProxyOverride /f | Out-Null
    }
    if ($autoConfigValue) {
        & $RegExe add $key /v AutoConfigURL /t REG_SZ /d "$autoConfigValue" /f | Out-Null
    } else {
        & $RegExe delete $key /v AutoConfigURL /f | Out-Null
    }

    if (-not $SkipNotify) {
        Add-Type -Namespace WinInet -Name Native -MemberDefinition @'
[DllImport("wininet.dll", SetLastError = true)]
public static extern bool InternetSetOption(IntPtr hInternet, int dwOption, IntPtr lpBuffer, int dwBufferLength);
'@
        [void][WinInet.Native]::InternetSetOption([IntPtr]::Zero, 39, [IntPtr]::Zero, 0)
        [void][WinInet.Native]::InternetSetOption([IntPtr]::Zero, 37, [IntPtr]::Zero, 0)
    }
    Write-Host "System proxy restored to: $serverValue (enabled=$($b.enabled))" -ForegroundColor Green
}

if (Test-Path -LiteralPath $file) {
    Remove-Item -LiteralPath $file -Force
}
