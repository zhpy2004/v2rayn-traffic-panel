# V2RayN 流量面板

> 按站点统计代理流量 · 本月总量 · 实时速率 · 托盘常驻 · 看护常驻并让系统代理始终指向面板
>
> A local traffic dashboard for V2RayN on Windows: per-host proxy traffic, monthly total,
> live rate, tray icon, and an always-on watcher that keeps the panel and system proxy in place.
> Zero runtime dependencies (Node 24 built-in `node:sqlite`), everything stays on your machine.

![面板截图](docs/screenshot.png)

## 为什么需要它

Xray 自带的统计 API 只有「入站/出站/用户」维度的字节数，**没有按域名的流量**；
V2RayN 的「统计」和「访问日志」默认也是关闭的。所以"哪个网站用了多少代理流量"这个问题，
靠现成工具答不了。

这个项目在**本机**加一层计数中转来解决：

```
应用 / 浏览器
   │  系统代理 127.0.0.1:10810
   ▼
计数中转（SOCKS5 + HTTP 混合）
   │  按目标域名累计 上行/下行 字节
   ▼
V2RayN 本地入站 127.0.0.1:10808
   │
   ▼
你的代理节点
```

* 中转按连接记录目标 `host:port` 与双向字节数，连接结束写一行明细，同时按「日期 + 域名」聚合。
* 纯 TCP 管道：不解密、不改 UA、不改 TLS 指纹，也不额外连接任何远程地址。
* 面板展示：本月合计、今日、实时速率、近 30 天趋势、站点排行（域名合并 / 主机）、最近连接。

## 功能

- **按站点流量**：域名合并（`googlevideo.com`、`cloudfront.net` 等 CDN 归并）+ 原始主机两种视图
- **月度总量**：本月 / 今日累计，30 天趋势图，CSV 无关的本地 SQLite 存储
- **实时**：SSE 每秒推送速率与活跃连接，新连接实时插入
- **悬浮球**：桌面常驻圆形小球，实时上下行速率 + 今日用量 + 今日额度进度环，可拖动
- **上限提醒**：设置日/月额度，超额时悬浮球变红、面板顶部出现「超限」胶囊
- **直连例外**：只把「更新 + 网络探测」类域名写进系统代理跳过列表，登录/商店/Office 等一律走代理
- **面板分流**：V2RayN 只当纯管道，面板按 geosite.dat 自己分流（国内直连/国外走节点），统计拆成代理与直连两本账
- **绝不直连域名（fail-closed）**：默认保护 Claude 相关父域，命中即永远走代理，上游不可用时直接失败而不是回退直连
- **应急直连**：VPS/节点故障时在首页顶部或托盘右键一键切换，所有非保护域名改为直连（绕过 V2RayN，直连失败不回退）；保护域名仍 fail-closed 绝不直连；开关持久化、仅手动开关
- **设置页**：`/settings.html` 管理悬浮球开关、月/日上限与分流/保护域名
- **一屏布局**：1280×900、1366×768、1920×1080 下都不用滚动即可看完（窗口过小才回退成可滚动）
- **托盘**：蓝底 ¥ 图标，左键开面板，右键看本月流量、开数据目录
- **看护常驻 / 系统代理常驻**：看护进程拉起并守护面板；面板无论何种方式启动都会自动接管系统代理到 `127.0.0.1:10810`（首次保存原值备份），V2RayN 退出或未启动也不关成直连；只有卸载才还原
- **桌面启动方式**：安装脚本创建桌面快捷方式「启动流量面板」，双击后隐藏、幂等地确保看护/托盘/面板都在运行，等待就绪后确保系统代理并打开面板页面（无控制台闪窗，重复双击安全）
- **统一入口**：10810 常驻，普通代理域名上游不可用时 fail-open 自动直连；保护域名 fail-closed 直接失败；国内域名直连保留
- **零依赖**：运行时只用 Node 内置模块，前端原生 JS + Canvas，没有构建步骤

## 快速开始

要求：Windows + Node.js ≥ 22.5（`node --version` 查看）+ 已安装 V2RayN（默认入站 `127.0.0.1:10808`，不要求先运行）。

### 方式一：全自动（推荐）

```bat
install-autostart.cmd   :: 注册登录自启并创建桌面快捷方式「启动流量面板」（当前用户，不需要管理员）
start-watch.cmd         :: 立即生效，不用重启/注销
```

之后：登录 Windows → 看护在后台拉起面板并自动接管系统代理（不需要先开 V2RayN）→ 打开 V2RayN 后普通代理流量走节点；Claude 等保护域名始终经过面板且永不直连。
VPS/节点故障时，用首页顶部的「开启应急直连」或托盘右键的「应急直连」一键恢复国内直连（保护域名仍 fail-closed，见下文）。
面板地址：`http://127.0.0.1:8787`，通知区域会出现托盘图标；桌面上会有「启动流量面板」快捷方式，随时双击即可重启整套后台并打开面板。

### 方式二：手动

```bat
start.cmd               :: 启动面板、自动接管系统代理并打开浏览器
```

不再需要手动「接管系统代理」；首页也没有「还原」或「启动/停止中转」按钮——中继随面板常开，系统代理在面板运行期间始终指向 `127.0.0.1:10810`，**只有卸载才还原**。

