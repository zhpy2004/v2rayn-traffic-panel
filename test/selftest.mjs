/**
 * 自检：不依赖 V2RayN，用本地假 SOCKS5 上游 + 回显服务器验证中转的
 * SOCKS5 / HTTP CONNECT / 普通 HTTP 三条路径与字节计数。
 */
import net from 'node:net';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TrafficRelay } from '../src/relay.js';
import { Router } from '../src/router.js';
import { normalizeRouting, readSettings, writeSettings } from '../src/settings.js';
import { openStore } from '../src/store.js';

const ECHO_PORT = 18801;
const SOCKS_PORT = 18802;
const RELAY_PORT = 18803;
const HTTP_PORT = 18804;

let echoConnections = 0;

function startEcho(port) {
  const server = net.createServer((socket) => {
    echoConnections += 1;
    socket.on('data', (chunk) => socket.write(chunk));
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

function startHttp(port) {
  const server = net.createServer((socket) => {
    socket.once('data', () => {
      const body = 'hello-from-origin';
      socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

/** 最小可用的 SOCKS5 服务端，充当 V2RayN 的 10808 */
function startFakeSocks(port) {
  const server = net.createServer((client) => {
    let stage = 'greet';
    let buf = Buffer.alloc(0);
    client.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greet') {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        buf = buf.subarray(2 + n);
        client.write(Buffer.from([5, 0]));
        stage = 'request';
        handle();
        return;
      }
      handle();
    });
    client.on('error', () => {});

    function handle() {
      if (stage !== 'request' || buf.length < 5) return;
      const atyp = buf[3];
      let host;
      let offset;
      if (atyp === 1) {
        if (buf.length < 10) return;
        host = [...buf.subarray(4, 8)].join('.');
        offset = 8;
      } else if (atyp === 3) {
        const len = buf[4];
        if (buf.length < 5 + len + 2) return;
        host = buf.subarray(5, 5 + len).toString();
        offset = 5 + len;
      } else {
        client.destroy();
        return;
      }
      const targetPort = buf.readUInt16BE(offset);
      buf = buf.subarray(offset + 2);
      stage = 'pipe';
      const upstream = net.connect({ host, port: targetPort }, () => {
        client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
        if (buf.length) upstream.write(buf);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
    }
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

function socksHandshake(socket, host, port) {
  return new Promise((resolve, reject) => {
    let stage = 'greet';
    let buf = Buffer.alloc(0);
    socket.on('error', reject);
    socket.write(Buffer.from([5, 1, 0]));
    socket.on('data', function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greet') {
        if (buf.length < 2) return;
        buf = buf.subarray(2);
        const name = Buffer.from(host);
        const req = Buffer.alloc(5 + name.length + 2);
        req[0] = 5;
        req[1] = 1;
        req[3] = 3;
        req[4] = name.length;
        name.copy(req, 5);
        req.writeUInt16BE(port, 5 + name.length);
        socket.write(req);
        stage = 'reply';
        return;
      }
      if (buf.length >= 10) {
        socket.off('data', onData);
        const code = buf[1];
        const rest = buf.subarray(10);
        if (rest.length) socket.unshift(rest);
        resolve({ code });
      }
    });
  });
}

/** 原始代理请求：连接本地面板中转、发送请求并按选项读回响应文本 */
function rawProxyAttempt(relayPort, request, { stopAtHead = false, timeoutMs = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port: relayPort });
    let data = '';
    let settled = false;
    let connected = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(data);
    };
    socket.on('error', (err) => {
      if (settled) return;
      settled = true;
      if (connected) resolve(data);
      else reject(err);
    });
    if (timeoutMs > 0) socket.setTimeout(timeoutMs, () => socket.destroy());
    socket.once('connect', () => {
      connected = true;
      socket.write(request);
    });
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1');
      if (stopAtHead && (data.includes('\r\n\r\n') || data.length > 4096)) finish();
    });
    socket.once('close', finish);
  });
}

function httpConnectAttempt(relayPort, host, targetPort) {
  return rawProxyAttempt(
    relayPort,
    `CONNECT ${host}:${targetPort} HTTP/1.1\r\nHost: ${host}:${targetPort}\r\n\r\n`,
    { stopAtHead: true },
  );
}

function plainHttpAttempt(relayPort, host, targetPort) {
  return rawProxyAttempt(
    relayPort,
    `GET http://${host}:${targetPort}/hello HTTP/1.1\r\nHost: ${host}:${targetPort}\r\n\r\n`,
    { timeoutMs: 2000 },
  );
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, timeout = 2000) {
  const started = Date.now();
  while (!fn()) {
    if (Date.now() - started > timeout) throw new Error('waitFor timeout');
    await wait(20);
  }
}

async function getFreePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** 生成最小 geosite.dat，用于验证分类规则优先级 */
function buildGeosite(sites) {
  const varint = (n) => {
    const out = [];
    let v = n;
    while (v > 0x7f) {
      out.push((v & 0x7f) | 0x80);
      v = Math.floor(v / 128);
    }
    out.push(v);
    return Buffer.from(out);
  };
  const fieldBytes = (num, buf) => Buffer.concat([varint((num << 3) | 2), varint(buf.length), buf]);
  const domainMsg = (value) => Buffer.concat([Buffer.from([0x08, 2]), fieldBytes(2, Buffer.from(value, 'utf8'))]);
  const siteMsg = (code, domains) =>
    Buffer.concat([fieldBytes(1, Buffer.from(code, 'utf8')), ...domains.map((d) => fieldBytes(2, domainMsg(d)))]);
  return Buffer.concat(Object.entries(sites).map(([code, domains]) => fieldBytes(1, siteMsg(code, domains))));
}

const CLAUDE_DEFAULTS = ['anthropic.com', 'claude.ai', 'claude.com', 'claudeusercontent.com', 'claudemcpcontent.com'];

async function testRoutingSettings() {
  // 空设置与旧设置（缺少 failClosedDomains）自动补齐默认保护列表
  const meta = new Map();
  const fakeStore = { meta: { get: (k) => meta.get(k) ?? null, set: (k, v) => meta.set(k, v) } };
  assert.deepEqual(readSettings(fakeStore).routing.failClosedDomains, CLAUDE_DEFAULTS, '空设置应带默认保护列表');

  meta.set(
    'settings',
    JSON.stringify({
      ballEnabled: true,
      routing: { enabled: true, failOpen: true, directCategories: ['cn'], directDomains: [], proxyDomains: ['claude.ai'] },
    }),
  );
  assert.deepEqual(readSettings(fakeStore).routing.failClosedDomains, CLAUDE_DEFAULTS, '旧设置缺少字段应补齐默认保护列表');

  // 规范化：trim、小写、去重、丢弃非法项
  const normalized = normalizeRouting({
    failClosedDomains: [' Anthropic.COM ', '*.claude.ai', 'anthropic.com', 'bad domain', 'http://x', '', 42],
  });
  assert.deepEqual(normalized.failClosedDomains, ['anthropic.com', '*.claude.ai'], '保护域名列表规范化不符');

  // 经设置存储保存并重新打开数据库后仍持久化
  const dir = mkdtempSync(join(tmpdir(), 'v2rayn-selftest-'));
  try {
    const dbFile = join(dir, 'self.db');
    const db1 = openStore(dbFile);
    const saved = writeSettings(db1, {
      routing: {
        enabled: true,
        failOpen: true,
        failClosedDomains: [' Claude.AI ', '*.Example.COM', 'not valid', 'claude.ai'],
      },
    });
    assert.deepEqual(saved.routing.failClosedDomains, ['claude.ai', '*.example.com'], '保存后的保护域名不符');
    db1.close();

    const db2 = openStore(dbFile);
    assert.deepEqual(readSettings(db2).routing.failClosedDomains, ['claude.ai', '*.example.com'], '保护域名未持久化');
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 路由优先级与 fail-open 策略
  const geoDir = mkdtempSync(join(tmpdir(), 'v2rayn-geosite-'));
  try {
    const geosite = join(geoDir, 'geosite.dat');
    writeFileSync(
      geosite,
      buildGeosite({
        CN: ['claude.ai', 'cn-example.test'],
        PRIVATE: ['lan.test'],
        GOOGLE: ['google.test'],
      }),
    );
    const router = new Router();
    const status = router.configure({
      routing: {
        enabled: true,
        failOpen: true,
        geositePath: geosite,
        directCategories: ['cn', 'private'],
        proxyCategories: ['google'],
        directDomains: ['claude.ai', 'direct.example'],
        proxyDomains: ['claude.ai', 'cursor.sh'],
        failClosedDomains: CLAUDE_DEFAULTS,
      },
    });
    assert.deepEqual(status.failClosedDomains, CLAUDE_DEFAULTS, '路由状态应包含保护域名列表');
    assert.equal(router.decide('claude.ai'), 'proxy', '保护域名应强制代理');
    assert.equal(router.decide('claude.ai'), 'proxy', '直连域名/直连分类不能覆盖保护域名');
    assert.equal(router.canFailOpen('claude.ai'), false, '保护域名不允许 fail-open');
    assert.deepEqual(
      router.failOpenDecision('claude.ai'),
      { allowed: false, reason: 'protected-domain' },
      '保护域名拒绝 fail-open 的原因应为 protected-domain',
    );
    assert.equal(router.decide('API.Anthropic.COM.'), 'proxy', '保护域名匹配应忽略大小写与尾点');
    assert.equal(router.canFailOpen('API.Anthropic.COM.'), false, '保护域名 fail-open 策略应忽略大小写与尾点');
    assert.equal(router.decide('claude.ai:443'), 'proxy', '保护域名匹配应忽略端口');
    assert.equal(router.isFailClosed('claude.ai:443'), true, '保护域名匹配应忽略端口');
    assert.equal(router.canFailOpen('sub.claude.ai'), false, '保护域名子域不允许 fail-open');
    assert.equal(router.decide('cursor.sh'), 'proxy', '普通代理域名仍走代理');
    assert.equal(router.isFailClosed('cursor.sh'), false, '普通代理域名不命中保护');
    assert.equal(router.canFailOpen('cursor.sh'), true, '普通代理域名沿用全局 failOpen');
    assert.deepEqual(
      router.failOpenDecision('cursor.sh'),
      { allowed: true, reason: 'allowed' },
      '普通域名允许 fail-open 的原因应为 allowed',
    );
    assert.equal(router.decide('www.cn-example.test'), 'direct', 'cn 直连分类保持不变');
    assert.equal(router.decide('foo.lan.test'), 'direct', 'private 直连分类保持不变');
    assert.equal(router.decide('direct.example'), 'direct', '直连域名保持不变');

    // 全局 failOpen 关闭时同样作用于普通域名
    router.configure({
      routing: {
        enabled: true,
        failOpen: false,
        geositePath: geosite,
        directCategories: ['cn', 'private'],
        proxyCategories: ['google'],
        directDomains: ['direct.example'],
        proxyDomains: ['cursor.sh'],
        failClosedDomains: CLAUDE_DEFAULTS,
      },
    });
    assert.equal(router.isFailClosed('claude.ai'), true);
    assert.equal(router.canFailOpen('claude.ai'), false, '全局 failOpen 关闭时保护域名仍不允许');
    assert.equal(router.canFailOpen('cursor.sh'), false, '普通域名应反映全局 failOpen=false');
    assert.deepEqual(
      router.failOpenDecision('cursor.sh'),
      { allowed: false, reason: 'fail-open-disabled' },
      '全局 failOpen 关闭时普通域名拒绝原因应为 fail-open-disabled',
    );
    assert.deepEqual(
      router.failOpenDecision('claude.ai'),
      { allowed: false, reason: 'protected-domain' },
      '保护域名优先报告 protected-domain 而非全局开关',
    );

    // 分流总开关关闭时保护域名仍强制代理且不允许 fail-open
    router.configure({
      routing: { enabled: false, failOpen: true, failClosedDomains: CLAUDE_DEFAULTS },
    });
    assert.equal(router.decide('claude.ai'), 'proxy', 'routing.enabled=false 时保护域名仍走代理');
    assert.equal(router.isFailClosed('claude.ai'), true, 'routing.enabled=false 时仍命中保护');
    assert.equal(router.canFailOpen('claude.ai'), false, 'routing.enabled=false 时保护域名仍禁止 fail-open');
    assert.equal(router.decide('example.org'), 'proxy', 'routing.enabled=false 时普通域名仍走代理');
    assert.equal(router.canFailOpen('example.org'), true, 'routing.enabled=false 时普通域名仍反映全局 failOpen');

    // 旧设置/未规范化设置直接配置给 Router 时也应有默认保护与规范化
    router.configure({
      routing: { enabled: true, failOpen: true, directDomains: ['claude.ai'] },
    });
    assert.equal(router.isFailClosed('claude.ai'), true, 'Router 应对缺少 failClosedDomains 的设置使用默认保护');
    assert.equal(router.decide('claude.ai'), 'proxy', '旧设置下保护域名不能被 directDomains 覆盖');
    assert.equal(router.canFailOpen('claude.ai'), false, '旧设置下保护域名仍禁止 fail-open');

    router.configure({
      routing: { enabled: true, failOpen: true, failClosedDomains: [' Claude.AI ', 'bad domain', '*.EXAMPLE.org'] },
    });
    assert.deepEqual(
      router.status().failClosedDomains,
      ['claude.ai', '*.example.org'],
      'Router 应对未规范化的保护域名列表做 trim/小写/丢弃非法项',
    );
    assert.equal(router.isFailClosed('sub.claude.ai'), true);

    // 自定义通配保护规则
    router.configure({ routing: { enabled: true, failOpen: true, failClosedDomains: ['*.example.org'] } });
    assert.equal(router.isFailClosed('a.example.org'), true);
    assert.equal(router.isFailClosed('example.org'), true);
    assert.equal(router.isFailClosed('badexample.org'), false);
  } finally {
    rmSync(geoDir, { recursive: true, force: true });
  }
  console.log('  ✓ 路由/设置：默认保护列表、规范化、持久化、优先级与 fail-open 策略');
}

async function testFailClosedRelay() {
  const downPort = await getFreePort();
  const relayPort = await getFreePort();
  const router = new Router();
  const debugEvents = [];
  const records = [];
  let probeCalls = 0;

  const configure = ({
    enabled = true,
    failOpen = true,
    directDomains = ['127.0.0.1'],
    proxyDomains = [],
    failClosedDomains = ['127.0.0.1', 'claude.ai'],
  } = {}) => {
    router.configure({
      routing: {
        enabled,
        failOpen,
        geositePath: '',
        directCategories: [],
        proxyCategories: [],
        directDomains,
        proxyDomains,
        failClosedDomains,
      },
    });
  };

  const testRelay = new TrafficRelay({
    port: relayPort,
    upstreamHost: '127.0.0.1',
    upstreamPort: downPort,
    decideRoute: (host) => router.decide(host),
    failOpen: (host) => router.canFailOpen(host),
    failOpenReason: (host) => router.failOpenDecision(host).reason,
    probeUpstream: async () => {
      probeCalls += 1;
      return false;
    },
  });
  testRelay.on('conn', (rec) => records.push(rec));
  testRelay.on('debug', (info) => debugEvents.push(info));

  await testRelay.start();
  try {
    // 1. 保护域名同时出现在 directDomains，上游不可达：三种入口都失败且不直连
    configure();
    assert.equal(router.decide('127.0.0.1'), 'proxy', '保护域名应覆盖 directDomains');
    assert.equal(router.canFailOpen('127.0.0.1'), false, '保护域名不允许 fail-open');
    const baselineConnections = echoConnections;
    probeCalls = 0;
    debugEvents.length = 0;

    const socks = net.connect({ host: '127.0.0.1', port: relayPort });
    await new Promise((resolve) => socks.once('connect', resolve));
    const socksRes = await socksHandshake(socks, '127.0.0.1', ECHO_PORT);
    assert.equal(socksRes.code, 5, `保护域名 SOCKS5 应返回失败，实际 code=${socksRes.code}`);
    socks.destroy();

    const connectHead = await httpConnectAttempt(relayPort, '127.0.0.1', ECHO_PORT);
    assert.match(connectHead, /^HTTP\/1\.1 502\b/, `保护域名 CONNECT 应返回 502: ${connectHead.slice(0, 60)}`);

    const plainData = await plainHttpAttempt(relayPort, '127.0.0.1', ECHO_PORT);
    assert.doesNotMatch(plainData, /hello|127\.0\.0\.1/, '保护域名普通 HTTP 不应获得源站响应');

    await waitFor(() => records.length >= 3);
    assert.equal(echoConnections, baselineConnections, '保护域名失败时不得直连源站');
    assert.equal(probeCalls, 0, '保护域名失败时不应探测上游是否可用');
    for (const proto of ['socks5', 'http-connect', 'http']) {
      const rec = records.find((r) => r.proto === proto && r.host === '127.0.0.1');
      assert.ok(rec, `保护域名 ${proto} 连接未被记录`);
      assert.equal(rec.route, 'proxy', `保护域名 ${proto} 失败记录应为 route=proxy`);
      assert.equal(rec.up, 0, `保护域名 ${proto} 上行应为 0`);
      assert.equal(rec.down, 0, `保护域名 ${proto} 下行应为 0`);
    }
    assert.ok(
      debugEvents.some(
        (e) =>
          e.reason === 'fail-closed' &&
          e.cause === 'protected-domain' &&
          /fail-closed/i.test(e.message ?? '') &&
          /protected/i.test(e.message ?? ''),
      ),
      '应有 reason=fail-closed、cause=protected-domain 的调试事件',
    );
    console.log('  ✓ fail-closed：保护域名上游不可达时 SOCKS5/CONNECT/HTTP 失败且不直连、记录 route=proxy 0 字节');

    // 2. routing.enabled=false 时保护域名仍失败且不直连
    configure({ enabled: false });
    const beforeDisabled = echoConnections;
    const beforeDisabledProbe = probeCalls;
    const beforeDisabledRecords = records.length;
    const disabledSocks = net.connect({ host: '127.0.0.1', port: relayPort });
    await new Promise((resolve) => disabledSocks.once('connect', resolve));
    const disabledRes = await socksHandshake(disabledSocks, '127.0.0.1', ECHO_PORT);
    assert.equal(disabledRes.code, 5, 'routing.enabled=false 时保护域名仍应失败');
    disabledSocks.destroy();
    await waitFor(() => records.length > beforeDisabledRecords);
    assert.equal(echoConnections, beforeDisabled, 'routing.enabled=false 时保护域名也不得直连');
    assert.equal(probeCalls, beforeDisabledProbe, 'routing.enabled=false 时保护域名也不应探测上游');
    const disabledRec = records[records.length - 1];
    assert.equal(disabledRec.route, 'proxy');
    assert.equal(disabledRec.up, 0);
    assert.equal(disabledRec.down, 0);
    console.log('  ✓ fail-closed：routing.enabled=false 时保护域名仍不允许 fail-open');

    // 3. 普通代理域名上游不可达 + failOpen=true：仍回退直连并成功回显
    configure({ failClosedDomains: ['claude.ai'], directDomains: [], proxyDomains: ['127.0.0.1'] });
    assert.equal(router.decide('127.0.0.1'), 'proxy');
    assert.equal(router.canFailOpen('127.0.0.1'), true);
    const beforeOpenConnections = echoConnections;
    probeCalls = 0;
    const openSocks = net.connect({ host: '127.0.0.1', port: relayPort });
    await new Promise((resolve) => openSocks.once('connect', resolve));
    const openRes = await socksHandshake(openSocks, '127.0.0.1', ECHO_PORT);
    assert.equal(openRes.code, 0, '普通代理域名 fail-open 应成功建立连接');
    const payload = Buffer.from('fail-open-echo');
    const received = [];
    openSocks.on('data', (chunk) => received.push(chunk));
    openSocks.write(payload);
    await waitFor(() => Buffer.concat(received).length >= payload.length);
    assert.equal(Buffer.concat(received).toString(), payload.toString(), 'fail-open 直连回显不符');
    openSocks.destroy();
    await waitFor(() => records.some((r) => r.proto === 'socks5' && r.host === '127.0.0.1' && r.route === 'direct' && r.up > 0));
    assert.ok(echoConnections > beforeOpenConnections, '普通代理域名 fail-open 应直连源站');
    assert.equal(probeCalls, 1, '普通代理域名失败时应探测上游确认不可用');
    assert.ok(
      debugEvents.some((e) => /fail-open to direct/i.test(e.message ?? '')),
      '应记录 fail-open 到直连的调试日志',
    );
    console.log('  ✓ fail-open：普通代理域名上游不可达时仍回退直连成功');

    // 4. 全局 failOpen=false 时普通代理域名拒绝 fail-open：原因与保护域名区分
    configure({
      failOpen: false,
      failClosedDomains: ['claude.ai'],
      directDomains: [],
      proxyDomains: ['127.0.0.1'],
    });
    assert.equal(router.decide('127.0.0.1'), 'proxy');
    assert.equal(router.canFailOpen('127.0.0.1'), false);
    assert.deepEqual(router.failOpenDecision('127.0.0.1'), { allowed: false, reason: 'fail-open-disabled' });
    const beforeDisabledOpenConnections = echoConnections;
    const beforeDisabledOpenRecords = records.length;
    probeCalls = 0;
    debugEvents.length = 0;
    const closedOpenSocks = net.connect({ host: '127.0.0.1', port: relayPort });
    await new Promise((resolve) => closedOpenSocks.once('connect', resolve));
    const closedOpenRes = await socksHandshake(closedOpenSocks, '127.0.0.1', ECHO_PORT);
    assert.equal(closedOpenRes.code, 5, '全局 failOpen=false 时普通代理域名也应失败');
    closedOpenSocks.destroy();
    await waitFor(() => records.length > beforeDisabledOpenRecords);
    assert.equal(echoConnections, beforeDisabledOpenConnections, '全局 failOpen=false 时不得直连源站');
    assert.equal(probeCalls, 0, '全局 failOpen=false 时不应探测上游');
    const closedOpenRec = records[records.length - 1];
    assert.equal(closedOpenRec.route, 'proxy');
    assert.equal(closedOpenRec.up, 0);
    assert.equal(closedOpenRec.down, 0);
    assert.ok(
      debugEvents.some(
        (e) =>
          e.reason === 'fail-closed' &&
          e.cause === 'fail-open-disabled' &&
          /fail-open disabled/i.test(e.message ?? '') &&
          !/protected/i.test(e.message ?? ''),
      ),
      '全局 failOpen=false 应给出 cause=fail-open-disabled 且不冒充 protected 的调试事件',
    );
    console.log('  ✓ fail-closed：全局 failOpen=false 拒绝原因与保护域名区分');
  } finally {
    await testRelay.stop();
  }
}

async function main() {
  const echo = await startEcho(ECHO_PORT);
  const httpOrigin = await startHttp(HTTP_PORT);
  const fakeSocks = await startFakeSocks(SOCKS_PORT);
  const relay = new TrafficRelay({
    port: RELAY_PORT,
    upstreamHost: '127.0.0.1',
    upstreamPort: SOCKS_PORT,
  });
  await relay.start();

  const records = [];
  relay.on('conn', (rec) => records.push(rec));

  // --- 1. SOCKS5 ---
  {
    const socket = net.connect({ host: '127.0.0.1', port: RELAY_PORT });
    await new Promise((r) => socket.once('connect', r));
    await socksHandshake(socket, '127.0.0.1', ECHO_PORT);
    const payload = Buffer.alloc(1024, 0x41);
    let received = 0;
    socket.on('data', (chunk) => {
      received += chunk.length;
    });
    socket.write(payload);
    await wait(250);
    socket.end();
    await wait(150);
    assert.equal(received, payload.length, 'socks5 回显长度不符');
    const rec = records.find((r) => r.proto === 'socks5');
    assert.ok(rec, 'socks5 连接未被记录');
    assert.ok(rec.up >= payload.length, `socks5 上行计数偏小: ${rec.up}`);
    assert.ok(rec.down >= payload.length, `socks5 下行计数偏小: ${rec.down}`);
    console.log(`  ✓ SOCKS5    host=${rec.host}:${rec.port} up=${rec.up} down=${rec.down}`);
  }

  // --- 2. HTTP CONNECT ---
  {
    const socket = net.connect({ host: '127.0.0.1', port: RELAY_PORT });
    await new Promise((r) => socket.once('connect', r));
    socket.write(`CONNECT 127.0.0.1:${ECHO_PORT} HTTP/1.1\r\nHost: 127.0.0.1:${ECHO_PORT}\r\n\r\n`);
    let head = Buffer.alloc(0);
    await new Promise((resolve) => {
      socket.on('data', function onHead(chunk) {
        head = Buffer.concat([head, chunk]);
        const idx = head.indexOf('\r\n\r\n');
        if (idx >= 0) {
          socket.off('data', onHead);
          socket.unshift(head.subarray(idx + 4));
          resolve();
        }
      });
    });
    assert.match(head.toString('latin1'), /^HTTP\/1\.1 200/);
    const payload = Buffer.alloc(2048, 0x42);
    let received = 0;
    socket.on('data', (chunk) => {
      received += chunk.length;
    });
    socket.write(payload);
    await wait(250);
    socket.end();
    await wait(150);
    assert.equal(received, payload.length, 'http-connect 回显长度不符');
    const rec = records.find((r) => r.proto === 'http-connect');
    assert.ok(rec, 'http-connect 连接未被记录');
    assert.ok(rec.down >= payload.length, `http-connect 下行计数偏小: ${rec.down}`);
    console.log(`  ✓ CONNECT   host=${rec.host}:${rec.port} up=${rec.up} down=${rec.down}`);
  }

  // --- 3. 普通 HTTP 代理 ---
  {
    const socket = net.connect({ host: '127.0.0.1', port: RELAY_PORT });
    await new Promise((r) => socket.once('connect', r));
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1');
    });
    socket.write(`GET http://127.0.0.1:${HTTP_PORT}/hello HTTP/1.1\r\nHost: 127.0.0.1:${HTTP_PORT}\r\n\r\n`);
    await wait(300);
    socket.end();
    await wait(150);
    assert.match(data, /hello-from-origin/, '普通 HTTP 代理响应不正确');
    const rec = records.find((r) => r.proto === 'http');
    assert.ok(rec, '普通 http 连接未被记录');
    assert.ok(rec.up > 0 && rec.down > 0, 'http 计数为 0');
    console.log(`  ✓ HTTP      host=${rec.host}:${rec.port} up=${rec.up} down=${rec.down}`);
  }

  await testRoutingSettings();
  await testFailClosedRelay();

  await relay.stop();
  echo.close();
  httpOrigin.close();
  fakeSocks.close();
  console.log('\n全部自检通过 ✅');
}

main().catch((err) => {
  console.error('\n自检失败 ❌', err);
  process.exit(1);
});
