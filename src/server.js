/**
 * 面板服务：静态页面 + JSON API + SSE 实时推送。
 */
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { writeFileSync, unlinkSync, mkdirSync, statSync } from 'node:fs';
import { join, dirname, extname, normalize, relative } from 'node:path';
import { config } from './config.js';
import { openStore, localDay, monthStart } from './store.js';
import { TrafficRelay } from './relay.js';
import { readSettings, writeSettings, computeAlerts } from './settings.js';
import { Router } from './router.js';
import { createProxyGuard } from './proxyguard.js';
import { findV2RayNExe, readRoutingMode } from './v2rayn.js';
import { startBall, stopBall } from './ballcontrol.js';
import {
  readSystemProxy,
  updateProxyOverride,
  applyCapture,
  probeUpstream,
  isV2RayNRunning,
  hasCapturedProxy,
} from './systemproxy.js';

const store = openStore(config.dbFile);
const router = new Router();
const relay = new TrafficRelay({
  port: config.relayPort,
  upstreamHost: config.upstreamHost,
  upstreamPort: config.upstreamPort,
  maxConnections: config.maxConnections,
  decideRoute: (host) => router.decide(host),
  failOpen: (host) => router.canFailOpen(host),
  failOpenReason: (host) => router.failOpenDecision(host).reason,
  directFallback: () => router.allowsDirectFallback(),
  probeUpstream: () => probeUpstream({ timeout: 500 }),
});

const runAsync = promisify(execFile);
let geositeResolved = '';

// 系统代理 / 上游 / V2RayN 状态缓存：多个客户端（面板、托盘、悬浮球）轮询时
// 不必每次都 spawn reg.exe / tasklist.exe，否则进程创建会把事件循环拖死。
const live = { at: 0, proxy: null, upstream: false, v2rayN: false, refreshing: null };

async function refreshLive(maxAgeMs = 2000) {
  if (config.safeMode) {
    live.proxy = { enabled: false, server: '', override: '', autoConfig: '' };
    live.upstream = false;
    live.v2rayN = false;
    live.at = Date.now();
    return live;
  }
  if (live.proxy && Date.now() - live.at < maxAgeMs) return live;
  if (live.refreshing) {
    await live.refreshing;
    return live;
  }
  live.refreshing = (async () => {
    try {
      const [proxy, upstream, v2rayN] = await Promise.all([
        readSystemProxy(),
        probeUpstream(),
        isV2RayNRunning(),
      ]);
      live.proxy = proxy;
      live.upstream = upstream;
      live.v2rayN = v2rayN;
      live.at = Date.now();
    } catch {
      /* 保留旧值 */
    } finally {
      live.refreshing = null;
    }
  })();
  await live.refreshing;
  return live;
}

/** 定位 geosite.dat：设置里的路径 > 环境变量 > 项目 data/ > V2RayN 安装目录 */
async function resolveGeositePath(settings) {
  const candidates = [];
  if (settings.routing?.geositePath) candidates.push(settings.routing.geositePath);
  if (process.env.GEOSITE_PATH) candidates.push(process.env.GEOSITE_PATH);
  candidates.push(join(config.root, 'data', 'geosite.dat'));
  if (!config.safeMode) {
    const exe = await findV2RayNExe();
    if (exe) candidates.push(join(dirname(exe), 'bin', 'geosite.dat'));
  }

  for (const file of candidates) {
    try {
      if (file && statSync(file).isFile()) return file;
    } catch {
      /* 继续找下一个 */
    }
  }
  return '';
}

async function configureRouter(settings) {
  const file = await resolveGeositePath(settings);
  geositeResolved = file;
  const status = router.configure({ ...settings, routing: { ...settings.routing, geositePath: file } });
  return status;
}

/** 启用面板分流后，系统代理不再做域名例外：全部流量进面板，才能分清代理/直连 */
function effectiveBypass(settings) {
  return settings.routing?.enabled ? [] : settings.bypassDomains;
}

/** 首次接管与幂等接管共用同一组当前设置参数，避免各调用点重复拼接 */
function applyCurrentProxy(options) {
  return applyCapture(store, config.relayPort, effectiveBypass(readSettings(store)), options);
}

/**
 * 系统代理写操作串行化：启动自动接管、/api/proxy apply、守卫重接管、绕过列表更新
 * 可能并发，串行后首次捕获与后续 apply 不会互相覆盖备份。
 */
let proxyOpChain = Promise.resolve();
function serializeProxyOp(fn) {
  const runTask = () => fn();
  const next = proxyOpChain.then(runTask, runTask);
  proxyOpChain = next.catch(() => {});
  return next;
}
function ensureCurrentProxy(options) {
  return serializeProxyOp(() => applyCurrentProxy(options));
}