> 直接停掉面板/看护（或关闭面板窗口、`/api/shutdown`、Ctrl+C）不会还原系统代理，因此浏览器会暂时连不上网；双击桌面上的「启动流量面板」快捷方式（或重新运行 `start-watch.cmd` / `start.cmd`）即可恢复。确实要回到 V2RayN 原代理，请运行 `uninstall-autostart.cmd`。

### 方式三：命令行

```powershell
npm start                      # 或 node --disable-warning=ExperimentalWarning src/server.js
$env:TRAFFIC_OPEN=1            # 启动后自动开浏览器
```

非安全模式下直接 `node` 启动同样会自动接管系统代理；`TRAFFIC_SAFE_MODE=1` 会跳过所有注册表/系统代理写入（测试用）。

## 托盘图标

| 操作 | 效果 |
|---|---|
| 左键单击 | Edge `--app` 打开面板独立窗口（无地址栏/标签页） |
| 右键 → 打开面板（浏览器） | 默认浏览器打开 |
| 右键 → 应急直连 | 显示当前开/关状态（勾选 + 文案），点击一键切换；面板未运行时禁用 |
| 右键 → 状态行 | 本月 / 今日流量 + 连接次数，5 秒刷新 |
| 右键 → 打开数据目录 | 打开 `data/` |
| 右键 → 退出托盘 | 只关图标，统计不受影响，下次登录或双击桌面「启动流量面板」再出现 |

蓝色 = 监控中，灰色 = 面板未运行。托盘菜单每 5 秒从 `/api/overview` 同步应急直连状态；面板未运行时显示「应急直连：面板未运行」并禁用，不会抛错。

### 为什么独立窗口用了一个专用浏览器 profile

面板本质是一个网页，用 Edge 的 `--app` 模式去掉地址栏后看起来像独立应用，但**运行环境仍是浏览器**。
浏览器里装的内容脚本类扩展（沉浸式翻译的悬浮球、AdGuard 的拦截规则、划词/朗读插件等）会注入到
**每一个页面**，包括面板页面 —— 结果是"独立窗口"里混进了浏览器的副作用。

所以托盘和 `panel.cmd` 启动时都带：

```bat
--user-data-dir="%LOCALAPPDATA%\v2rayn-traffic\panel-profile"
```

这个 profile 是专用于面板的，**不装任何扩展**，因此没有任何注入，也不会改动你的日常浏览配置。
首次启动会自动创建（几十 MB），删掉它即可重置；不影响主 profile。

> 右键菜单里的「打开面板（浏览器）」是用你的默认浏览器打开的，那个会受扩展影响 ——
> 想要干净界面就用左键的独立窗口。
>
> 更彻底的做法是做成真正的桌面程序（WebView2 / Tauri / Electron 外壳）。
> WebView2 宿主默认不加载 Edge 扩展，能从根上杜绝注入，代价是需要额外打包和构建。

## 悬浮球与上限提醒

设置页：`http://127.0.0.1:8787/settings.html`（面板右上角 **⚙ 设置**，或托盘右键 →「设置…」）。

### 悬浮球

桌面常驻一个 66px 的小圆球（默认外观），每秒刷新：

```
   ↓ 1.2 MB/s      ← 实时下行
   ↑ 320 KB/s      ← 实时上行
   今日 156 MB     ← 今日累计
      （圆环）      ← 今日额度进度
```

- **圆环**是今日额度进度；没设上限时不画环
- 超过日/月上限时圆环变红、数字变红
- **拖动**移动位置（位置记在 `data/ball-pos.json`），**双击**打开面板
- **吸附**：拖到屏幕边缘 40px 内（或鼠标贴到屏幕边缘）会**缓动滑入**并缩成一个小凸起；单击凸起会展开，双击打开面板，鼠标移上去自动展开，移开 0.7 秒再收起
- **右键菜单**：打开面板 / 设置… / 收起·展开 / 隐藏悬浮球
- 面板没运行时显示「离线」

### 外观配置（模块化）

设置页 →「悬浮球外观」里是一份 JSON，改完点「导入配置」**立即生效**；也可以「导出当前」保存成文件。
仓库 `themes/` 里有三份示例：`compact.json`（默认 66px 圆）、`pill.json`（44px 胶囊）、`minimal.json`（96px 无环）。

```jsonc
{
  "name": "compact",
  "size": 66,                 // 直径（px）；胶囊形状时高度 = size，宽度 = size * 1.9
  "shape": "circle",          // circle | pill
  "opacity": 0.92,            // 默认透明度（设置页的滑块会覆盖它）
  "edgeSnap": true,           // 是否吸附屏幕边缘
  "nubSize": 18,              // 吸附后露在屏幕内的宽度（小凸起）
  "bg": "#121722",
  "ring": {
    "enabled": true,
    "width": 3,
    "track": "#2a3346",
    "color": "#5b8cff",
    "alert": "#ff6b6b"        // 超限时的颜色
  },
  "modules": [                // 最多 6 个，按 y 排布
    { "type": "speed.down",  "y": 0.36, "font": 11,  "color": "#3fd6a2" },
    { "type": "speed.up",    "y": 0.56, "font": 8.5, "color": "#ff8f5c" },
    { "type": "usage.today", "y": 0.73, "font": 8,   "color": "#9fb0cc" }
  ]
}
```

