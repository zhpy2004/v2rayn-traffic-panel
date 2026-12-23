/**
 * 系统代理重新接管守卫自检（离线，不读写真实注册表、不启动真实面板/看护）。
 *
 * 用假的 store / readProxy / recapture 驱动真实的守卫逻辑，覆盖：
 *  1. 已接管（有 proxy.original）+ 系统代理被改回 10808 → 自动重新接管到 10810
 *  2. 未接管（无备份，如卸载后）→ 不读取也不改写系统代理
 *  3. 接管标记被清除（卸载还原）→ 不再抢回
 *  4. 系统代理关闭 / 指向其他地址 → 不改写
 *  5. 定时轮询
 *  6. 注入 isCaptured 回调（守卫不直接读 store.meta）
 *  7. suspend/resume：还原期间暂停守卫，不在窗口期抢回
 *  8. 还原与守卫竞态：慢速 notify 前先删除接管标记，in-flight 检查不再重新接管
 *  9. stop 后 in-flight 检查也不会重新接管
 * 10. 守卫重接管只 apply，不覆盖接管前备份
 */
import assert from 'node:assert/strict';
import { createProxyGuard, PROXY_GUARD_INTERVAL_MS } from '../src/proxyguard.js';
import { restoreSystemProxy } from '../src/systemproxy.js';

const UPSTREAM = '127.0.0.1:10808';
const RELAY = '127.0.0.1:10810';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeHarness({ backup = true, enabled = true, server = UPSTREAM } = {}) {
  const meta = new Map();
  if (backup) meta.set('proxy.original', JSON.stringify({ enabled: true, server: UPSTREAM, override: '' }));
  const store = {
    meta: {
      get: (key) => (meta.has(key) ? meta.get(key) : null),
      set: (key, value) => meta.set(key, value),
      del: (key) => meta.delete(key),
    },
  };
  const proxy = { enabled, server, override: '' };
  const state = { reads: 0, recaptures: [] };
  const logs = [];
  const guard = createProxyGuard({
    store,
    upstream: UPSTREAM,
    readProxy: async () => {
      state.reads += 1;
      return { ...proxy };
    },
    recapture: async () => {
      state.recaptures.push({ ...proxy });
      proxy.enabled = true;
      proxy.server = RELAY;
      // 幂等重接管不覆盖接管前备份（与 applyCapture 行为一致）
    },
    intervalMs: 20,
    log: (message) => logs.push(message),
  });
  return { store, meta, proxy, state, logs, guard };
}

