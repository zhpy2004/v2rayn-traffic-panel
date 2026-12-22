/**
 * A2 离线/本地冒烟（不触碰真实面板 8787/10810、真实注册表、真实 V2RayN 与真实 data）：
 * 用临时数据库/临时 PID 文件 + 随机回环端口启动真实 server.js（TRAFFIC_SAFE_MODE=1），验证：
 *  - /api/route?host=claude.ai 返回 route=proxy、failClosed=true、failOpenAllowed=false
 *  - /api/settings 返回 settings.routing.failClosedDomains，/api/overview 返回 routing.failClosedDomains
 *  - 设置页（无头 Edge，若本机可用）可查看、编辑并保存「绝不直连域名」，保存后立即对 /api/route 生效
 *  - 直接 POST /api/settings 也可保存规范化列表并改变 fail-open 判定
 *  - 安全模式下 /api/proxy 写操作被拒绝（返回 403，不写注册表）
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const CLAUDE_DEFAULTS = ['anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com', 'claudemcpcontent.com'];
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

async function testSettingsPageWithBrowser(base, edgePath, tempRoot, ports) {
  if (!edgePath) {
    console.log('  - 未找到 Edge，跳过无头浏览器设置页冒烟（HTTP 静态与 API 检查已通过）');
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
    return true;
  } finally {
    client?.close();
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  }
}

async function main() {
  const tempRoot = mkdtempSync(join(tmpdir(), 'v2rayn-server-smoke-'));
  const excluded = [8787, 10810];
  const httpPort = await getFreePort(excluded);
  const relayPort = await getFreePort([...excluded, httpPort]);
  const deadPort = await getFreePort([...excluded, httpPort, relayPort]);
  const cdpPortReserve = await getFreePort([...excluded, httpPort, relayPort, deadPort]);
  const dbFile = join(tempRoot, 'traffic.db');
  const pidFile = join(tempRoot, 'panel.pid');
  const base = `http://127.0.0.1:${httpPort}`;

  const env = {
    ...process.env,
    TRAFFIC_PORT: String(httpPort),
    TRAFFIC_RELAY_PORT: String(relayPort),
    TRAFFIC_UPSTREAM_HOST: '127.0.0.1',
    TRAFFIC_UPSTREAM_PORT: String(deadPort),
    TRAFFIC_BIND: '127.0.0.1',
    TRAFFIC_DB: dbFile,
    TRAFFIC_PID_FILE: pidFile,
    TRAFFIC_SAFE_MODE: '1',
    TRAFFIC_AUTO_CAPTURE: '0',
    TRAFFIC_OPEN: '0',
    GEOSITE_PATH: '',
  };
  delete env.TRAFFIC_DEBUG;

  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', join(ROOT, 'src', 'server.js')],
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

  try {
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
      throw new Error(`隔离面板未就绪: exit=${child.exitCode} stdout=${stdout} stderr=${stderr}`);
    }
    assert.equal(existsSync(pidFile), true, '临时 PID 文件应写入临时目录而不是真实 data');
    console.log(`  ✓ 隔离面板已启动: http=${httpPort} relay=${relayPort} db=${dbFile}`);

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

    // --- 静态页面资源 ---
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
      console.log('  ✓ 设置页静态资源包含绝不直连域名输入框与 /api/settings 保存逻辑');
    }

    // --- 安全模式禁用系统代理写操作 ---
    {
      const blocked = await getJson(`${base}/api/proxy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'capture' }),
      });
      assert.equal(blocked.status, 403, '安全模式应拒绝 /api/proxy 写操作');
      assert.equal(blocked.data.ok, false);
      console.log('  ✓ 安全模式：/api/proxy 系统代理操作返回 403（不会写真实注册表）');
    }

    // --- 设置页冒烟（真实无头 Edge） ---
    await testSettingsPageWithBrowser(
      base,
      findEdge(),
      tempRoot,
      [httpPort, relayPort, deadPort, cdpPortReserve],
    );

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

    // --- 关闭临时面板并确认清理 PID ---
    try {
      await fetch(`${base}/api/shutdown`, { method: 'POST' });
    } catch {
      /* 已退出 */
    }
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(4000)]);
    if (child.exitCode === null) child.kill();
    assert.equal(existsSync(pidFile), false, '退出后应清理临时 PID 文件');
    console.log('  ✓ 临时面板已关闭并清理 PID 文件');

    console.log('\n隔离面板 /api/route 与设置页冒烟通过 ✅');
  } catch (err) {
    if (stdout || stderr) {
      console.error(`--- server stdout ---\n${stdout}\n--- server stderr ---\n${stderr}`);
    }
    throw err;
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await sleep(200);
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('\n隔离面板冒烟失败 ❌', err);
  process.exit(1);
});