模块类型：

| type | 内容 |
|---|---|
| `speed.down` | 实时下行速率 |
| `speed.up` | 实时上行速率 |
| `usage.today` | 今日累计 |
| `usage.month` | 本月累计 |
| `limit.percent` | 今日额度使用百分比（没设上限时不显示） |

`y` 是垂直位置（0~1，相对高度），`font` 是字号（像素）。非法字段会被服务端校验并回落到默认值。

### 上限提醒

设置页里填日上限和月上限（MB / GB，填 0 表示不提醒）：

- 超过上限：悬浮球变红 + 面板顶部出现红色「今日超限 / 本月超限」胶囊
- 进度条实时预览，红色表示已超额
- 口径与面板一致：按**经过中转的流量**统计，不是机场计费口径；只在本地判断，不上传

### 透明度

设置页「悬浮球外观」顶部的滑条（20% ~ 100%），拖动即时生效，存在 `ballOpacity`。

### 生命周期

悬浮球由看护进程托管：开关打开就拉起，关闭就退出且不会再被拉起；面板服务收到设置后会**立即**生效，
看护进程每 30 秒再兜底检查一次。日志在 `data/ball.log`。

### 直连例外（不走代理）

设置页 →「直连例外」：每行一个域名，支持 `*.example.com` 通配。保存后**立即**写进系统代理的跳过列表，
这些域名直连——既不计入面板统计，也不消耗节点流量。默认只保留「更新 + 网络探测」：

```
*.windowsupdate.com
*.delivery.mp.microsoft.com      ← Edge 更新包（Delivery Optimization）
*.msedge.net
*.msftconnecttest.com
*.msftncsi.com
```

**为什么只留这些**：它们纯后台、不带页面 Referer、也不会被第三方站点引用，直连没有隐私代价。
而下面这些都会走代理：

| 域名 | 为什么改成走代理 |
|---|---|
| `*.azureedge.net` | **共享 CDN**，很多第三方站点也在用；直连等于把你真实 IP 交给别人的 CDN 日志 |
| `*.live.com` / `account.microsoft.com` | 登录相关，直连会让微软看到真实 IP 与访问时机 |
| `*.office.com` / `*.skype.com` | 可能被网页引用 |
| `*.msn.com` / `edge.microsoft.com` | 浏览器 UI 与扩展商店，不涉及更新 |

> 实测一天代理流量 327 MB 里有 173 MB（53%）是微软系，其中 154 MB 是 Edge 更新包——
> 这部分仍然直连，正常浏览的隐私面不受影响。

**Bing 分两个**：国际版 www.bing.com 走代理；中国版 cn.bing.com 直连（世纪互联运营，国内访问本来就快）。

> 例外只影响「读系统代理」的程序；TUN 模式或应用内手填代理的流量不受影响。

## 面板分流

默认开启。面板不再只是「记账」，而是自己决定每条连接走**直连**还是**交给 V2RayN 走节点**：

```
系统代理 ──▶ 面板 10810 ──┬─ 直连（自己拨号，不经过 V2RayN）
                          └─ 转发 10808 ──▶ V2RayN ──▶ 节点
```

这样统计才有意义：**只有真正发往节点的流量才计入「代理流量」**，直连的单独一本账。

### 绝不直连域名（fail-closed）

设置页 →「面板分流」→「绝不直连域名」默认包含 Claude 相关父域：

`anthropic.com` `claude.ai` `claude.com` `claudeusercontent.com` `claudemcpcontent.com`

- 列表支持普通域名与 `*.example.com`，两种写法都按「精确匹配或子域后缀匹配」生效，不区分大小写、忽略尾点与端口。
- 命中保护列表的连接**永远走代理**：优先于强制代理域名、直连域名和分类规则，即使关闭「启用面板分流」也仍然生效。
- 上游（V2RayN `10808`）不可用时**直接失败**（SOCKS5 握手失败 / HTTP CONNECT 502 / 普通 HTTP 连接关闭），不会回退直连；
  失败连接记为 `route=proxy`、上下行 0 字节，调试日志会给出 protected/fail-closed 拒绝原因。
- 旧版本保存的设置里没有 `failClosedDomains` 字段时，升级后自动使用上面的默认保护列表；可在设置页增删，保存后写入设置 API 与 SQLite。
- 国内直连（`cn`/`private` 分类、`directDomains`）与普通代理域名的 fail-open 行为保持不变（命中保护列表的域名除外）。

### 应急直连（VPS/节点故障时一键直连）

当 VPS/节点故障、但 V2RayN 进程还在或 `10808` 仍监听时，普通 fail-open 不会触发（本地上游端口可达但节点不通），
所有经过系统代理的应用会卡在坏节点上。**应急直连**用于这种情况：

- **入口**：首页顶部醒目的「开启应急直连」按钮（点击立即生效、不弹确认框）或托盘右键「应急直连」。
  开启后首页显示红色/橙色警示横幅与胶囊（「应急直连已开启：非保护流量全部直连」）及状态提示，顶栏出现「应急直连」胶囊；
  托盘菜单同步勾选与文案（`应急直连：已开启（点击关闭）` / `应急直连：已关闭（点击开启）`）。再次点击即可关闭。
