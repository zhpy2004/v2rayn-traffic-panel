/**
 * 卸载还原流程自检（离线，不读写真实注册表/真实 data/真实启动项/真实面板）：
 *  - 内部还原脚本 scripts/restore-proxy.ps1（仅卸载调用）在面板未运行/运行中都能：
 *    读取备份目标值、清除 SQLite 接管标记 meta['proxy.original']、删除磁盘备份文件；
 *    跳过真实注册表（-SkipRegistry）时输出将要恢复的 ProxyServer/ProxyEnable 供断言。
 *  - 支持仅存在于 SQLite 的备份回退，以及没有备份时安全退出。
 *  - 卸载编排 scripts/uninstall-panel.ps1 使用临时 Root/StartupDir/DesktopDir + 假面板端口，验证顺序：
 *    移除启动项与桌面快捷方式 →（跳过真实进程停止）→ 停止面板 → 调用内部还原。
 *  - 根目录 restore-proxy.cmd 已移除。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PS1 = fileURLToPath(new URL('../scripts/restore-proxy.ps1', import.meta.url));
const UNINSTALL_PS1 = fileURLToPath(new URL('../scripts/uninstall-panel.ps1', import.meta.url));
const BACKUP = {
  enabled: true,
  server: '127.0.0.1:10808',
  override: '<local>;keep.example',
  autoConfig: '',
};
const OLD_MARKER = { enabled: false, server: '127.0.0.1:7890', override: '' };

function prepareRoot(label, { withBackupFile = true, withMarker = true, marker = OLD_MARKER } = {}) {
  const root = mkdtempSync(join(tmpdir(), `v2rayn-restore-${label}-`));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const dbFile = join(dataDir, 'traffic.db');
  const backupFile = join(dataDir, 'proxy-original.json');
  const store = openStore(dbFile);
  if (withMarker) store.meta.set('proxy.original', JSON.stringify(marker));
  if (withBackupFile) writeFileSync(backupFile, JSON.stringify(BACKUP, null, 2), 'utf8');
  return { root, dbFile, backupFile, store };
}

function runRestore(root) {
  return spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS1, '-Root', root, '-SkipRegistry'],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 },
  );
}

function assertRestoreTarget(stdout, label) {
  assert.match(stdout, /ProxyServer=127\.0\.0\.1:10808/, `${label}: 应读取并报告备份 ProxyServer`);
  assert.match(stdout, /ProxyEnable=1/, `${label}: 应读取并报告备份 ProxyEnable=1`);
  assert.match(stdout, /ProxyOverride=<local>;keep\.example/, `${label}: 应读取并报告备份 ProxyOverride`);
}

function runAsync(command, args, options) {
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

function startFakePanel(onShutdown) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, body };
      if (req.method === 'POST' && req.url === '/api/shutdown') {
        entry.onShutdownResult = onShutdown?.();
      }
      received.push(entry);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, shuttingDown: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        received,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function main() {
  const dirs = [];
  try {
    assert.equal(
      existsSync(join(ROOT, 'restore-proxy.cmd')),
      false,
      '根目录 restore-proxy.cmd 应已删除（只有卸载流程可还原）',
    );
    const uninstallCmd = readFileSync(join(ROOT, 'uninstall-autostart.cmd'), 'utf8');
    assert.match(uninstallCmd, /uninstall-panel\.ps1/, '卸载入口应调用内部卸载编排脚本');
    assert.doesNotMatch(uninstallCmd, /restore-proxy\.cmd/, '卸载入口不应再引用已删除的 restore-proxy.cmd');
    console.log('  ✓ 根目录 restore-proxy.cmd 已移除；卸载入口调用内部还原流程');

    // 1. 内部还原：面板未运行（数据库连接已关闭）
    {
      const env = prepareRoot('stopped');
      dirs.push(env.root);
      env.store.close();
      const res = runRestore(env.root);
      assert.equal(res.status, 0, `restore-proxy.ps1 应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      assertRestoreTarget(res.stdout, '面板未运行');
      const reopened = openStore(env.dbFile);
      assert.equal(reopened.meta.get('proxy.original'), null, '面板未运行时也应清除 SQLite 接管标记');
      reopened.close();
      assert.equal(existsSync(env.backupFile), false, '还原后应清理落盘备份文件');
      console.log('  ✓ 面板未运行：内部还原脚本读取备份目标、清除 SQLite 标记与备份文件');
    }

    // 2. 内部还原：面板正在运行（数据库连接保持打开）
    {
      const env = prepareRoot('running');
      dirs.push(env.root);
      const res = runRestore(env.root);
      assert.equal(res.status, 0, `restore-proxy.ps1 应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      assertRestoreTarget(res.stdout, '面板运行中');
      assert.equal(env.store.meta.get('proxy.original'), null, '面板运行中时也应清除 SQLite 接管标记');
      env.store.close();
      assert.equal(existsSync(env.backupFile), false, '还原后应清理落盘备份文件');
      console.log('  ✓ 面板运行中：内部还原脚本读取备份目标、清除 SQLite 标记与备份文件');
    }

    // 3. 磁盘备份缺失但 SQLite 标记仍在：从 DB 备份回退还原并清标记
    {
      const env = prepareRoot('db-only', { withBackupFile: false, marker: BACKUP });
      dirs.push(env.root);
      env.store.close();
      const res = runRestore(env.root);
      assert.equal(res.status, 0, `DB 回退还原应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      assertRestoreTarget(res.stdout, 'DB 备份回退');
      const reopened = openStore(env.dbFile);
      assert.equal(reopened.meta.get('proxy.original'), null, 'DB 回退还原后应清除接管标记');
      reopened.close();
      console.log('  ✓ 磁盘备份缺失：回退读取 SQLite 接管标记完成还原并清除标记');
    }

    // 4. 没有备份：安全退出，不报错
    {
      const env = prepareRoot('none', { withBackupFile: false, withMarker: false });
      dirs.push(env.root);
      env.store.close();
      const res = runRestore(env.root);
      assert.equal(res.status, 0, `无备份时应安全退出: stdout=${res.stdout} stderr=${res.stderr}`);
      assert.match(res.stdout, /Nothing to restore/);
      console.log('  ✓ 无备份：内部还原脚本安全退出（Nothing to restore）');
    }

    // 5. 卸载编排（临时目录 + 假面板，不碰真实启动项/真实进程/真实注册表）
    {
      const env = prepareRoot('uninstall', { marker: OLD_MARKER });
      dirs.push(env.root);
      env.store.close();
      const startupDir = join(env.root, 'Startup');
      mkdirSync(startupDir, { recursive: true });
      const desktopDir = join(env.root, 'Desktop');
      mkdirSync(desktopDir, { recursive: true });
      const startupFiles = ['V2RayN-Traffic-Watcher.lnk', 'V2RayN-Traffic-Tray.lnk', 'v2rayn-traffic-panel.vbs'];
      for (const name of startupFiles) writeFileSync(join(startupDir, name), 'shortcut', 'utf8');
      const keepFile = join(startupDir, 'unrelated.txt');
      writeFileSync(keepFile, 'keep', 'utf8');
      const desktopShortcut = join(desktopDir, '启动流量面板.lnk');
      writeFileSync(desktopShortcut, 'shortcut', 'utf8');
      const keepDesktop = join(desktopDir, 'unrelated.txt');
      writeFileSync(keepDesktop, 'keep', 'utf8');

      let startupRemovedAtShutdown = null;
      let desktopRemovedAtShutdown = null;
      const panel = await startFakePanel(() => {
        startupRemovedAtShutdown = startupFiles.every((name) => !existsSync(join(startupDir, name)));
        desktopRemovedAtShutdown = !existsSync(desktopShortcut);
        return {
          startupRemoved: startupRemovedAtShutdown,
          desktopRemoved: desktopRemovedAtShutdown,
          backupExists: existsSync(env.backupFile),
        };
      });
      let res;
      try {
        res = await runAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-ExecutionPolicy',
            'Bypass',
            '-File',
            UNINSTALL_PS1,
            '-Root',
            env.root,
            '-StartupDir',
            startupDir,
            '-DesktopDir',
            desktopDir,
            '-PanelUrl',
            panel.url,
            '-SkipRegistry',
            '-SkipProcessStop',
          ],
          { windowsHide: true, timeout: 45000 },
        );
      } finally {
        await panel.close();
      }
      assert.equal(res.status, 0, `uninstall-panel.ps1 应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      for (const name of startupFiles) {
        assert.equal(existsSync(join(startupDir, name)), false, `卸载应移除启动项 ${name}`);
      }
      assert.equal(existsSync(keepFile), true, '卸载不应删除启动文件夹中的无关文件');
      assert.equal(existsSync(desktopShortcut), false, '卸载应移除桌面快捷方式 启动流量面板.lnk');
      assert.equal(existsSync(keepDesktop), true, '卸载不应删除桌面目录中的无关文件');
      const shutdown = panel.received.find((r) => r.method === 'POST' && r.url === '/api/shutdown');
      assert.ok(shutdown, '卸载应调用面板 POST /api/shutdown');
      assert.equal(
        shutdown.onShutdownResult.startupRemoved,
        true,
        '调用 /api/shutdown 时登录启动项应已移除（顺序：先移除启动项，再停面板）',
      );
      assert.equal(
        shutdown.onShutdownResult.desktopRemoved,
        true,
        '调用 /api/shutdown 时桌面快捷方式应已移除（顺序：先移除快捷方式，再停面板）',
      );
      assert.equal(
        shutdown.onShutdownResult.backupExists,
        true,
        '停止面板时系统代理备份仍应保留（/api/shutdown 不还原，随后由内部还原脚本处理）',
      );
      assertRestoreTarget(res.stdout, '卸载编排');
      assert.equal(existsSync(env.backupFile), false, '卸载流程完成后应删除磁盘备份文件');
      const reopened = openStore(env.dbFile);
      assert.equal(reopened.meta.get('proxy.original'), null, '卸载流程完成后应清除 SQLite 接管标记');
      reopened.close();
      const order = [
        'Step 1/5: Removing logon autostart',
        'Step 2/5: Stopping the background watcher',
        'Step 3/5: Stopping the tray icon',
        'Step 4/5: Stopping the panel',
        'Step 5/5: Restoring system proxy',
      ].map((label) => {
        const idx = res.stdout.indexOf(label);
        assert.ok(idx >= 0, `卸载输出应包含步骤: ${label}\n${res.stdout}`);
        return idx;
      });
      for (let i = 1; i < order.length; i += 1) {
        assert.ok(order[i] > order[i - 1], '卸载步骤应按顺序输出');
      }
      assert.match(res.stdout, /SkipProcessStop: skipping watcher/, '测试参数应跳过真实看护进程停止');
      assert.match(res.stdout, /SkipProcessStop: skipping tray/, '测试参数应跳过真实托盘进程停止');
      console.log('  ✓ 卸载编排（临时目录+假面板）：启动项→停看护/托盘→停面板→内部还原按顺序完成');
    }

    console.log('\n卸载还原与接管标记自检通过 ✅');
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
}

try {
  await main();
} catch (err) {
  console.error('\n卸载还原与接管标记自检失败 ❌', err);
  process.exit(1);
}
