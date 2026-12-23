/**
 * 卸载还原流程自检（离线，不读写真实注册表/真实 data/真实启动项/真实面板）：
 *  - 内部还原脚本 scripts/restore-proxy.ps1（仅卸载调用）在面板未运行/运行中都能：
 *    读取备份目标值、清除 SQLite 接管标记 meta['proxy.original']、删除磁盘备份文件；
 *    跳过真实注册表（-SkipRegistry）时输出将要恢复的 ProxyServer/ProxyEnable 供断言；
 *    备份为空/缺失的 ProxyOverride（及 AutoConfigURL）必须删除对应注册表值，而不是留下面板的绕过列表
 *    （用临时假 reg 脚本 + -SkipNotify 验证，不触碰真实注册表/WinINet）。
 *  - 支持仅存在于 SQLite 的备份回退，以及没有备份时安全退出。
 *  - 卸载编排 scripts/uninstall-panel.ps1 使用临时 Root/StartupDir/DesktopDir + 假面板端口 +
 *    注入的假停看护/停托盘脚本（-StopWatcherScript / -StopTrayScript），验证顺序：
 *    移除启动项与桌面快捷方式 → 停止看护 → 停止托盘 → 停止面板 → 调用内部还原，不触碰真实进程。
 *  - 根目录 restore-proxy.cmd 已移除。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore } from '../src/store.js';
import { runAsync } from './helpers.mjs';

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

function prepareRoot(
  label,
  { withBackupFile = true, withMarker = true, marker = OLD_MARKER, backup = BACKUP } = {},
) {
  const root = mkdtempSync(join(tmpdir(), `v2rayn-restore-${label}-`));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const dbFile = join(dataDir, 'traffic.db');
  const backupFile = join(dataDir, 'proxy-original.json');
  const store = openStore(dbFile);
  if (withMarker) store.meta.set('proxy.original', JSON.stringify(marker));
  if (withBackupFile) writeFileSync(backupFile, JSON.stringify(backup, null, 2), 'utf8');
  return { root, dbFile, backupFile, store };
}

function writeFakeRegScript(file, logFile) {
  const escaped = logFile.replace(/'/g, "''");
  const content = [
    `$log = '${escaped}'`,
    'Add-Content -LiteralPath $log -Value ($args -join \' \') -Encoding UTF8',
    'exit 0',
    '',
  ].join('\r\n');
  writeFileSync(file, content, 'utf8');
}

function runRestoreWithFakeReg(root, regExe) {
  return spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      PS1,
      '-Root',
      root,
      '-RegExe',
      regExe,
      '-SkipNotify',
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 },
  );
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

    // 3b. 备份中 ProxyOverride/AutoConfigURL 为空或缺失：精确还原应删除注册表值，不留下面板绕过列表
    for (const [label, backup] of [
      ['empty', { enabled: true, server: '127.0.0.1:10808', override: '', autoConfig: '' }],
      ['missing', { enabled: true, server: '127.0.0.1:10808' }],
    ]) {
      const env = prepareRoot(`empty-${label}`, { backup, withMarker: false });
      dirs.push(env.root);
      env.store.close();
      const regLog = join(env.root, 'fake-reg.log');
      const fakeReg = join(env.root, 'fake-reg.ps1');
      writeFakeRegScript(fakeReg, regLog);
      const res = runRestoreWithFakeReg(env.root, fakeReg);
      assert.equal(
        res.status,
        0,
        `空 ProxyOverride 还原（${label}）应成功退出: stdout=${res.stdout} stderr=${res.stderr}`,
      );
      assert.match(res.stdout, /ProxyOverride=<delete>/, `${label}: 应报告删除空 ProxyOverride`);
      assert.match(res.stdout, /AutoConfigURL=<delete>/, `${label}: 应报告删除空 AutoConfigURL`);
      const calls = readFileSync(regLog, 'utf8');
      assert.match(calls, /add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings \/v ProxyServer \/t REG_SZ \/d 127\.0\.0\.1:10808 \/f/);
      assert.match(calls, /add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings \/v ProxyEnable \/t REG_DWORD \/d 1 \/f/);
      assert.match(
        calls,
        /delete HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings \/v ProxyOverride \/f/,
        `${label}: 空/缺失的 ProxyOverride 应删除注册表值`,
      );
      assert.doesNotMatch(
        calls,
        /add HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings \/v ProxyOverride \/t REG_SZ/,
        `${label}: 不应写入空或缺失的 ProxyOverride`,
      );
      assert.match(
        calls,
        /delete HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings \/v AutoConfigURL \/f/,
        `${label}: 空/缺失的 AutoConfigURL 应删除注册表值`,
      );
      assert.equal(existsSync(env.backupFile), false, `${label}: 还原后应清理磁盘备份文件`);
      console.log(`  ✓ 空/缺失 ProxyOverride（${label}）：假注册表验证删除绕过列表与 PAC，而非留下面板值`);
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

      // 注入假停看护/停托盘脚本：不触碰真实进程，同时留下顺序日志供断言
      const orderLog = join(env.root, 'uninstall-order.log');
      const watcherStopped = join(env.root, 'watcher-stopped.txt');
      const trayStopped = join(env.root, 'tray-stopped.txt');
      const fakeStopWatcher = join(env.root, 'fake-stop-watcher.ps1');
      const fakeStopTray = join(env.root, 'fake-stop-tray.ps1');
      const writeStopScript = (file, marker, label) => {
        const content = [
          `Set-Content -LiteralPath '${marker.replace(/'/g, "''")}' -Value '${label}' -Encoding UTF8`,
          `Add-Content -LiteralPath '${orderLog.replace(/'/g, "''")}' -Value '${label}' -Encoding UTF8`,
          `Write-Host 'fake-stop: ${label}'`,
          'exit 0',
          '',
        ].join('\r\n');
        writeFileSync(file, content, 'utf8');
      };
      writeStopScript(fakeStopWatcher, watcherStopped, 'watcher');
      writeStopScript(fakeStopTray, trayStopped, 'tray');

      let startupRemovedAtShutdown = null;
      let desktopRemovedAtShutdown = null;
      let stopsAtShutdown = null;
      const panel = await startFakePanel(() => {
        startupRemovedAtShutdown = startupFiles.every((name) => !existsSync(join(startupDir, name)));
        desktopRemovedAtShutdown = !existsSync(desktopShortcut);
        stopsAtShutdown = {
          watcherStopped: existsSync(watcherStopped),
          trayStopped: existsSync(trayStopped),
        };
        appendFileSync(orderLog, 'panel\r\n', 'utf8');
        return {
          startupRemoved: startupRemovedAtShutdown,
          desktopRemoved: desktopRemovedAtShutdown,
          backupExists: existsSync(env.backupFile),
          ...stopsAtShutdown,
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
            '-StopWatcherScript',
            fakeStopWatcher,
            '-StopTrayScript',
            fakeStopTray,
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
      assert.equal(
        shutdown.onShutdownResult.watcherStopped,
        true,
        '调用 /api/shutdown 前应已执行停看护步骤（通过注入的假脚本）',
      );
      assert.equal(
        shutdown.onShutdownResult.trayStopped,
        true,
        '调用 /api/shutdown 前应已执行停托盘步骤（通过注入的假脚本）',
      );
      assertRestoreTarget(res.stdout, '卸载编排');
      assert.equal(existsSync(env.backupFile), false, '卸载流程完成后应删除磁盘备份文件');
      const reopened = openStore(env.dbFile);
      assert.equal(reopened.meta.get('proxy.original'), null, '卸载流程完成后应清除 SQLite 接管标记');
      reopened.close();
      assert.match(res.stdout, /fake-stop: watcher/, '卸载应调用注入的停看护脚本');
      assert.match(res.stdout, /fake-stop: tray/, '卸载应调用注入的停托盘脚本');
      assert.deepEqual(
        readFileSync(orderLog, 'utf8').trim().split(/\r?\n/),
        ['watcher', 'tray', 'panel'],
        '卸载顺序应为：停看护 → 停托盘 → 停面板（随后还原）',
      );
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
      console.log('  ✓ 卸载编排（临时目录+假面板+假停进程脚本）：启动项→停看护→停托盘→停面板→内部还原按顺序完成');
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