- **效果**：系统代理仍指向面板 `127.0.0.1:10810`（中继常开），所有**非保护域名**改为直连、绕过 V2RayN——
  即使关闭「启用面板分流」或命中强制代理域名（`proxyDomains`）/代理分类（如 `google`）也直连；
  直连失败直接报错（SOCKS5 失败 / HTTP CONNECT 502 / 普通 HTTP 连接关闭），**不会再回退 V2RayN**，避免继续卡在坏节点上。
  这些连接记为 `route=direct`，代理流量统计不再增加。
- **保护域名行为**：`failClosedDomains`（默认 Claude 相关父域）优先级最高。应急直连期间保护域名仍走代理并保持 fail-closed，
  **绝不直连**；V2RayN/节点不可用时它们直接失败（记 `route=proxy`、0 字节），恢复后无需关闭应急直连即可继续经代理成功。
- **实际预期**：国内站点正常访问；国外被墙站点在应急期间直连会失败/超时；通过环境变量把代理指向 `127.0.0.1:10810`
  的命令行/Claude Code 等程序仍可使用（面板中继继续监听，直连流量照常可达）。
- **持久化与恢复**：`emergencyDirect` 保存到 SQLite 设置，面板、看护、V2RayN 重启或系统重启后仍保持开启，直到用户手动关闭；
  **不做任何自动探测或自动恢复**。关闭只恢复正常分流，不还原/不关闭系统代理、不停中继。
  开启时还会幂等确保系统代理指向 `127.0.0.1:10810`（尚未接管则先备份原值，已有备份只 apply 不覆盖卸载备份）。
- **API/调试**：`POST /api/settings` `{"emergencyDirect": true|false}` 是唯一切换入口（必须是布尔值，否则 400）；
  `/api/route?host=` 响应包含 `emergencyDirect` 与 `directFallbackAllowed`；`/api/overview` 的 `settings`、`status`、`routing`
  都暴露当前值。

### 规则优先级

1. **绝不直连域名**（`failClosedDomains`，默认 Claude 相关父域）→ 始终代理，不允许 fail-open（应急直连期间也保持）
2. **应急直连**（`emergencyDirect`，默认关闭）开启时 → 除保护域名外所有域名一律直连，且直连失败不回退代理
3. **强制代理域名**（`proxyDomains`，默认 anthropic / claude / cursor）
4. **直连域名**（`directDomains`，默认只有更新与网络探测：windowsupdate / delivery.mp.microsoft.com / msedge.net / msftconnecttest / msftncsi）
5. **强制代理分类**（`proxyCategories`，默认 `google`）
6. **直连分类**（`directCategories`，默认 `cn`、`private`）
7. 都不命中 → 走代理

国内域名来自 V2RayN 自带的 `geosite.dat`（`cn` 分类约 **9 万条**，`private` 约 100 条），
不用手工维护，也不会塞进注册表。面板启动时自动从 V2RayN 安装目录的 `bin/geosite.dat` 读取；
也可以在设置页填自定义路径，或把文件放到 `data/geosite.dat`。

### 需要配合的设置

**把 V2RayN 的路由改成「全局」。** 面板已经决定直连/代理，V2RayN 再按「绕过大陆」分流一次就重复了。
设置页会显示 V2RayN 当前启用的路由名，不是全局时会提示。

> 面板启动时会读取 V2RayN 的 `guiNDB.db`（只读）拿当前路由名，不修改它的任何配置。

### 统计口径

| 数字 | 含义 |
|---|---|
| 本月 / 今日「代理流量」 | 真正经过 V2RayN 发往节点的字节 |
| 卡片上的「直连」 | 面板直接拨号的字节（国内站点、微软更新等） |
| 站点排行 / 趋势图 | 默认只统计代理口径 |
| 最近连接 | 每条带 `直连` 标记，一眼能分清 |

### 调试

```powershell
curl "http://127.0.0.1:8787/api/route?host=claude.ai"       # route=proxy, failClosed=true, failOpenAllowed=false, emergencyDirect=false/true
curl "http://127.0.0.1:8787/api/route?host=www.bing.com"    # 普通模式 proxy；应急直连 direct
curl "http://127.0.0.1:8787/api/route?host=www.baidu.com"   # direct
```

`/api/settings` 的响应结构是 `{ ok, settings: { emergencyDirect: false, routing: { failClosedDomains: [...] }, ... } }`，保护域名列表在 **`settings.routing.failClosedDomains`**；
`/api/overview` 同时在顶层返回 `routing.failClosedDomains`（以及 `settings.routing.failClosedDomains`），并在 `settings.emergencyDirect`、`status.emergencyDirect`、`routing.emergencyDirect` 暴露应急直连状态。
`/api/route` 还返回 `emergencyDirect` 与 `directFallbackAllowed`（应急模式下普通域名为 `false`，表示直连失败不会回退 V2RayN）。

## 命令行与其它程序：统一走 10810

面板的 10810 是**常驻入口**，代理开没开都能用：

