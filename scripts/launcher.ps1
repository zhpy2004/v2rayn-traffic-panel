# 「启动流量面板」桌面启动器（幂等、隐藏、可重复双击）：
#   1. 清除 data/tray.off 手动退出托盘标记；
#   2. 看护未运行则隐藏启动看护（沿用 watcher 单实例保护）；
#   3. 托盘未运行则隐藏启动托盘；
#   4. 轮询 /api/health 等待面板就绪（超时给出提示并退出非零）；
#   5. 就绪后调用幂等的 POST /api/proxy {"action":"apply"} 确保系统代理指向 10810；
#   6. 打开面板页面（优先 Edge --app 独立窗口，缺失/失败回退默认浏览器）。
# 参数用于离线测试注入临时根目录/假面板 URL/假 Edge 路径；默认值适用于真实使用。
param(
    [string]$Root = (Split-Path -Parent $PSScriptRoot),
    [string]$PanelUrl = 'http://127.0.0.1:8787',
    [int]$WaitTimeoutSec = 30,
    [string]$EdgePath = '',
    [string]$ProfileDir = '',
    [switch]$NoDialog,
    [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'

$dataDir = Join-Path $Root 'data'
$logFile = Join-Path $dataDir 'launcher.log'

function Write-LauncherLog([string]$message) {
    $line = "$(Get-Date -Format o) $message"
    try {
        if (-not (Test-Path -LiteralPath $dataDir)) {
            New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
        }
        Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
    } catch {
        # 日志写不了不影响启动流程
    }
    try { Write-Host $line } catch { }
}

function Get-PidFileValue([string]$pidFile) {
    try {
        if (-not (Test-Path -LiteralPath $pidFile)) { return 0 }
        $raw = Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -eq $raw) { return 0 }
        $procId = 0
        if (-not [int]::TryParse(([string]$raw).Trim(), [ref]$procId)) { return 0 }
        if ($procId -le 0) { return 0 }
        return $procId
    } catch {
        return 0
    }
}

function Test-PidFileAlive([string]$pidFile) {
    $procId = Get-PidFileValue $pidFile
    if ($procId -le 0) { return $false }
    try {
        return [bool](Get-Process -Id $procId -ErrorAction SilentlyContinue)
    } catch {
        return $false
    }
}

function Start-HiddenScript([string]$vbsPath) {
    $wscript = Join-Path $env:SystemRoot 'System32\wscript.exe'
    Start-Process -FilePath $wscript -ArgumentList ('"' + $vbsPath + '"') -WorkingDirectory $Root -WindowStyle Hidden | Out-Null
}

function Resolve-EdgePath {
    if ($EdgePath) {
        if (Test-Path -LiteralPath $EdgePath) { return $EdgePath }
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

function Invoke-PanelHealth([string]$url) {
    try {
        $res = Invoke-RestMethod -Uri $url -Method Get -TimeoutSec 2 -ErrorAction Stop
        if ($null -ne $res -and $res.ok -eq $false) { return $false }
        return $true
    } catch {
        return $false
    }
}

function Show-LauncherWarning([string]$message) {
    if ($NoDialog) { return }
    try {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.MessageBox]::Show(
            $message,
            '启动流量面板',
            [System.Windows.Forms.MessageBoxButtons]::OK,
            [System.Windows.Forms.MessageBoxIcon]::Warning
        ) | Out-Null
    } catch {
        # 无法弹窗时至少保留日志
    }
}

try {
    if (-not (Test-Path -LiteralPath $dataDir)) {
        New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
    }

    $base = $PanelUrl.TrimEnd('/')
    $healthUrl = "$base/api/health"

    # 1. 清除手动退出托盘标记（看护看到 tray.off 时不会自动拉起托盘）
    $trayOffMarker = Join-Path $dataDir 'tray.off'
    if (Test-Path -LiteralPath $trayOffMarker) {
        try {
            Remove-Item -LiteralPath $trayOffMarker -Force -ErrorAction Stop
            Write-LauncherLog '已清除 data/tray.off 标记'
        } catch {
            Write-LauncherLog "清除 tray.off 失败：$($_.Exception.Message)"
        }
    } else {
        Write-LauncherLog 'data/tray.off 不存在，无需清除'
    }

    # 2. 看护未运行则隐藏启动（看护自身仍有单实例保护）
    $watcherPidFile = Join-Path $dataDir 'watcher.pid'
    $watcherVbs = Join-Path $Root 'scripts\watcher-hidden.vbs'
    if (Test-PidFileAlive $watcherPidFile) {
        Write-LauncherLog "看护已在运行（pid=$(Get-PidFileValue $watcherPidFile)），跳过启动"
    } elseif (Test-Path -LiteralPath $watcherVbs) {
        Start-HiddenScript $watcherVbs
        Write-LauncherLog '已隐藏启动看护'
    } else {
        Write-LauncherLog "未找到看护隐藏启动脚本：$watcherVbs"
    }

    # 3. 托盘未运行则隐藏启动（托盘自身仍有单实例保护）
    $trayPidFile = Join-Path $dataDir 'tray.pid'
    $trayVbs = Join-Path $Root 'scripts\tray-hidden.vbs'
    if (Test-PidFileAlive $trayPidFile) {
        Write-LauncherLog "托盘已在运行（pid=$(Get-PidFileValue $trayPidFile)），跳过启动"
    } elseif (Test-Path -LiteralPath $trayVbs) {
        Start-HiddenScript $trayVbs
        Write-LauncherLog '已隐藏启动托盘'
    } else {
        Write-LauncherLog "未找到托盘隐藏启动脚本：$trayVbs"
    }

    # 4. 等待面板就绪（超时给出可理解提示并退出）
    $timeoutMs = [Math]::Max(0, $WaitTimeoutSec) * 1000
    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    $ready = $false
    while ($true) {
        if (Invoke-PanelHealth $healthUrl) {
            $ready = $true
            break
        }
        if ($stopwatch.ElapsedMilliseconds -ge $timeoutMs) { break }
        Start-Sleep -Milliseconds 300
    }
    if (-not $ready) {
        Write-LauncherLog "等待面板就绪超时（${WaitTimeoutSec}s）：$healthUrl"
        Show-LauncherWarning "流量面板未在 $WaitTimeoutSec 秒内就绪。`n请查看 $Root\data\watcher.log 排查后重试。"
        exit 1
    }
    Write-LauncherLog "面板已就绪：$healthUrl"

    # 5. 幂等 ensure/apply 系统代理指向 10810（安全模式/接口不可用时只记录，不阻塞打开面板）
    try {
        $proxyResp = Invoke-RestMethod -Uri "$base/api/proxy" -Method Post -ContentType 'application/json' -Body '{"action":"apply"}' -TimeoutSec 5 -ErrorAction Stop
        if ($null -ne $proxyResp -and $proxyResp.ok -eq $false) {
            Write-LauncherLog "系统代理 ensure/apply 未成功：$($proxyResp.error)"
        } else {
            Write-LauncherLog '系统代理 ensure/apply 完成（已幂等指向面板中转）'
        }
    } catch {
        Write-LauncherLog "系统代理 ensure/apply 失败（可能为安全模式或接口不可用）：$($_.Exception.Message)"
    }

    # 6. 打开面板页面：优先 Edge --app 独立窗口（专用 profile），失败/缺失回退默认浏览器
    $url = "$base/"
    $edge = Resolve-EdgePath
    $profile = if ($ProfileDir) {
        $ProfileDir
    } else {
        Join-Path $env:LOCALAPPDATA 'v2rayn-traffic\panel-profile'
    }
    if ($edge) {
        $argLine = "--app=$url --user-data-dir=`"$profile`" --no-first-run --no-default-browser-check --window-size=1280,900"
        Write-LauncherLog "打开面板（Edge 独立窗口）：$edge $argLine"
        if (-not $NoOpen) {
            try {
                Start-Process -FilePath $edge -ArgumentList $argLine -ErrorAction Stop | Out-Null
            } catch {
                Write-LauncherLog "Edge 打开失败，回退默认浏览器：$($_.Exception.Message)"
                try { Start-Process $url -ErrorAction Stop | Out-Null } catch {
                    Write-LauncherLog "打开面板失败：$($_.Exception.Message)"
                }
            }
        }
    } else {
        Write-LauncherLog "打开面板（默认浏览器）：$url"
        if (-not $NoOpen) {
            try {
                Start-Process $url -ErrorAction Stop | Out-Null
            } catch {
                Write-LauncherLog "打开面板失败：$($_.Exception.Message)"
            }
        }
    }
    exit 0
} catch {
    Write-LauncherLog "启动器异常：$($_.Exception.Message)"
    Show-LauncherWarning "启动流量面板时出错：$($_.Exception.Message)`n请查看 $logFile"
    exit 1
}
