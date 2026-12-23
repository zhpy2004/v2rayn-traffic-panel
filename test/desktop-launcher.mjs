/**
 * 桌面启动器自检（离线，不写真实桌面/启动文件夹，不触碰真实注册表/真实面板/真实后台进程）：
 *  - scripts/launcher.ps1 + scripts/launcher-hidden.vbs：
 *    清除 data/tray.off；看护/托盘未运行时隐藏启动（已在运行/陈旧 PID/仅单组件退出场景不重复拉起）；
 *    轮询 /api/health 等待就绪（含面板被杀后恢复、超时可理解失败）；就绪后调用幂等 POST /api/proxy apply；
 *    优先 Edge --app 独立窗口打开面板，缺失时回退默认浏览器；-NoOpen 仅记录打开计划供断言。
 *  - scripts/install-startup.ps1 / scripts/uninstall-startup.ps1：
 *    在临时 StartupDir/DesktopDir 下幂等创建/更新/删除登录自启项与桌面快捷方式
 *    「启动流量面板.lnk」（目标 wscript.exe + launcher-hidden.vbs、工作目录正确），不碰真实目录。
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAsync, sleep, waitFor } from './helpers.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LAUNCHER_PS1 = join(ROOT, 'scripts', 'launcher.ps1');
const LAUNCHER_VBS = join(ROOT, 'scripts', 'launcher-hidden.vbs');
const INSTALL_PS1 = join(ROOT, 'scripts', 'install-startup.ps1');
const UNINSTALL_PS1 = join(ROOT, 'scripts', 'uninstall-startup.ps1');
const DESKTOP_LINK_NAME = '启动流量面板.lnk';

function runPS(script, args, options = {}) {
  return spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 40000, ...options },
  );
}

function writeFakeHiddenScript(file, markerFile, label) {
  const marker = markerFile.replace(/"/g, '""');
  const content = [
    'Option Explicit',
    'Dim fso, f',
    `Set fso = CreateObject("Scripting.FileSystemObject")`,
    `Set f = fso.OpenTextFile("${marker}", 8, True)`,
    `f.WriteLine "${label}"`,
    'f.Close',
    '',
  ].join('\r\n');
  writeFileSync(file, content, 'utf8');
}

function prepareRoot(label) {
  const root = mkdtempSync(join(tmpdir(), `v2rayn-launcher-${label}-`));
  const dataDir = join(root, 'data');
  const scriptsDir = join(root, 'scripts');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(scriptsDir, { recursive: true });
  const watcherMarker = join(dataDir, 'fake-watcher-started.txt');
  const trayMarker = join(dataDir, 'fake-tray-started.txt');
  writeFakeHiddenScript(join(scriptsDir, 'watcher-hidden.vbs'), watcherMarker, 'watcher-started');
  writeFakeHiddenScript(join(scriptsDir, 'tray-hidden.vbs'), trayMarker, 'tray-started');
  const logFile = join(dataDir, 'launcher.log');
  return { root, dataDir, scriptsDir, watcherMarker, trayMarker, logFile };
}

function readLog(env) {
  return existsSync(env.logFile) ? readFileSync(env.logFile, 'utf8') : '';
}

async function startFakePanel({ healthFailures = 0, applyStatus = 200 } = {}) {
  const received = [];
  let healthCount = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const entry = { method: req.method, url: req.url, body };
      received.push(entry);
      if (req.method === 'GET' && req.url === '/api/health') {
        healthCount += 1;
        if (healthCount <= healthFailures) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pid: process.pid, uptime: 1 }));
        return;
      }
      if (req.method === 'POST' && req.url === '/api/proxy') {
        if (applyStatus !== 200) {
          res.writeHead(applyStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: 'safe mode' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, applied: true }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    received,
    close: () => new Promise((resolve) => server.close(resolve)),
    getHealthCount: () => healthCount,
  };
}

function launcherArgs(env, panelUrl, extra = []) {
  return [
    '-File',
    LAUNCHER_PS1,
    '-Root',
    env.root,
    '-PanelUrl',
    panelUrl,
    '-NoDialog',
    '-NoOpen',
    ...extra,
  ];
}

async function testLauncher() {
  const tempDirs = [];
  const panels = [];
  try {
    // 1. 未运行场景：清 tray.off、隐藏启动看护+托盘、等待就绪、apply 系统代理、优先 Edge 打开计划
    {
      const env = prepareRoot('cold');
      tempDirs.push(env.root);
      const trayOff = join(env.dataDir, 'tray.off');
      writeFileSync(trayOff, 'exited', 'utf8');
      const fakeEdge = join(env.root, 'fake-edge.exe');
      writeFileSync(fakeEdge, 'not-a-real-exe', 'utf8');
      const panel = await startFakePanel({ healthFailures: 2 });
      panels.push(panel);

      const res = await runAsync(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...launcherArgs(env, panel.url, [
          '-WaitTimeoutSec', '6',
          '-EdgePath', fakeEdge,
          '-ProfileDir', join(env.root, 'panel-profile'),
        ])],
        { windowsHide: true, timeout: 40000 },
      );
      assert.equal(res.status, 0, `launcher 应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);

      assert.equal(existsSync(trayOff), false, '启动器应清除 data/tray.off');
      await waitFor(() => existsSync(env.watcherMarker), 5000, 'fake watcher hidden script');
      await waitFor(() => existsSync(env.trayMarker), 5000, 'fake tray hidden script');
      await sleep(300);
      assert.equal(
        readFileSync(env.watcherMarker, 'utf8').trim().split(/\r?\n/).length,
        1,
        '看护隐藏启动脚本应只被拉起一次',
      );
      assert.equal(
        readFileSync(env.trayMarker, 'utf8').trim().split(/\r?\n/).length,
        1,
        '托盘隐藏启动脚本应只被拉起一次',
      );

      assert.ok(panel.getHealthCount() >= 3, `启动器应轮询 /api/health 直到就绪（实际 ${panel.getHealthCount()} 次）`);
      const applyReq = panel.received.find((r) => r.method === 'POST' && r.url === '/api/proxy');
      assert.ok(applyReq, '面板就绪后应调用 POST /api/proxy');
      assert.deepEqual(JSON.parse(applyReq.body), { action: 'apply' }, '系统代理调用应为幂等 action=apply');
      assert.ok(
        panel.received.indexOf(applyReq) > panel.received.findIndex((r) => r.method === 'GET' && r.url === '/api/health'),
        '应先等待健康检查成功再调用系统代理 apply',
      );

      const log = readLog(env);
      assert.match(log, /tray\.off/, '日志应记录清理 tray.off');
      assert.match(log, /看护/, '日志应记录看护启动');
      assert.match(log, /托盘/, '日志应记录托盘启动');
      assert.match(log, /面板已就绪/, '日志应记录面板就绪');
      assert.match(log, /系统代理 ensure\/apply 完成/, '日志应记录系统代理 apply 完成');
      assert.match(log, /打开面板（Edge 独立窗口）/, '存在 Edge 时应记录 Edge --app 打开计划');
      assert.ok(log.includes(`--app=${panel.url}/`), 'Edge 打开计划应包含面板 URL');
      assert.ok(log.includes(fakeEdge), 'Edge 打开计划应使用指定 Edge 路径');
      assert.ok(log.includes(join(env.root, 'panel-profile')), 'Edge 打开计划应使用专用 panel profile');
      console.log('  ✓ 冷启动：清 tray.off → 隐藏启动看护/托盘 → 等 /api/health → apply → Edge 独立窗口计划');
    }

    // 2. 看护/托盘已在运行：不重复启动，仍清 tray.off；无 Edge 时回退默认浏览器
    {
      const env = prepareRoot('running');
      tempDirs.push(env.root);
      const trayOff = join(env.dataDir, 'tray.off');
      writeFileSync(trayOff, 'exited', 'utf8');
      writeFileSync(join(env.dataDir, 'watcher.pid'), String(process.pid), 'utf8');
      writeFileSync(join(env.dataDir, 'tray.pid'), String(process.pid), 'utf8');
      const panel = await startFakePanel();
      panels.push(panel);

      const res = await runLauncher(env, panel.url, [
        '-WaitTimeoutSec', '5',
        '-EdgePath', join(env.root, 'missing-edge.exe'),
      ]);
      assert.equal(res.status, 0, `launcher 应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      assert.equal(existsSync(trayOff), false, '即使看护/托盘已在运行也应清除 tray.off');
      await sleep(600);
      assert.equal(existsSync(env.watcherMarker), false, '看护已在运行时不应再次启动');
      assert.equal(existsSync(env.trayMarker), false, '托盘已在运行时不应再次启动');
      const log = readLog(env);
      assert.match(log, /看护已在运行/, '日志应说明看护已在运行');
      assert.match(log, /托盘已在运行/, '日志应说明托盘已在运行');
      assert.match(log, /打开面板（默认浏览器）/, 'Edge 不存在时应回退默认浏览器打开计划');
      assert.ok(log.includes(`${panel.url}/`), '默认浏览器打开计划应包含面板 URL');
      const applyReq = panel.received.find((r) => r.method === 'POST' && r.url === '/api/proxy');
      assert.ok(applyReq, '面板已就绪时也应调用 apply');
      console.log('  ✓ 热启动：看护/托盘已在运行时不重复拉起，仍清 tray.off；无 Edge 回退默认浏览器');
    }

    // 3. 陈旧 PID 文件：视为未运行并重新拉起
    {
      const env = prepareRoot('stale');
      tempDirs.push(env.root);
      writeFileSync(join(env.dataDir, 'watcher.pid'), '99999999', 'utf8');
      writeFileSync(join(env.dataDir, 'tray.pid'), '99999999', 'utf8');
      const panel = await startFakePanel();
      panels.push(panel);

      const res = await runLauncher(env, panel.url, ['-WaitTimeoutSec', '5', '-EdgePath', join(env.root, 'missing-edge.exe')]);
      assert.equal(res.status, 0, `launcher 应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      await waitFor(() => existsSync(env.watcherMarker), 5000, 'stale watcher restart');
      await waitFor(() => existsSync(env.trayMarker), 5000, 'stale tray restart');
      console.log('  ✓ 陈旧 PID 文件：视为未运行并重新隐藏拉起看护与托盘');
    }

    // 3a. 仅托盘退出（看护存活）：只拉起托盘，不重复拉起看护
    {
      const env = prepareRoot('tray-exited');
      tempDirs.push(env.root);
      const trayOff = join(env.dataDir, 'tray.off');
      writeFileSync(trayOff, 'exited', 'utf8');
      writeFileSync(join(env.dataDir, 'watcher.pid'), String(process.pid), 'utf8');
      const panel = await startFakePanel();
      panels.push(panel);

      const res = await runLauncher(env, panel.url, ['-WaitTimeoutSec', '5', '-EdgePath', join(env.root, 'missing-edge.exe')]);
      assert.equal(res.status, 0, `仅托盘退出场景启动器应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      assert.equal(existsSync(trayOff), false, '仅托盘退出时也应清除 data/tray.off');
      await waitFor(() => existsSync(env.trayMarker), 5000, 'tray restarted');
      await sleep(400);
      assert.equal(existsSync(env.watcherMarker), false, '看护存活时不应重复拉起看护');
      const log = readLog(env);
      assert.match(log, /看护已在运行/, '日志应说明看护已在运行');
      assert.match(log, /已隐藏启动托盘/, '日志应说明仅拉起托盘');
      const applyReq = panel.received.find((r) => r.method === 'POST' && r.url === '/api/proxy');
      assert.ok(applyReq, '仅拉起托盘后也应调用系统代理 apply');
      console.log('  ✓ 仅托盘退出（看护存活）：只清 tray.off 并拉起托盘，不重复拉起看护');
    }

    // 3b. 仅看护停止（托盘存活、面板正常）：只拉起看护，不重复拉起托盘
    {
      const env = prepareRoot('watcher-stopped');
      tempDirs.push(env.root);
      writeFileSync(join(env.dataDir, 'watcher.pid'), '99999999', 'utf8');
      writeFileSync(join(env.dataDir, 'tray.pid'), String(process.pid), 'utf8');
      const panel = await startFakePanel();
      panels.push(panel);

      const res = await runLauncher(env, panel.url, ['-WaitTimeoutSec', '5', '-EdgePath', join(env.root, 'missing-edge.exe')]);
      assert.equal(res.status, 0, `仅看护停止场景启动器应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      await waitFor(() => existsSync(env.watcherMarker), 5000, 'watcher restarted');
      await sleep(400);
      assert.equal(existsSync(env.trayMarker), false, '托盘存活时不应重复拉起托盘');
      const log = readLog(env);
      assert.match(log, /已隐藏启动看护/, '日志应说明拉起看护');
      assert.match(log, /托盘已在运行/, '日志应说明托盘已在运行');
      assert.ok(
        panel.received.some((r) => r.method === 'POST' && r.url === '/api/proxy'),
        '拉起看护且面板正常后也应调用系统代理 apply',
      );
      console.log('  ✓ 仅看护停止（托盘存活）：只拉起看护，不重复拉起托盘');
    }

    // 3c. 面板被杀（看护/托盘存活，watcher 重启面板期间先不健康后恢复）：等待就绪且不重复拉起
    {
      const env = prepareRoot('panel-killed');
      tempDirs.push(env.root);
      writeFileSync(join(env.dataDir, 'watcher.pid'), String(process.pid), 'utf8');
      writeFileSync(join(env.dataDir, 'tray.pid'), String(process.pid), 'utf8');
      const panel = await startFakePanel({ healthFailures: 3 });
      panels.push(panel);

      const res = await runLauncher(env, panel.url, [
        '-WaitTimeoutSec', '6',
        '-EdgePath', join(env.root, 'missing-edge.exe'),
      ]);
      assert.equal(res.status, 0, `面板被杀恢复场景启动器应成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      await sleep(400);
      assert.equal(existsSync(env.watcherMarker), false, '看护存活时不应重复拉起看护');
      assert.equal(existsSync(env.trayMarker), false, '托盘存活时不应重复拉起托盘');
      assert.ok(panel.getHealthCount() >= 4, `面板恢复前应重试健康检查（实际 ${panel.getHealthCount()} 次）`);
      const applyReq = panel.received.find((r) => r.method === 'POST' && r.url === '/api/proxy');
      assert.ok(applyReq, '面板恢复就绪后应调用系统代理 apply');
      const log = readLog(env);
      assert.match(log, /看护已在运行/, '日志应说明看护已在运行');
      assert.match(log, /托盘已在运行/, '日志应说明托盘已在运行');
      assert.match(log, /面板已就绪/, '日志应说明等到面板恢复就绪');
      assert.match(log, /系统代理 ensure\/apply 完成/, '面板恢复后应完成系统代理 apply');
      assert.doesNotMatch(log, /已隐藏启动(看护|托盘)/, '面板被杀但看护/托盘存活时不应重复拉起');
      console.log('  ✓ 面板被杀（看护/托盘存活）：轮询等待面板恢复就绪后 apply，不重复拉起看护/托盘');
    }

    // 4. 面板未就绪超时：非零退出、记录可理解日志、不调用 apply、不打开面板
    {
      const env = prepareRoot('timeout');
      tempDirs.push(env.root);
      const fakeEdge = join(env.root, 'fake-edge.exe');
      writeFileSync(fakeEdge, '', 'utf8');
      const panel = await startFakePanel({ healthFailures: 9999 });
      panels.push(panel);

      const res = await runLauncher(env, panel.url, [
        '-WaitTimeoutSec', '1',
        '-EdgePath', fakeEdge,
      ]);
      assert.notEqual(res.status, 0, '面板未就绪超时启动器应返回非零退出码');
      const log = readLog(env);
      assert.match(log, /超时/, '超时日志应给出可理解提示');
      assert.ok(log.includes(`${panel.url}/api/health`), '超时日志应包含健康检查地址');
      assert.equal(
        panel.received.some((r) => r.method === 'POST' && r.url === '/api/proxy'),
        false,
        '超时不应调用系统代理 apply',
      );
      assert.doesNotMatch(log, /打开面板/, '超时日志不应记录打开面板计划');
      console.log('  ✓ 超时：非零退出并记录可理解日志，不调用 apply、不打开面板');
    }

    // 5. 系统代理 apply 被拒绝（如安全模式 403）：不阻塞打开面板
    {
      const env = prepareRoot('apply-denied');
      tempDirs.push(env.root);
      const fakeEdge = join(env.root, 'fake-edge.exe');
      writeFileSync(fakeEdge, '', 'utf8');
      const panel = await startFakePanel({ applyStatus: 403 });
      panels.push(panel);

      const res = await runLauncher(env, panel.url, [
        '-WaitTimeoutSec', '5',
        '-EdgePath', fakeEdge,
      ]);
      assert.equal(res.status, 0, `apply 失败不应阻止启动器成功退出: stdout=${res.stdout} stderr=${res.stderr}`);
      const log = readLog(env);
      assert.match(log, /系统代理 ensure\/apply/, '应记录系统代理 apply 结果');
      assert.match(log, /打开面板（Edge 独立窗口）/, 'apply 失败后仍应打开面板');
      console.log('  ✓ apply 被拒绝：记录失败但继续打开面板');
    }

    // 6. 静态约束：隐藏包装不闪控制台；启动器使用隐藏启动与幂等 apply
    {
      const vbs = readFileSync(LAUNCHER_VBS, 'utf8');
      assert.match(vbs, /powershell\.exe/, '隐藏包装应调用 powershell.exe');
      assert.match(vbs, /-WindowStyle Hidden/, '隐藏包装应使用 -WindowStyle Hidden');
      assert.match(vbs, /launcher\.ps1/, '隐藏包装应调用 launcher.ps1');
      assert.match(vbs, /,\s*0,\s*False/, '隐藏包装应以隐藏窗口、异步方式启动');
      assert.doesNotMatch(vbs, /cmd\.exe/i, '隐藏包装不应经过 cmd.exe');
      const ps1 = readFileSync(LAUNCHER_PS1, 'utf8');
      assert.match(ps1, /tray\.off/, '启动器应清除 tray.off');
      assert.match(ps1, /\/api\/health/, '启动器应轮询 /api/health');
      assert.match(ps1, /\/api\/proxy/, '启动器应调用 /api/proxy');
      assert.match(ps1, /ui-common\.ps1/, '启动器应复用共享 UI 辅助脚本（Edge 查找/--app 参数）');
      assert.match(ps1, /Get-EdgeAppArgs/, '启动器应通过共享辅助生成 Edge --app 参数');
      const uiCommon = readFileSync(join(ROOT, 'scripts', 'ui-common.ps1'), 'utf8');
      assert.match(uiCommon, /--app=/, '共享 UI 辅助应包含 Edge --app 独立窗口参数');
      assert.match(uiCommon, /v2rayn-traffic\\panel-profile/, '共享 UI 辅助应集中定义专用 panel profile');
      console.log('  ✓ 静态检查：隐藏包装、启动器与共享 UI 辅助关键行为完整');
    }
  } finally {
    for (const panel of panels) await panel.close().catch(() => {});
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  }
}

function runLauncher(env, panelUrl, extra = []) {
  return runAsync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', ...launcherArgs(env, panelUrl, extra)],
    { windowsHide: true, timeout: 40000 },
  );
}

function readShortcut(lnkPath) {
  const escaped = lnkPath.replace(/'/g, "''");
  const script = [
    '$wsh = New-Object -ComObject WScript.Shell',
    `$sc = $wsh.CreateShortcut('${escaped}')`,
    'Write-Output ("TargetPath=" + $sc.TargetPath)',
    'Write-Output ("Arguments=" + $sc.Arguments)',
    'Write-Output ("WorkingDirectory=" + $sc.WorkingDirectory)',
    'Write-Output ("Description=" + $sc.Description)',
  ].join('; ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(res.status, 0, `读取快捷方式失败: stdout=${res.stdout} stderr=${res.stderr}`);
  const info = {};
  for (const line of res.stdout.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) info[line.slice(0, idx)] = line.slice(idx + 1);
  }
  return info;
}

function writeShortcut(lnkPath, { target, args = '', cwd = '' }) {
  const escaped = lnkPath.replace(/'/g, "''");
  const esc = (value) => value.replace(/'/g, "''");
  const script = [
    '$wsh = New-Object -ComObject WScript.Shell',
    `$sc = $wsh.CreateShortcut('${escaped}')`,
    `$sc.TargetPath = '${esc(target)}'`,
    `$sc.Arguments = '${esc(args)}'`,
    `$sc.WorkingDirectory = '${esc(cwd)}'`,
    '$sc.Save()',
  ].join('; ');
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-EncodedCommand', encoded], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(res.status, 0, `写入快捷方式失败: stdout=${res.stdout} stderr=${res.stderr}`);
}

function normalizedPath(value) {
  return value.replace(/[\\/]+$/, '').toLowerCase();
}

function testShortcuts() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'v2rayn-shortcuts-'));
  try {
    const startupDir = join(tempRoot, 'Startup');
    const desktopDir = join(tempRoot, 'Desktop');
    mkdirSync(startupDir, { recursive: true });
    mkdirSync(desktopDir, { recursive: true });
    const startupKeep = join(startupDir, 'unrelated.txt');
    const desktopKeep = join(desktopDir, 'unrelated.txt');
    writeFileSync(startupKeep, 'keep', 'utf8');
    writeFileSync(desktopKeep, 'keep', 'utf8');

    const desktopLink = join(desktopDir, DESKTOP_LINK_NAME);
    const startupFiles = ['V2RayN-Traffic-Watcher.lnk', 'V2RayN-Traffic-Tray.lnk'];

    // 预置陈旧快捷方式，验证安装脚本幂等覆盖/更新
    writeShortcut(desktopLink, {
      target: join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'notepad.exe'),
      args: 'stale',
      cwd: tempRoot,
    });

    const installArgs = ['-StartupDir', startupDir, '-DesktopDir', desktopDir];
    const first = runPS(INSTALL_PS1, installArgs);
    assert.equal(first.status, 0, `install-startup.ps1 应成功退出: stdout=${first.stdout} stderr=${first.stderr}`);
    for (const name of startupFiles) {
      assert.equal(existsSync(join(startupDir, name)), true, `安装应创建登录自启快捷方式 ${name}`);
    }
    assert.equal(existsSync(desktopLink), true, '安装应在桌面目录创建 启动流量面板.lnk');
    assert.equal(existsSync(startupKeep), true, '安装不应改动启动文件夹中的无关文件');
    assert.equal(existsSync(desktopKeep), true, '安装不应改动桌面目录中的无关文件');

    const info = readShortcut(desktopLink);
    const expectedVbs = join(ROOT, 'scripts', 'launcher-hidden.vbs');
    assert.match(
      info.TargetPath ?? '',
      /wscript\.exe$/i,
      `桌面快捷方式应由 GUI 宿主 wscript.exe 启动（不闪黑框），实际: ${info.TargetPath}`,
    );
    assert.ok(
      (info.Arguments ?? '').toLowerCase().includes(expectedVbs.toLowerCase()),
      `桌面快捷方式参数应指向隐藏启动器 ${expectedVbs}，实际: ${info.Arguments}`,
    );
    assert.equal(
      normalizedPath(info.WorkingDirectory ?? ''),
      normalizedPath(ROOT),
      `桌面快捷方式工作目录应为仓库根目录，实际: ${info.WorkingDirectory}`,
    );
    assert.ok((info.Description ?? '').length > 0, '桌面快捷方式应有描述');

    const watcherInfo = readShortcut(join(startupDir, 'V2RayN-Traffic-Watcher.lnk'));
    assert.ok(
      (watcherInfo.Arguments ?? '').includes('watcher-hidden.vbs'),
      '登录自启看护快捷方式应仍指向 watcher-hidden.vbs',
    );

    // 再次安装（幂等）+ 陈旧内容被修正
    const second = runPS(INSTALL_PS1, installArgs);
    assert.equal(second.status, 0, `重复运行 install-startup.ps1 应成功: stdout=${second.stdout} stderr=${second.stderr}`);
    assert.equal(existsSync(desktopLink), true, '重复安装后桌面快捷方式仍存在');
    const infoAfter = readShortcut(desktopLink);
    assert.match(infoAfter.TargetPath ?? '', /wscript\.exe$/i, '重复安装后快捷方式目标应保持 wscript.exe');
    assert.ok(
      (infoAfter.Arguments ?? '').toLowerCase().includes(expectedVbs.toLowerCase()),
      '陈旧快捷方式应在重复安装时被覆盖为正确的隐藏启动器',
    );
    console.log('  ✓ 安装快捷方式（临时目录）：创建登录自启项与桌面「启动流量面板」快捷方式；幂等更新且目标/参数/工作目录正确');

    const uninstallArgs = ['-StartupDir', startupDir, '-DesktopDir', desktopDir];
    const removed = runPS(UNINSTALL_PS1, uninstallArgs);
    assert.equal(removed.status, 0, `uninstall-startup.ps1 应成功退出: stdout=${removed.stdout} stderr=${removed.stderr}`);
    for (const name of startupFiles) {
      assert.equal(existsSync(join(startupDir, name)), false, `卸载应移除登录自启快捷方式 ${name}`);
    }
    assert.equal(existsSync(desktopLink), false, '卸载应移除桌面快捷方式 启动流量面板.lnk');
    assert.equal(existsSync(startupKeep), true, '卸载不应删除启动文件夹中的无关文件');
    assert.equal(existsSync(desktopKeep), true, '卸载不应删除桌面目录中的无关文件');

    const removedAgain = runPS(UNINSTALL_PS1, uninstallArgs);
    assert.equal(
      removedAgain.status,
      0,
      `重复运行 uninstall-startup.ps1 应成功: stdout=${removedAgain.stdout} stderr=${removedAgain.stderr}`,
    );
    console.log('  ✓ 卸载快捷方式（临时目录）：删除桌面快捷方式与登录自启项，保留无关文件且重复执行安全');

    // 静态检查：卸载编排接受 DesktopDir 并传给 uninstall-startup.ps1；入口 cmd 调用对应脚本
    const uninstallPanel = readFileSync(join(ROOT, 'scripts', 'uninstall-panel.ps1'), 'utf8');
    assert.match(uninstallPanel, /\[string\]\$DesktopDir/, '卸载编排应支持可覆盖的桌面目录参数');
    assert.match(
      uninstallPanel,
      /uninstall-startup\.ps1['"]\)\s+-StartupDir\s+\$StartupDir\s+-DesktopDir\s+\$DesktopDir/,
      '卸载编排应把 DesktopDir 传给 uninstall-startup.ps1',
    );
    const installCmd = readFileSync(join(ROOT, 'install-autostart.cmd'), 'utf8');
    assert.match(installCmd, /install-startup\.ps1/, 'install-autostart.cmd 应调用 install-startup.ps1');
    const uninstallCmd = readFileSync(join(ROOT, 'uninstall-autostart.cmd'), 'utf8');
    assert.match(uninstallCmd, /uninstall-panel\.ps1/, 'uninstall-autostart.cmd 应调用 uninstall-panel.ps1');
    console.log('  ✓ 静态检查：安装/卸载入口与卸载编排参数传递正确');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function main() {
  await testLauncher();
  testShortcuts();
  console.log('\n桌面启动器自检通过 ✅');
}

main().catch((err) => {
  console.error('\n桌面启动器自检失败 ❌', err);
  process.exit(1);
});
