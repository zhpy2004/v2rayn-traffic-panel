/**
 * 看护进程：盯着 V2RayN 的进程，保证面板常驻且系统代理始终指向面板。
 *
 *  - 启动看护       → 拉起面板并幂等接管系统代理（V2RayN 未运行也接管）
 *  - V2RayN 启动    → 系统代理保持指向面板（不依赖它是否在运行）
 *  - V2RayN 退出    → 系统代理仍指向面板：保护域名 fail-closed，普通域名按面板分流/fail-open
 *  - 面板被误杀     → 2 秒内重新拉起并重新接管系统代理
 *
 * 面板退出（/api/shutdown）时仍由面板还原接管前的系统代理。
 * 由 install-autostart.cmd 注册成登录任务，平时无窗口运行。
 */
import { spawn, execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startBall, stopBall, isBallAlive } from './ballcontrol.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = join(root, 'data');
const logFile = join(dataDir, 'watcher.log');
const pidFile = join(dataDir, 'panel.pid');
const watcherPidFile = join(dataDir, 'watcher.pid');
const trayPidFile = join(dataDir, 'tray.pid');
const trayOffMarker = join(dataDir, 'tray.off');
const trayVbs = join(root, 'scripts', 'tray-hidden.vbs');

const PROC = process.env.TRAFFIC_WATCH_PROC || 'v2rayN.exe';
const INTERVAL = Number(process.env.TRAFFIC_WATCH_INTERVAL || 2000);
const PANEL_PORT = Number(process.env.TRAFFIC_PORT || 8787);
const SERVER = join(root, 'src', 'server.js');

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  try {
    appendFileSync(logFile, `${line}\n`, 'utf8');
  } catch {
    /* 日志写不了不影响主流程 */
  }
}

function isProcessRunning() {
  return new Promise((resolve) => {
    execFile('tasklist.exe', ['/FI', `IMAGENAME eq ${PROC}`, '/NH'], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(new RegExp(PROC.replace('.', '\\.'), 'i').test(stdout));
    });
  });
}

async function probePanel(timeout = 1200) {
  try {
    // 用轻量健康检查，不要用 /api/overview：后者要读注册表 + 探测进程，
    // 面板慢的时候会被看护自己打爆。
    const res = await fetch(`http://127.0.0.1:${PANEL_PORT}/api/health`, {
      signal: AbortSignal.timeout(timeout),
    });
    return res.ok;
  } catch {
    return false;
  }
}

