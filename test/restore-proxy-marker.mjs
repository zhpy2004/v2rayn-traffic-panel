/**
 * A1 自检（离线，不读写真实注册表/真实 data）：
 * 手动还原脚本 restore-proxy.ps1 必须清除面板的接管标记（SQLite meta['proxy.original']）
 * 与落盘备份文件，面板未运行或正在运行时都生效。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.js';

const PS1 = fileURLToPath(new URL('../scripts/restore-proxy.ps1', import.meta.url));
const BACKUP = {
  enabled: true,
  server: '127.0.0.1:10808',
  override: '<local>',
  autoConfig: '',
};

function prepareRoot(label) {
  const root = mkdtempSync(join(tmpdir(), `v2rayn-restore-${label}-`));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const dbFile = join(dataDir, 'traffic.db');
  const backupFile = join(dataDir, 'proxy-original.json');
  const store = openStore(dbFile);
  store.meta.set('proxy.original', JSON.stringify({ enabled: false, server: '127.0.0.1:7890', override: '' }));
  writeFileSync(backupFile, JSON.stringify(BACKUP, null, 2), 'utf8');
  return { root, dbFile, backupFile, store };
}

function runRestore(root) {
  return spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Root', root, '-SkipRegistry'],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 },
  );
}

function main() {
  const dirs = [];
  try {
    // 1. 面板未运行（数据库连接已关闭）
    {
      const env = prepareRoot('stopped');
      dirs.push(env.root);
      env.store.close();
      const res = runRestore(env.root);
      assert.equal(res.status, 0, `restore-proxy.ps1 应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      const reopened = openStore(env.dbFile);
      assert.equal(reopened.meta.get('proxy.original'), null, '面板未运行时也应清除 SQLite 接管标记');
      reopened.close();
      assert.equal(existsSync(env.backupFile), false, '还原后应清理落盘备份文件');
      console.log('  ✓ 面板未运行：restore-proxy.ps1 清除 SQLite 接管标记与备份文件');
    }

    // 2. 面板正在运行（数据库连接保持打开）
    {
      const env = prepareRoot('running');
      dirs.push(env.root);
      const res = runRestore(env.root);
      assert.equal(res.status, 0, `restore-proxy.ps1 应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      assert.equal(env.store.meta.get('proxy.original'), null, '面板运行中时也应清除 SQLite 接管标记');
      env.store.close();
      assert.equal(existsSync(env.backupFile), false, '还原后应清理落盘备份文件');
      console.log('  ✓ 面板运行中：restore-proxy.ps1 清除 SQLite 接管标记与备份文件');
    }

    console.log('\n手动还原清除接管标记自检通过 ✅');
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error('\n手动还原清除接管标记自检失败 ❌', err);
  process.exit(1);
}
