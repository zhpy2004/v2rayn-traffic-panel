/**
 * A2 离线/本地冒烟（不触碰真实面板 8787/10810、真实注册表、真实 V2RayN 与真实 data）：
 * 用临时数据库/临时 PID 文件 + 随机回环端口启动真实 server.js，覆盖：
 *  - TRAFFIC_SAFE_MODE=1：/api/route、/api/settings、/api/overview、设置页、系统代理写操作全部跳过
 *  - 首页不再出现「接管系统代理 / 还原 / 启动停止中转」按钮，只读状态胶囊保留
 *  - /api/proxy 仅保留内部 action=apply；capture/restore/disable 与 /api/relay start/stop 返回 4xx
 *  - 非安全模式（注入假系统代理适配）：启动自动 ensure 系统代理=10810 并保存原值备份；
 *    重复启动只 apply 不覆盖备份；/api/shutdown 不还原、不清理备份
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { openStore } from '../src/store.js';
import { writeSettings } from '../src/settings.js';
import { sleep, waitFor } from './helpers.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FAKE_IO = pathToFileURL(join(ROOT, 'test', 'fake-system-proxy-io.mjs')).href;
const CLAUDE_DEFAULTS = ['anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com', 'claudemcpcontent.com'];
const UPSTREAM = '127.0.0.1:10808';

async function getFreePort(exclude = []) {
  for (;;) {
    const server = net.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    if (!exclude.includes(port)) return port;
  }
}

function findEdge() {
  const candidates = [
    process.env.EDGE_PATH,
    join(process.env['ProgramFiles(x86)'] ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env.ProgramFiles ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
  return candidates.find((file) => existsSync(file)) ?? '';
}

async function getJson(url, options) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => null);
  return { status: res.status, data };
}

function writeFakeState(file, proxy) {
  writeFileSync(file, JSON.stringify({ proxy, ops: [] }, null, 2), 'utf8');
}

function readFakeState(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function cdpClient(wsUrl) {
  const ws = new WebSocket(wsUrl);
  let nextId = 1;
  const pending = new Map();
  const events = [];
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', (e) => reject(new Error(`ws error: ${e.message ?? 'unknown'}`)));
  });
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
    } else if (msg.method) {
      events.push(msg);
    }
  });
  return {
    ready,
    events,
    send(method, params = {}) {
      const id = nextId++;
      ws.send(JSON.stringify({ id, method, params }));
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    close() {
      ws.close();
    },
  };
}

async function testPagesWithBrowser(base, edgePath, tempRoot, ports) {
  if (!edgePath) {
    console.log('  - 未找到 Edge，跳过无头浏览器页面冒烟（HTTP 静态与 API 检查已通过）');
    return false;
  }
  const cdpPort = await getFreePort([...ports, 8787, 10810]);
  const child = spawn(
    edgePath,
    [
      '--headless=new',
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${join(tempRoot, 'edge-profile')}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-sync',
      '--metrics-recording-only',
      'about:blank',
    ],
    { stdio: 'ignore', windowsHide: true },
  );
  let client = null;
  try {
    const endpoint = `http://127.0.0.1:${cdpPort}`;
    let version = null;
    for (let i = 0; i < 80; i += 1) {
      try {
        const res = await fetch(`${endpoint}/json/version`);
        if (res.ok) {
          version = await res.json();
          break;
        }
      } catch {
        /* 还没起来 */
      }
      await sleep(150);
    }
    if (!version) throw new Error('Edge DevTools 端口没有响应');
    const target = await fetch(`${endpoint}/json/new?${encodeURIComponent('about:blank')}`, {
      method: 'PUT',
    }).then((r) => r.json());
    client = cdpClient(target.webSocketDebuggerUrl);
    await client.ready;
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Page.navigate', { url: `${base}/settings.html` });

    const evaluate = async (expression) => {
      const res = await client.send('Runtime.evaluate', { expression, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text);
      }
      return res.result.value;
    };

    let initial = null;
    for (let i = 0; i < 100; i += 1) {
      const raw = await evaluate(`JSON.stringify({
        ready: document.readyState,
        hasField: Boolean(document.querySelector('#routing-failclosed-domains')),
        label: document.querySelector('label[for="routing-failclosed-domains"]')?.textContent ?? '',
        value: document.querySelector('#routing-failclosed-domains')?.value ?? '',
        status: document.querySelector('#routing-status')?.textContent ?? '',
      })`);
      initial = JSON.parse(raw);
      if (initial.value && initial.status !== '读取中…') break;
      await sleep(150);
    }
    assert.equal(initial.hasField, true, '设置页应有 #routing-failclosed-domains 文本框');
    assert.match(initial.label, /绝不直连域名/, '设置页应显示绝不直连域名标签');
    assert.deepEqual(initial.value.split('\n'), CLAUDE_DEFAULTS, '设置页加载时应填充默认保护域名');
    console.log('  ✓ 设置页（无头 Edge）：加载并显示默认绝不直连域名');

    await evaluate(`(() => {
      const ta = document.querySelector('#routing-failclosed-domains');
      ta.value = [ta.value, '*.example.org', 'bad domain'].join('\\n');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#routing-save').click();
      return true;
    })()`);

    let after = null;
    for (let i = 0; i < 100; i += 1) {
      const raw = await evaluate(`JSON.stringify({
        msg: document.querySelector('#routing-msg')?.textContent ?? '',
        value: document.querySelector('#routing-failclosed-domains')?.value ?? '',
      })`);
      after = JSON.parse(raw);
      if (after.msg.includes('分流规则已保存') && !after.value.includes('bad domain')) break;
      await sleep(150);
    }
    assert.match(after.msg, /分流规则已保存/, `设置页保存后应显示成功提示，实际: ${after.msg}`);
    assert.deepEqual(
      after.value.split('\n'),
      [...CLAUDE_DEFAULTS, '*.example.org'],
      '设置页保存后应回填规范化后的保护域名',
    );

    const persisted = await getJson(`${base}/api/settings`);
    assert.deepEqual(
      persisted.data.settings.routing.failClosedDomains,
      [...CLAUDE_DEFAULTS, '*.example.org'],
      '设置页保存应持久化到 /api/settings',
    );
    const route = await getJson(`${base}/api/route?host=sub.example.org`);
    assert.equal(route.data.route, 'proxy');
    assert.equal(route.data.failClosed, true);
    assert.equal(route.data.failOpenAllowed, false);
    console.log('  ✓ 设置页（无头 Edge）：编辑并保存后回填、持久化且 /api/route 立即生效');

    // 首页：旧控制按钮已移除，只读状态胶囊保留，应急直连开关/横幅可用
    await client.send('Page.navigate', { url: `${base}/` });
    let home = null;
    for (let i = 0; i < 100; i += 1) {
      const raw = await evaluate(`JSON.stringify({
        ready: document.readyState,
        legacyButtons: ['btn-relay', 'btn-capture', 'btn-restore'].filter((id) => document.getElementById(id)),
        pills: [...document.querySelectorAll('.pills .pill[data-role]')].map((el) => el.dataset.role),
        buttonTexts: [...document.querySelectorAll('button')].map((el) => el.textContent.trim()),
        hint: document.querySelector('#hint')?.textContent ?? '',
        proxyDesc: document.querySelector('#proxy-desc')?.textContent ?? '',
        emergencyButton: document.querySelector('#btn-emergency')?.textContent.trim() ?? '',
        emergencyBarClass: document.querySelector('#emergency-bar')?.className ?? '',
        emergencyPillHidden: document.querySelector('#emergency-pill')?.hidden ?? null,
        emergencyStatusPillHidden: document.querySelector('.pill[data-role="emergency"]')?.hidden ?? null,
      })`);
      home = JSON.parse(raw);
      if (
        home.ready === 'complete' &&
        home.hint &&
        home.hint !== '读取中…' &&
        home.proxyDesc !== '读取中…' &&
        home.emergencyButton
      ) break;
      await sleep(150);
    }
    assert.deepEqual(home.legacyButtons, [], '首页不应再出现旧控制按钮');
    for (const role of ['relay', 'v2rayn', 'proxy']) {
      assert.ok(home.pills.includes(role), `首页应保留只读状态胶囊 ${role}`);
    }
    for (const text of home.buttonTexts) {
      assert.doesNotMatch(text, /接管系统代理|还原|停止中继|启动中继|^启动$|^停止$/, `首页不应保留旧控制按钮文案: ${text}`);
    }
    assert.ok(home.hint.length > 0, '首页应显示状态提示');
    assert.equal(home.emergencyButton, '开启应急直连', '首页应有应急直连开关按钮');
    assert.equal(home.emergencyPillHidden, true, '关闭应急时不应显示应急直连横幅/胶囊');
    assert.equal(home.emergencyBarClass.split(/\s+/).includes('on'), false, '关闭应急时横幅不应带警示样式');
    assert.equal(home.emergencyStatusPillHidden, true, '关闭应急时顶栏应急胶囊应隐藏');
    console.log('  ✓ 首页（无头 Edge）：无旧控制按钮，只读状态胶囊、提示与应急直连开关保留');

    // 点击切换应急直连：立即生效、不弹确认框、显示警示横幅/胶囊、API 与持久化同步
    await evaluate(`(() => {
      window.__confirmCalls = 0;
      window.confirm = () => { window.__confirmCalls += 1; return false; };
      document.querySelector('#btn-emergency').click();
      return true;
    })()`);
    let toggledOn = null;
    for (let i = 0; i < 100; i += 1) {
      const raw = await evaluate(`JSON.stringify({
        button: document.querySelector('#btn-emergency')?.textContent.trim() ?? '',
        barClass: document.querySelector('#emergency-bar')?.className ?? '',
        pillHidden: document.querySelector('#emergency-pill')?.hidden ?? null,
        pillText: document.querySelector('#emergency-pill')?.textContent.trim() ?? '',
        statusPillHidden: document.querySelector('.pill[data-role="emergency"]')?.hidden ?? null,
        hint: document.querySelector('#hint')?.textContent ?? '',
        confirmCalls: window.__confirmCalls ?? 0,
      })`);
      toggledOn = JSON.parse(raw);
      if (toggledOn.button === '关闭应急直连' && toggledOn.pillHidden === false) break;
      await sleep(150);
    }
    assert.equal(toggledOn.button, '关闭应急直连', `开启后按钮文案应切换，实际: ${toggledOn.button}`);
    assert.equal(toggledOn.pillHidden, false, '开启后应显示应急直连横幅/胶囊');
    assert.match(toggledOn.pillText, /应急直连已开启：非保护流量全部直连/, '开启后横幅/胶囊应显示警示说明');
    assert.equal(toggledOn.barClass.split(/\s+/).includes('on'), true, '开启后应急横幅应带警示样式类 on');
    assert.equal(toggledOn.statusPillHidden, false, '开启后顶栏应急胶囊应显示');
    assert.match(toggledOn.hint, /应急直连已开启/, '开启后状态提示应说明应急直连');
    assert.equal(toggledOn.confirmCalls, 0, '切换应急直连不应弹确认框');

    {
      const settingsOn = await getJson(`${base}/api/settings`);
      assert.equal(settingsOn.data.settings.emergencyDirect, true, '点击开启后设置应持久化为 true');
      const overviewOn = await getJson(`${base}/api/overview`);
      assert.equal(overviewOn.data.settings.emergencyDirect, true);
      assert.equal(overviewOn.data.status.emergencyDirect, true);
      const cursorOn = await getJson(`${base}/api/route?host=cursor.sh`);
      assert.equal(cursorOn.data.route, 'direct', '开启应急后首页对应 API 应反映普通域名直连');
      assert.equal(cursorOn.data.emergencyDirect, true);
      const claudeOn = await getJson(`${base}/api/route?host=claude.ai`);
      assert.equal(claudeOn.data.route, 'proxy');
      assert.equal(claudeOn.data.failClosed, true);
      assert.equal(claudeOn.data.failOpenAllowed, false);
    }
    console.log('  ✓ 首页（无头 Edge）：点击立即开启应急直连、无确认框、显示警示横幅/胶囊与提示、API 立即反映');

    // 刷新页面后开启状态保持（来自持久化设置与 overview）
    await client.send('Page.reload', { ignoreCache: true });
    let reloaded = null;
    for (let i = 0; i < 100; i += 1) {
      const raw = await evaluate(`JSON.stringify({
        ready: document.readyState,
        button: document.querySelector('#btn-emergency')?.textContent.trim() ?? '',
        pillHidden: document.querySelector('#emergency-pill')?.hidden ?? null,
      })`);
      reloaded = JSON.parse(raw);
      if (reloaded.ready === 'complete' && reloaded.button === '关闭应急直连' && reloaded.pillHidden === false) break;
      await sleep(150);
    }
    assert.equal(reloaded.button, '关闭应急直连', '刷新后应保持开启状态');
    assert.equal(reloaded.pillHidden, false, '刷新后应保持显示应急横幅/胶囊');
    console.log('  ✓ 首页（无头 Edge）：刷新后应急直连开启状态保持');

    // 再次点击关闭：横幅隐藏、提示与路由恢复
    await evaluate(`document.querySelector('#btn-emergency').click(); true`);
    let toggledOff = null;
    for (let i = 0; i < 100; i += 1) {
      const raw = await evaluate(`JSON.stringify({
        button: document.querySelector('#btn-emergency')?.textContent.trim() ?? '',
        barClass: document.querySelector('#emergency-bar')?.className ?? '',
        pillHidden: document.querySelector('#emergency-pill')?.hidden ?? null,
        statusPillHidden: document.querySelector('.pill[data-role="emergency"]')?.hidden ?? null,
        hint: document.querySelector('#hint')?.textContent ?? '',
      })`);
      toggledOff = JSON.parse(raw);
      if (toggledOff.button === '开启应急直连' && toggledOff.pillHidden === true) break;
      await sleep(150);
    }
    assert.equal(toggledOff.button, '开启应急直连', '关闭后按钮文案应切回');
    assert.equal(toggledOff.pillHidden, true, '关闭后应急横幅/胶囊应隐藏');
    assert.equal(toggledOff.barClass.split(/\s+/).includes('on'), false, '关闭后警示样式应移除');
    assert.equal(toggledOff.statusPillHidden, true, '关闭后顶栏应急胶囊应隐藏');
    assert.doesNotMatch(toggledOff.hint, /应急直连已开启/, '关闭后提示不应再显示应急直连已开启');
    {
      const settingsOff = await getJson(`${base}/api/settings`);
      assert.equal(settingsOff.data.settings.emergencyDirect, false, '点击关闭后设置应持久化为 false');
      const cursorOff = await getJson(`${base}/api/route?host=cursor.sh`);
      assert.equal(cursorOff.data.route, 'proxy', '关闭应急后应恢复正常代理路由');
      assert.equal(cursorOff.data.emergencyDirect, false);
    }
    console.log('  ✓ 首页（无头 Edge）：再次点击关闭应急直连、横幅隐藏、恢复正常路由');

    // 切换失败：显示错误提示，按钮恢复可用，状态刷新后仍为关闭
    await evaluate(`(() => {
      const orig = window.fetch.bind(window);
      window.__origFetch = orig;
      window.fetch = (url, options) => {
        if (String(url).includes('/api/settings') && options && options.method === 'POST') {
          return Promise.resolve(new Response(JSON.stringify({ ok: false, error: '模拟失败' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          }));
        }
        return orig(url, options);
      };
      document.querySelector('#btn-emergency').click();
      return true;
    })()`);
    let failed = null;
    for (let i = 0; i < 100; i += 1) {
      const raw = await evaluate(`JSON.stringify({
        errorHidden: document.querySelector('#emergency-error')?.hidden ?? null,
        errorText: document.querySelector('#emergency-error')?.textContent ?? '',
        button: document.querySelector('#btn-emergency')?.textContent.trim() ?? '',
        buttonDisabled: document.querySelector('#btn-emergency')?.disabled ?? null,
      })`);
      failed = JSON.parse(raw);
      if (failed.errorHidden === false && failed.errorText && failed.buttonDisabled === false) break;
      await sleep(150);
    }
    assert.equal(failed.errorHidden, false, '切换失败应显示错误提示');
    assert.match(failed.errorText, /切换应急直连失败：模拟失败/, `错误提示内容不符: ${failed.errorText}`);
    assert.equal(failed.button, '开启应急直连', '切换失败后按钮应保持原状态文案');
    assert.equal(failed.buttonDisabled, false, '切换失败后按钮应恢复可用');
    {
      const settingsAfterFail = await getJson(`${base}/api/settings`);
      assert.equal(settingsAfterFail.data.settings.emergencyDirect, false, '切换失败后持久化状态不应改变');
    }
    await evaluate(`window.fetch = window.__origFetch; true`);
    console.log('  ✓ 首页（无头 Edge）：切换失败显示错误提示、刷新 overview 且不改变开关状态');
    return true;
  } finally {
    client?.close();
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  }
}

