# Ticket #6 验证记录：系统代理常驻接管与仅卸载还原

- 日期：2026-12-22
- 分支：`ticket/6-always-proxy`（基于 `feat/spec-5-emergency-direct` @ `bc3993c`）
- 环境：Windows + PowerShell 5.1 + Node.js `v24.11.1`
- 约束：自动化验证**不触碰真实注册表、不改变真实系统代理、不启动/停止真实 V2RayN 或真实面板（8787/10810）、不写真实 `data/`**。
  - 启动/退出集成测试使用 `node --import test/fake-system-proxy-io.mjs` 预加载假系统代理适配（假注册表/通知/备份文件，全部落在临时目录），
    临时 DB/PID/随机回环端口，无头 Edge 使用临时 profile。
  - 卸载编排使用临时 Root/StartupDir + 本机回环假面板端口 + `-SkipRegistry -SkipProcessStop`。
  - 看护/守卫使用 `test/watcher-control.mjs` / `test/proxy-guard.mjs` 的 fake 依赖。

## 验收标准与验证方式

| 验收项 | 验证方式 | 结果 |
|---|---|---|
| 面板任意方式启动自动 ensure 系统代理=10810；首次保存原备份，后续 apply 不覆盖；安全模式不写注册表 | `test/system-proxy-ensure.mjs`；`test/server-smoke.mjs`（safe mode + 假适配非安全启动/重启） | 通过 |
| 看护/守卫继续保证 V2RayN 启停/改回 10808/面板重启后回到 10810 | `test/watcher-control.mjs`、`test/proxy-guard.mjs` | 通过 |
| `/api/shutdown`、Ctrl+C、看护退出/被停止均不还原，`ProxyEnable=1` + `127.0.0.1:10810` 保持 | `test/server-smoke.mjs` 非安全模式启动→apply→shutdown 断言假代理保持 10810/备份保留；`test/watcher-control.mjs` 面板退出不还原 | 通过 |
| 首页无「接管系统代理/还原/启动停止中转」按钮，只读状态胶囊保留 | `test/server-smoke.mjs` 静态资源检查 + 无头 Edge 首页 DOM 检查 | 通过 |
| `/api/proxy` capture/restore/disable 与 `/api/relay` start/stop 返回 4xx；仅保留内部 apply；中继随面板常开 | `test/server-smoke.mjs` 非安全模式 API 断言 + `/api/ball` relay.running | 通过 |
| 根目录 `restore-proxy.cmd` 移除；内部还原仅保留在 `scripts/restore-proxy.ps1` | `test/restore-proxy-marker.mjs` 文件断言；`git rm restore-proxy.cmd` | 通过 |
| `uninstall-autostart.cmd` 在停止后台进程后按备份恢复（`127.0.0.1:10808` enabled），清 SQLite 标记/备份；面板未运行也能还原 | `test/restore-proxy-marker.mjs`（面板未运行/运行中/DB 回退/无备份/卸载编排） | 通过 |
| README 说明常驻接管、非卸载退出可能断网、仅卸载还原、移除手动还原 | README 更新 | 通过 |
| 自动化与 `node --check` 通过，不写真实注册表/真实代理 | 全部测试 + 13 个 JS/MJS `node --check` | 通过 |

## 执行的命令与结果

### 1. 路由 / fail-closed 自检（回归）

```powershell
npm run selftest
```

```text
  ✓ SOCKS5    host=127.0.0.1:18801 up=1024 down=1024
  ✓ CONNECT   host=127.0.0.1:18801 up=2048 down=2048
  ✓ HTTP      host=127.0.0.1:18804 up=46 down=75
  ✓ 路由/设置：...
  ✓ fail-closed：...
  ✓ fail-closed：routing.enabled=false 时保护域名仍不允许 fail-open
  ✓ fail-open：普通代理域名上游不可达时仍回退直连成功
  ✓ fail-closed：全局 failOpen=false 拒绝原因与保护域名区分

全部自检通过 ✅
```

### 2. 系统代理幂等 ensure（离线 fake）

```powershell
node --disable-warning=ExperimentalWarning test/system-proxy-ensure.mjs
```

```text
  ✓ 首次 ensure：保存原值备份并写入 10810 / Enable=1 / 合并绕过 / 删除 PAC
  ✓ 已有备份再 ensure：只 apply 不覆盖备份，跳过列表按原备份重建
  ✓ onlyExisting 无备份：不捕获、不写注册表
  ✓ onlyExisting 标记被清除：不从磁盘备份重新接管
  ✓ setSystemProxyIO：替换默认注册表/通知/备份适配
  ✓ 磁盘备份回退：SQLite 标记丢失时仍能按备份还原
  ✓ 启动 ensure 回退磁盘备份：不把 10810 当原值覆盖，重新关联 SQLite 标记

系统代理幂等 ensure 自检通过 ✅
```

### 3. 守卫（离线 fake）

```powershell
node --disable-warning=ExperimentalWarning test/proxy-guard.mjs
```

