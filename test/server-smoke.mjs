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

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const FAKE_IO = pathToFileURL(join(ROOT, 'test', 'fake-system-proxy-io.mjs')).href;
const CLAUDE_DEFAULTS = ['anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com', 'claudemcpcontent.com'];
const UPSTREAM = '127.0.0.1:10808';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

async function waitFor(fn, timeout = 6000, label = 'waitFor') {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`${label} timeout`);
    await sleep(120);
  }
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

    // 首页：旧控制按钮已移除，只读状态胶囊保留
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
      })`);
      home = JSON.parse(raw);
      if (home.ready === 'complete' && home.hint && home.hint !== '读取中…' && home.proxyDesc !== '读取中…') break;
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
    console.log('  ✓ 首页（无头 Edge）：无旧控制按钮，只读状态胶囊与提示保留');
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
      assert.equal('routing' in res.data, false, 'GET /api/settings 顶层只有 settings，不直接暴露 routing');

      const overview = await getJson(`${base}/api/overview`);
      assert.equal(overview.status, 200);
      assert.deepEqual(overview.data.routing.failClosedDomains, CLAUDE_DEFAULTS);
      assert.deepEqual(overview.data.settings.routing.failClosedDomains, CLAUDE_DEFAULTS);
      assert.equal(overview.data.status.proxy.enabled, false, '安全模式不应读取真实系统代理');
      console.log('  ✓ /api/settings 返回 settings.routing.failClosedDomains；/api/overview 返回顶层 routing.failClosedDomains');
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

      const appJs = await fetch(`${base}/app.js`);
      assert.equal(appJs.status, 200);
      const appText = await appJs.text();
      assert.doesNotMatch(appText, /\/api\/relay/, '首页脚本不应再调用 /api/relay');
      assert.doesNotMatch(appText, /\/api\/proxy/, '首页脚本不应再调用 /api/proxy');
      assert.doesNotMatch(appText, /接管系统代理|停止中继|启动中继/, '首页脚本不应再保留旧控制文案');
      console.log('  ✓ 首页/设置页静态资源：旧控制按钮与接口调用已移除，只读状态胶囊保留');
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

    // --- 关闭安全模式临时面板并确认清理 PID ---
    await safe.stop();
    assert.equal(existsSync(safe.pidFile), false, '退出后应清理临时 PID 文件');
    safe = null;
    console.log('  ✓ 安全模式临时面板已关闭并清理 PID 文件');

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
