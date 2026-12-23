# Ticket #8 验证记录：桌面启动方式「启动流量面板」

- 日期：2026-12-23
- 分支：`ticket/8-desktop-launcher`（基于 `feat/spec-5-emergency-direct` @ `e897b1e`）
- 环境：Windows + PowerShell 5.1 + Node.js `v24.11.1`
- 约束：自动化验证**不触碰真实桌面/启动文件夹、真实注册表/系统代理、真实 V2RayN 或在线面板/看护/托盘（8787/10810）**。
  - 启动器测试使用临时 Root（含假 `watcher-hidden.vbs` / `tray-hidden.vbs`）、本机回环假面板、临时 profile 路径、`-NoDialog -NoOpen`。
  - 快捷方式测试使用临时 `-StartupDir` / `-DesktopDir`，只读检查快捷方式目标/参数/工作目录。
  - 卸载编排测试使用临时 `-Root -StartupDir -DesktopDir`、假面板端口、`-SkipRegistry -SkipProcessStop`。

## 验收标准与自动化验证

| 验收项 | 验证方式 | 结果 |
|---|---|---|
| 幂等隐藏启动器：清 `data/tray.off`；看护/托盘未运行则隐藏启动；轮询 `/api/health`；就绪后 `POST /api/proxy {"action":"apply"}`；打开面板页面 | `test/desktop-launcher.mjs` 场景 1/2/3/5：冷启动、已在运行、陈旧 PID、apply 被拒 | 通过 |
| 超时可理解失败；重复双击安全（不重复拉起看护/托盘） | `test/desktop-launcher.mjs` 场景 2/4：超时非零退出 + 日志、已在运行/陈旧 PID | 通过 |
| 优先 Edge `--app` 独立窗口（专用 profile），缺失回退默认浏览器 | `test/desktop-launcher.mjs` 场景 1/2：`-NoOpen` 记录打开计划断言 | 通过 |
| 隐藏包装不闪控制台（wscript + `launcher-hidden.vbs` + `-WindowStyle Hidden`） | `test/desktop-launcher.mjs` 静态检查 + 快捷方式目标为 `wscript.exe` | 通过 |
| 安装脚本在当前用户桌面创建「启动流量面板.lnk」，不要求管理员，工作目录/路径正确，幂等更新 | `test/desktop-launcher.mjs`：临时 StartupDir/DesktopDir、预置陈旧快捷方式、COM 读取属性断言 | 通过 |
| 卸载脚本删除桌面快捷方式与登录自启项，保留无关文件；卸载编排先删快捷方式再停面板 | `test/desktop-launcher.mjs` + `test/restore-proxy-marker.mjs`（临时 DesktopDir） | 通过 |
| 脚本支持临时/可覆盖目录参数，不写真实桌面 | 上述测试参数；测试后真实桌面无快捷方式残留、临时目录清理 | 通过 |
| README 记录桌面启动方式、快捷方式名称与用途、目录结构/测试 | README 更新 | 通过 |
| 既有功能回归（路由、fail-closed、常驻系统代理、看护/守卫、卸载还原、隔离面板冒烟） | `npm run selftest`、`test/system-proxy-ensure.mjs`、`test/proxy-guard.mjs`、`test/watcher-control.mjs`、`test/restore-proxy-marker.mjs`、`test/server-smoke.mjs` | 通过 |
| PowerShell 语法/编码检查 | AST ParseFile 全部 ps1 无错误；含中文的 ps1 为 UTF-8 BOM + CRLF；JS/MJS 全部 `node --check` | 通过 |

## 执行的命令与结果

```powershell
node test/desktop-launcher.mjs
node test/restore-proxy-marker.mjs
npm run selftest
node --disable-warning=ExperimentalWarning test/system-proxy-ensure.mjs
node --disable-warning=ExperimentalWarning test/proxy-guard.mjs
node --disable-warning=ExperimentalWarning test/watcher-control.mjs
node --disable-warning=ExperimentalWarning test/server-smoke.mjs
```

- `test/desktop-launcher.mjs`：9 项检查全部通过（启动器 6 项 + 快捷方式安装/卸载/静态 3 项）。
- `test/restore-proxy-marker.mjs`：6 项全部通过，新增断言卸载编排移除临时桌面快捷方式且保留无关文件。
- `npm run selftest`：全部自检通过。
- `test/system-proxy-ensure.mjs` / `test/proxy-guard.mjs` / `test/watcher-control.mjs`：全部通过。
- `test/server-smoke.mjs`：隔离面板（safe mode + 非安全假适配 + 无头 Edge）冒烟通过。
- `node --check`：`checked=40 failed=0`。
- PowerShell AST 解析 6 个相关 ps1：`parse_failed=0`。

## 未执行的验证 / 剩余事项（人工验收，由合并后的编排步骤完成）

- 在真实仓库路径运行 `install-autostart.cmd` / `scripts/install-startup.ps1`，确认当前用户真实桌面出现「启动流量面板」快捷方式；
- 双击真实桌面快捷方式，人工确认看护/托盘/面板被拉起、系统代理指向 `127.0.0.1:10810`、面板页面以 Edge 独立窗口（或回退浏览器）打开，且重复双击不产生重复进程/窗口；
- 按 spec 手动验收在真实桌面运行 `uninstall-autostart.cmd`（或验证其快捷方式删除步骤）确认桌面快捷方式被移除。
- 自动化测试在隔离仓库工作树中执行，未触碰真实桌面、真实注册表/系统代理、真实后台进程。
