/**
 * 看护系统代理策略自检（离线，不读写真实注册表、不启动真实面板/V2RayN）。
 *
 * 用假进程/假面板/假系统代理驱动 watcher 的启动对齐与轮询逻辑，覆盖：
 *  1. V2RayN 退出：看护只调用 apply，系统代理保持 127.0.0.1:10810，不调用 disable
 *  2. V2RayN 未运行时启动看护：拉起面板并接管系统代理
 *  3. 面板重启且 V2RayN 仍关闭：面板退出不还原系统代理，看护重新拉起面板并 apply
 *  4. V2RayN 启动/重启：幂等 apply，不重复覆盖接管前备份
 *  5. 静态约束：watcher 不调用 disable、不再用 TRAFFIC_AUTO_CAPTURE；
 *     服务端仅保留 /api/proxy apply，capture/restore/disable 与 /api/relay 外部动作已移除，
 *     面板退出不还原系统代理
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
  failApply = 0,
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
    now: 1_000_000,
    failApply,
  };

  async function setProxy(action, reason) {
    if (action === 'disable') {
      state.actions.push({ action, reason });
      state.proxy = { ...state.proxy, enabled: false };
      return true;
    }
    if (action === 'apply') {
      if (state.failApply > 0) {
        state.failApply -= 1;
        state.actions.push({ action, reason, failed: true });
        return false;
      }
      state.actions.push({ action, reason });
      if (!state.backup) {
        state.backup = { ...state.proxy };
        state.backupWrites.push({ ...state.proxy });
      }
      state.proxy = { ...state.proxy, enabled: true, server: RELAY };
      return true;
    }
    throw new Error(`unexpected proxy action: ${action}`);
  }

  async function startPanel() {
    state.starts += 1;
    state.panelUp = true;
    return true;
  }

  /** 等价于面板 /api/shutdown：非卸载退出只停止进程，不还原系统代理、不清备份 */
  function panelShutdown() {
    state.panelUp = false;
  }

  const deps = {
    isProcessRunning: async () => state.running,
    probePanel: async () => state.panelUp,
    startPanel,
    setProxy,
    killStuckPanel: async () => false,
    log: () => {},
    now: () => state.now,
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

  // --- 3. 面板重启且 V2RayN 仍关闭：退出不还原，看护重新拉起并 apply ---
  {
    const world = createFakeWorld({
      running: false,
      panelUp: false,
      systemProxy: { enabled: false, server: '', override: '' },
    });
    let state = await alignProxy({ running: null, up: null }, world.deps);
    assert.equal(world.state.proxy.server, RELAY);
    assert.equal(world.state.backupWrites.length, 1);
    world.panelShutdown();
    assert.equal(world.state.panelUp, false, '面板已退出');
    assert.equal(world.state.proxy.enabled, true, '面板非卸载退出不应关闭系统代理');
    assert.equal(world.state.proxy.server, RELAY, '面板非卸载退出后系统代理应保持指向面板');
    assert.equal(world.state.restores, 0, '面板退出不应还原系统代理');
    assert.ok(world.state.backup, '面板退出不应清除接管前备份');

    world.state.actions.length = 0;
    state = await tick(state, world.deps);
    assert.equal(world.state.starts, 2, '面板退出后看护应重新拉起面板');
    assert.equal(world.state.actions.length, 1, '面板重启后应重新调用代理接口');
    assert.equal(world.state.actions[0].action, 'apply', '面板重启后应调用 apply');
    assert.equal(world.state.proxy.enabled, true, '面板重启后系统代理应保持启用');
    assert.equal(world.state.proxy.server, RELAY, '面板重启后系统代理应保持指向面板');
    assert.equal(world.state.backupWrites.length, 1, '重新 apply 不应覆盖接管前备份');
    assert.equal(state.up, true);
    assert.equal(state.running, false);
    // 后续轮询状态未变，不应反复调用代理接口
    world.state.actions.length = 0;
    state = await tick(state, world.deps);
    assert.equal(world.state.actions.length, 0, '状态未变化时不应重复接管');
    console.log('  ✓ 面板重启且 V2RayN 仍关闭：退出不还原，看护重新拉起并 apply 保持 10810');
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

  // --- 5. apply 失败后按退避重试，直到成功；不每 2 秒反复打面板 ---
  {
    const world = createFakeWorld({
      running: true,
      panelUp: false,
      systemProxy: { enabled: true, server: UPSTREAM, override: '<local>' },
      failApply: 2,
    });
    let state = await alignProxy({ running: null, up: null }, world.deps);
    assert.equal(world.state.proxy.server, UPSTREAM, '启动对齐 apply 失败时不应假装修正系统代理');
    assert.equal(world.state.actions.length, 1, '启动对齐应尝试一次 apply');
    assert.equal(state.proxyPending, true, 'apply 失败后应标记待重试');
    assert.equal(world.state.backupWrites.length, 0, '失败的 apply 不应写入备份');

    const firstFailAt = world.state.now;
    world.state.actions.length = 0;
    world.state.now = firstFailAt + 3999;
    state = await tick(state, world.deps);
    assert.equal(world.state.actions.length, 0, '退避期内不应每个 tick 都重试 apply');

    world.state.now = firstFailAt + 4000;
    state = await tick(state, world.deps);
    assert.equal(world.state.actions.length, 1, '首次失败后 4 秒应重试 apply');
    assert.equal(world.state.actions[0].action, 'apply');
    assert.equal(world.state.proxy.server, UPSTREAM, '第二次失败后系统代理仍未接管');
    assert.equal(state.proxyPending, true, '第二次失败后仍应保持待重试');
    assert.equal(state.proxyFailures, 2);

    const secondFailAt = world.state.now;
    world.state.actions.length = 0;
    world.state.now = secondFailAt + 7999;
    state = await tick(state, world.deps);
    assert.equal(world.state.actions.length, 0, '连续失败后应等待更长的退避');

    world.state.now = secondFailAt + 8000;
    state = await tick(state, world.deps);
    assert.equal(world.state.actions.length, 1, '退避到期后应再次重试 apply');
    assert.equal(world.state.proxy.enabled, true, '重试成功后系统代理应启用');
    assert.equal(world.state.proxy.server, RELAY, '重试成功后系统代理应指向面板');
    assert.equal(state.proxyPending, false, '成功后应清除待重试标记');
    assert.equal(state.proxyFailures, 0, '成功后应重置失败计数');
    assert.equal(world.state.backupWrites.length, 1, '重试成功只应保存一次原始备份');
    assert.equal(world.state.backupWrites[0].server, UPSTREAM, '备份应保留原始 V2RayN 地址');

    world.state.actions.length = 0;
    world.state.now += 20_000;
    state = await tick(state, world.deps);
    assert.equal(world.state.actions.length, 0, '接管成功后状态未变不应再调用 apply');
    console.log('  ✓ apply 失败：按 4s/8s 退避重试直到成功，成功后不再重复调用');
  }

  // --- 6. 面板重启后 apply 首次失败也会在后续 tick 重试 ---
  {
    const world = createFakeWorld({
      running: false,
      panelUp: false,
      systemProxy: { enabled: false, server: '', override: '' },
    });
    let state = await alignProxy({ running: null, up: null }, world.deps);
    assert.equal(world.state.proxy.server, RELAY);
    world.panelShutdown();
    assert.equal(world.state.proxy.server, RELAY, '面板退出后系统代理仍保持指向面板');
    // 模拟面板退出后 V2RayN 又把系统代理改回 10808
    world.state.proxy = { enabled: true, server: UPSTREAM, override: '<local>' };

    world.state.failApply = 1;
    world.state.actions.length = 0;
    state = await tick(state, world.deps);
    assert.equal(world.state.starts, 2, '面板退出后应重新拉起面板');
    assert.equal(world.state.actions.length, 1, '面板重启后应先尝试一次 apply');
    assert.equal(world.state.actions[0].failed, true);
    assert.equal(world.state.proxy.server, UPSTREAM, '面板重启后 apply 失败时暂未接管');
    assert.equal(state.up, true);
    assert.equal(state.proxyPending, true, '面板重启 apply 失败后应待重试');

    const failedAt = world.state.now;
    world.state.actions.length = 0;
    world.state.now = failedAt + 4000;
    state = await tick(state, world.deps);
    assert.equal(world.state.actions.length, 1, '面板仍在运行时应重试 apply');
    assert.equal(world.state.proxy.enabled, true, '重试成功后系统代理应启用');
    assert.equal(world.state.proxy.server, RELAY, '重试成功后应指向面板');
    assert.equal(state.proxyPending, false);
    assert.equal(world.state.starts, 2, '重试 apply 不应重复拉起面板');
    assert.equal(world.state.backupWrites.length, 1, '首次失败到重试成功只应保存一份原值备份');
    console.log('  ✓ 面板重启后 apply 失败：后续 tick 重试成功，不重复拉起面板，不覆盖备份');
  }

  // --- 7. 静态约束：仅保留内部 apply；移除手动 capture/restore/disable 与 /api/relay 动作 ---
  {
    const watcherSource = readFileSync(new URL('../src/watcher.mjs', import.meta.url), 'utf8');
    const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
    assert.doesNotMatch(watcherSource, /setProxy\(\s*['"]disable['"]/, '看护不应再调用 disable');
    assert.doesNotMatch(watcherSource, /TRAFFIC_AUTO_CAPTURE/, '看护不应再控制面板的 TRAFFIC_AUTO_CAPTURE');
    assert.doesNotMatch(serverSource, /TRAFFIC_AUTO_CAPTURE/, '面板启动自动接管不应受 TRAFFIC_AUTO_CAPTURE 控制');
    assert.doesNotMatch(serverSource, /body\.action === 'disable'/, '/api/proxy disable 外部动作应移除');
    assert.doesNotMatch(serverSource, /body\.action === 'restore'/, '/api/proxy restore 外部动作应移除');
    assert.doesNotMatch(serverSource, /body\.action === 'capture'/, '/api/proxy capture 外部动作应移除');
    assert.doesNotMatch(serverSource, /disableSystemProxy|restoreSystemProxy/, '面板服务不应再还原/禁用系统代理');
    assert.doesNotMatch(serverSource, /pathname === '\/api\/relay'/, '/api/relay 外部 start/stop 动作应移除');
    assert.match(serverSource, /body\.action === 'apply'/, '/api/proxy apply 内部能力应保留');
    assert.match(serverSource, /ensureCurrentProxy\(\)/, '启动路径应自动幂等 ensure 系统代理');
    console.log('  ✓ 静态检查：仅保留 /api/proxy apply，移除 capture/restore/disable 与 /api/relay 动作');
  }

  console.log('\n看护系统代理策略自检通过 ✅');
}

main().catch((err) => {
  console.error('\n看护系统代理策略自检失败 ❌', err);
  process.exit(1);
});