const sseClients = new Set();
const startedAt = Date.now();
const publicDir = join(config.root, 'public');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

relay.on('conn', (record) => {
  try {
    store.record(record);
    store.purgeRaw(config.rawRetentionDays);
  } catch (err) {
    console.error('[store] 写入失败:', err.message);
  }
  broadcast('conn', record);
});
let lastTick = { up: 0, down: 0, active: 0 };
relay.on('tick', (tick) => {
  lastTick = tick;
  broadcast('tick', tick);
});
relay.on('error', (err) => console.error('[relay]', err.message));
relay.on('debug', (info) => {
  if (process.env.TRAFFIC_DEBUG) console.error('[relay:debug]', info);
});

function json(res, data, status = 200) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function zeroFillSeries(rows, days) {
  const map = new Map(rows.map((r) => [r.day, r]));
  const out = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const day = localDay(d.getTime());
    const row = map.get(day);
    out.push({ day, up: row?.up ?? 0, down: row?.down ?? 0, conns: row?.conns ?? 0 });
  }
  return out;
}

async function buildOverview() {
  const month = monthStart();
  const today = localDay();
  const monthTotals = store.totals(month);
  const todayTotals = store.totals(today);
  await refreshLive();
  const proxy = live.proxy ?? { enabled: false, server: '', override: '', autoConfig: '' };
  const captured = hasCapturedProxy(store);
  const reachable = live.upstream;
  const v2rayN = live.v2rayN;
  const relayTarget = `127.0.0.1:${config.relayPort}`;
  const settings = readSettings(store);

  return {
    now: Date.now(),
    startedAt,
    status: {
      emergencyDirect: settings.emergencyDirect,
      relay: {
        running: relay.running,
        port: config.relayPort,
        target: relayTarget,
        active: relay.active,
        totalUp: relay.totalUp,
        totalDown: relay.totalDown,
      },
      upstream: {
        host: config.upstreamHost,
        port: config.upstreamPort,
        reachable,
      },
      v2rayN,
      routingMode: config.safeMode ? '' : await readRoutingMode(),
      proxy: {
        ...proxy,
        captured,
        pointingAtRelay: proxy.server === relayTarget,
        original: safeParse(store.meta.get('proxy.original')),
      },
    },
    month: { label: month.slice(0, 7), ...monthTotals },
    today: { label: today, ...todayTotals },
    directMonth: { label: month.slice(0, 7), ...store.totals(month, 'direct') },
    directToday: { label: today, ...store.totals(today, 'direct') },
    routing: { ...router.status(), geositePath: geositeResolved },
    series: zeroFillSeries(store.series(store.since(30)), 30),
    topMonth: store.top(month, 60),
    topToday: store.top(today, 60),
    recent: store.recent(40),
    settings,
    alerts: computeAlerts(settings, {
      monthTotal: monthTotals.up + monthTotals.down,
      todayTotal: todayTotals.up + todayTotals.down,
    }),
    db: relative(config.root, config.dbFile).replaceAll('\\', '/'),
  };
}

function safeParse(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    return {};
  }
}

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? '/index.html' : pathname;
  const file = normalize(join(publicDir, rel));
  if (!file.startsWith(publicDir)) {
    res.writeHead(403).end('forbidden');
    return;
  }
  try {
    const data = await readFile(file);
    res.writeHead(200, {
      'Content-Type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found');
  }
}

