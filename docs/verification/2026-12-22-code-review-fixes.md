# Code review fixes 验证记录（spec #1 复核修复）

- 日期：2026-12-22
- 分支：`fix/code-review-spec-1`（基于 `feat/claude-failclosed-spec-1` @ `22bc2b6`）
- 环境：Windows + PowerShell 5.1 + Node.js `v24.11.1`
- 约束：验证过程**不触碰真实运行面板（8787/10810）、不启停真实 V2RayN、不读写真实 Windows 代理注册表、不读写真实 `data/traffic.db` / `data/proxy-original.json`**。
  - A1 使用临时目录 + `restore-proxy.ps1 -SkipRegistry`；
  - A2 使用 `TRAFFIC_SAFE_MODE=1` + 临时 DB/PID/目录 + 随机回环端口启动隔离面板（安全模式下 `/api/proxy` 返回 403，不启动悬浮球、不探测/写入注册表与 V2RayN），设置页用临时 profile 的无头 Edge 验证，结束后 `taskkill /T` 清理并用 `/api/shutdown` 关闭临时面板；
  - C1/C2 使用离线 fake store/readProxy/recapture/guard 与 fake watcher deps。

## 发现项修复对照

| 编号 | 修复内容 | 验证 |
|---|---|---|
| A1 | 新增 `scripts/clear-proxy-marker.mjs`；`scripts/restore-proxy.ps1` 在写注册表前清除 SQLite `meta['proxy.original']`，成功后删除 `data/proxy-original.json`，面板未运行/运行中都生效；`-SkipRegistry` 仅供离线验证。README 同步说明。 | `test/restore-proxy-marker.mjs` |
| A2 | 新增 `TRAFFIC_SAFE_MODE=1`、`TRAFFIC_PID_FILE` 配置；隔离启动真实 `src/server.js` 验证 `/api/route`、`/api/settings`、`/api/overview`、设置页静态资源与无头 Edge 的设置页查看/编辑/保存；安全模式禁用 `/api/proxy` 写操作。 | `test/server-smoke.mjs` |
| C1 | `restoreSystemProxy` 先删除接管标记再写注册表/慢速 `notifyWinINet`；支持注入 IO 供离线测试。守卫支持 `isCaptured` 注入与 `suspend()/resume()/stop()`，等待 `readProxy` 后再次确认未挂起/未停止/仍已接管；`server.js` 在 `/api/relay stop`、`/api/proxy restore`、`shutdown` 中先暂停/停止守卫再还原；守卫重接管使用 `applyCapture(..., { onlyExisting: true })`，竞态下不重新捕获。 | `test/proxy-guard.mjs` 场景 6-9 |
| C2 | 看护 `setProxy` 返回成功/失败；`alignProxy`/`tick` 失败后记录 `proxyPending`/`proxyFailures`/`proxyNextRetryAt`，在后续 tick 按 4s/8s/16s/32s/60s 指数退避重试直到成功；成功后清空失败状态，保留启动/面板重启 apply 行为；提取 `resolveDeps` 并合并重复 apply 分支。 | `test/watcher-control.mjs` 场景 5-6 |
| C3 | 新增 `FailClosedError`（`kind='fail-closed'`，`reason='protected-domain' \| 'fail-open-disabled'`）与 `Router.failOpenDecision(host)`；relay 调试事件带 `reason`/`cause`/`host`，消息区分 protected domain 与 fail-open disabled；selftest 断言两种原因并新增全局 `failOpen=false` 场景。 | `npm run selftest` |
| C4 | README 字段路径改为：`/api/settings` 返回 `{ ok, settings: { routing: { failClosedDomains } } }`，`/api/overview` 顶层返回 `routing.failClosedDomains`。 | 文档检查 + `test/server-smoke.mjs` 字段断言 |
| 7 / 8 | 删除 `Router` 的 `failOpen` 旧名与兼容别名，统一为 `canFailOpen(host)`；更新 server、selftest 等调用方。 | `npm run selftest` |
| 9 | 新增共享 `normalizeFailClosedDomains()`，settings 与 Router 共用默认回落与规范化；补充 Router 未规范化列表测试。 | `npm run selftest` |
| 10 | `normalizeBypass` 重命名为 `normalizeDomainList`，更新全部调用方。 | `npm run selftest` |
| 11 | `watcher.mjs` 提取 `resolveDeps(deps)` 供 `alignProxy`/`tick` 共用。 | `test/watcher-control.mjs` |
| 12 | `watcher.mjs` 重复的 `proxy('apply', ...)` 分支合并到 `tryApplyProxy` + 单一状态相关 reason。 | `test/watcher-control.mjs` |
| 13 | `server.js` 提取 `captureCurrentProxy()` / `applyCurrentProxy(options)`，供 capture/apply 接口、自动接管与守卫使用；自动接管改为幂等 apply。 | `node --check` + `test/server-smoke.mjs` + 源码检查 |
| 14 | 守卫注入 `isCaptured` 回调（默认仍读取 `store.meta`），server 传入 `hasCapturedProxy(store)`；测试覆盖注入回调不读 store.meta。 | `test/proxy-guard.mjs` 场景 6 |
| 15 | relay 用 `FailClosedError` 类型替代 ad-hoc `.failClosed` 属性（与 C3 同一处）。 | `npm run selftest` |
| 16 | selftest 抽取 `rawProxyAttempt()` 共用 socket 脚手架，`httpConnectAttempt` / `plainHttpAttempt` 复用。 | `npm run selftest` |
| 17 | selftest `socksHandshake` 去掉未读字段 `reply`，只返回 `{ code }`。 | `npm run selftest` |