```text
  ✓ 已接管且被改回 10808：自动重新接管到 10810
  ✓ 无接管备份：不读取、不接管、不改写
  ✓ 接管标记被清除（卸载还原）：守卫不再抢回
  ✓ 系统代理关闭或指向其他地址：不改写
  ✓ 定时轮询：改回 10808 后在下个周期内重新接管
  ✓ 注入 isCaptured：守卫通过回调判断是否已接管
  ✓ suspend/resume：还原期间暂停守卫，恢复后继续检查
  ✓ restore 先清标记再慢速 notify：守卫不抢回，还原值正确
  ✓ in-flight 读取期间 suspend/stop：不会重新接管

系统代理守卫自检通过 ✅
```

### 4. 看护策略（离线 fake）

```powershell
node --disable-warning=ExperimentalWarning test/watcher-control.mjs
```

```text
  ✓ V2RayN 退出：系统代理保持 127.0.0.1:10810，仅 apply 未 disable
  ✓ V2RayN 未运行时启动看护：拉起面板并把系统代理接管到 10810
  ✓ 面板重启且 V2RayN 仍关闭：退出不还原，看护重新拉起并 apply 保持 10810
  ✓ V2RayN 启动/退出/重启：幂等 apply，接管前备份不被覆盖
  ✓ apply 失败：按 4s/8s 退避重试直到成功，成功后不再重复调用
  ✓ 面板重启后 apply 失败：后续 tick 重试成功，不重复拉起面板，不覆盖备份
  ✓ 静态检查：仅保留 /api/proxy apply，移除 capture/restore/disable 与 /api/relay 动作

看护系统代理策略自检通过 ✅
```

### 5. 卸载内部还原与卸载编排（临时目录 + 假面板）

```powershell
node --disable-warning=ExperimentalWarning test/restore-proxy-marker.mjs
```

```text
  ✓ 根目录 restore-proxy.cmd 已移除；卸载入口调用内部还原流程
  ✓ 面板未运行：内部还原脚本读取备份目标、清除 SQLite 标记与备份文件
  ✓ 面板运行中：内部还原脚本读取备份目标、清除 SQLite 标记与备份文件
  ✓ 磁盘备份缺失：回退读取 SQLite 接管标记完成还原并清除标记
  ✓ 无备份：内部还原脚本安全退出（Nothing to restore）
  ✓ 卸载编排（临时目录+假面板）：启动项→停看护/托盘→停面板→内部还原按顺序完成

卸载还原与接管标记自检通过 ✅
```

### 6. 隔离面板冒烟（safe mode + 假系统代理适配 + 无头 Edge）

```powershell
node --disable-warning=ExperimentalWarning test/server-smoke.mjs
```

```text
  ✓ 隔离面板已启动(safe mode): http=61855 relay=61856 db=...\temp\safe.db
  ✓ /api/route?host=claude.ai: route=proxy failClosed=true failOpenAllowed=false
  ✓ /api/settings 返回 settings.routing.failClosedDomains；/api/overview 返回顶层 routing.failClosedDomains
  ✓ 首页/设置页静态资源：旧控制按钮与接口调用已移除，只读状态胶囊保留
  ✓ 安全模式：系统代理写操作/自动接管全部跳过，不写注册表与备份
  ✓ 设置页（无头 Edge）：加载并显示默认绝不直连域名
  ✓ 设置页（无头 Edge）：编辑并保存后回填、持久化且 /api/route 立即生效
  ✓ 首页（无头 Edge）：无旧控制按钮，只读状态胶囊与提示保留
  ✓ POST /api/settings：规范化并持久化，/api/route 立即反映保护与全局 fail-open
  ✓ 安全模式临时面板已关闭并清理 PID 文件
  ✓ 非安全模式隔离面板已启动: http=62936 relay=62938
  ✓ 非安全模式启动：自动 ensure 系统代理=10810、保存原值备份、通知 WinINet、中继常开
  ✓ /api/proxy 仅保留 apply；capture/restore/disable 与 /api/relay start/stop 返回 4xx
  ✓ /api/shutdown：不还原系统代理、不清理备份/接管标记，ProxyEnable=1 + 10810 保持
  ✓ 再次启动（系统代理被改回 10808）：只 apply 到 10810，不覆盖原值备份

隔离面板 /api/route、设置页与常驻系统代理冒烟通过 ✅
```

### 7. 语法检查

```powershell
node --check src/systemproxy.js
node --check src/server.js
node --check src/proxyguard.js
node --check src/watcher.mjs
node --check scripts/clear-proxy-marker.mjs
node --check public/app.js
node --check test/system-proxy-ensure.mjs
node --check test/fake-system-proxy-io.mjs
node --check test/server-smoke.mjs
node --check test/restore-proxy-marker.mjs
node --check test/proxy-guard.mjs
node --check test/watcher-control.mjs
node --check test/run-panel-debug.mjs
```

全部退出码 0：`checked=13 failed=0`。

## 未执行的验证 / 剩余事项

- 未在真实 Windows 会话中验证真实注册表写入、真实 WinINet 通知、真实 V2RayN 启停与真实 uninstall（按 spec 约束自动化不触碰；真实机器人工验收由后续步骤执行）。
- 桌面快捷方式“启动流量面板”属于 ticket #8，不在本票范围。