const server = http.createServer(async (req, res) => {  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  const { pathname } = url;

  try {
    // 轻量健康检查：不碰注册表、不 spawn 进程，看护进程用它判断面板是否还活着
    if (pathname === '/api/health' && req.method === 'GET') {
      return json(res, { ok: true, pid: process.pid, uptime: Math.round(process.uptime()) });
    }

    if (pathname === '/api/overview' && req.method === 'GET') {
      return json(res, await buildOverview());
    }

    // 悬浮球专用的轻量接口：只读 SQLite + 内存里的速率，不碰注册表/进程探测
    if (pathname === '/api/ball' && req.method === 'GET') {
      const settings = readSettings(store);
      const month = store.totals(monthStart());
      const today = store.totals(localDay());
      const monthTotal = month.up + month.down;
      const todayTotal = today.up + today.down;
      return json(res, {
        ok: true,
        now: Date.now(),
        speed: lastTick,
        today: { up: today.up, down: today.down, total: todayTotal },
        month: { up: month.up, down: month.down, total: monthTotal },
        settings,
        alerts: computeAlerts(settings, { monthTotal, todayTotal }),
        relay: { running: relay.running },
      });
    }

    // 调试：给定域名看会走直连还是代理，以及是否命中 fail-closed 保护
    if (pathname === '/api/route' && req.method === 'GET') {
      const host = (url.searchParams.get('host') ?? '').trim();
      if (!host) return json(res, { ok: false, error: 'host 必填' }, 400);
      return json(res, {
        ok: true,
        host,
        route: router.decide(host),
        failClosed: router.isFailClosed(host),
        failOpenAllowed: router.canFailOpen(host),
        emergencyDirect: router.isEmergencyDirect(),
        directFallbackAllowed: router.allowsDirectFallback(),
        routing: { ...router.status(), geositePath: geositeResolved },
      });
    }

    if (pathname === '/api/settings' && req.method === 'GET') {
      return json(res, { ok: true, settings: readSettings(store) });
    }

    if (pathname === '/api/settings' && req.method === 'POST') {
      const body = await readBody(req);
      try {
        const previousRaw = store.meta.get('settings');
        const previous = readSettings(store);
        const settings = writeSettings(store, body);
        // 立即生效，不必等看护进程下一轮检查
        if (!config.safeMode) {
          if (settings.ballEnabled) startBall();
          else stopBall();
        }
        let routingStatus = await configureRouter(settings);
        // 分流开关或例外列表变了，就重写系统代理跳过列表（立即生效）
        if (
          !config.safeMode &&
          (body.bypassDomains !== undefined || body.routing !== undefined) &&
          hasCapturedProxy(store)
        ) {
          await serializeProxyOp(() => updateProxyOverride(store, effectiveBypass(settings))).catch(() => {});
        }
        // 开启应急直连时幂等确保系统代理指向面板 10810（首次捕获原值，已有备份只 apply 不覆盖）。
        // 失败时必须回滚设置并返回错误，不能返回 ok=true 让 UI/托盘误以为已开启。
        if (!config.safeMode && body.emergencyDirect === true) {
          try {
            await ensureCurrentProxy();
            broadcast('status', { proxy: 'captured' });
          } catch (err) {
            if (previousRaw === null) store.meta.del('settings');
            else store.meta.set('settings', previousRaw);
            const rolledBack = readSettings(store);
            if (previous.ballEnabled !== settings.ballEnabled) {
              if (rolledBack.ballEnabled) startBall();
              else stopBall();
            }
            try {
              routingStatus = await configureRouter(rolledBack);
            } catch {
              /* 回滚路由失败不影响返回错误；原设置已恢复 */
            }
            if (
              (body.bypassDomains !== undefined || body.routing !== undefined) &&
              hasCapturedProxy(store)
            ) {
              await serializeProxyOp(() => updateProxyOverride(store, effectiveBypass(rolledBack))).catch(() => {});
            }
            broadcast('settings', rolledBack);
            console.error(`[proxy] 开启应急直连时确保系统代理失败：${err.message}`);
            return json(res, { ok: false, error: `开启应急直连失败：${err.message}` }, 500);
          }
        }
        broadcast('settings', settings);
        return json(res, { ok: true, settings, routing: { ...routingStatus, geositePath: geositeResolved } });
      } catch (err) {
        return json(res, { ok: false, error: err.message }, 400);
      }
    }

    if (pathname === '/api/live' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          clearInterval(heartbeat);
          sseClients.delete(res);
        }
      }, 25_000);
      req.on('close', () => {
        clearInterval(heartbeat);
        sseClients.delete(res);
      });
      return;
    }

    // 中转随面板常开；不再提供外部 start/stop 动作（POST /api/relay 落到 404）

    if (pathname === '/api/proxy' && req.method === 'POST') {
      if (config.safeMode) {
        return json(res, { ok: false, error: '安全模式（TRAFFIC_SAFE_MODE=1）已禁用系统代理操作' }, 403);
      }
      const body = await readBody(req);
      // 仅保留幂等 ensure/apply 内部能力（看护/守卫/启动器调用）；capture/restore/disable 已移除
      if (body.action === 'apply') {
        if (!relay.running) await relay.start().catch(() => {});
        const result = await ensureCurrentProxy();
        broadcast('status', { proxy: 'captured' });
        return json(res, { ok: true, ...result });
      }
      return json(res, { ok: false, error: '仅支持 action=apply（幂等确保系统代理指向面板）' }, 400);
    }

    if (pathname === '/api/shutdown' && req.method === 'POST') {
      json(res, { ok: true, shuttingDown: true });
      setTimeout(() => shutdown(), 80);
      return;
    }

    if (pathname.startsWith('/api/')) return json(res, { ok: false, error: 'not found' }, 404);
    return serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[http]', err);
    return json(res, { ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
  }
});