| 状态 | 10810 的行为 |
|---|---|
| V2RayN 在运行 | 按分流规则转发（命中代理的走节点，国内直连） |
| V2RayN 没运行 | 普通代理域名**自动回退直连**（fail-open）；**绝不直连域名（默认 Claude 相关）直接失败**，不会直连；国内域名照常直连 |
| 应急直连开启 | 除保护域名外全部**直连**（绕过 V2RayN，直连失败不回退）；保护域名仍走代理/fail-closed，绝不直连 |

所以命令行、IDE、SDK 里的代理地址统一写成 `127.0.0.1:10810` 即可，不用跟着代理软件开关改；应急直连期间也照常可用。

### 一键设置命令行代理

双击 `setup-cli-proxy.cmd`（会写入当前用户的环境变量，新终端生效）：

```
HTTP_PROXY / HTTPS_PROXY / ALL_PROXY  = http://127.0.0.1:10810   (大小写各一份)
NO_PROXY / no_proxy                   = localhost,127.0.0.1,::1,*.local
```

撤销用 `remove-cli-proxy.cmd`。

> 只对**新开的终端/进程**生效；已开的终端、IDE、后台服务要重启才读到新变量。
>
> 如果你在某个工具里写死了 `127.0.0.1:10808`，建议改成 `10810`，或者删掉改用环境变量——
> 写死 10808 的配置在 V2RayN 关闭时依然会断网。

### fail-open 的取舍

设置页 →「面板分流」→「上游不可用时直连（fail-open）」控制的是**不在「绝不直连域名」列表里**的代理域名。

- **开着（默认）**：V2RayN 不可用时，普通代理域名仍能上网，代价是这些流量会以真实 IP 直连；保护域名不受此开关影响，始终 fail-closed。
- **关掉**：V2RayN 不可用时，普通代理域名也直接报错，不会悄悄泄露真实 IP。

看护模式下面板运行期间系统代理始终指向面板（V2RayN 退出或未启动也不关闭），因此：

- 保护域名（默认 Claude 相关）：上游不可用 → 直接失败，不会绕过面板直连。
- 普通代理域名：按上面的 fail-open 开关决定回退直连还是直接失败。
- 国内直连分类 / 直连域名：照常直连，不消耗 VPS 流量（命中保护列表的除外）。

> 回退前会先探测 10808：只有确认 V2RayN 真的没开才走直连。V2RayN 在、只是节点慢时，面板会直接报错而不是切直连——否则「慢」会变成「卡死」。

## 系统代理自动接管（仅卸载时还原）

Windows 有一个全局系统代理设置，存在注册表
`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` 的 `ProxyEnable` / `ProxyServer`。
Chrome、Edge、Electron 应用、很多 .NET 程序默认都读它。

* 平时是 **V2RayN** 在写这个值：`127.0.0.1:10808`。
* 本面板的策略是：**软件安装期间系统代理始终指向面板 `127.0.0.1:10810`**，流量先到面板记账，再决定直连或转给 V2RayN。

### 启动自动接管

面板无论通过 `start.cmd`、`start-watch.cmd`、登录自启、看护拉起还是直接 `node src/server.js` 启动，
非安全模式都会自动执行一次幂等的「确保系统代理=10810」：

* **首次启动**：读取当前系统代理（通常是 V2RayN 的 `127.0.0.1:10808` enabled），写入 SQLite 标记
  `meta['proxy.original']` 和磁盘备份 `data/proxy-original.json`，再写 `ProxyServer=127.0.0.1:10810`、
  `ProxyEnable=1`、合并 loopback 绕过列表并通知 WinINet。
* **之后每次启动 / 看护检查**：只幂等 **apply**（重写 10810、`ProxyEnable=1`、合并绕过列表），不会覆盖已经保存的原值备份。
* **守卫**：面板已接管（存在备份）后，V2RayN 若把系统代理改回 `127.0.0.1:10808`，面板每 8 秒检测并幂等重新 apply；
  未接管（无备份，如卸载后）、系统代理关闭或改成其他地址时不抢。
* **应急直连**：开启时同样走幂等 ensure/apply 路径确保系统代理指向 `127.0.0.1:10810`（已有备份只 apply、不覆盖卸载备份）；
  关闭应急直连只恢复正常分流，不还原/不关闭系统代理、不停中继。
* **安全模式**：`TRAFFIC_SAFE_MODE=1` 跳过所有注册表/系统代理写入与自动接管（测试用）；
  `TRAFFIC_V2RAYN_DETECT=0` 可跳过已安装 V2RayN 的进程/安装目录/路由探测（离线测试隔离用）。
* 不再需要额外的自动接管开关环境变量；面板启动自动接管是固定行为。

### 不再有手动接管 / 还原

* 首页已移除「接管系统代理」「还原」「启动/停止中转」按钮；只保留中转/V2RayN/系统代理只读状态胶囊。
* 服务端移除了 `/api/proxy` 的 `capture` / `restore` / `disable` 外部动作和 `/api/relay` 的 `start` / `stop` 外部动作
  （返回 4xx）；仅保留给看护/守卫/后续启动器使用的幂等 `POST /api/proxy {"action":"apply"}`。
* 中继随面板启动并保持常开，不再提供启停入口。
* 根目录的手动还原入口与 README 手动还原步骤已删除；脚本目录下的 `scripts/restore-proxy.ps1`
  仅作为**卸载流程内部能力**保留（只由卸载脚本调用）。

### 非卸载退出不还原（可能断网）

