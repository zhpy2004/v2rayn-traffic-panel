/**
 * Windows 系统代理接管 / 还原（HKCU，无需管理员）。
 *
 * 只做三件事：
 *  1. 把 ProxyServer 指向本面板的中转端口；
 *  2. 保证 ProxyEnable=1，并把本机地址加进 ProxyOverride，避免面板自身流量绕圈；
 *  3. 记下原始值，卸载时可原样还原。
 *
 * 面板/看护/守卫启动后幂等 ensure：首次保存原值备份，之后只 apply 不覆盖备份。
 * 只有卸载流程会调用还原（restore）；面板正常退出不还原系统代理。
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import net from 'node:net';
import { config } from './config.js';

const run = promisify(execFile);
const REG_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const NOTIFY_SCRIPT = join(config.root, 'scripts', 'notify-proxy.ps1');

async function regQuery(name) {
  try {
    const { stdout } = await run('reg.exe', ['query', REG_KEY, '/v', name], { windowsHide: true });
    const line = stdout
      .split(/\r?\n/)
      .find((l) => new RegExp(`^\\s+${name}\\s+REG_`, 'i').test(l));
    if (!line) return null;
    const m = /^\s+\S+\s+(REG_\w+)\s+(.*)$/.exec(line);
    if (!m) return null;
    const [, type, raw] = m;
    if (type === 'REG_DWORD') return Number.parseInt(raw, 16);
    return raw;
  } catch {
    return null;
  }
}

async function regSet(name, type, value) {
  const args = ['add', REG_KEY, '/v', name, '/t', type, '/d', String(value), '/f'];
  await run('reg.exe', args, { windowsHide: true });
}

async function regDelete(name) {
  try {
    await run('reg.exe', ['delete', REG_KEY, '/v', name, '/f'], { windowsHide: true });
  } catch {
    /* 不存在即视为已删除 */
  }
}

async function notifyWinINet() {
  try {
    await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', NOTIFY_SCRIPT], {
      windowsHide: true,
      timeout: 15_000,
    });
  } catch {
    /* 通知失败不影响注册表值本身 */
  }
}

/** 读取当前系统代理状态（真实实现） */
async function realReadSystemProxy() {
  const [enabled, server, override, autoConfig] = await Promise.all([
    regQuery('ProxyEnable'),
    regQuery('ProxyServer'),
    regQuery('ProxyOverride'),
    regQuery('AutoConfigURL'),
  ]);
  return {
    enabled: enabled === 1,
    server: typeof server === 'string' ? server : '',
    override: typeof override === 'string' ? override : '',
    autoConfig: typeof autoConfig === 'string' ? autoConfig : '',
  };
}

const LOOPBACK_OVERRIDE = ['<local>', 'localhost', '127.*', '::1', '10.*', '172.16.*', '172.17.*', '172.18.*', '172.19.*', '172.20.*', '172.21.*', '172.22.*', '172.23.*', '172.24.*', '172.25.*', '172.26.*', '172.27.*', '172.28.*', '172.29.*', '172.30.*', '172.31.*', '192.168.*'];

/** 备份同时落盘一份，面板没跑着也能用脚本还原 */
export const PROXY_BACKUP_FILE = join(config.root, 'data', 'proxy-original.json');

function realWriteBackupFile(value) {
  try {
    writeFileSync(PROXY_BACKUP_FILE, JSON.stringify(value, null, 2), 'utf8');
  } catch {
    /* 备份文件写不了不影响存库 */
  }
}

function realReadBackupFile() {
  try {
    if (!existsSync(PROXY_BACKUP_FILE)) return null;
    return JSON.parse(readFileSync(PROXY_BACKUP_FILE, 'utf8'));
  } catch {
    return null;
  }
}

const REAL_IO = {
  readSystemProxy: realReadSystemProxy,
  regSet,
  regDelete,
  notify: notifyWinINet,
  readBackupFile: realReadBackupFile,
  writeBackupFile: realWriteBackupFile,
};

let activeIO = null;

/**
 * 仅供离线测试/启动路径注入假系统代理适配（假注册表、假通知、假备份文件）。
 * 传 null 恢复真实实现；生产代码不调用。
 */
export function setSystemProxyIO(io) {
  activeIO = io ? { ...REAL_IO, ...io } : null;
}

function ioFor(override) {
  const base = activeIO ?? REAL_IO;
  return override ? { ...base, ...override } : base;
}

/** 读取当前系统代理状态 */
export async function readSystemProxy(io) {
  return ioFor(io).readSystemProxy();
}

function mergeOverride(existing, extra = []) {
  const parts = String(existing || '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of [...LOOPBACK_OVERRIDE, ...extra]) {
    if (!item) continue;
    if (!parts.some((p) => p.toLowerCase() === item.toLowerCase())) parts.push(item);
  }
  return parts.join(';');
}

export function readBackupFile(io) {
  return ioFor(io).readBackupFile();
}

/** 接管系统代理，原值存入 store.meta 并落盘备份 */
export async function captureSystemProxy(store, relayPort, extraBypass = [], io) {
  const h = ioFor(io);
  const before = await h.readSystemProxy();
  const saved = JSON.stringify(before);
  store.meta.set('proxy.original', saved);
  h.writeBackupFile(before);

  await h.regSet('ProxyServer', 'REG_SZ', `127.0.0.1:${relayPort}`);
  await h.regSet('ProxyEnable', 'REG_DWORD', 1);
  await h.regSet('ProxyOverride', 'REG_SZ', mergeOverride(before.override, extraBypass));
  if (before.autoConfig) await h.regDelete('AutoConfigURL');
  await h.notify();
  return { before, after: await h.readSystemProxy() };
}

