/**
 * 看护系统代理策略自检（离线，不读写真实注册表、不启动真实面板/V2RayN）。
 *
 * 用假进程/假面板/假系统代理驱动 watcher 的启动对齐与轮询逻辑，覆盖：
 *  1. V2RayN 退出：看护只调用 apply，系统代理保持 127.0.0.1:10810，不调用 disable
 *  2. V2RayN 未运行时启动看护：拉起面板并接管系统代理
 *  3. 面板重启且 V2RayN 仍关闭：重新拉起面板并重新接管系统代理
 *  4. V2RayN 启动/重启：幂等 apply，不重复覆盖接管前备份
 *  5. 静态约束：watcher 不调用 disable；/api/proxy disable 接口仍保留
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { alignProxy, tick } from '../src/watcher.mjs';

const UPSTREAM = '127.0.0.1:10808';
const RELAY = '127.0.0.1:10810';

function createFakeWorld({
  running = false,
  panelUp = false,
  systemProxy = { enabled: false, server: '', override: '' },
} = {}) {
  const state = {
    running,
    panelUp,
    proxy: { ...systemProxy },
    backup: null,
    backupWrites: [],
    actions: [],
    starts: 0,
    restores: 0,
  };

  async function setProxy(action, reason) {
    state.actions.push({ action, reason });
    if (action === 'disable') {
      state.proxy = { ...state.proxy, enabled: false };
      return;
    }
    if (action === 'apply') {
      if (!state.backup) {
        state.backup = { ...state.proxy };
        state.backupWrites.push({ ...state.proxy });
      }
      state.proxy = { ...state.proxy, enabled: true, server: RELAY };
      return;
    }
    throw new Error(`unexpected proxy action: ${action}`);
  }

  async function startPanel() {
    state.starts += 1;
    state.panelUp = true;
    return true;
  }

  /** 等价于面板 /api/shutdown：还原接管前代理并删除备份后退出 */
  function panelShutdown() {
    if (state.backup) {
      state.proxy = { ...state.backup };
      state.backup = null;
      state.restores += 1;
    }
    state.panelUp = false;
  }

  const deps = {
    isProcessRunning: async () => state.running,
    probePanel: async () => state.panelUp,
    startPanel,
    setProxy,
    killStuckPanel: async () => false,
    log: () => {},
    now: () => 1_000_000,
  };

  return { state, deps, panelShutdown };
}

