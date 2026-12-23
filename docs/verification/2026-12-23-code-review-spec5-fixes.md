# Spec #5 代码复核修复验证记录

- 日期：2026-12-23
- 工作树/分支：`E:\deepseek-harness\v2rayn-traffic-wt-fixes5` / `fix/code-review-spec-5`（基于集成分支 `feat/spec-5-emergency-direct` @ `70f7c8b`）
- 环境：Windows + PowerShell 5.1 + Node.js `v24.11.1`
- 约束：自动化验证**不触碰真实系统代理/真实注册表、真实 V2RayN、在线面板/看护（8787/10810）、真实桌面对话框/启动文件夹、真实 `data/`**；
  所有测试使用临时目录/临时 DB/随机回环端口/假系统代理 IO/假面板/假停进程脚本/假 reg 脚本，测试后清理临时目录与进程。

## 复核问题修复映射

### Spec 问题

| 编号 | 修复 | 验证 |
|---|---|---|
| A2 空/缺失 `ProxyOverride` 还原 | `scripts/restore-proxy.ps1` 按备份精确还原：备份中为空/缺失的 `ProxyOverride` 与 `AutoConfigURL` 改为 `reg delete`，不再留下面板绕过列表；新增 `-RegExe` / `-SkipNotify` 测试缝（默认仍 `reg.exe` + WinINet 通知）。`src/systemproxy.js` 中无生产调用者的 `restoreSystemProxy` 按标准项 12 直接移除，JS 侧不再存在同逻辑。 | `test/restore-proxy-marker.mjs` 新增 empty/missing 两场景（临时假 reg 脚本断言 `delete ... ProxyOverride` / `AutoConfigURL` 且无空值 add） |
| A3 测试缝仅部分覆盖 | `scripts/uninstall-panel.ps1` 用 `-StopWatcherScript` / `-StopTrayScript` 替代 `-SkipProcessStop`，测试注入假停进程脚本真正走停看护/停托盘分支；`test/desktop-launcher.mjs` 新增 3 个单组件场景：仅托盘退出、仅看护停止、面板被杀后由看护恢复期间等待就绪。 | `test/restore-proxy-marker.mjs` 断言假脚本被调用、顺序日志为 `watcher → tray → panel`、调用 `/api/shutdown` 时两进程已停；`test/desktop-launcher.mjs` 新增场景全部通过 |
| B1 无关 `resolveGeositePath` 重构 | 决定：**恢复 `main` 的原始实现**（`src/server.js` 中该函数与 `main` 一致），保持 diff 范围收敛；C3 的隔离改由显式测试隔离开关完成，不依赖该重构。 | `git diff main -- src/server.js` 中 `resolveGeositePath` 无差异；非安全模式冒烟通过 |
| C1 调试脚本改写真实系统代理 | `test/run-panel-debug.mjs` 强制 `TRAFFIC_SAFE_MODE=1`、`TRAFFIC_V2RAYN_DETECT=0`，独立 PID 文件 `data/debug-panel.pid`，启动前自动创建 `data/`；仍使用独立端口 8795/10815 与 `data/debug.db`。 | 实际运行调试脚本：`/api/health` 正常、`/api/overview` 显示 `proxy_enabled=False captured=False v2rayN=False routingMode=''`、日志出现安全模式跳过自动接管、`/api/shutdown` 正常退出；随后清理工作树 `data/` |
| C2 开启应急 ensure 失败仍报成功 | `POST /api/settings` 在非安全模式开启 `emergencyDirect` 时，若 `ensureCurrentProxy()` 失败：回滚本次设置（`store.meta` 恢复原 settings、必要的话恢复悬浮球与分流/绕过列表、重新配置 Router）、广播回滚后的设置，并返回 HTTP 500 `{ok:false,error:"开启应急直连失败：..."}`。UI 现有失败分支显示错误并刷新 overview；托盘 `Invoke-PanelSettingToggle` catch 显示「切换失败」并刷新。 | `test/server-smoke.mjs` 非安全模式注入 `state.failNext=true`：开启应急返回 500、设置仍为 false、`/api/route` 保持 `proxy`、代理未被改写/备份未被覆盖；`test/server-smoke.mjs` 浏览器失败提示用例 + 托盘静态断言 `切换失败` |
| C3 非安全冒烟探测真实 V2RayN | `src/config.js` 新增 `v2rayNDetect: TRAFFIC_V2RAYN_DETECT !== '0'`；`src/v2rayn.js` 的 `findV2RayNExe()` 与 `src/systemproxy.js` 的 `isV2RayNRunning()` 在此开关关闭时直接返回空/false（不 spawn PowerShell/tasklist、不读 `guiNDB.db`）；`test/server-smoke.mjs` 启动隔离面板统一传 `TRAFFIC_V2RAYN_DETECT=0` 并断言 `/api/overview` 的 `v2rayN=false`、`routingMode=''`。 | `test/server-smoke.mjs` 非安全模式冒烟通过（含 overview 隔离断言） |
| A1 真实桌面快捷方式/人工验收 | **按指示推迟**：未创建/触碰真实桌面或 Startup 快捷方式、未启动真实进程；脚本/测试保持就绪，由合并后的编排步骤人工验收。 | 未执行（编排后续） |
| D1 历史验证文档 | 信息性历史记录，不改写历史；旧文档中已移除的 `SkipProcessStop`/`suspend`/`restoreSystemProxy` 描述仅作历史记录保留。 | — |