async function startPanel({
  tempRoot,
  label,
  safeMode,
  ports,
  geositeFile,
  initialProxy,
}) {
  const [httpPort, relayPort, upstreamPort] = ports;
  const dbFile = join(tempRoot, `${label}.db`);
  const pidFile = join(tempRoot, `${label}.pid`);
  const stateFile = join(tempRoot, `${label}.proxy-state.json`);
  const backupFile = join(tempRoot, `${label}.proxy-original.json`);
  writeFakeState(stateFile, initialProxy);

  const seed = openStore(dbFile);
  try {
    writeSettings(seed, { ballEnabled: false });
  } finally {
    seed.close();
  }

  const env = {
    ...process.env,
    TRAFFIC_PORT: String(httpPort),
    TRAFFIC_RELAY_PORT: String(relayPort),
    TRAFFIC_UPSTREAM_HOST: '127.0.0.1',
    TRAFFIC_UPSTREAM_PORT: String(upstreamPort),
    TRAFFIC_BIND: '127.0.0.1',
    TRAFFIC_DB: dbFile,
    TRAFFIC_PID_FILE: pidFile,
    TRAFFIC_SAFE_MODE: safeMode ? '1' : '0',
    TRAFFIC_OPEN: '0',
    // 隔离真实 V2RayN：跳过 exe/路由/进程探测，避免非安全模式冒烟读取宿主安装或运行 tasklist/PowerShell
    TRAFFIC_V2RAYN_DETECT: '0',
    GEOSITE_PATH: geositeFile,
    TRAFFIC_FAKE_PROXY_STATE: stateFile,
    TRAFFIC_FAKE_PROXY_BACKUP_FILE: backupFile,
  };
  delete env.TRAFFIC_DEBUG;
  delete env.TRAFFIC_AUTO_CAPTURE;

  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', FAKE_IO, join(ROOT, 'src', 'server.js')],
    { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const base = `http://127.0.0.1:${httpPort}`;
  const instance = {
    child,
    base,
    httpPort,
    relayPort,
    upstreamPort,
    dbFile,
    pidFile,
    stateFile,
    backupFile,
    getStdout: () => stdout,
    getStderr: () => stderr,
    async stop() {
      try {
        await fetch(`${base}/api/shutdown`, { method: 'POST' });
      } catch {
        /* 已退出 */
      }
      await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(4000)]);
      if (child.exitCode === null) child.kill();
    },
  };

  let healthy = false;
  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) break;
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      /* 还没起来 */
    }
    await sleep(150);
  }
  if (!healthy) {
    if (child.exitCode === null) child.kill();
    throw new Error(`隔离面板 ${label} 未就绪: exit=${child.exitCode} stdout=${stdout} stderr=${stderr}`);
  }
  assert.equal(existsSync(pidFile), true, '临时 PID 文件应写入临时目录而不是真实 data');
  return instance;
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'v2rayn-server-smoke-'));
  const excluded = [8787, 10810];
  const geositeFile = join(tempRoot, 'empty-geosite.dat');
  writeFileSync(geositeFile, '');

  // 保证三个端口互不相同且避开 8787/10810
  const safePorts = [await getFreePort(excluded), 0, 0];
  safePorts[1] = await getFreePort([...excluded, safePorts[0]]);
  safePorts[2] = await getFreePort([...excluded, safePorts[0], safePorts[1]]);
  const cdpPortReserve = await getFreePort([...excluded, ...safePorts]);
  const browserPorts = [safePorts[0], safePorts[1], safePorts[2], cdpPortReserve];

  let safe = null;
  const nonSafeInstances = [];
  try {
    safe = await startPanel({
      tempRoot,
      label: 'safe',
      safeMode: true,
      ports: safePorts,
      geositeFile,
      initialProxy: { enabled: true, server: UPSTREAM, override: '<local>', autoConfig: '' },
    });
    const base = safe.base;
    console.log(`  ✓ 隔离面板已启动(safe mode): http=${safe.httpPort} relay=${safe.relayPort} db=${safe.dbFile}`);

    // --- /api/route：保护域名与普通域名 ---
    {
      const res = await getJson(`${base}/api/route?host=claude.ai`);
      assert.equal(res.status, 200);
      assert.equal(res.data.ok, true);
      assert.equal(res.data.route, 'proxy');
      assert.equal(res.data.failClosed, true);
      assert.equal(res.data.failOpenAllowed, false);
      assert.equal(res.data.emergencyDirect, false, '/api/route 应暴露 emergencyDirect 当前模式');
      assert.deepEqual(res.data.routing.failClosedDomains, CLAUDE_DEFAULTS);

      const sub = await getJson(`${base}/api/route?host=API.Anthropic.COM.:443`);
      assert.equal(sub.data.route, 'proxy');
      assert.equal(sub.data.failClosed, true);
      assert.equal(sub.data.failOpenAllowed, false);

      const ordinary = await getJson(`${base}/api/route?host=cursor.sh`);
      assert.equal(ordinary.data.route, 'proxy');
      assert.equal(ordinary.data.failClosed, false);
      assert.equal(ordinary.data.failOpenAllowed, true);

      const missing = await getJson(`${base}/api/route`);
      assert.equal(missing.status, 400);
      assert.equal(missing.data.ok, false);
      console.log('  ✓ /api/route?host=claude.ai: route=proxy failClosed=true failOpenAllowed=false');
    }

    // --- /api/settings 与 /api/overview 字段路径 ---
    {
      const res = await getJson(`${base}/api/settings`);
      assert.equal(res.status, 200);
      assert.equal(res.data.ok, true);
      assert.deepEqual(res.data.settings.routing.failClosedDomains, CLAUDE_DEFAULTS);
      assert.equal(res.data.settings.emergencyDirect, false, 'GET /api/settings 应返回默认 emergencyDirect=false');
      assert.equal('routing' in res.data, false, 'GET /api/settings 顶层只有 settings，不直接暴露 routing');

      const overview = await getJson(`${base}/api/overview`);
      assert.equal(overview.status, 200);
      assert.deepEqual(overview.data.routing.failClosedDomains, CLAUDE_DEFAULTS);
      assert.deepEqual(overview.data.settings.routing.failClosedDomains, CLAUDE_DEFAULTS);
      assert.equal(overview.data.settings.emergencyDirect, false, '/api/overview settings 应暴露 emergencyDirect');
      assert.equal(overview.data.status.emergencyDirect, false, '/api/overview status 应暴露 emergencyDirect');
      assert.equal(overview.data.routing.emergencyDirect, false, '/api/overview routing 应暴露 emergencyDirect');
      assert.equal(overview.data.status.proxy.enabled, false, '安全模式不应读取真实系统代理');
      console.log('  ✓ /api/settings 返回 settings.routing.failClosedDomains 与 emergencyDirect；/api/overview 返回顶层与 status 字段');
    }

    // --- 静态页面资源与首页按钮移除 ---
    {
      const html = await fetch(`${base}/settings.html`);
      assert.equal(html.status, 200);
      const htmlText = await html.text();
      assert.match(htmlText, /id="routing-failclosed-domains"/, 'settings.html 应有绝不直连域名文本框');
      assert.match(htmlText, /绝不直连域名（fail-closed/, 'settings.html 应有对应标签');
      const js = await fetch(`${base}/settings.js`);
      assert.equal(js.status, 200);
      const jsText = await js.text();
      assert.match(jsText, /\/api\/settings/, 'settings.js 应通过 /api/settings 保存');
      assert.match(jsText, /failClosedDomains/, 'settings.js 应提交 failClosedDomains');

      const homeHtml = await fetch(`${base}/`);
      assert.equal(homeHtml.status, 200);
      const homeText = await homeHtml.text();
      for (const id of ['btn-relay', 'btn-capture', 'btn-restore']) {
        assert.doesNotMatch(homeText, new RegExp(`id="${id}"`), `首页不应再包含 ${id} 按钮`);
      }
      assert.match(homeText, /data-role="relay"/, '首页应保留中转只读状态胶囊');
      assert.match(homeText, /data-role="v2rayn"/, '首页应保留 V2RayN 只读状态胶囊');
      assert.match(homeText, /data-role="proxy"/, '首页应保留系统代理只读状态胶囊');
      assert.match(homeText, /id="btn-emergency"/, '首页应有应急直连开关按钮');
      assert.match(homeText, /开启应急直连/, '首页开关默认文案应为开启应急直连');
      assert.match(homeText, /id="emergency-pill"/, '首页应有应急直连开启横幅/胶囊');
      assert.match(homeText, /应急直连已开启：非保护流量全部直连/, '首页横幅应包含醒目警示文案');
      assert.match(homeText, /id="emergency-error"/, '首页应有应急直连切换错误提示区域');
      assert.match(homeText, /data-role="emergency"/, '首页应有应急直连状态胶囊');

      const appJs = await fetch(`${base}/app.js`);
      assert.equal(appJs.status, 200);
      const appText = await appJs.text();
      assert.doesNotMatch(appText, /\/api\/relay/, '首页脚本不应再调用 /api/relay');
      assert.doesNotMatch(appText, /\/api\/proxy/, '首页脚本不应再调用 /api/proxy');
      assert.doesNotMatch(appText, /接管系统代理|停止中继|启动中继/, '首页脚本不应再保留旧控制文案');
      assert.match(appText, /\/api\/settings/, '首页脚本应通过 /api/settings 切换应急直连');
      assert.match(appText, /emergencyDirect/, '首页脚本应提交/读取 emergencyDirect');
      assert.match(appText, /btn-emergency/, '首页脚本应绑定应急直连按钮');
      assert.doesNotMatch(appText, /window\.confirm|confirm\(/, '首页脚本切换应急直连不应使用确认框');
      console.log('  ✓ 首页/设置页静态资源：旧控制按钮与接口调用已移除，只读状态胶囊与应急开关/横幅保留');
    }

    // --- 托盘菜单静态检查（不实际运行托盘/不连接真实面板） ---
    {
      const tray = readFileSync(join(ROOT, 'scripts', 'tray.ps1'), 'utf8');
      assert.match(tray, /应急直连/, '托盘脚本应包含应急直连菜单项');
      assert.match(tray, /\$miEmergency\s*=\s*\$menu\.Items\.Add/, '托盘应创建应急直连菜单项');
      assert.match(tray, /\$miEmergency\.add_Click/, '托盘应急项应有点击处理');
      assert.match(tray, /\.settings\.emergencyDirect/, '托盘应从 overview 的 settings.emergencyDirect 同步状态');
      assert.match(tray, /\$miEmergency\.Text\s*=/, '托盘应急项文案应反映当前开/关状态');
      assert.match(tray, /\$miEmergency\.Checked\s*=/, '托盘应急项应同步勾选状态');
      assert.match(tray, /\$miEmergency\.Enabled\s*=\s*\$false/, '面板未运行时应急项应禁用');
      assert.match(tray, /\$miEmergency\.Enabled\s*=\s*\$true/, '面板运行时应急项应启用');
      assert.match(tray, /面板未运行/, '面板未运行时托盘应给出安全提示');
      assert.match(tray, /api\/settings/, '托盘应急项应调用设置接口');
      assert.match(tray, /ui-common\.ps1/, '托盘应复用共享 UI 辅助脚本（Edge 查找/--app 参数）');
      assert.match(tray, /Get-EdgeAppArgs/, '托盘打开窗口应通过共享辅助生成 Edge --app 参数');
      assert.match(tray, /Invoke-PanelSettingToggle\s+-Name\s+'emergencyDirect'/, '托盘应急项应通过共享开关辅助 POST emergencyDirect');
      assert.match(tray, /Invoke-PanelSettingToggle\s+-Name\s+'ballEnabled'/, '托盘悬浮球开关应复用同一辅助函数');
      assert.match(tray, /切换失败/, '托盘切换失败应提示错误而不是误报成功');
      console.log('  ✓ 托盘脚本静态检查：应急直连菜单项、状态同步/勾选、面板未运行禁用降级、共享开关/窗口辅助与设置接口调用');
    }

    // --- 安全模式禁用所有系统代理操作，且不触碰注入的系统代理适配 ---
    {
      for (const action of ['apply', 'capture', 'restore', 'disable']) {
        const blocked = await getJson(`${base}/api/proxy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action }),
        });
        assert.equal(blocked.status, 403, `安全模式应拒绝 /api/proxy ${action}`);
        assert.equal(blocked.data.ok, false);
      }
      const relayStart = await getJson(`${base}/api/relay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'start' }),
      });
      assert.ok(relayStart.status >= 400 && relayStart.status < 500, '/api/relay 外部动作应不可用');
      const safeState = readFakeState(safe.stateFile);
      assert.equal(safeState.ops.length, 0, '安全模式启动/接口操作不应触碰系统代理适配');
      assert.equal(safeState.proxy.server, UPSTREAM, '安全模式不应改写系统代理');
      assert.equal(existsSync(safe.backupFile), false, '安全模式不应写代理备份文件');
      assert.match(safe.getStdout(), /安全模式：跳过系统代理自动接管/, '安全模式启动应明确记录跳过自动接管');
      console.log('  ✓ 安全模式：系统代理写操作/自动接管全部跳过，不写注册表与备份');
    }

    // --- 页面冒烟（真实无头 Edge） ---
    await testPagesWithBrowser(base, findEdge(), tempRoot, browserPorts);

    // --- 直接 POST /api/settings：自定义保护列表 + 关闭全局 failOpen ---
    {
      const res = await fetch(`${base}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          routing: {
            enabled: true,
            failOpen: false,
            geositePath: '',
            directCategories: ['cn', 'private'],
            proxyCategories: ['google'],
            failClosedDomains: [' Claude.AI ', '*.example.org', 'bad domain', 'claude.ai'],
            directDomains: [],
            proxyDomains: ['cursor.sh'],
          },
        }),
      });
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.ok, true);
      assert.deepEqual(data.settings.routing.failClosedDomains, ['claude.ai', '*.example.org']);
      assert.deepEqual(data.routing.failClosedDomains, ['claude.ai', '*.example.org']);

      const persisted = await getJson(`${base}/api/settings`);
      assert.deepEqual(persisted.data.settings.routing.failClosedDomains, ['claude.ai', '*.example.org']);

      const protectedRes = await getJson(`${base}/api/route?host=sub.example.org`);
      assert.equal(protectedRes.data.route, 'proxy');
      assert.equal(protectedRes.data.failClosed, true);
      assert.equal(protectedRes.data.failOpenAllowed, false);

      const ordinaryRes = await getJson(`${base}/api/route?host=cursor.sh`);
      assert.equal(ordinaryRes.data.route, 'proxy');
      assert.equal(ordinaryRes.data.failClosed, false);
      assert.equal(ordinaryRes.data.failOpenAllowed, false, '全局 failOpen=false 时普通代理域名也不允许 fail-open');

      console.log('  ✓ POST /api/settings：规范化并持久化，/api/route 立即反映保护与全局 fail-open');
    }

    // --- 应急直连设置 API、/api/route、/api/overview（安全模式不触碰系统代理适配） ---
    {
      const baselineRouting = {
        enabled: true,
        failOpen: true,
        geositePath: '',
        directCategories: ['cn', 'private'],
        proxyCategories: ['google'],
        directDomains: ['direct.example'],
        proxyDomains: ['cursor.sh'],
        failClosedDomains: ['claude.ai', '*.example.org'],
      };
      const baseline = await fetch(`${base}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ emergencyDirect: false, routing: baselineRouting }),
      });
      assert.equal(baseline.status, 200);
      const baselineData = await baseline.json();
      assert.equal(baselineData.settings.emergencyDirect, false);
      assert.equal(baselineData.routing.emergencyDirect, false);

      const cursorBefore = await getJson(`${base}/api/route?host=cursor.sh`);
      assert.equal(cursorBefore.data.route, 'proxy', '关闭应急时 proxyDomains 应走代理');
      assert.equal(cursorBefore.data.failClosed, false);
      assert.equal(cursorBefore.data.failOpenAllowed, true);
      assert.equal(cursorBefore.data.emergencyDirect, false);
      const protectedBefore = await getJson(`${base}/api/route?host=claude.ai`);
      assert.equal(protectedBefore.data.route, 'proxy');
      assert.equal(protectedBefore.data.failClosed, true);
      assert.equal(protectedBefore.data.failOpenAllowed, false);
      assert.equal(protectedBefore.data.emergencyDirect, false);

      // 非法值严格拒绝，且不改变已保存状态
      for (const bad of ['true', 1, null]) {
        const invalid = await getJson(`${base}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ emergencyDirect: bad }),
        });
        assert.equal(invalid.status, 400, `emergencyDirect=${JSON.stringify(bad)} 应返回 400`);
        assert.equal(invalid.data.ok, false);
        assert.match(invalid.data.error, /emergencyDirect 必须是布尔值/);
      }
      assert.equal((await getJson(`${base}/api/settings`)).data.settings.emergencyDirect, false, '非法写入不应改变 emergencyDirect');

      // 开启：settings、overview、route 立即反映；安全模式不写系统代理
      const on = await getJson(`${base}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ emergencyDirect: true }),
      });
      assert.equal(on.status, 200);
      assert.equal(on.data.ok, true);
      assert.equal(on.data.settings.emergencyDirect, true);
      assert.equal(on.data.routing.emergencyDirect, true);

      const persistedOn = await getJson(`${base}/api/settings`);
      assert.equal(persistedOn.data.settings.emergencyDirect, true, '开启 emergencyDirect 应持久化');
      const overviewOn = await getJson(`${base}/api/overview`);
      assert.equal(overviewOn.data.settings.emergencyDirect, true);
      assert.equal(overviewOn.data.status.emergencyDirect, true);
      assert.equal(overviewOn.data.routing.emergencyDirect, true);

      const cursorOn = await getJson(`${base}/api/route?host=cursor.sh`);
      assert.equal(cursorOn.data.route, 'direct', '应急模式下 proxyDomains 应改直连');
      assert.equal(cursorOn.data.failClosed, false);
      assert.equal(cursorOn.data.emergencyDirect, true);
      const directOn = await getJson(`${base}/api/route?host=direct.example`);
      assert.equal(directOn.data.route, 'direct');
      const protectedOn = await getJson(`${base}/api/route?host=claude.ai`);
      assert.equal(protectedOn.data.route, 'proxy', '应急模式下保护域名仍走代理');
      assert.equal(protectedOn.data.failClosed, true);
      assert.equal(protectedOn.data.failOpenAllowed, false);
      assert.equal(protectedOn.data.emergencyDirect, true);
      const wildcardOn = await getJson(`${base}/api/route?host=sub.example.org`);
      assert.equal(wildcardOn.data.route, 'proxy', '应急模式下通配保护域名仍走代理');
      assert.equal(wildcardOn.data.failClosed, true);
      assert.equal(wildcardOn.data.failOpenAllowed, false);

      const safeState = readFakeState(safe.stateFile);
      assert.equal(safeState.ops.length, 0, '安全模式切换应急直连不应触碰系统代理适配');
      assert.equal(safeState.proxy.server, UPSTREAM, '安全模式切换应急直连不应改写系统代理');
      assert.equal(existsSync(safe.backupFile), false, '安全模式切换应急直连不应写备份文件');

      // 关闭：恢复原路由结果，安全模式仍不触碰系统代理
      const off = await getJson(`${base}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ emergencyDirect: false }),
      });
      assert.equal(off.status, 200);
      assert.equal(off.data.settings.emergencyDirect, false);
      const cursorOff = await getJson(`${base}/api/route?host=cursor.sh`);
      assert.equal(cursorOff.data.route, 'proxy', '关闭应急后 proxyDomains 恢复代理');
      assert.equal(cursorOff.data.failOpenAllowed, true, '关闭应急后普通域名恢复 fail-open 策略');
      assert.equal(cursorOff.data.emergencyDirect, false);
      const protectedOff = await getJson(`${base}/api/route?host=claude.ai`);
      assert.equal(protectedOff.data.route, 'proxy');
      assert.equal(protectedOff.data.failClosed, true);
      assert.equal(protectedOff.data.failOpenAllowed, false);
      const safeStateOff = readFakeState(safe.stateFile);
      assert.equal(safeStateOff.ops.length, 0, '安全模式关闭应急直连不应触碰系统代理适配');
      console.log('  ✓ 应急直连 API：默认 false、严格校验、开启/关闭立即反映在 settings/overview/route，安全模式不写系统代理');
    }

    // --- 重启后 emergencyDirect 保持 ---
    {
      const setOn = await fetch(`${base}/api/settings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ emergencyDirect: true }),
      });
      assert.equal(setOn.status, 200);
      await safe.stop();
      assert.equal(existsSync(safe.pidFile), false, '退出后应清理临时 PID 文件');
      safe = null;

      safe = await startPanel({
        tempRoot,
        label: 'safe',
        safeMode: true,
        ports: safePorts,
        geositeFile,
        initialProxy: { enabled: true, server: UPSTREAM, override: '<local>', autoConfig: '' },
      });
      const restarted = await getJson(`${safe.base}/api/settings`);
      assert.equal(restarted.data.settings.emergencyDirect, true, '重启后 emergencyDirect=true 应保持');
      const restartedOverview = await getJson(`${safe.base}/api/overview`);
      assert.equal(restartedOverview.data.status.emergencyDirect, true);
      const restartedRoute = await getJson(`${safe.base}/api/route?host=cursor.sh`);
      assert.equal(restartedRoute.data.route, 'direct', '重启后应急模式仍生效');
      assert.equal(restartedRoute.data.emergencyDirect, true);
      const restartedClaude = await getJson(`${safe.base}/api/route?host=claude.ai`);
      assert.equal(restartedClaude.data.route, 'proxy');
      assert.equal(restartedClaude.data.failClosed, true);
      assert.equal(restartedClaude.data.failOpenAllowed, false);

      await safe.stop();
      assert.equal(existsSync(safe.pidFile), false, '退出后应清理临时 PID 文件');
      safe = null;
      console.log('  ✓ 重启保持：emergencyDirect=true 跨面板重启持久化，保护域名仍 fail-closed');
      console.log('  ✓ 安全模式临时面板已关闭并清理 PID 文件');
    }

    // --- 非安全模式（注入假系统代理）：启动自动 ensure + 退出不还原 + 移除旧动作 ---
    {
      const ports = [await getFreePort([...excluded, ...browserPorts]), 0, 0];
      ports[1] = await getFreePort([...excluded, ...browserPorts, ports[0]]);
      ports[2] = await getFreePort([...excluded, ...browserPorts, ports[0], ports[1]]);

      const original = {
        enabled: true,
        server: UPSTREAM,
        override: '<local>;keep.example',
        autoConfig: 'http://pac.test/proxy.pac',
      };
      const inst = await startPanel({
        tempRoot,
        label: 'nonsafe',
        safeMode: false,
        ports,
        geositeFile,
        initialProxy: original,
      });
      nonSafeInstances.push(inst);
      console.log(`  ✓ 非安全模式隔离面板已启动: http=${inst.httpPort} relay=${inst.relayPort}`);

      const relayTarget = `127.0.0.1:${inst.relayPort}`;
      await waitFor(
        () => {
          const state = readFakeState(inst.stateFile);
          return state.proxy.enabled && state.proxy.server === relayTarget;
        },
        6000,
        '启动自动接管系统代理',
      );
      {
        const state = readFakeState(inst.stateFile);
        assert.equal(state.proxy.enabled, true, '启动后 ProxyEnable 应为 1');
        assert.equal(state.proxy.server, relayTarget, '启动后 ProxyServer 应自动指向面板中转');
        assert.equal(state.proxy.autoConfig, '', '启动接管应删除 AutoConfigURL');
        assert.deepEqual(
          JSON.parse(readFileSync(inst.backupFile, 'utf8')),
          original,
          '首次启动应保存接管前原值到磁盘备份',
        );
        const db = openStore(inst.dbFile);
        try {
          assert.deepEqual(
            JSON.parse(db.meta.get('proxy.original')),
            original,
            '首次启动应保存接管前原值到 SQLite 标记',
          );
        } finally {
          db.close();
        }
        const backupWrites = state.ops.filter((o) => o.op === 'backup-write');
        assert.equal(backupWrites.length, 1, '首次启动应只写一次备份');
        assert.ok(state.ops.some((o) => o.op === 'set' && o.name === 'ProxyServer' && o.value === relayTarget));
        assert.ok(state.ops.some((o) => o.op === 'set' && o.name === 'ProxyEnable' && o.value === '1'));
        assert.ok(state.ops.some((o) => o.op === 'notify'), '启动接管应通知 WinINet 刷新');
        const ball = await getJson(`${inst.base}/api/ball`);
        assert.equal(ball.data.relay.running, true, '中继应随面板启动并保持运行');
        console.log('  ✓ 非安全模式启动：自动 ensure 系统代理=10810、保存原值备份、通知 WinINet、中继常开');
      }

      // /api/proxy 仅保留内部 apply；已移除动作 4xx
      {
        const applied = await getJson(`${inst.base}/api/proxy`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'apply' }),
        });
        assert.equal(applied.status, 200, '/api/proxy apply 内部能力应保留');
        assert.equal(applied.data.ok, true);
        assert.equal(applied.data.applied, true);
        assert.equal(readFakeState(inst.stateFile).proxy.server, relayTarget);

        for (const action of ['capture', 'restore', 'disable']) {
          const res = await getJson(`${inst.base}/api/proxy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action }),
          });
          assert.ok(res.status >= 400 && res.status < 500, `/api/proxy ${action} 应返回 4xx`);
          assert.equal(res.data?.ok, false);
        }
        for (const action of ['start', 'stop']) {
          const res = await getJson(`${inst.base}/api/relay`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action }),
          });
          assert.ok(res.status >= 400 && res.status < 500, `/api/relay ${action} 应返回 4xx`);
        }
        const afterRemoved = readFakeState(inst.stateFile);
        assert.equal(afterRemoved.proxy.server, relayTarget, '已移除动作不应改写系统代理');
        assert.deepEqual(
          JSON.parse(readFileSync(inst.backupFile, 'utf8')),
          original,
          'apply/移除动作不应覆盖原值备份',
        );
        assert.equal(
          afterRemoved.ops.filter((o) => o.op === 'backup-write').length,
          1,
          '已有备份再 apply 不应重写备份文件',
        );
        assert.equal((await getJson(`${inst.base}/api/ball`)).data.relay.running, true, '移除 /api/relay 动作后中继仍运行');
        console.log('  ✓ /api/proxy 仅保留 apply；capture/restore/disable 与 /api/relay start/stop 返回 4xx');
      }

      // 开启应急：幂等 apply 确保系统代理=10810，不覆盖已有备份；关闭不还原/不停中继
      {
        const rewritten = readFakeState(inst.stateFile);
        rewritten.proxy = {
          ...rewritten.proxy,
          enabled: true,
          server: UPSTREAM,
          override: '<local>;v2rayn-rewrote-before-emergency',
          autoConfig: 'http://rewrite-before-emergency.pac',
        };
        rewritten.ops = [];
        writeFileSync(inst.stateFile, JSON.stringify(rewritten, null, 2), 'utf8');

        const enabled = await getJson(`${inst.base}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ emergencyDirect: true }),
        });
        assert.equal(enabled.status, 200);
        assert.equal(enabled.data.settings.emergencyDirect, true);
        await waitFor(
          () => readFakeState(inst.stateFile).proxy.server === relayTarget,
          6000,
          '开启应急 ensure 系统代理=10810',
        );
        const onState = readFakeState(inst.stateFile);
        assert.equal(onState.proxy.enabled, true, '开启应急后 ProxyEnable 应为 1');
        assert.equal(onState.proxy.server, relayTarget, '开启应急后 ProxyServer 应指向面板中转');
        assert.ok(
          onState.ops.some((o) => o.op === 'set' && o.name === 'ProxyServer' && o.value === relayTarget),
          '开启应急应幂等写入 ProxyServer=面板中转',
        );
        assert.ok(onState.ops.some((o) => o.op === 'notify'), '开启应急 ensure 应通知 WinINet 刷新');
        assert.equal(onState.ops.filter((o) => o.op === 'backup-write').length, 0, '已有备份时开启应急不应重写备份');
        assert.deepEqual(
          JSON.parse(readFileSync(inst.backupFile, 'utf8')),
          original,
          '开启应急不应覆盖接管前原值备份',
        );

        const overviewOn = await getJson(`${inst.base}/api/overview`);
        assert.equal(overviewOn.data.settings.emergencyDirect, true);
        assert.equal(overviewOn.data.status.emergencyDirect, true);
        assert.equal(overviewOn.data.status.v2rayN, false, '非安全模式冒烟应隔离真实 V2RayN（TRAFFIC_V2RAYN_DETECT=0）');
        assert.equal(overviewOn.data.status.routingMode, '', 'V2RayN 路由读取应已隔离，不读取宿主 guiNDB.db');
        const cursorOn = await getJson(`${inst.base}/api/route?host=cursor.sh`);
        assert.equal(cursorOn.data.route, 'direct', '非安全模式应急下普通 host 应判直连');
        assert.equal(cursorOn.data.emergencyDirect, true);
        const claudeOn = await getJson(`${inst.base}/api/route?host=claude.ai`);
        assert.equal(claudeOn.data.route, 'proxy');
        assert.equal(claudeOn.data.failClosed, true);
        assert.equal(claudeOn.data.failOpenAllowed, false);
        console.log('  ✓ 开启应急直连：幂等 apply 系统代理=10810、不覆盖原值备份、route/overview 立即反映');
      }

      {
        const opsBeforeOff = readFakeState(inst.stateFile).ops.length;
        const disabled = await getJson(`${inst.base}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ emergencyDirect: false }),
        });
        assert.equal(disabled.status, 200);
        assert.equal(disabled.data.settings.emergencyDirect, false);
        const offState = readFakeState(inst.stateFile);
        assert.equal(offState.proxy.enabled, true, '关闭应急不应关闭系统代理');
        assert.equal(offState.proxy.server, relayTarget, '关闭应急不应还原/改写系统代理');
        const newOps = offState.ops.slice(opsBeforeOff);
        assert.ok(
          !newOps.some((o) => o.op === 'del' || o.name === 'ProxyServer'),
          '关闭应急不应产生系统代理还原写入',
        );
        assert.equal(existsSync(inst.backupFile), true, '关闭应急应保留备份文件');
        assert.deepEqual(
          JSON.parse(readFileSync(inst.backupFile, 'utf8')),
          original,
          '关闭应急不应覆盖备份文件',
        );
        assert.equal((await getJson(`${inst.base}/api/ball`)).data.relay.running, true, '关闭应急不应停止中继');
        const cursorOff = await getJson(`${inst.base}/api/route?host=cursor.sh`);
        assert.equal(cursorOff.data.route, 'proxy', '关闭应急后恢复正常分流');
        assert.equal(cursorOff.data.emergencyDirect, false);
        console.log('  ✓ 关闭应急直连：恢复分流，不还原/不关闭系统代理、不停中继');
      }

      // 开启应急但 ensure 系统代理失败：不得返回成功；设置回滚、路由保持普通模式
      {
        const before = readFakeState(inst.stateFile);
        before.failNext = true;
        before.ops = [];
        const proxyBefore = { ...before.proxy };
        writeFileSync(inst.stateFile, JSON.stringify(before, null, 2), 'utf8');
        const failed = await getJson(`${inst.base}/api/settings`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ emergencyDirect: true }),
        });
        assert.equal(failed.status, 500, `ensure 失败时开启应急应返回 500，实际 ${failed.status}`);
        assert.equal(failed.data?.ok, false, 'ensure 失败时 /api/settings 不应返回 ok=true');
        assert.match(failed.data?.error ?? '', /开启应急直连失败/, '错误信息应明确说明开启应急失败');
        assert.match(failed.data?.error ?? '', /simulated system proxy failure/);
        const settingsAfterFail = await getJson(`${inst.base}/api/settings`);
        assert.equal(
          settingsAfterFail.data.settings.emergencyDirect,
          false,
          'ensure 失败后 emergencyDirect 不得持久化为 true',
        );
        const routeAfterFail = await getJson(`${inst.base}/api/route?host=cursor.sh`);
        assert.equal(routeAfterFail.data.route, 'proxy', 'ensure 失败后路由应恢复普通模式');
        assert.equal(routeAfterFail.data.emergencyDirect, false);
        const stateAfterFail = readFakeState(inst.stateFile);
        assert.equal(stateAfterFail.failNext ?? null, null, '失败注入应被消耗');
        assert.deepEqual(stateAfterFail.proxy, proxyBefore, 'ensure 首个写操作失败时不应改写系统代理');
        assert.equal(
          stateAfterFail.ops.filter((o) => o.op === 'backup-write').length,
          0,
          'ensure 失败不应重写备份',
        );
        assert.deepEqual(
          JSON.parse(readFileSync(inst.backupFile, 'utf8')),
          original,
          'ensure 失败不应覆盖原值备份',
        );
        console.log('  ✓ 开启应急 ensure 失败：返回 500、设置回滚、路由保持普通模式（不假报成功）');
      }

      // /api/shutdown 不还原系统代理、不清理备份/PID 标记
      await inst.stop();
      {
        const state = readFakeState(inst.stateFile);
        assert.equal(state.proxy.enabled, true, '面板退出后 ProxyEnable 应保持 1');
        assert.equal(state.proxy.server, relayTarget, '面板退出后系统代理应保持指向 10810');
        assert.ok(!state.ops.some((o) => o.op === 'del' && o.name === 'ProxyServer'), '退出不应删除/还原系统代理');
        assert.equal(existsSync(inst.backupFile), true, '非卸载退出应保留磁盘备份');
        const db = openStore(inst.dbFile);
        try {
          assert.deepEqual(JSON.parse(db.meta.get('proxy.original')), original, '非卸载退出应保留 SQLite 接管标记');
        } finally {
          db.close();
        }
        assert.equal(existsSync(inst.pidFile), false, '退出后仍应清理 PID 文件');
        console.log('  ✓ /api/shutdown：不还原系统代理、不清理备份/接管标记，ProxyEnable=1 + 10810 保持');
      }

      // 再次启动：模拟 V2RayN 改回 10808；启动只 apply，不覆盖备份
      {
        const state = readFakeState(inst.stateFile);
        state.proxy = { ...state.proxy, enabled: true, server: UPSTREAM, override: '<local>;v2rayn-rewrote', autoConfig: 'http://rewrite.pac' };
        state.ops = [];
        writeFileSync(inst.stateFile, JSON.stringify(state, null, 2), 'utf8');
        const restarted = await startPanel({
          tempRoot,
          label: 'nonsafe',
          safeMode: false,
          ports,
          geositeFile,
          initialProxy: state.proxy,
        });
        nonSafeInstances.push(restarted);
        await waitFor(
          () => readFakeState(restarted.stateFile).proxy.server === relayTarget,
          6000,
          '重启后幂等 apply 系统代理',
        );
        const after = readFakeState(restarted.stateFile);
        assert.equal(after.proxy.enabled, true);
        assert.equal(after.proxy.server, relayTarget);
        assert.equal(after.proxy.autoConfig, '', '再次启动 apply 应删除 PAC');
        assert.equal(after.ops.filter((o) => o.op === 'backup-write').length, 0, '再次启动不应重写备份');
        assert.deepEqual(
          JSON.parse(readFileSync(restarted.backupFile, 'utf8')),
          original,
          '再次启动不应覆盖原值备份（即使系统代理已被改回 10808）',
        );
        console.log('  ✓ 再次启动（系统代理被改回 10808）：只 apply 到 10810，不覆盖原值备份');
      }
    }

    console.log('\n隔离面板 /api/route、设置页与常驻系统代理冒烟通过 ✅');
  } catch (err) {
    const outputs = [];
    if (safe?.getStdout() || safe?.getStderr()) {
      outputs.push(`--- safe stdout ---\n${safe.getStdout()}\n--- safe stderr ---\n${safe.getStderr()}`);
    }
    for (const inst of nonSafeInstances) {
      if (inst.getStdout() || inst.getStderr()) {
        outputs.push(`--- nonsafe stdout ---\n${inst.getStdout()}\n--- nonsafe stderr ---\n${inst.getStderr()}`);
      }
    }
    if (outputs.length) console.error(outputs.join('\n'));
    throw err;
  } finally {
    if (safe && safe.child.exitCode === null) {
      safe.child.kill();
      await sleep(200);
    }
    for (const inst of nonSafeInstances) {
      if (inst.child.exitCode === null) {
        inst.child.kill();
        await sleep(200);
      }
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n隔离面板冒烟失败 ❌', err);
  process.exit(1);
});
