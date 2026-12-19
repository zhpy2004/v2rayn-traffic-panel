/**
 * 看护进程：盯着 V2RayN 的进程，跟着它启动/停止面板。
 *
 *  - V2RayN 起来   → 拉起面板（面板会自动接管系统代理）
 *  - V2RayN 退出   → 先还原系统代理，再关掉面板
 *  - 面板被误杀    → 2 秒内重新拉起
 *
 * 由 install-autostart.cmd 注册成登录任务，平时无窗口运行。
 */
import { spawn, execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, existsSync, writeFileSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startBall, stopBall, isBallAlive } from './ballcontrol.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = join(root, 'data');
mkdirSync(dataDir, { recursive: true });
const logFile = join(dataDir, 'watcher.log');
const pidFile = join(dataDir, 'panel.pid');
const watcherPidFile = join(dataDir, 'watcher.pid');
const trayPidFile = join(dataDir, 'tray.pid');
const trayOffMarker = join(dataDir, 'tray.off');
const trayVbs = join(root, 'scripts', 'tray-hidden.vbs');

const PROC = process.env.TRAFFIC_WATCH_PROC || 'v2rayN.exe';
const INTERVAL = Number(process.env.TRAFFIC_WATCH_INTERVAL || 2000);
const PANEL_PORT = Number(process.env.TRAFFIC_PORT || 8787);
const AUTO_CAPTURE = process.env.TRAFFIC_AUTO_CAPTURE === '1';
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
  log(`启动面板 (autoCapture=${AUTO_CAPTURE})`);
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], {
    cwd: root,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: { ...process.env, TRAFFIC_AUTO_CAPTURE: AUTO_CAPTURE ? '1' : '0' },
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

/** 调用面板的代理接口：apply（接管）/ disable（关闭系统代理但保留端口） */
async function setProxy(action, reason) {
  try {
    const res = await fetch(`http://127.0.0.1:${PANEL_PORT}/api/proxy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    log(`系统代理 ${action}：${reason}`);
  } catch (err) {
    log(`系统代理 ${action} 失败：${err.message}`);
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

async function tick(state) {
  const running = await isProcessRunning();
  const up = await probePanel();

  if (up) {
    state.failCount = 0;
    state.startFailures = 0;
    // V2RayN 启动/退出时切换系统代理；面板和端口保持不动
    if (running && state.running !== true) {
      await setProxy('apply', 'V2RayN 已启动，接管系统代理');
    } else if (!running && state.running === true) {
      await setProxy('disable', 'V2RayN 已退出，系统改为直连（10810 仍可用）');
    }
    return { ...state, running, up: true };
  }

  state.failCount = (state.failCount ?? 0) + 1;

  // 连续 3 次失败 → 面板大概率卡死，结束进程后重启
  if (state.failCount >= 3) {
    const killed = await killStuckPanel('连续 3 次健康检查失败');
    state.failCount = 0;
    if (killed) {
      // 卡死进程已清掉，立即重试，不必等退避
      state.startFailures = 0;
      state.lastStartAt = 0;
    }
  }

  // 重启退避：2s, 4s, 8s, 16s, 32s, 60s 上限，避免每 2 秒拉起一个面板把机器拖死
  const now = Date.now();
  const backoff = Math.min(60_000, 2000 * 2 ** Math.min(state.startFailures ?? 0, 5));
  if (now - (state.lastStartAt ?? 0) < backoff) {
    return { ...state, running, up: false };
  }
  state.lastStartAt = now;

  const started = await startPanel();
  if (started) {
    state.startFailures = 0;
    state.failCount = 0;
    // 面板常驻：即使 V2RayN 没开，10810 也要在监听，命令行才能"永远指向它"
    if (running) await setProxy('apply', '面板已启动，接管系统代理');
    else await setProxy('disable', '面板已启动，V2RayN 未运行，系统代理关闭');
    return { ...state, running, up: true };
  }

  state.startFailures = (state.startFailures ?? 0) + 1;
  const next = Math.min(60_000, 2000 * 2 ** Math.min(state.startFailures, 5)) / 1000;
  log(`面板启动失败（第 ${state.startFailures} 次），${next}s 后重试`);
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

  log(`看护启动 | 目标进程=${PROC} | 面板端口=${PANEL_PORT} | 自动接管=${AUTO_CAPTURE}`);
  let state = { running: null, up: null };
  // 先对齐一次当前状态：面板常驻，系统代理跟着 V2RayN 走
  const running = await isProcessRunning();
  let up = await probePanel();
  if (!up) up = await startPanel();
  if (running) await setProxy('apply', '启动时对齐：V2RayN 在运行');
  else await setProxy('disable', '启动时对齐：V2RayN 未运行');
  state = { running, up };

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

main();
