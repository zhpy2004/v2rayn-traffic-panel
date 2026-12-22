/**
 * 系统代理重新接管守卫自检（离线，不读写真实注册表、不启动真实面板/看护）。
 *
 * 用假的 store / readProxy / recapture 驱动真实的守卫逻辑，覆盖：
 *  1. 已接管（有 proxy.original）+ 系统代理被改回 10808 → 自动重新接管到 10810
 *  2. 未接管（无备份）→ 不读取也不改写系统代理
 *  3. 用户手动还原（删除备份）→ 不再抢回
 *  4. 系统代理关闭 / 指向其他地址 → 不改写
 */
import assert from 'node:assert/strict';
import { createProxyGuard, PROXY_GUARD_INTERVAL_MS } from '../src/proxyguard.js';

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
      meta.set('proxy.original', JSON.stringify({ enabled: true, server: RELAY, override: '' }));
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

  // --- 3. 用户手动还原（删除备份）→ 不再抢回 ---
  {
    const h = makeHarness();
    h.meta.delete('proxy.original'); // 等价于面板 restore：删除备份
    await h.guard.check();
    await wait(60);
    assert.equal(h.state.reads, 0, '备份被删除后不应再读取系统代理');
    assert.equal(h.state.recaptures.length, 0, '备份被删除后不应抢回');
    assert.equal(h.proxy.server, UPSTREAM, '用户还原后的代理不应被改写');
    h.guard.stop();
    console.log('  ✓ 用户手动还原（删除备份）：守卫不再抢回');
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

  console.log('\n系统代理守卫自检通过 ✅');
}

main().catch((err) => {
  console.error('\n系统代理守卫自检失败 ❌', err);
  process.exit(1);
});