async function main() {
  // 先加载分流规则，再开始接流量
  try {
    const status = await configureRouter(readSettings(store));
    if (status.enabled) {
      console.log(`分流: 已启用 (geosite=${geositeResolved || '未找到'})`);
      if (status.error) console.error(`[router] ${status.error}`);
    } else {
      console.log('分流: 已关闭（全部走 V2RayN）');
    }
  } catch (err) {
    console.error(`[router] 初始化失败：${err.message}`);
  }

  try {
    await relay.start();
  } catch (err) {
    console.error(`[relay] 端口 ${config.relayPort} 启动失败：${err.message}`);
  }
  server.listen(config.port, config.bindHost, async () => {
    mkdirSync(dirname(config.pidFile), { recursive: true });
    writeFileSync(config.pidFile, String(process.pid), 'utf8');
    console.log(`V2RayN 流量面板已启动: http://${config.bindHost}:${config.port}`);
    console.log(`计数中转: 127.0.0.1:${config.relayPort} -> ${config.upstreamHost}:${config.upstreamPort} (${relay.running ? '运行中' : '未运行'})`);
    // 悬浮球开关开着就拉起（看护进程也会兜底）；离线安全模式不启动任何 UI 子进程
    if (!config.safeMode) {
      try {
        if (readSettings(store).ballEnabled) startBall();
      } catch (err) {
        console.error(`[ball] 启动失败：${err.message}`);
      }
    }
    // 重新接管守卫始终启动：只有已接管（存在 proxy.original）时才检查/接管，
    // 未接管时不读取也不改写系统代理。
    if (!config.safeMode) startProxyGuard();
    if (!config.safeMode) {
      // 任意方式启动面板都自动幂等确保系统代理指向面板：
      // 无备份先捕获保存原值，已有备份只 apply；非卸载退出不还原。
      ensureCurrentProxy()
        .then(() => console.log(`已确保系统代理指向面板 127.0.0.1:${config.relayPort}（仅卸载时还原）`))
        .catch((err) => console.error(`[proxy] 自动接管失败：${err.message}`));
    } else {
      console.log('安全模式：跳过系统代理自动接管');
    }
    if (!config.safeMode && process.env.TRAFFIC_OPEN === '1') {
      spawn('cmd.exe', ['/c', 'start', '', `http://${config.bindHost}:${config.port}`], {
        windowsHide: true,
        detached: true,
        stdio: 'ignore',
      }).unref();
    }
  });
}

/**
 * 接管状态下，V2RayN 可能又把系统代理改回 10808。
 * 守卫只在「当前值正好是 V2RayN 的入站地址」时重新接管：卸载清除接管标记（备份被删）、
 * 关闭系统代理或改成别的代理时不抢；未接管时守卫不做任何系统代理读写。
 */
let proxyGuard = null;
function startProxyGuard() {
  if (proxyGuard) return;
  proxyGuard = createProxyGuard({
    store,
    upstream: `${config.upstreamHost}:${config.upstreamPort}`,
    isCaptured: () => hasCapturedProxy(store),
    readProxy: readSystemProxy,
    // 幂等重新接管：保留已有的接管前备份，不被 V2RayN 写回的 10808 覆盖；
    // 若标记已被清除（例如卸载脚本还原并清理标记），则不重新捕获。
    recapture: () => ensureCurrentProxy({ onlyExisting: true }),
    log: (message) => console.log(message),
  });
}

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  console.log('\n正在关闭…');
  // 非卸载退出不还原系统代理：保持 ProxyEnable=1 + ProxyServer=127.0.0.1:10810，
  // 只有卸载脚本（uninstall-autostart.cmd → scripts/restore-proxy.ps1）才恢复原值。
  proxyGuard?.stop();
  for (const res of sseClients) res.end();
  sseClients.clear();
  await relay.stop().catch(() => {});
  try {
    unlinkSync(config.pidFile);
  } catch {
    /* 文件可能已不在 */
  }
  server.close();
  store.close();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('uncaughtException', (err) => console.error('[uncaught]', err));
process.on('unhandledRejection', (err) => console.error('[unhandled]', err));

// 端口被占用（例如已经有一个面板在跑）时给出明确提示，而不是抛栈
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`端口 ${config.port} 已被占用：可能已经有一个面板在运行。`);
  } else {
    console.error('[http]', err.message);
  }
  process.exit(1);
});

main();
