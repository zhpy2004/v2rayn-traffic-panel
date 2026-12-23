/**
 * 系统代理幂等 ensure/apply 自检（离线，不读写真实注册表/真实 data）：
 * 用共享的假注册表/假 WinINet 通知/假备份文件适配驱动真实 systemproxy 逻辑，覆盖：
 *  1. 首次 ensure：读取当前值写入 SQLite 与磁盘备份，再写 10810 / Enable=1 / 合并绕过列表 / 删除 PAC
 *  2. 已有备份再 ensure：只 apply，不覆盖备份，按原备份重建跳过列表
 *  3. onlyExisting（守卫重接管）在无备份/标记被清除时不捕获、不写注册表
 *  4. setSystemProxyIO：唯一的注入入口可替换默认系统代理适配
 *  5. ensure 失败：适配器抛错时 applyCapture 拒绝，不写备份/不改写代理
 *  6. 备份标记丢失但磁盘备份仍在时，启动 ensure 复用磁盘备份，不把 10810 当原值覆盖
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyCapture,
  captureSystemProxy,
  hasCapturedProxy,
  readSystemProxy,
  setSystemProxyIO,
} from '../src/systemproxy.js';
import { openStore } from '../src/store.js';
import { createFakeSystemProxyIO } from './helpers.mjs';

function makeEnv({ initial, inject = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'v2rayn-ensure-'));
  const store = openStore(join(dir, 'traffic.db'));
  const state = {
    proxy: {
      enabled: true,
      server: '127.0.0.1:10808',
      override: '<local>;keep.example',
      autoConfig: 'http://pac.test/proxy.pac',
      ...initial,
    },
    ops: [],
    failNext: null,
  };
  let backupFile = null;
  const io = createFakeSystemProxyIO({
    loadState: () => state,
    saveState: () => {},
    writeBackupFile: (value) => {
      backupFile = JSON.parse(JSON.stringify(value));
    },
    readBackupFile: () => (backupFile ? { ...backupFile } : null),
  });
  if (inject) setSystemProxyIO(io);
  return {
    dir,
    store,
    io,
    getOps: () => state.ops,
    getProxy: () => ({ ...state.proxy }),
    setProxy: (patch) => {
      state.proxy = { ...state.proxy, ...patch };
    },
    getBackup: () => (backupFile ? { ...backupFile } : null),
    clearOps: () => {
      state.ops.length = 0;
    },
    armFailure: () => {
      state.failNext = true;
    },
    close: () => {
      setSystemProxyIO(null);
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const overrideParts = (value) => String(value).split(';').map((s) => s.trim()).filter(Boolean);

async function main() {
  // --- 1. 首次 ensure：捕获当前值保存备份并指向 10810 ---
  {
    const env = makeEnv();
    try {
      const original = env.getProxy();
      const res = await applyCapture(env.store, 10810, ['*.msedge.net']);
      assert.equal(res.before.server, '127.0.0.1:10808', '首次 ensure 应返回捕获前的原值');
      const after = env.getProxy();
      assert.equal(after.enabled, true, 'ensure 后 ProxyEnable 应为 1');
      assert.equal(after.server, '127.0.0.1:10810', 'ensure 后 ProxyServer 应指向面板中转');
      const parts = overrideParts(after.override);
      for (const item of ['<local>', 'keep.example', '*.msedge.net', 'localhost', '127.*', '::1', '192.168.*']) {
        assert.ok(parts.includes(item), `ProxyOverride 应合并 ${item}: ${after.override}`);
      }
      assert.equal(after.autoConfig, '', '接管后应删除 AutoConfigURL');
      assert.ok(env.getOps().some((o) => o.op === 'del' && o.name === 'AutoConfigURL'));
      assert.ok(env.getOps().some((o) => o.op === 'notify'), '应通知 WinINet 刷新');
      assert.deepEqual(env.getBackup(), original, '磁盘备份应保存接管前原值');
      assert.deepEqual(
        JSON.parse(env.store.meta.get('proxy.original')),
        original,
        'SQLite 接管标记应保存接管前原值',
      );
      assert.equal(hasCapturedProxy(env.store), true);
      console.log('  ✓ 首次 ensure：保存原值备份并写入 10810 / Enable=1 / 合并绕过 / 删除 PAC');
    } finally {
      env.close();
    }
  }

  // --- 2. 已有备份时再次 ensure：只 apply，不覆盖备份 ---
  {
    const env = makeEnv();
    try {
      const original = env.getProxy();
      await applyCapture(env.store, 10810, ['*.msedge.net']);
      // 模拟 V2RayN 又把系统代理改回 10808，并改写了 override / 写回 PAC
      env.setProxy({ enabled: true, server: '127.0.0.1:10808', override: '<local>;rewritten.example', autoConfig: 'http://new.pac' });
      env.clearOps();
      const res = await applyCapture(env.store, 10810, ['*.windowsupdate.com']);
      assert.equal(res.applied, true, '已有备份时 ensure 应走 apply');
      const after = env.getProxy();
      assert.equal(after.enabled, true);
      assert.equal(after.server, '127.0.0.1:10810', '再次 ensure 应重写 10810');
      assert.equal(after.autoConfig, '', '再次 apply 应删除 PAC');
      const parts = overrideParts(after.override);
      assert.ok(parts.includes('keep.example'), 'ProxyOverride 应基于原备份重建（保留原例外）');
      assert.ok(parts.includes('*.windowsupdate.com'), 'ProxyOverride 应合并当前额外绕过列表');
      assert.ok(!parts.includes('rewritten.example'), 'ProxyOverride 不应沿用被 V2RayN 改写的值');
      assert.equal(env.getOps().filter((o) => o.op === 'backup-write').length, 0, 'apply 不应重写备份文件');
      assert.deepEqual(env.getBackup(), original, 'apply 不应覆盖磁盘备份');
      assert.deepEqual(
        JSON.parse(env.store.meta.get('proxy.original')),
        original,
        'apply 不应覆盖 SQLite 接管标记',
      );
      assert.ok(env.getOps().some((o) => o.op === 'notify'));
      console.log('  ✓ 已有备份再 ensure：只 apply 不覆盖备份，跳过列表按原备份重建');
    } finally {
      env.close();
    }
  }

  // --- 3. onlyExisting 无备份：不捕获、不写注册表 ---
  {
    const env = makeEnv();
    try {
      const res = await applyCapture(env.store, 10810, [], { onlyExisting: true });
      assert.equal(res.applied, false, 'onlyExisting 且无备份时应返回 applied=false');
      assert.equal(env.getOps().length, 0, 'onlyExisting 且无备份时不应触发任何系统代理操作');
      assert.equal(env.getProxy().server, '127.0.0.1:10808', '不应改写当前代理');
      assert.equal(env.getBackup(), null, '不应写入备份文件');
      assert.equal(hasCapturedProxy(env.store), false);
      console.log('  ✓ onlyExisting 无备份：不捕获、不写注册表');
    } finally {
      env.close();
    }
  }

  // --- 3b. onlyExisting 在标记被清除、磁盘备份尚未删除时也不从备份复活 ---
  {
    const env = makeEnv();
    try {
      await applyCapture(env.store, 10810, []);
      env.store.meta.del('proxy.original');
      env.setProxy({ enabled: true, server: '127.0.0.1:10808' });
      env.clearOps();
      const res = await applyCapture(env.store, 10810, [], { onlyExisting: true });
      assert.equal(res.applied, false, 'onlyExisting 且 SQLite 标记已清除时不应从磁盘备份重新接管');
      assert.equal(env.getOps().length, 0, '不应触发任何系统代理操作');
      assert.equal(env.store.meta.get('proxy.original'), null, '不应重新写回接管标记');
      assert.equal(env.getProxy().server, '127.0.0.1:10808');
      console.log('  ✓ onlyExisting 标记被清除：不从磁盘备份重新接管');
    } finally {
      env.close();
    }
  }

  // --- 4. setSystemProxyIO：唯一的启动路径/测试预加载注入入口 ---
  {
    const env = makeEnv({ inject: false });
    try {
      setSystemProxyIO(env.io);
      const res = await captureSystemProxy(env.store, 10810, ['*.msftconnecttest.com']);
      assert.equal(res.before.server, '127.0.0.1:10808');
      assert.equal(env.getProxy().server, '127.0.0.1:10810');
      assert.deepEqual(env.getBackup(), res.before);
      const live = await readSystemProxy();
      assert.equal(live.server, '127.0.0.1:10810', 'readSystemProxy 应使用注入适配');
      console.log('  ✓ setSystemProxyIO：替换默认注册表/通知/备份适配（单一注入入口）');
    } finally {
      setSystemProxyIO(null);
      env.close();
    }
  }

  // --- 5. ensure 失败：适配器抛错时 applyCapture 拒绝且不改写代理/备份 ---
  {
    const env = makeEnv();
    try {
      await applyCapture(env.store, 10810, []);
      env.setProxy({ enabled: true, server: '127.0.0.1:10808' });
      env.clearOps();
      env.armFailure();
      await assert.rejects(() => applyCapture(env.store, 10810, ['*.windowsupdate.com']), /simulated system proxy failure/);
      assert.equal(env.getProxy().server, '127.0.0.1:10808', '失败时不应改写系统代理');
      assert.equal(env.getOps().filter((o) => o.op === 'backup-write').length, 0, '失败时不应重写备份');
      console.log('  ✓ ensure 失败：适配器抛错时 applyCapture 拒绝，不假装修正/不写备份');
    } finally {
      env.close();
    }
  }

  // --- 6. 启动 ensure 时标记丢失但磁盘备份仍在：复用磁盘备份，不把 10810 当原值覆盖 ---
  {
    const env = makeEnv();
    try {
      const original = env.getProxy();
      await applyCapture(env.store, 10810, []);
      env.store.meta.del('proxy.original'); // 模拟 SQLite 标记丢失，系统代理仍指向 10810
      env.setProxy({ enabled: true, server: '127.0.0.1:10810', override: '<local>;rewritten' });
      env.clearOps();
      const res = await applyCapture(env.store, 10810, ['*.windowsupdate.com']);
      assert.equal(res.applied, true, '磁盘备份仍在时应按已有备份 apply，而不是重新捕获 10810');
      assert.deepEqual(env.getBackup(), original, '不应把当前 10810 覆盖进磁盘备份');
      assert.deepEqual(
        JSON.parse(env.store.meta.get('proxy.original')),
        original,
        '应从磁盘备份恢复 SQLite 标记原值',
      );
      assert.equal(env.getOps().filter((o) => o.op === 'backup-write').length, 0, '不应重写备份文件');
      assert.ok(overrideParts(env.getProxy().override).includes('keep.example'), '应按原备份重建跳过列表');
      console.log('  ✓ 启动 ensure 回退磁盘备份：不把 10810 当原值覆盖，重新关联 SQLite 标记');
    } finally {
      env.close();
    }
  }

  console.log('\n系统代理幂等 ensure 自检通过 ✅');
}

main().catch((err) => {
  console.error('\n系统代理幂等 ensure 自检失败 ❌', err);
  process.exit(1);
});