* 面板 `/api/shutdown`、Ctrl+C / SIGINT、看护退出或被停止、托盘退出都不会还原系统代理：
  `ProxyEnable=1` 与 `ProxyServer=127.0.0.1:10810` 保持不变。
* 因此在没有卸载的情况下手动停掉看护/面板，浏览器和其他读取系统代理的应用会暂时上不了网
  （系统代理指向已停止的 10810）；重新运行 `start-watch.cmd` 或 `start.cmd` 启动面板即可恢复。
* 只有卸载才会解除常驻接管；需要保护时请保持看护运行。

### 卸载才还原

`uninstall-autostart.cmd` 会按顺序：

1. 移除当前用户的登录自启项和桌面快捷方式「启动流量面板」；
2. 停止看护；
3. 停止托盘；
4. 停止面板（`POST /api/shutdown`，不会还原系统代理）；
5. 调用内部脚本 `scripts/restore-proxy.ps1`：清除 SQLite 标记 `meta['proxy.original']`，按备份恢复注册表
   `ProxyEnable` / `ProxyServer` / `ProxyOverride` / `AutoConfigURL`（当前备份通常是 `127.0.0.1:10808` enabled；
   备份中为空/缺失的 `ProxyOverride` / `AutoConfigURL` 会删除对应注册表值，不留下面板的绕过列表），
   并删除 `data/proxy-original.json`。

即使面板没有运行，内部还原脚本也能读取磁盘备份文件完成还原；如果磁盘备份文件缺失但 SQLite 标记仍在，
会回退读取 SQLite 标记。没有备份时会安全退出（Nothing to restore）。

## 看护进程（始终接管系统代理）

`src/watcher.mjs` 每 2 秒检查一次 `v2rayN.exe` 与面板健康状态：

| 事件 | 动作 |
|---|---|
| 启动看护 | 拉起面板（隐藏窗口，若未运行）并**幂等接管**系统代理到 `127.0.0.1:10810`，即使 V2RayN 未运行 |
| V2RayN 启动/重启 | 再次幂等 `apply`，确保系统代理仍指向面板；不重复覆盖接管前备份 |
| V2RayN 退出 | **不再关闭系统代理**，保持指向面板：保护域名由面板 fail-closed 返回失败，普通代理域名按 fail-open，国内域名照常直连 |
| 面板被误杀 / 退出后重启 | 2 秒内重新拉起面板并重新接管系统代理（即使 V2RayN 仍关闭） |
| 面板正常退出 | **不还原系统代理**，保持 `ProxyEnable=1` + `127.0.0.1:10810`（仅卸载时还原） |
| 看护退出 / 被停止 | 不还原系统代理；系统代理保持指向面板，直到重启面板或卸载 |
| 重复启动看护 | 检测到 `data/watcher.pid` 后直接退出 |

> **与旧版本的区别**：旧版看护在 V2RayN 退出、或启动时 V2RayN 未运行的情况下会调用 `disable` 关闭系统代理
> （`ProxyEnable=0`），浏览器随即全部直连，此时打开 `claude.ai` 或运行 Claude Code 可能暴露真实 IP。
> 现在只要看护/面板在运行，系统代理就始终指向面板：V2RayN 不在时保护域名会直接失败，普通代理域名才 fail-open 直连。
> 面板与看护完全退出后没有进程执行 fail-closed，系统代理仍保留在 `127.0.0.1:10810`（所以手动停掉会暂时断网）；
> 需要恢复上网请双击桌面「启动流量面板」快捷方式或重新启动面板/看护，只有卸载才会把系统代理还原为 V2RayN 原值。

`install-autostart.cmd` 在**当前用户的「启动」文件夹**放两个快捷方式（看护 + 托盘），
并在**当前用户桌面**创建快捷方式「启动流量面板」（`启动流量面板.lnk`），登录时静默拉起，
不写计划任务、不需要管理员。卸载用 `uninstall-autostart.cmd`（同时删除这些快捷方式）。

## 桌面启动方式（启动流量面板）

`install-autostart.cmd` / `scripts/install-startup.ps1` 会在当前用户桌面创建
**「启动流量面板」**（`启动流量面板.lnk`）快捷方式，指向隐藏启动包装 `scripts/launcher-hidden.vbs`，
不经过 `cmd.exe`，双击不会闪黑色控制台窗口；`uninstall-autostart.cmd` 会删除它。

双击后的行为是幂等、可重复的（看护/托盘/面板退出或被杀后都可以用它一键恢复）：

1. 清除 `data/tray.off`（手动「退出托盘」标记）；
2. 看护未运行时以隐藏方式启动看护（沿用单实例保护，已在运行不会重复启动）；
3. 托盘未运行时以隐藏方式启动托盘（同样不会重复启动）；
4. 轮询 `http://127.0.0.1:8787/api/health` 等待面板就绪（默认超时 30 秒；
   超时会记录日志并弹出提示，不打开空白页面）；
5. 就绪后调用幂等的 `POST /api/proxy {"action":"apply"}`，确保系统代理指向 `127.0.0.1:10810`；
6. 打开面板页面：优先 Edge `--app` 独立窗口（沿用专用 `panel-profile`），Edge 不存在或启动失败时回退默认浏览器。

说明：