## 执行的命令与结果

### 1. 中转 / 路由 / 设置 / fail-closed 自检

```powershell
npm run selftest
```

```text
> v2rayn-traffic-panel@1.0.0 selftest
> node --disable-warning=ExperimentalWarning test/selftest.mjs

  ✓ SOCKS5    host=127.0.0.1:18801 up=1024 down=1024
  ✓ CONNECT   host=127.0.0.1:18801 up=2048 down=2048
  ✓ HTTP      host=127.0.0.1:18804 up=46 down=75
  ✓ 路由/设置：默认保护列表、规范化、持久化、优先级与 fail-open 策略
  ✓ fail-closed：保护域名上游不可达时 SOCKS5/CONNECT/HTTP 失败且不直连、记录 route=proxy 0 字节
  ✓ fail-closed：routing.enabled=false 时保护域名仍不允许 fail-open
  ✓ fail-open：普通代理域名上游不可达时仍回退直连成功
  ✓ fail-closed：全局 failOpen=false 拒绝原因与保护域名区分

全部自检通过 ✅
```

### 2. 系统代理守卫自检（C1 / #14）

```powershell
node --disable-warning=ExperimentalWarning test/proxy-guard.mjs
```

```text
  ✓ 已接管且被改回 10808：自动重新接管到 10810
  ✓ 无接管备份：不读取、不接管、不改写
  ✓ 用户手动还原（删除备份）：守卫不再抢回
  ✓ 系统代理关闭或指向其他地址：不改写
  ✓ 定时轮询：改回 10808 后在下个周期内重新接管
  ✓ 注入 isCaptured：守卫通过回调判断是否已接管
  ✓ suspend/resume：还原期间暂停守卫，恢复后继续检查
  ✓ restore 先清标记再慢速 notify：守卫不抢回，还原值正确
  ✓ in-flight 读取期间 suspend/stop：不会重新接管

系统代理守卫自检通过 ✅
```

### 3. 看护策略与失败重试自检（C2 / #11 / #12）

```powershell
node --disable-warning=ExperimentalWarning test/watcher-control.mjs
```