/**
 * 只重写系统代理的「跳过列表」，不动 ProxyServer / 备份。
 * 以接管前的原始 override 为基准重建，这样从列表里删掉域名也能生效。
 */
export async function updateProxyOverride(store, extraBypass = [], io) {
  const h = ioFor(io);
  const saved = store.meta.get('proxy.original');
  let base = null;
  try {
    base = saved ? JSON.parse(saved).override : null;
  } catch {
    base = null;
  }
  if (base === null) base = (await h.readSystemProxy()).override;
  await h.regSet('ProxyOverride', 'REG_SZ', mergeOverride(base, extraBypass));
  await h.notify();
  return await h.readSystemProxy();
}

/** 面板是否已接管系统代理（存在接管前备份） */
export function hasCapturedProxy(store) {
  return Boolean(store?.meta?.get('proxy.original'));
}

/**
 * 按接管前记录的值还原（仅卸载流程使用；面板正常退出不调用）。
 * 先删除接管标记，再写注册表并通知 WinINet：慢速通知期间守卫/重启的面板
 * 都不会再认为仍处于接管状态而把系统代理抢回 10810。
 * io 仅用于离线测试注入（默认走真实注册表与通知脚本）。
 */
export async function restoreSystemProxy(store, io = {}) {
  const h = ioFor(io);
  const backupFromFile = h.readBackupFile();
  const saved = store.meta.get('proxy.original') ?? (backupFromFile ? JSON.stringify(backupFromFile) : null);
  if (!saved) return { restored: false, reason: '没有接管前的备份' };
  const before = JSON.parse(saved);
  store.meta.del('proxy.original');
  await h.regSet('ProxyServer', 'REG_SZ', before.server || '');
  await h.regSet('ProxyEnable', 'REG_DWORD', before.enabled ? 1 : 0);
  if (before.override) await h.regSet('ProxyOverride', 'REG_SZ', before.override);
  if (before.autoConfig) await h.regSet('AutoConfigURL', 'REG_SZ', before.autoConfig);
  await h.notify();
  return { restored: true, proxy: await h.readSystemProxy() };
}

/**
 * 读取已有备份；SQLite 标记丢失/损坏但磁盘备份仍在时，用磁盘备份恢复标记，
 * 避免启动 ensure 把当前已经指向 10810 的值当成“原值”覆盖备份。
 */
function loadExistingBackup(store, h) {
  const saved = store.meta.get('proxy.original');
  if (saved) {
    try {
      JSON.parse(saved);
      return saved;
    } catch {
      /* 标记损坏，尝试磁盘备份 */
    }
  }
  const fileBackup = h.readBackupFile();
  if (fileBackup && typeof fileBackup === 'object') {
    const raw = JSON.stringify(fileBackup);
    store.meta.set('proxy.original', raw);
    return raw;
  }
  return saved;
}

/**
 * 幂等 ensure / apply（启动、看护、守卫、桌面启动器共用）：
 * - 没有备份时先捕获当前系统代理保存原值备份，再指向面板；
 * - 已有备份（SQLite 标记或磁盘备份）时只重写 ProxyServer/ProxyEnable/Override，不会覆盖备份；
 * - onlyExisting=true 时（守卫重接管）若标记已消失则什么都不做。
 */
export async function applyCapture(store, relayPort, extraBypass = [], { onlyExisting = false, ...io } = {}) {
  const h = ioFor(io);
  // 守卫重接管（onlyExisting）只认 SQLite 接管标记：标记被卸载还原清除后不再从磁盘备份复活
  const saved = onlyExisting ? store.meta.get('proxy.original') : loadExistingBackup(store, h);
  if (!saved) {
    if (onlyExisting) return { applied: false, reason: '没有接管前的备份' };
    return captureSystemProxy(store, relayPort, extraBypass, h);
  }
  let before = null;
  try {
    before = JSON.parse(saved);
  } catch {
    before = null;
  }
  if (!before) {
    if (onlyExisting) return { applied: false, reason: '接管前的备份无效' };
    return captureSystemProxy(store, relayPort, extraBypass, h);
  }
  await h.regSet('ProxyServer', 'REG_SZ', `127.0.0.1:${relayPort}`);
  await h.regSet('ProxyEnable', 'REG_DWORD', 1);
  await h.regSet('ProxyOverride', 'REG_SZ', mergeOverride(before.override, extraBypass));
  if (before.autoConfig) await h.regDelete('AutoConfigURL');
  await h.notify();
  return { applied: true, proxy: await h.readSystemProxy() };
}

/** 上游（V2RayN SOCKS 入站）是否可连 */
export function probeUpstream({ host = config.upstreamHost, port = config.upstreamPort, timeout = 800 } = {}) {
  return new Promise((resolve) => {
    let done = false;
    const socket = new net.Socket();
    const finish = (ok) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeout, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.connect({ host, port });
  });
}

/** V2RayN 主程序是否在运行 */
export async function isV2RayNRunning() {
  try {
    const { stdout } = await run('tasklist.exe', ['/FI', 'IMAGENAME eq v2rayN.exe', '/NH'], { windowsHide: true });
    return /v2rayN\.exe/i.test(stdout);
  } catch {
    return false;
  }
}