- **重复双击安全**：看护/托盘/面板都已有单实例/幂等逻辑，启动器只补缺的进程；面板已在运行时也会确保系统代理并打开页面。
- **退出托盘后恢复**：托盘被手动退出会写 `data/tray.off`，双击桌面快捷方式会清除该标记并重新拉起托盘。
- **日志**：启动器日志在 `data/launcher.log`；超时提示里会引导查看 `data/watcher.log`。
- **脚本测试参数**：`install-startup.ps1` 支持 `-StartupDir` / `-DesktopDir`，`uninstall-startup.ps1` 支持
  `-StartupDir` / `-DesktopDir`，`uninstall-panel.ps1` 支持 `-DesktopDir`，离线测试只写临时目录，不碰真实桌面/启动文件夹。
- 真实桌面快捷方式创建与双击验收属于人工验收项，自动化测试只用临时目录与隔离面板验证。

## 数据与隐私

- 所有数据都在本机 `data/traffic.db`（SQLite）：域名、端口、上下行字节数、连接时长。
  **不记录 URL、不记录内容、不上传任何地方**，程序也不发起任何外部网络请求。
- 明细保留 30 天，按日聚合长期保留（`TRAFFIC_RAW_DAYS` 可调）。
- 面板与中转只监听 `127.0.0.1`；但同一台机器上的其它用户/进程可以访问，注意共享电脑场景。

## 统计口径与边界

| 项目 | 说明 |
|---|---|
| 计入 | 经过本面板中转的连接（系统代理指向 10810，或被手动指到 10810 的应用） |
| 不计入 | 直连 `10808` 的应用（Telegram、部分 IDE 手填的 SOCKS）；UDP/QUIC 流量 |
| 起始时间 | 从第一次接管系统代理开始，之前的历史无法回填 |
| 字节含义 | 本地这一跳实际搬运的字节（含 TLS 记录开销），不是运营商/机场的计费口径 |
| 对节点的影响 | 到节点的字节与直连 V2RayN 完全一致，不额外连接远程、不改协议与指纹 |

## 常见问题

**Q：会不会增加被封的风险？**
面板只在本机 `127.0.0.1` 转发字节，不改变发往节点的协议、指纹、SNI，也不额外连接远程地址；
GFW 与机场看到的流量与之前一致。真正的变化是本机多了一层转发开销和一份本地域名记录。

**Q：面板显示「中转 已停止」？**
10810 被占用或启动失败，看控制台错误，或改 `TRAFFIC_RELAY_PORT`。

**Q：显示「V2RayN 未连接」？**
V2RayN 没启动/没连节点，或入站端口不是 10808（改 `TRAFFIC_UPSTREAM_PORT`）。

**Q：V2RayN 退出后 Claude 打不开，但其他网站能上？**
这是预期行为：看护仍让系统代理指向面板，Claude 相关域名在保护列表里，上游不可用时 fail-closed 直接失败（不会直连暴露真实 IP）；
普通代理域名按 fail-open 回退直连，国内域名照常直连。启动 V2RayN 并连上节点即可恢复。

**Q：V2RayN/VPS 挂了，10808 还开着或节点不通，怎么恢复国内上网？**
在首页顶部点「开启应急直连」（或托盘右键 →「应急直连」）。开启后除 `failClosedDomains` 保护域名仍走代理且绝不直连外，
其余流量全部直连、不再回退 V2RayN；国内站点可正常访问，被墙国外站点会直连失败/超时。
开关会持久化，VPS 恢复后请手动关闭恢复原分流；不会自动探测/自动恢复。系统代理仍保持 `127.0.0.1:10810`，
命令行把代理指向 10810 仍可用；关闭应急直连不会还原或关闭系统代理，也不会停止中继。

**Q：应急直连开启时 Claude 还能用吗？**
如果 V2RayN/节点正常，保护域名（默认 Claude 相关父域）仍走代理，可以正常使用；如果节点也不可用，
保护域名会保持 fail-closed 直接失败，绝不会直连暴露真实 IP。V2RayN 恢复后无需关闭应急直连，保护域名会自动重新经代理成功。

**Q：停掉看护/面板后上不了网？**
这是常驻接管的预期行为：非卸载退出（`/api/shutdown`、Ctrl+C、停止看护/托盘）不会还原系统代理，
系统代理仍指向已经停止的 `127.0.0.1:10810`。最方便的是双击桌面上的 **「启动流量面板」** 快捷方式：
它会清除退出标记、隐藏拉起看护/托盘、等待面板就绪、重新确保系统代理并打开面板页面；
也可以重新运行 `start-watch.cmd` 或 `start.cmd` 启动面板恢复。
如果确实要回到 V2RayN 原代理，请运行 `uninstall-autostart.cmd` 卸载（会恢复备份值，通常是 `127.0.0.1:10808` enabled）。
可以先用
`curl -x socks5h://127.0.0.1:10808 https://www.gstatic.com/generate_204`
确认 V2RayN 本身可用；如果只是保护域名失败，请确认 V2RayN 已启动并连上节点。

**Q：有连接但没数据？**
浏览器里装了 SwitchyOmega 之类扩展且直连 10808 时不会经过面板；把扩展代理改成 10810 或关掉。