async function main() {
  // --- 1. V2RayN 退出：系统代理保持指向面板，不再调用 disable ---
  {
    const world = createFakeWorld({
      running: true,
      panelUp: false,
      systemProxy: { enabled: true, server: UPSTREAM, override: '<local>' },
    });
    let state = { running: null, up: null };
    state = await alignProxy(state, world.deps);
    assert.equal(world.state.proxy.server, RELAY, '启动对齐后应指向面板中转');
    assert.equal(world.state.backupWrites.length, 1, '首次接管应保存一份原始备份');

    world.state.running = false;
    world.state.actions.length = 0;
    state = await tick(state, world.deps);
    assert.equal(world.state.actions.length, 1, 'V2RayN 退出时应调用一次代理接口');
    assert.equal(world.state.actions[0].action, 'apply', 'V2RayN 退出时应调用 apply 而不是 disable');
    assert.equal(world.state.proxy.enabled, true, 'V2RayN 退出后系统代理应保持启用');
    assert.equal(world.state.proxy.server, RELAY, 'V2RayN 退出后系统代理应仍指向 127.0.0.1:10810');
    assert.equal(world.state.backupWrites.length, 1, '退出时 apply 不应覆盖接管前备份');
    assert.equal(world.state.backupWrites[0].server, UPSTREAM, '备份应保留接管前的 V2RayN 地址');
    assert.equal(state.running, false);
    assert.equal(state.up, true);
    console.log('  ✓ V2RayN 退出：系统代理保持 127.0.0.1:10810，仅 apply 未 disable');
  }

  // --- 2. V2RayN 未运行时启动看护：拉起面板并接管系统代理 ---
  {
    const world = createFakeWorld({
      running: false,
      panelUp: false,
      systemProxy: { enabled: false, server: '', override: '' },
    });
    const state = await alignProxy({ running: null, up: null }, world.deps);
    assert.equal(world.state.starts, 1, '面板未运行时应拉起面板');
    assert.equal(world.state.actions.length, 1, '启动对齐应调用一次代理接口');
    assert.equal(world.state.actions[0].action, 'apply', 'V2RayN 未运行时启动对齐也应调用 apply');
    assert.equal(world.state.proxy.enabled, true, 'V2RayN 未运行时系统代理仍应启用');
    assert.equal(world.state.proxy.server, RELAY, 'V2RayN 未运行时系统代理也应指向面板');
    assert.equal(world.state.backupWrites.length, 1, '应保存一份接管前备份');
    assert.equal(world.state.backupWrites[0].enabled, false, '备份应保留原始关闭状态');
    assert.equal(state.running, false);
    assert.equal(state.up, true);
    console.log('  ✓ V2RayN 未运行时启动看护：拉起面板并把系统代理接管到 10810');
  }

  // --- 3. 面板重启且 V2RayN 仍关闭：重新接管系统代理 ---
  {
    const world = createFakeWorld({
      running: false,
      panelUp: false,
      systemProxy: { enabled: false, server: '', override: '' },
    });
    let state = await alignProxy({ running: null, up: null }, world.deps);
    assert.equal(world.state.proxy.server, RELAY);
    world.panelShutdown();
    assert.equal(world.state.proxy.enabled, false, '面板退出时还原接管前状态（模拟面板 shutdown）');
    assert.equal(world.state.panelUp, false);

    world.state.actions.length = 0;
    state = await tick(state, world.deps);
    assert.equal(world.state.starts, 2, '面板退出后看护应重新拉起面板');
    assert.equal(world.state.actions.length, 1, '面板重启后应重新调用代理接口');
    assert.equal(world.state.actions[0].action, 'apply', '面板重启后应调用 apply');
    assert.equal(world.state.proxy.enabled, true, '面板重启后系统代理应重新启用');
    assert.equal(world.state.proxy.server, RELAY, '面板重启后系统代理应重新指向面板');
    assert.equal(state.up, true);
    assert.equal(state.running, false);
    // 后续轮询状态未变，不应反复调用代理接口
    world.state.actions.length = 0;
    state = await tick(state, world.deps);
    assert.equal(world.state.actions.length, 0, '状态未变化时不应重复接管');
    console.log('  ✓ 面板重启且 V2RayN 仍关闭：看护重新接管系统代理到 10810');
  }

  // --- 4. V2RayN 启动/重启：幂等 apply，不重复覆盖备份 ---
  {
    const world = createFakeWorld({
      running: false,
      panelUp: false,
      systemProxy: { enabled: true, server: UPSTREAM, override: '<local>' },
    });
    let state = await alignProxy({ running: null, up: null }, world.deps);
    assert.equal(world.state.backupWrites.length, 1);
    assert.equal(world.state.backupWrites[0].server, UPSTREAM);

    for (const nextRunning of [true, false, true]) {
      world.state.running = nextRunning;
      world.state.actions.length = 0;
      state = await tick(state, world.deps);
      assert.equal(world.state.actions.length, 1, `V2RayN running=${nextRunning} 状态切换应调用一次 apply`);
      assert.equal(world.state.actions[0].action, 'apply', '状态切换只应调用 apply');
      assert.equal(world.state.proxy.enabled, true);
      assert.equal(world.state.proxy.server, RELAY);
      assert.equal(world.state.backupWrites.length, 1, '重复 apply 不应覆盖接管前备份');
    }
    console.log('  ✓ V2RayN 启动/退出/重启：幂等 apply，接管前备份不被覆盖');
  }

  // --- 5. 静态约束：watcher 不再调用 disable；手动 disable 接口仍保留 ---
  {
    const watcherSource = readFileSync(new URL('../src/watcher.mjs', import.meta.url), 'utf8');
    const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    assert.doesNotMatch(watcherSource, /setProxy\(\s*['"]disable['"]/, '看护不应再调用 disable');
    assert.match(serverSource, /body\.action === 'disable'/, '/api/proxy disable 接口应保留');
    assert.match(serverSource, /disableSystemProxy\(\)/, '/api/proxy disable 应继续可用');
    console.log('  ✓ 静态检查：看护无 disable 调用，/api/proxy disable 保留');
  }

  console.log('\n看护系统代理策略自检通过 ✅');
}

main().catch((err) => {
  console.error('\n看护系统代理策略自检失败 ❌', err);
  process.exit(1);
});