### Standards 问题

| 编号 | 修复 |
|---|---|
| 9 重复注册表写入序列 | `src/systemproxy.js` 抽取 `writeCapturedProxy(adapter, relayPort, before, extraBypass)`，首次捕获与后续 apply 共用。 |
| 10 命名不清 | `ioFor` 局部变量统一命名 `adapter`；`loadExistingBackup(store, h)` 重命名为 `loadOrAdoptBackup(store)`（显式体现会回写 `store.meta`）。 |
| 11 options/IO 混淆与双注入入口 | `applyCapture(store, relayPort, extraBypass, { onlyExisting })` 只接收选项；移除所有逐调用 `io` 参数，只保留 `setSystemProxyIO(io)` 单一注入入口（测试预加载与离线单测共用），无兼容层保留；去掉递归把已解析 adapter 传回的模式。 |
| 12 死生产路径/测试专用 API | 删除 JS `restoreSystemProxy` 导出（卸载只用 `scripts/restore-proxy.ps1`）及未使用导出 `readBackupFile` 包装、`PROXY_BACKUP_FILE` 导出；`src/proxyguard.js` 删除只有测试使用的 `suspend()/resume()/suspended`，保留 `stop()` 与读取后 `captured()` 复核；`test/proxy-guard.mjs`/`test/system-proxy-ensure.mjs` 同步调整（改为验证标记被清除/stop 的竞态）。 |
| 13 `allowsDirectFallback(_host)` 无用参数 | `src/router.js` 改为 `allowsDirectFallback()`；`src/relay.js` 调用 `this.directFallback()`；`src/server.js` 与 `test/selftest.mjs` 同步去掉 host 参数。 |
| 14 重复 PowerShell | 新增 `scripts/ui-common.ps1`（`Find-EdgePath`、`Get-PanelProfileDir`、`Get-EdgeAppArgs`），`launcher.ps1` 与 `tray.ps1` 复用；`tray.ps1` 抽取 `Invoke-PanelSettingToggle` 供应急直连与悬浮球开关共用；相关静态测试已更新。 |
| 15 过期注释 | 更新 `src/server.js` 守卫注释、`src/proxyguard.js` 头注释、`src/systemproxy.js` 头注释与内部说明；README 移除“systemproxy.js 内部还原”旧表述并补充精确还原/测试隔离开关/共享辅助说明。 |
| 16 重复测试辅助 | 新增 `test/helpers.mjs`：`sleep`、`runAsync`、`waitFor` 与共享 `createFakeSystemProxyIO`（内存版与 `test/fake-system-proxy-io.mjs` 预加载文件版共用同一契约，含 `failNext` 失败注入）；`desktop-launcher`/`restore-proxy-marker`/`server-smoke`/`system-proxy-ensure` 均改用共享辅助。 |

## 执行的命令与结果