```text
  ✓ V2RayN 退出：系统代理保持 127.0.0.1:10810，仅 apply 未 disable
  ✓ V2RayN 未运行时启动看护：拉起面板并把系统代理接管到 10810
  ✓ 面板重启且 V2RayN 仍关闭：看护重新接管系统代理到 10810
  ✓ V2RayN 启动/退出/重启：幂等 apply，接管前备份不被覆盖
  ✓ apply 失败：按 4s/8s 退避重试直到成功，成功后不再重复调用
  ✓ 面板重启后 apply 失败：后续 tick 重试成功，不重复拉起面板
  ✓ 静态检查：看护无 disable 调用，/api/proxy disable 保留

看护系统代理策略自检通过 ✅
```

### 4. 手动还原清除接管标记自检（A1）

```powershell
node --disable-warning=ExperimentalWarning test/restore-proxy-marker.mjs
```

```text
  ✓ 面板未运行：restore-proxy.ps1 清除 SQLite 接管标记与备份文件
  ✓ 面板运行中：restore-proxy.ps1 清除 SQLite 接管标记与备份文件

手动还原清除接管标记自检通过 ✅
```

说明：该自检在临时目录创建 `data/traffic.db` 与 `data/proxy-original.json`，以
`powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/restore-proxy.ps1 -Root <temp> -SkipRegistry`
运行，跳过真实注册表与 WinINet 通知；覆盖“面板未运行（连接已关闭）”和“面板运行中（SQLite 连接保持打开）”两种场景。

### 5. 隔离面板 /api/route 与设置页冒烟（A2）

```powershell
node --disable-warning=ExperimentalWarning test/server-smoke.mjs
```

```text
  ✓ 隔离面板已启动: http=49682 relay=49683 db=C:\Users\zhpy\AppData\Local\Temp\v2rayn-server-smoke-WOITmi\traffic.db
  ✓ /api/route?host=claude.ai: route=proxy failClosed=true failOpenAllowed=false
  ✓ /api/settings 返回 settings.routing.failClosedDomains；/api/overview 返回顶层 routing.failClosedDomains
  ✓ 设置页静态资源包含绝不直连域名输入框与 /api/settings 保存逻辑
  ✓ 安全模式：/api/proxy 系统代理操作返回 403（不会写真实注册表）
  ✓ 设置页（无头 Edge）：加载并显示默认绝不直连域名
  ✓ 设置页（无头 Edge）：编辑并保存后回填、持久化且 /api/route 立即生效
  ✓ POST /api/settings：规范化并持久化，/api/route 立即反映保护与全局 fail-open
  ✓ 临时面板已关闭并清理 PID 文件

隔离面板 /api/route 与设置页冒烟通过 ✅
```

说明：端口为随机空闲回环端口（非 8787/10810），DB 与 PID 文件均在临时目录；`TRAFFIC_SAFE_MODE=1`
阻止启动悬浮球、探测 V2RayN/注册表及 `/api/proxy` 系统代理写操作；无头 Edge 使用临时 profile，结束后已终止。

### 6. 语法检查

```powershell
node --check src/config.js
node --check src/router.js
node --check src/settings.js
node --check src/relay.js
node --check src/systemproxy.js
node --check src/proxyguard.js
node --check src/server.js
node --check src/watcher.mjs
node --check scripts/clear-proxy-marker.mjs
node --check test/selftest.mjs
node --check test/proxy-guard.mjs
node --check test/watcher-control.mjs
node --check test/restore-proxy-marker.mjs
node --check test/server-smoke.mjs
```

结果：全部退出码 0，无输出（脚本汇总输出 `node --check OK: 14 files`）。

## 未执行项 / 剩余限制

- 按安全约束未在真实 Windows 注册表、真实运行面板（8787/10810）、真实 V2RayN 或真实 `data/` 上做人工端到端验证；真实环境可人工复核：
  - 双击 `restore-proxy.cmd` 后确认 `meta['proxy.original']` 被清除、守卫不再抢回；
  - 真实面板 `/api/route?host=claude.ai` 与设置页保存（与隔离冒烟相同的 HTTP 接口和页面脚本）。
- C1 的 server 路径（`/api/relay stop`、`/api/proxy restore`、`shutdown` 先暂停/停止守卫）通过离线守卫/还原竞态测试与源码检查验证，未对真实注册表执行 restore。
