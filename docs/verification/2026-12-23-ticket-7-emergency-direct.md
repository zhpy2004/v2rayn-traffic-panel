# Ticket #7 验证记录：应急直连模式与首页/托盘开关

- 日期：2026-12-23
- 分支：`ticket/7-emergency-direct`（基于 `feat/spec-5-emergency-direct` @ `e897b1e`）
- 环境：Windows + PowerShell 5.1 + Node.js `v24.11.1`
- 约束：自动化验证**不触碰真实注册表、不改变真实系统代理、不启动/停止真实 V2RayN 或真实面板（8787/10810）、不写真实 `data/`**。
  - selftest 使用本地假 SOCKS 上游、回显源站与随机回环端口。
  - server-smoke 使用 `TRAFFIC_SAFE_MODE=1` / `--import test/fake-system-proxy-io.mjs` 假系统代理适配、临时 DB/PID/随机端口、无头 Edge 临时 profile。
  - 守卫/看护/卸载/幂等 ensure 沿用 `test/proxy-guard.mjs`、`test/watcher-control.mjs`、`test/restore-proxy-marker.mjs`、`test/system-proxy-ensure.mjs` 的离线 fake/临时目录。

## 验收标准与验证方式

| 验收项 | 验证方式 | 结果 |
|---|---|---|
| `emergencyDirect` 默认 `false`、严格布尔校验/非法值回落、经 `/api/settings` 读写并持久化，`/api/overview` 返回当前值，重启后保持 | `test/selftest.mjs`（设置默认/旧设置/非法读写/SQLite 重开）；`test/server-smoke.mjs`（safe mode API、非法值 400、安全模式面板重启后保持 true） | 通过 |
| 应急模式下非保护域名在 `routing.enabled=true/false`、`proxyDomains`/google 分类/`directDomains`/直连分类下均判 `direct`；关闭后恢复原路由 | `test/selftest.mjs` Router 优先级断言；`test/server-smoke.mjs` `/api/route` 开关前后断言 | 通过 |
| 保护域名在应急模式下仍判 `proxy`、`failClosed=true`、`failOpenAllowed=false`；上游不可达时 SOCKS5/CONNECT/HTTP 失败不直连、记录 `route=proxy` 0 字节 | `test/selftest.mjs` 应急保护域名 3 协议失败测试 + 上游恢复后经代理成功测试 | 通过 |
| 应急模式下非保护域名直连失败不回退 V2RayN、不连接假 SOCKS 上游，返回错误并记录 `route=direct` 0 字节；普通模式 direct 失败仍回退代理成功 | `test/selftest.mjs` 应急直连失败 3 协议测试（假 SOCKS 连接计数不变）+ 普通模式回退成功测试 | 通过 |
| 开启应急时幂等 ensure/apply 系统代理=10810、不覆盖原值备份；关闭只恢复分流，不还原/不关闭系统代理、不停中继；安全模式不触碰系统代理适配 | `test/server-smoke.mjs` 非安全模式（假适配）开启/关闭断言 + 安全模式 ops=0 断言 | 通过 |
| 首页顶部有醒目应急开关与开启警示横幅/胶囊，点击一键切换无确认框、成功刷新 overview、失败显示错误提示；旧控制按钮不存在 | `test/server-smoke.mjs` 静态资源断言 + 无头 Edge 首页 DOM、点击开启/刷新/点击关闭、模拟失败错误提示 | 通过 |
| `/api/route?host=`、`/api/overview` 反映 `emergencyDirect`（含 `directFallbackAllowed`） | `test/server-smoke.mjs` safe mode API 断言 | 通过 |
| 托盘菜单含应急直连项、从 overview 同步开/关与勾选、点击 POST `/api/settings`、面板未运行禁用降级 | `test/server-smoke.mjs` 对 `scripts/tray.ps1` 的静态检查 + PowerShell 语法解析（不实际运行托盘/不连接真实 8787） | 通过（静态） |
| README 说明应急直连语义、保护域名行为、持久化/手动恢复、系统代理与托盘说明 | README 更新（功能列表、快速开始、托盘表格、应急直连章节、规则优先级、调试、命令行表、系统代理章节、FAQ、目录结构、开发测试） | 通过 |
| 既有测试（SOCKS5/HTTP/CONNECT、fail-closed、guard、watcher、restore、ensure）保持通过；新增测试不触碰真实注册表/外网/V2RayN | 全部自动化测试 + `node --check` + `git diff --check` | 通过 |

## 执行的命令与结果

### 1. 路由 / 中转 / 应急直连自检

```powershell
npm run selftest
```

```text
  ✓ SOCKS5    host=127.0.0.1:18801 up=1024 down=1024
  ✓ CONNECT   host=127.0.0.1:18801 up=2048 down=2048
  ✓ HTTP      host=127.0.0.1:18804 up=46 down=75
  ✓ 路由/设置：默认保护列表、规范化、持久化、优先级与 fail-open 策略
  ✓ fail-closed：保护域名上游不可达时 SOCKS5/CONNECT/HTTP 失败且不直连、记录 route=proxy 0 字节
  ✓ fail-closed：routing.enabled=false 时保护域名仍不允许 fail-open
  ✓ fail-open：普通代理域名上游不可达时仍回退直连成功
  ✓ fail-closed：全局 failOpen=false 拒绝原因与保护域名区分
  ✓ 应急直连：保护域名仍 fail-closed，上游不可达时失败不直连、记录 proxy 0 字节
  ✓ 应急直连：非保护域名直连成功、不经过 V2RayN 上游并记录 route=direct
  ✓ 应急直连失败：不回退 V2RayN、不连接假 SOCKS 上游，SOCKS5/CONNECT/HTTP 报错并记录 route=direct 0 字节
  ✓ 普通模式：direct 失败仍回退代理并成功
  ✓ 应急直连：上游恢复后保护域名仍可经代理成功
  ✓ 关闭应急直连：路由与上游行为恢复原有模式

全部自检通过 ✅
```