async function main() {
  assert.equal(PROXY_GUARD_INTERVAL_MS, 8000, '守卫默认间隔应为 8 秒');

  // --- 1. 已接管 + 被改回 10808 → 自动重新接管 ---
  {
    const h = makeHarness();
    await h.guard.check();
    assert.equal(h.state.recaptures.length, 1, '改回 10808 后应立即重新接管');
    assert.equal(h.state.recaptures[0].server, UPSTREAM);
    assert.equal(h.proxy.server, RELAY, '重新接管后系统代理应指向面板中转');
    assert.equal(
      JSON.parse(h.meta.get('proxy.original')).server,
      UPSTREAM,
      '守卫重接管不应覆盖接管前备份',
    );
    assert.ok(h.logs.some((m) => m.includes('重新接管')), '应记录重新接管日志');
    // 已经接管到 10810 后继续轮询不应重复触发
    await h.guard.check();
    assert.equal(h.state.recaptures.length, 1, '指向面板后不应重复接管');
    h.guard.stop();
    console.log('  ✓ 已接管且被改回 10808：自动重新接管到 10810');
  }

  // --- 2. 未接管（无 proxy.original）→ 不启动接管、不碰系统代理 ---
  {
    const h = makeHarness({ backup: false });
    await h.guard.check();
    await wait(60);
    assert.equal(h.state.reads, 0, '无备份时不应读取系统代理');
    assert.equal(h.state.recaptures.length, 0, '无备份时不应接管');
    assert.equal(h.proxy.server, UPSTREAM, '无备份时不应改写当前代理');
    h.guard.stop();
    console.log('  ✓ 无接管备份：不读取、不接管、不改写');
  }

  // --- 3. 接管标记被清除（卸载还原）→ 不再抢回 ---
  {
    const h = makeHarness();
    h.meta.delete('proxy.original'); // 等价于卸载还原脚本清除接管标记
    await h.guard.check();
    await wait(60);
    assert.equal(h.state.reads, 0, '备份被清除后不应再读取系统代理');
    assert.equal(h.state.recaptures.length, 0, '备份被清除后不应抢回');
    assert.equal(h.proxy.server, UPSTREAM, '卸载还原后的代理不应被改写');
    h.guard.stop();
    console.log('  ✓ 接管标记被清除（卸载还原）：守卫不再抢回');
  }

  // --- 4. 系统代理关闭 / 指向其他地址 → 不改写 ---
  {
    for (const scenario of [
      { label: '系统代理关闭', enabled: false, server: UPSTREAM },
      { label: '系统代理指向其他地址', enabled: true, server: '127.0.0.1:7890' },
      { label: '地址带协议前缀不一致', enabled: true, server: `http://${UPSTREAM}` },
    ]) {
      const h = makeHarness(scenario);
      await h.guard.check();
      assert.equal(h.state.recaptures.length, 0, `${scenario.label}时不应接管`);
      assert.equal(h.proxy.server, scenario.server, `${scenario.label}时不应改写代理`);
      h.guard.stop();
    }
    console.log('  ✓ 系统代理关闭或指向其他地址：不改写');
  }

  // --- 5. 定时轮询：约 8 秒间隔确实在跑（用缩短的间隔验证）---
  {
    const h = makeHarness({ server: RELAY });
    h.proxy.server = UPSTREAM; // 模拟守卫运行期间 V2RayN 改回 10808
    await wait(80);
    assert.ok(h.state.recaptures.length >= 1, '定时守卫应在轮询周期内重新接管');
    assert.equal(h.proxy.server, RELAY);
    h.guard.stop();
    console.log('  ✓ 定时轮询：改回 10808 后在下个周期内重新接管');
  }

  // --- 6. 注入 isCaptured 回调：守卫不直接读 store.meta ---
  {
    let captured = false;
    const store = {
      meta: {
        get: () => {
          throw new Error('injected isCaptured 时不应读取 store.meta');
        },
        set: () => {},
        del: () => {},
      },
    };
    const proxy = { enabled: true, server: UPSTREAM, override: '' };
    const state = { reads: 0, recaptures: 0 };
    const guard = createProxyGuard({
      store,
      upstream: UPSTREAM,
      isCaptured: () => captured,
      readProxy: async () => {
        state.reads += 1;
        return { ...proxy };
      },
      recapture: async () => {
        state.recaptures += 1;
        proxy.server = RELAY;
      },
      intervalMs: 100000,
    });
    await guard.check();
    assert.equal(state.reads, 0, 'isCaptured=false 时不应读取系统代理');
    captured = true;
    await guard.check();
    assert.equal(state.recaptures, 1, 'isCaptured=true 且改回 10808 时应重新接管');
    guard.stop();
    console.log('  ✓ 注入 isCaptured：守卫通过回调判断是否已接管');
  }

  // --- 7. suspend/resume：暂停期间不读取不接管，恢复后继续 ---
  {
    const h = makeHarness();
    h.guard.suspend();
    await h.guard.check();
    assert.equal(h.state.reads, 0, 'suspend 期间不应读取系统代理');
    assert.equal(h.state.recaptures.length, 0, 'suspend 期间不应重新接管');
    h.guard.resume();
    await h.guard.check();
    assert.equal(h.state.recaptures.length, 1, 'resume 后应恢复检查并重新接管');
    h.guard.stop();
    console.log('  ✓ suspend/resume：还原期间暂停守卫，恢复后继续检查');
  }

  // --- 8. 还原与守卫竞态：慢速 notify 前先清除标记，in-flight 读取也不抢回 ---
  {
    const backup = { enabled: false, server: '127.0.0.1:7890', override: '<local>', autoConfig: '' };
    const meta = new Map([['proxy.original', JSON.stringify(backup)]]);
    const store = {
      meta: {
        get: (key) => (meta.has(key) ? meta.get(key) : null),
        set: (key, value) => meta.set(key, value),
        del: (key) => meta.delete(key),
      },
    };
    const liveProxy = { enabled: true, server: RELAY, override: '<local>;localhost' };
    let notifyEntered;
    const notifyStarted = new Promise((resolve) => {
      notifyEntered = resolve;
    });
    let releaseNotify;
    const notifyGate = new Promise((resolve) => {
      releaseNotify = resolve;
    });
    let reads = 0;
    let recaptures = 0;
    const guard = createProxyGuard({
      store,
      upstream: UPSTREAM,
      readProxy: async () => {
        reads += 1;
        return { ...liveProxy };
      },
      recapture: async () => {
        recaptures += 1;
        liveProxy.enabled = true;
        liveProxy.server = RELAY;
      },
      intervalMs: 100000,
    });
    const written = [];
    const restorePromise = restoreSystemProxy(store, {
      regSet: async (name, _type, value) => {
        written.push([name, value]);
        if (name === 'ProxyServer') liveProxy.server = value;
        if (name === 'ProxyEnable') liveProxy.enabled = Number(value) === 1;
        if (name === 'ProxyOverride') liveProxy.override = value;
      },
      notify: async () => {
        notifyEntered();
        await notifyGate;
      },
      readSystemProxy: async () => ({ ...liveProxy }),
    });
    await notifyStarted;
    assert.equal(meta.has('proxy.original'), false, '慢速 notify 之前就应清除接管标记');
    await guard.check();
    assert.equal(reads, 0, '还原窗口期内守卫不应读取系统代理');
    assert.equal(recaptures, 0, '还原窗口期内守卫不应重新接管');
    releaseNotify();
    const result = await restorePromise;
    assert.equal(result.restored, true);
    assert.equal(result.proxy.server, '127.0.0.1:7890', '应还原接管前的 ProxyServer');
    assert.equal(result.proxy.enabled, false, '应还原接管前的 ProxyEnable');
    assert.equal(result.proxy.override, '<local>', '应还原接管前的 ProxyOverride');
    assert.deepEqual(written[0], ['ProxyServer', '127.0.0.1:7890']);
    assert.equal(written[1][0], 'ProxyEnable');
    assert.equal(written[1][1], 0);
    guard.stop();
    console.log('  ✓ restore 先清标记再慢速 notify：守卫不抢回，还原值正确');
  }

  // --- 9. 守卫在 in-flight 读取期间被 suspend / stop：不重新接管 ---
  {
    for (const action of ['suspend', 'stop']) {
      const backup = { enabled: true, server: UPSTREAM, override: '' };
      const meta = new Map([['proxy.original', JSON.stringify(backup)]]);
      const store = {
        meta: {
          get: (key) => (meta.has(key) ? meta.get(key) : null),
          set: (key, value) => meta.set(key, value),
          del: (key) => meta.delete(key),
        },
      };
      let releaseRead;
      let readStarted;
      const started = new Promise((resolve) => {
        readStarted = resolve;
      });
      const proxy = { enabled: true, server: UPSTREAM, override: '' };
      let recaptures = 0;
      const guard = createProxyGuard({
        store,
        upstream: UPSTREAM,
        readProxy: () => {
          readStarted();
          return new Promise((resolve) => {
            releaseRead = () => resolve({ ...proxy });
          });
        },
        recapture: async () => {
          recaptures += 1;
          proxy.server = RELAY;
        },
        intervalMs: 100000,
      });
      const checkPromise = guard.check();
      await started;
      if (action === 'suspend') guard.suspend();
      else guard.stop();
      releaseRead();
      await checkPromise;
      assert.equal(recaptures, 0, `${action} 后即使 in-flight 读取命中 10808 也不应重新接管`);
      if (action === 'suspend') guard.resume();
      guard.stop();
    }
    console.log('  ✓ in-flight 读取期间 suspend/stop：不会重新接管');
  }

  console.log('\n系统代理守卫自检通过 ✅');
}

main().catch((err) => {
  console.error('\n系统代理守卫自检失败 ❌', err);
  process.exit(1);
});