**Q：托盘图标不见了 / 看护和面板一起消失了？**
多半是被上一级进程（终端、脚本宿主、会话）连带回收了。优先双击桌面「启动流量面板」快捷方式一键恢复全套后台并打开页面；
也可以双击 `start-watch.cmd` 重新拉起，它通过 `explorer.exe` 启动，会脱离当前终端/会话的进程树。检查是否在跑：

```powershell
Get-Content data\watcher.pid, data\tray.pid
Get-NetTCPConnection -LocalPort 8787,10810 -State Listen
Get-Content data\watcher.log -Tail 20
```

看护每 30 秒会检查一次托盘，托盘被误杀会自动补起来；只有你主动「退出托盘」时
才会写 `data/tray.off`，看护见到这个标记就不再拉起（双击桌面「启动流量面板」清除该标记并拉起托盘，或重新登录可恢复）。

**Q：重启电脑后没有自动启动？**
`install-autostart.cmd` 注册的是当前用户的「启动」文件夹快捷方式，必须**重新登录/重启一次**才会生效。
没重启前可以手动运行 `start-watch.cmd` 或双击桌面「启动流量面板」。手动「退出托盘」也会让托盘在本次登录内不再自动出现，直到再次双击桌面快捷方式或重新登录。

## 目录结构

```
v2rayn-traffic/
├─ start.cmd / start-watch.cmd      手动启动（自动接管系统代理） / 启动看护+托盘
├─ install-autostart.cmd            注册登录自启并创建桌面「启动流量面板」快捷方式
├─ uninstall-autostart.cmd          移除自启/桌面快捷方式、停止后台进程并还原系统代理（唯一还原入口）
├─ panel.cmd                        Edge --app 独立窗口
├─ src/
│  ├─ watcher.mjs                   看护：守护面板并始终让系统代理指向面板，托管托盘与悬浮球
│  ├─ server.js                     HTTP 服务、API、SSE、启动自动接管与守卫
│  ├─ proxyguard.js                 系统代理重新接管守卫（每 8 秒）
│  ├─ relay.js                      SOCKS5 / HTTP CONNECT / HTTP 计数中转
│  ├─ store.js                      SQLite 存储与聚合
│  ├─ settings.js                   悬浮球开关、月/日上限与超限判断
│  ├─ ballcontrol.js                悬浮球进程的启动/停止/存活检测
│  ├─ systemproxy.js                WinINET 代理幂等 ensure/apply（卸载还原由 restore-proxy.ps1 处理）
│  └─ config.js                     端口、路径、保留期
├─ public/                          前端（原生 JS + Canvas，无构建）
│  ├─ index.html / app.js / style.css       仪表盘（含应急直连开关/警示横幅）
│  └─ settings.html / settings.js           设置页
├─ scripts/
│  ├─ ball.ps1                      桌面悬浮球（可配置外观 / 边缘吸附）
│  ├─ tray.ps1                      托盘图标与菜单（含应急直连开关）
│  ├─ *-hidden.vbs                  隐藏窗口启动器（含 launcher-hidden.vbs）
│  ├─ launcher.ps1                  桌面「启动流量面板」幂等启动器（清 tray.off→拉起看护/托盘→等就绪→apply→开页面）
│  ├─ ui-common.ps1                 启动器/托盘共享 UI 辅助（Edge 查找、专用 profile、--app 参数）
│  ├─ install-startup.ps1 / uninstall-startup.ps1  创建/删除登录自启与桌面快捷方式（支持临时目录参数）
│  ├─ uninstall-panel.ps1           卸载编排（移除自启/桌面快捷方式→停看护/托盘/面板→内部还原）
│  └─ restore-proxy.ps1 / clear-proxy-marker.mjs / notify-proxy.ps1
├─ themes/                          悬浮球外观示例（导入设置页即可用）
├─ test/                            中转自检、演示数据、CDP 布局/截图工具（helpers.mjs 共享离线测试辅助/假系统代理 IO）
└─ data/                            运行时生成，不入库
```

## 开发

```powershell
npm run selftest    # 中转自检：SOCKS5 / HTTP CONNECT / HTTP + 字节计数 + fail-closed + 应急直连路由/不回退
node test/proxy-guard.mjs       # 系统代理重接管守卫（离线 fake）
node test/watcher-control.mjs   # 看护系统代理策略与 apply 失败重试（离线 fake）
node test/system-proxy-ensure.mjs   # 启动/看护幂等 ensure：首次备份、apply 不覆盖备份（离线 fake）
node test/restore-proxy-marker.mjs  # 卸载内部还原与卸载顺序（临时目录/假面板，不碰真实注册表/真实桌面）
node test/desktop-launcher.mjs  # 桌面启动器与快捷方式：清 tray.off、隐藏拉起、等就绪、apply、Edge/浏览器回退、临时目录快捷方式（不碰真实桌面/进程）
node test/server-smoke.mjs      # 隔离面板冒烟：/api/route、设置页、应急直连开关（含无头 Edge 点击）、启动自动接管与退出不还原（假适配/临时 DB/端口）
node test/seed-demo.mjs data/demo.db   # 造一批演示数据看界面
```

## 许可

[MIT](LICENSE)。仅用于个人网络流量统计，请在遵守当地法律法规与所使用服务条款的前提下使用。