### 2. 隔离面板冒烟（safe mode + 假系统代理适配 + 无头 Edge）

```powershell
node --disable-warning=ExperimentalWarning test/server-smoke.mjs
```

```text
  ✓ 隔离面板已启动(safe mode): http=63455 relay=63456 db=...\Temp\v2rayn-server-smoke-*\safe.db
  ✓ /api/route?host=claude.ai: route=proxy failClosed=true failOpenAllowed=false
  ✓ /api/settings 返回 settings.routing.failClosedDomains 与 emergencyDirect；/api/overview 返回顶层与 status 字段
  ✓ 首页/设置页静态资源：旧控制按钮与接口调用已移除，只读状态胶囊与应急开关/横幅保留
  ✓ 托盘脚本静态检查：应急直连菜单项、状态同步/勾选、面板未运行禁用降级与设置接口调用
  ✓ 安全模式：系统代理写操作/自动接管全部跳过，不写注册表与备份
  ✓ 设置页（无头 Edge）：加载并显示默认绝不直连域名
  ✓ 设置页（无头 Edge）：编辑并保存后回填、持久化且 /api/route 立即生效
  ✓ 首页（无头 Edge）：无旧控制按钮，只读状态胶囊、提示与应急直连开关保留
  ✓ 首页（无头 Edge）：点击立即开启应急直连、无确认框、显示警示横幅/胶囊与提示、API 立即反映
  ✓ 首页（无头 Edge）：刷新后应急直连开启状态保持
  ✓ 首页（无头 Edge）：再次点击关闭应急直连、横幅隐藏、恢复正常路由
  ✓ 首页（无头 Edge）：切换失败显示错误提示、刷新 overview 且不改变开关状态
  ✓ POST /api/settings：规范化并持久化，/api/route 立即反映保护与全局 fail-open
  ✓ 应急直连 API：默认 false、严格校验、开启/关闭立即反映在 settings/overview/route，安全模式不写系统代理
  ✓ 重启保持：emergencyDirect=true 跨面板重启持久化，保护域名仍 fail-closed
  ✓ 安全模式临时面板已关闭并清理 PID 文件
  ✓ 非安全模式隔离面板已启动: http=56311 relay=56312
  ✓ 非安全模式启动：自动 ensure 系统代理=10810、保存原值备份、通知 WinINet、中继常开
  ✓ /api/proxy 仅保留 apply；capture/restore/disable 与 /api/relay start/stop 返回 4xx
  ✓ 开启应急直连：幂等 apply 系统代理=10810、不覆盖原值备份、route/overview 立即反映
  ✓ 关闭应急直连：恢复分流，不还原/不关闭系统代理、不停中继
  ✓ /api/shutdown：不还原系统代理、不清理备份/接管标记，ProxyEnable=1 + 10810 保持
  ✓ 再次启动（系统代理被改回 10808）：只 apply 到 10810，不覆盖原值备份

隔离面板 /api/route、设置页与常驻系统代理冒烟通过 ✅
```

### 3. 既有回归测试

```powershell
node --disable-warning=ExperimentalWarning test/proxy-guard.mjs
node --disable-warning=ExperimentalWarning test/watcher-control.mjs
node --disable-warning=ExperimentalWarning test/restore-proxy-marker.mjs
node --disable-warning=ExperimentalWarning test/system-proxy-ensure.mjs
```

- `proxy-guard.mjs`：9 项全部通过（`系统代理守卫自检通过 ✅`）
- `watcher-control.mjs`：7 项全部通过（`看护系统代理策略自检通过 ✅`）
- `restore-proxy-marker.mjs`：6 项全部通过（`卸载还原与接管标记自检通过 ✅`）
- `system-proxy-ensure.mjs`：7 项全部通过（`系统代理幂等 ensure 自检通过 ✅`）

### 4. 语法与托盘脚本检查

```powershell
node --check src/settings.js
node --check src/router.js
node --check src/relay.js
node --check src/server.js
node --check public/app.js
node --check test/selftest.mjs
node --check test/server-smoke.mjs
```

全部退出码 0：`node_check_files=7 failed=0`。

PowerShell 解析 `scripts/tray.ps1`：`tray_parse_errors=0`，文件保持 UTF-8 BOM（`tray_bom=239,187,191`）。

## 未执行的验证 / 剩余事项

- 未在真实 Windows 会话中验证真实注册表/WinINet 通知、真实 V2RayN 故障切换与真实托盘点击视觉/勾选效果（按 spec 约束自动化不触碰；真实机器人工验收由后续步骤执行）。
- 托盘仅做静态断言与 PowerShell 语法解析，未运行 `scripts/tray.ps1 -Test`（其硬编码访问真实面板 8787，自动化禁止触碰）。
- 桌面快捷方式“启动流量面板”属于 ticket #8，不在本票范围。
