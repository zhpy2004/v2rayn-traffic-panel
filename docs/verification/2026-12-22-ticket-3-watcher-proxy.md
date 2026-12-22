# Ticket #3 验证记录：看护始终保持系统代理指向面板

- 日期：2026-12-22
- 分支：`ticket/3-watcher-proxy`
- 环境：Windows + Node.js `v24.11.1`
- 约束：验证过程**不启动/停止真实 V2RayN 或面板进程，不读写真实 Windows 代理注册表**，全部使用离线假进程/假面板/假系统代理与本地回环假上游。

## 验收标准对照

| 验收项 | 验证方式 | 结果 |
|---|---|---|
| V2RayN 退出时看护不再关闭系统代理；保持指向 `127.0.0.1:10810`，保护域名失败而非直连，普通/国内域名正常 | `test/watcher-control.mjs` 场景 1（看护仅 `apply`、代理保持 10810）+ `test/selftest.mjs` 保护域名失败/普通域名 fail-open/`cn` 直连 | 通过 |
| 面板启动时即使 V2RayN 未运行，看护也把系统代理接管到面板 | `test/watcher-control.mjs` 场景 2 | 通过 |
| 看护不再调用 `disable`；手动 `/api/proxy disable` 仍可用 | `test/watcher-control.mjs` 场景 5 静态检查 + 源码 diff 保留 server.js 中 `body.action === 'disable'` / `disableSystemProxy()` | 通过 |
| V2RayN 启动/重启后系统代理仍指向面板且幂等，不重复覆盖备份 | `test/watcher-control.mjs` 场景 4；看护使用 `apply`，守卫 `recapture` 改用 `applyCapture` | 通过 |
| 面板重启且 V2RayN 仍关闭时看护重新接管系统代理 | `test/watcher-control.mjs` 场景 3（模拟面板 shutdown 还原并删除备份 → 看护重新拉起后 apply） | 通过 |
| V2RayN 改回 10808 约 8 秒内重新接管，手动还原/其他代理不抢 | `test/proxy-guard.mjs` | 通过 |
| README 描述与新的看护行为一致 | 更新 README 功能列表、快速开始、规则优先级、保护域名、统一入口、fail-open 取舍、接管系统代理、看护进程（新旧行为差异）与 FAQ；同步设置页文案与 `start-watch.cmd` 提示 | 通过 |

## 执行的命令与结果

### 1. 看护系统代理策略自检（离线 fake）

```powershell
node test/watcher-control.mjs
```

```text
  ✓ V2RayN 退出：系统代理保持 127.0.0.1:10810，仅 apply 未 disable
  ✓ V2RayN 未运行时启动看护：拉起面板并把系统代理接管到 10810
  ✓ 面板重启且 V2RayN 仍关闭：看护重新接管系统代理到 10810
  ✓ V2RayN 启动/退出/重启：幂等 apply，接管前备份不被覆盖
  ✓ 静态检查：看护无 disable 调用，/api/proxy disable 保留

看护系统代理策略自检通过 ✅
```

### 2. 系统代理重新接管守卫自检（离线 fake）

```powershell
node test/proxy-guard.mjs
```

```text
  ✓ 已接管且被改回 10808：自动重新接管到 10810
  ✓ 无接管备份：不读取、不接管、不改写
  ✓ 用户手动还原（删除备份）：守卫不再抢回
  ✓ 系统代理关闭 / 指向其他地址：不改写
  ✓ 定时轮询：改回 10808 后在下个周期内重新接管

系统代理守卫自检通过 ✅
```

### 3. 面板分流 / fail-closed / fail-open / 国内直连自检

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

全部自检通过 ✅
```

### 4. 语法检查与静态确认

```powershell
node --check src/watcher.mjs
node --check src/server.js
node --check test/watcher-control.mjs
```

结果：以上命令均退出码 0，无输出。

静态确认：

- `src/watcher.mjs` 中不存在 `setProxy('disable'` / `setProxy("disable"` 调用；启动对齐、V2RayN 启动、V2RayN 退出、面板重启均只调用 `apply`。
- `src/server.js` 仍保留 `POST /api/proxy` 的 `disable` 动作与 `disableSystemProxy()`；面板关闭（`shutdown()`）仍调用 `restoreSystemProxy(store)`。
- `src/server.js` 守卫 `recapture` 改为 `applyCapture`，重复接管不覆盖 `proxy.original` 备份，同时保留 loopback 跳过列表合并逻辑。
- `README.md`、`public/settings.html`、`start-watch.cmd` 文案已与新的看护行为对齐。

## 未执行项

- 未在真实 V2RayN / 真实 Windows 注册表上执行人工端到端验证（按本次约束禁止操作真实进程与系统代理）。需要在真实环境验证时，可按 README 的「看护进程」与「接管系统代理」章节手动确认：V2RayN 退出后 `ProxyEnable=1`、`ProxyServer=127.0.0.1:10810`，`/api/route?host=claude.ai` 返回 `failClosed=true` 且连接失败；面板退出后系统代理按备份还原。
