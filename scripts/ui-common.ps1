# Shared UI helpers for the panel launcher and tray:
# Edge lookup, dedicated panel profile, and Edge --app window arguments.
function Find-EdgePath {
    param([string]$Preferred = '')
    if ($Preferred) {
        if (Test-Path -LiteralPath $Preferred) { return $Preferred }
        return ''
    }
    $candidates = @(
        'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
        'C:\Program Files\Microsoft\Edge\Application\msedge.exe'
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) { return $candidate }
    }
    return ''
}

function Get-PanelProfileDir {
    return (Join-Path $env:LOCALAPPDATA 'v2rayn-traffic\panel-profile')
}

function Get-EdgeAppArgs {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$ProfileDir,
        [string]$WindowSize = '1280,900'
    )
    return "--app=$Url --user-data-dir=`"$ProfileDir`" --no-first-run --no-default-browser-check --window-size=$WindowSize"
}