```powershell
npm run selftest
node --disable-warning=ExperimentalWarning test/proxy-guard.mjs
node --disable-warning=ExperimentalWarning test/watcher-control.mjs
node --disable-warning=ExperimentalWarning test/system-proxy-ensure.mjs
node --disable-warning=ExperimentalWarning test/restore-proxy-marker.mjs
node --disable-warning=ExperimentalWarning test/desktop-launcher.mjs
node --disable-warning=ExperimentalWarning test/server-smoke.mjs
```

观察结果：

- `npm run selftest`：全部自检通过 ✅（SOCKS5/CONNECT/HTTP、路由/设置、fail-closed 3 协议、fail-open、应急直连保护/直连/失败不回退/普通模式回退/恢复后代理/关闭恢复共 14 项）。
- `test/proxy-guard.mjs`：8 项全部通过（含新增“还原竞态：in-flight 读取期间标记被清除不重新接管”和 “in-flight 读取期间 stop 不重新接管”），`系统代理守卫自检通过 ✅`。
- `test/watcher-control.mjs`：7 项全部通过，`看护系统代理策略自检通过 ✅`。
- `test/system-proxy-ensure.mjs`：7 项全部通过（含 `setSystemProxyIO` 单一注入入口与 `ensure 失败` 拒绝断言），`系统代理幂等 ensure 自检通过 ✅`。
- `test/restore-proxy-marker.mjs`：8 项全部通过（新增 empty/missing `ProxyOverride` 假注册表删除场景；卸载编排注入假停进程脚本并断言 `watcher → tray → panel` 顺序），`卸载还原与接管标记自检通过 ✅`。
- `test/desktop-launcher.mjs`：12 项全部通过（新增仅托盘退出、仅看护停止、面板被杀恢复 3 场景；静态检查覆盖 `ui-common.ps1`/`Get-EdgeAppArgs`），`桌面启动器自检通过 ✅`。
- `test/server-smoke.mjs`：隔离面板冒烟全部通过（safe mode + 无头 Edge 切换/失败提示 + 非安全假适配启动 ensure/开启应急/关闭/ensure 失败回滚/退出不还原/重启不覆盖备份；overview 断言 V2RayN 探测已隔离），`隔离面板 /api/route、设置页与常驻系统代理冒烟通过 ✅`。

### 语法与脚本解析

```powershell
# node --check 全部修改/新增的 JS/MJS（16 个文件）
node_check_files=16 checked=16 failed=0

# PowerShell AST 解析全部修改/新增脚本（5 个文件）
scripts\launcher.ps1 parse_errors=0
scripts\restore-proxy.ps1 parse_errors=0
scripts\tray.ps1 parse_errors=0
scripts\uninstall-panel.ps1 parse_errors=0
scripts\ui-common.ps1 parse_errors=0
ps_parse_files=5 parse_failed=0

# git diff --check
git_diff_check_exit=0
```

### C1 调试脚本安全运行验证

在临时创建的工作树 `data/` 上运行 `node test/run-panel-debug.mjs` 后验证并清理：

```text
data dir absent before debug helper run
helper_output: debug panel pid=4620 port=8795 relay=10815 safeMode=1
health_ok pid=4620
overview_ok proxy_enabled=False captured=False v2rayN=False routingMode=''
debug panel exited after /api/shutdown
debug_log_tail: ... 安全模式：跳过系统代理自动接管
cleaned worktree data dir (created by debug helper)
```

未访问 8787/10810 端口，未写入真实注册表/系统代理/真实 V2RayN。

## 遗留与说明

- A1 真实桌面快捷方式创建与双击人工验收未在本工作树执行（按指示由编排者在合并后的规范路径完成）。
- `docs/verification/` 下既有 ticket/复查记录含旧架构描述（`SkipProcessStop`、`suspend/resume`、`restoreSystemProxy` 等），按 D1 作为历史记录保留。
- 本工作树验证过程未使用真实桌面/Startup 文件夹、真实注册表/系统代理、真实 V2RayN 或在线面板/看护进程；未遗留后台进程或临时目录（测试自清理 `mkdtemp` 目录，调试脚本创建的 `data/` 已删除）。
