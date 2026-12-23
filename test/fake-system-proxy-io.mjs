/**
 * 离线测试用系统代理适配：通过 node --import 预加载，把 systemproxy.js 的
 * 注册表/WinINet 通知/磁盘备份替换为临时 JSON 文件，绝不触碰真实注册表或真实 data。
 *
 * 环境变量：
 *   TRAFFIC_FAKE_PROXY_STATE         假注册表状态与操作日志 JSON 文件
 *   TRAFFIC_FAKE_PROXY_BACKUP_FILE   假磁盘备份文件
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setSystemProxyIO } from '../src/systemproxy.js';
import { createFakeSystemProxyIO } from './helpers.mjs';

const stateFile = process.env.TRAFFIC_FAKE_PROXY_STATE;
const backupFile = process.env.TRAFFIC_FAKE_PROXY_BACKUP_FILE;

if (!stateFile || !backupFile) {
  throw new Error('TRAFFIC_FAKE_PROXY_STATE / TRAFFIC_FAKE_PROXY_BACKUP_FILE 未设置');
}

function loadState() {
  return JSON.parse(readFileSync(stateFile, 'utf8'));
}

function saveState(state) {
  writeFileSync(stateFile, JSON.stringify(state, null, 2), 'utf8');
}

setSystemProxyIO(
  createFakeSystemProxyIO({
    loadState,
    saveState,
    writeBackupFile: (value) => {
      writeFileSync(backupFile, JSON.stringify(value, null, 2), 'utf8');
    },
    readBackupFile: () => {
      try {
        if (!existsSync(backupFile)) return null;
        return JSON.parse(readFileSync(backupFile, 'utf8'));
      } catch {
        return null;
      }
    },
  }),
);
