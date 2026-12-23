/**
 * Shared offline test helpers: async process runner, polling wait, sleep.
 * Kept dependency-free; every test uses temp dirs and isolated ports.
 */
import { spawn } from 'node:child_process';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function runAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

export async function waitFor(fn, timeout = 5000, label = 'waitFor', interval = 80) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`${label} timeout`);
    await sleep(interval);
  }
}

/**
 * Shared fake system-proxy IO contract used by both the preload fake
 * (file-backed, for child panel processes) and in-memory unit tests.
 * State shape: { proxy: {enabled,server,override,autoConfig}, ops: [], failNext? }
 * Set state.failNext truthy to make the next IO call throw (simulates ensure failure).
 */
export function createFakeSystemProxyIO({
  loadState,
  saveState,
  readBackupFile = () => null,
  writeBackupFile = () => {},
}) {
  function failIfArmed(state) {
    if (!state.failNext) return;
    state.failNext = null;
    saveState(state);
    throw new Error('simulated system proxy failure');
  }

  return {
    readSystemProxy: async () => {
      const state = loadState();
      failIfArmed(state);
      return { ...state.proxy };
    },
    regSet: async (name, _type, value) => {
      const state = loadState();
      failIfArmed(state);
      state.ops.push({ op: 'set', name, value: String(value) });
      if (name === 'ProxyServer') state.proxy.server = String(value);
      else if (name === 'ProxyEnable') state.proxy.enabled = Number(value) === 1;
      else if (name === 'ProxyOverride') state.proxy.override = String(value);
      else if (name === 'AutoConfigURL') state.proxy.autoConfig = String(value);
      saveState(state);
    },
    regDelete: async (name) => {
      const state = loadState();
      failIfArmed(state);
      state.ops.push({ op: 'del', name });
      if (name === 'AutoConfigURL') state.proxy.autoConfig = '';
      else if (name === 'ProxyOverride') state.proxy.override = '';
      saveState(state);
    },
    notify: async () => {
      const state = loadState();
      failIfArmed(state);
      state.ops.push({ op: 'notify' });
      saveState(state);
    },
    writeBackupFile: (value) => {
      const state = loadState();
      failIfArmed(state);
      writeBackupFile(value);
      state.ops.push({ op: 'backup-write' });
      saveState(state);
    },
    readBackupFile: () => {
      const state = loadState();
      failIfArmed(state);
      return readBackupFile();
    },
  };
}