function readPanelPidFrom(file) {
  try {
    if (!existsSync(file)) return null;
    const pid = Number(readFileSync(file, 'utf8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

const readPanelPid = () => readPanelPidFrom(pidFile);

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function startPanel() {
  log('启动面板');
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    // 看护在面板就绪后统一用幂等 apply 接管；关闭面板自带的 4 秒 capture，
    // 避免它把已接管的 10810 当成“原值”覆盖掉接管前备份。
    env: { ...process.env, TRAFFIC_AUTO_CAPTURE: '0' },
  });
  child.unref();
  for (let i = 0; i < 25; i += 1) {
    await sleep(400);
    if (await probePanel()) {
      log('面板已就绪');
      return true;
    }
  }
  log('面板启动超时');
  return false;
}

async function stopPanel(reason) {
  log(`停止面板：${reason}`);
  try {
    await fetch(`http://127.0.0.1:${PANEL_PORT}/api/shutdown`, {
      method: 'POST',
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    /* 面板可能已经退出 */
  }
  for (let i = 0; i < 15; i += 1) {
    await sleep(200);
    if (!(await probePanel(600))) return;
  }
  const pid = readPanelPid();
  if (pid) {
    try {
      process.kill(pid);
      log(`强制结束面板 pid=${pid}`);
    } catch {
      /* 已不存在 */
    }
  }
}

/** 调用面板的代理接口：看护只用 apply（幂等接管），不再调用 disable；返回是否成功 */
async function setProxy(action, reason) {
  try {
    const res = await fetch(`http://127.0.0.1:${PANEL_PORT}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json().catch(() => null);
    if (data && data.ok === false) throw new Error(data.error || '面板返回 ok=false');
    log(`系统代理 ${action}：${reason}`);
    return true;
  } catch (err) {
    log(`系统代理 ${action} 失败：${err.message}`);
    return false;
  }
}

/** 连续无响应时强制结束卡死的面板，否则它会一直占着 8787/10810 */
async function killStuckPanel(reason) {
  const pid = readPanelPid();
  if (!pid || !isAlive(pid)) return false;
  try {
    process.kill(pid);
    log(`强制结束无响应面板 pid=${pid}（${reason}）`);
    await sleep(600);
    return true;
  } catch (err) {
    log(`结束面板失败 pid=${pid}：${err.message}`);
    return false;
  }
}

const PROXY_RETRY_BASE_MS = 4000;
const PROXY_RETRY_MAX_MS = 60_000;

function resolveDeps(deps = {}) {
  return {
    checkRunning: deps.isProcessRunning ?? isProcessRunning,
    probe: deps.probePanel ?? probePanel,
    start: deps.startPanel ?? startPanel,
    proxy: deps.setProxy ?? setProxy,
    killStuck: deps.killStuckPanel ?? killStuckPanel,
    logFn: deps.log ?? log,
    now: deps.now ?? (() => Date.now()),
  };
}

/** 尝试幂等接管系统代理；失败时记待重试并按指数退避（4s 起、60s 上限）安排下一次 */
async function tryApplyProxy(state, d, reason) {
  let ok = false;
  try {
    ok = (await d.proxy('apply', reason)) !== false;
  } catch (err) {
    d.logFn(`系统代理 apply 异常：${err.message}`);
  }
  if (ok) {
    state.proxyPending = false;
    state.proxyFailures = 0;
    state.proxyNextRetryAt = 0;
    return true;
  }
  const failures = (state.proxyFailures ?? 0) + 1;
  const delay = Math.min(PROXY_RETRY_MAX_MS, PROXY_RETRY_BASE_MS * 2 ** Math.min(failures - 1, 4));
  state.proxyPending = true;
  state.proxyFailures = failures;
  state.proxyNextRetryAt = d.now() + delay;
  d.logFn(`系统代理 apply 失败（第 ${failures} 次），${Math.round(delay / 1000)}s 后重试`);
  return false;
}

/**
 * 启动对齐：面板常驻并始终由面板接管系统代理，不依赖 V2RayN 是否在运行。
 * 返回更新后的状态；依赖可注入以便离线自检。
 */
export async function alignProxy(state = {}, deps = {}) {
  const d = resolveDeps(deps);
  const running = await d.checkRunning();
  let up = await d.probe();
  if (!up) up = await d.start();
  const nextState = { ...state, running, up };
  await tryApplyProxy(
    nextState,
    d,
    running
      ? '启动对齐：V2RayN 在运行，系统代理接管到面板'
      : '启动对齐：V2RayN 未运行，系统代理仍接管到面板',
  );
  return nextState;
}

export async function tick(state, deps = {}) {
  const d = resolveDeps(deps);
  const running = await d.checkRunning();
  const up = await d.probe();
  const nowMs = d.now();

  if (up) {
    state.failCount = 0;
    state.startFailures = 0;
    // 面板和端口保持不动；V2RayN 启动/退出都只是幂等确认系统代理仍指向面板。
    let reason = '';
    if (state.running !== running) {
      reason = running
        ? 'V2RayN 已启动，系统代理保持指向面板'
        : 'V2RayN 已退出，系统代理保持指向面板（保护域名 fail-closed）';
    } else if (state.proxyPending && nowMs >= (state.proxyNextRetryAt ?? 0)) {
      reason = `重试系统代理接管（第 ${(state.proxyFailures ?? 0) + 1} 次）`;
    }
    if (reason) await tryApplyProxy(state, d, reason);
    return { ...state, running, up: true };
  }

  state.failCount = (state.failCount ?? 0) + 1;

  // 连续 3 次失败 → 面板大概率卡死，结束进程后重启
  if (state.failCount >= 3) {
    const killed = await d.killStuck('连续 3 次健康检查失败');
    state.failCount = 0;
    if (killed) {
      // 卡死进程已清掉，立即重试，不必等退避
      state.startFailures = 0;
      state.lastStartAt = 0;
    }
  }

  // 重启退避：2s, 4s, 8s, 16s, 32s, 60s 上限，避免每 2 秒拉起一个面板把机器拖死
  const backoff = Math.min(60_000, 2000 * 2 ** Math.min(state.startFailures ?? 0, 5));
  if (nowMs - (state.lastStartAt ?? 0) < backoff) {
    return { ...state, running, up: false };
  }
  state.lastStartAt = nowMs;

  const started = await d.start();
  if (started) {
    state.startFailures = 0;
    state.failCount = 0;
    // 面板常驻：即使 V2RayN 没开，10810 也要在监听，系统代理也要始终指向它。
    await tryApplyProxy(
      state,
      d,
      running ? '面板已启动，接管系统代理' : '面板已启动（V2RayN 未运行），系统代理仍指向面板',
    );
    return { ...state, running, up: true };
  }

  state.startFailures = (state.startFailures ?? 0) + 1;
  const next = Math.min(60_000, 2000 * 2 ** Math.min(state.startFailures, 5)) / 1000;
  d.logFn(`面板启动失败（第 ${state.startFailures} 次），${next}s 后重试`);
  return { ...state, running, up: false };
}

/** 托盘是否还活着（进程在不在） */
function isTrayAlive() {
  const pid = readPanelPidFrom(trayPidFile);
  return pid ? isAlive(pid) : false;
}

/** 拉起托盘图标（隐藏窗口） */
function startTray() {
  try {
    const child = spawn('wscript.exe', [trayVbs], {
      cwd: root,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    log('拉起托盘');
  } catch (err) {
    log(`托盘启动失败：${err.message}`);
  }
}

/**
 * 托盘守护：用户主动「退出托盘」会写 data/tray.off，此时不再拉起；
 * 其它情况（崩溃、被杀）每 30 秒补一次。
 */
function ensureTray() {
  if (existsSync(trayOffMarker)) return;
  if (isTrayAlive()) return;
  startTray();
}

/** 悬浮球跟着设置走：开着且没跑就拉起，关了就停掉 */
async function ensureBall() {
  if (!(await probePanel(800))) return;
  try {
    const res = await fetch(`http://127.0.0.1:${PANEL_PORT}/api/ball`, { signal: AbortSignal.timeout(1500) });
    const data = await res.json();
    const enabled = Boolean(data?.settings?.ballEnabled);
    if (enabled && !isBallAlive()) {
      startBall();
      log('拉起悬浮球');
    } else if (!enabled && isBallAlive()) {
      stopBall();
      log('悬浮球开关已关闭，停止悬浮球');
    }
  } catch {
    /* 面板重启期间忽略 */
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log(`收到 ${signal}，退出看护`);
  if (await probePanel()) await stopPanel('看护进程退出');
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

async function main() {
  mkdirSync(dataDir, { recursive: true });
  // 单实例：避免重复点 start-watch.cmd 拉起多个看护
  const existing = readPanelPidFrom(watcherPidFile);
  if (existing && isAlive(existing)) {
    console.log(`看护已在运行 pid=${existing}，本次退出`);
    process.exit(0);
  }
  writeFileSync(watcherPidFile, String(process.pid), 'utf8');
  process.on('exit', () => {
    try {
      if (readPanelPidFrom(watcherPidFile) === process.pid) unlinkSync(watcherPidFile);
    } catch {
      /* 忽略 */
    }
  });

  log(`看护启动 | 目标进程=${PROC} | 面板端口=${PANEL_PORT} | 系统代理=始终由面板接管`);
  let state = { running: null, up: null };
  // 先对齐一次当前状态：面板常驻并始终接管系统代理（V2RayN 未运行也接管）
  state = await alignProxy(state);

  ensureTray();
  await ensureBall();

  let ticks = 0;
  let busy = false;
  setInterval(async () => {
    if (stopping || busy) return;
    busy = true;
    try {
      ticks += 1;
      if (ticks % 15 === 0) {
        ensureTray();
        await ensureBall();
      }
      state = await tick(state);
    } catch (err) {
      log(`轮询异常：${err.message}`);
    } finally {
      busy = false;
    }
  }, INTERVAL);
}

// 作为脚本直接运行时才进入主循环；被自检脚本 import 时只暴露纯逻辑。
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}
