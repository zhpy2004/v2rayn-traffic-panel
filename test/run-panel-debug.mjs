/**
 * 起一个带计时的调试实例（独立端口/数据库/日志/PID），避免影响正式面板。
 * 强制 TRAFFIC_SAFE_MODE=1：不读写真实系统代理/注册表、不探测/拉起 V2RayN 或悬浮球，
 * 因此即使误操作也不会把真实系统代理改到调试端口。
 * 用法: node test/run-panel-debug.mjs
 */
import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';

mkdirSync('data', { recursive: true });
const log = openSync('data/debug-panel.log', 'a');
const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'src/server.js'], {
  cwd: process.cwd(),
  env: {
    ...process.env,
    TRAFFIC_SAFE_MODE: '1',
    TRAFFIC_DEBUG: '1',
    TRAFFIC_PORT: '8795',
    TRAFFIC_RELAY_PORT: '10815',
    TRAFFIC_UPSTREAM_PORT: '10808',
    TRAFFIC_DB: `${process.cwd()}\\data\\debug.db`,
    TRAFFIC_PID_FILE: `${process.cwd()}\\data\\debug-panel.pid`,
    TRAFFIC_V2RAYN_DETECT: '0',
  },
  detached: true,
  stdio: ['ignore', log, log],
  windowsHide: true,
});
child.unref();
console.log(`debug panel pid=${child.pid} port=8795 relay=10815 safeMode=1`);
