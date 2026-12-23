/**
 * 系统代理幂等 ensure/apply 自检（离线，不读写真实注册表/真实 data）：
 * 用注入的假注册表/假 WinINet 通知/假备份文件驱动真实 systemproxy 逻辑，覆盖：
 *  1. 首次 ensure：读取当前值写入 SQLite 与磁盘备份，再写 10810 / Enable=1 / 合并绕过列表 / 删除 PAC
 *  2. 已有备份再 ensure：只 apply，不覆盖备份，按原备份重建跳过列表
 *  3. onlyExisting（守卫重接管）在无备份时不捕获、不写注册表
 *  4. setSystemProxyIO 可替换默认系统代理适配（离线测试注入入口）
 *  5. 备份标记丢失但磁盘备份仍在时 restore 仍能按备份还原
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
  restoreSystemProxy,
  setSystemProxyIO,
} from '../src/systemproxy.js';
import { openStore } from '../src/store.js';

function makeEnv({ initial } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'v2rayn-ensure-'));
  const store = openStore(join(dir, 'traffic.db'));
  let proxy = {
    enabled: true,
    server: '127.0.0.1:10808',
    override: '<local>;keep.example',
    autoConfig: 'http://pac.test/proxy.pac',
    ...initial,
  };
  let backupFile = null;
  const ops = [];
  const io = {
    readSystemProxy: async () => ({ ...proxy }),
    regSet: async (name, _type, value) => {
      ops.push(['set', name, value]);
      if (name === 'ProxyServer') proxy.server = String(value);
      if (name === 'ProxyEnable') proxy.enabled = Number(value) === 1;
      if (name === 'ProxyOverride') proxy.override = String(value);
      if (name === 'AutoConfigURL') proxy.autoConfig = String(value);
    },
    regDelete: async (name) => {
      ops.push(['del', name]);
      if (name === 'AutoConfigURL') proxy.autoConfig = '';
    },
    notify: async () => {
      ops.push(['notify']);
    },
    writeBackupFile: (value) => {
      backupFile = JSON.parse(JSON.stringify(value));
      ops.push(['backup-write']);
    },
    readBackupFile: () => (backupFile ? { ...backupFile } : null),
  };
  return {
    dir,
    store,
    io,
    ops,
    getProxy: () => ({ ...proxy }),
    setProxy: (patch) => {
      proxy = { ...proxy, ...patch };
    },
    getBackup: () => (backupFile ? { ...backupFile } : null),
    clearOps: () => {
      ops.length = 0;
    },
    close: () => {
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
      const res = await applyCapture(env.store, 10810, ['*.msedge.net'], env.io);
      assert.equal(res.before.server, '127.0.0.1:10808', '首次 ensure 应返回捕获前的原值');
      const after = env.getProxy();
      assert.equal(after.enabled, true, 'ensure 后 ProxyEnable 应为 1');
      assert.equal(after.server, '127.0.0.1:10810', 'ensure 后 ProxyServer 应指向面板中转');
      const parts = overrideParts(after.override);
      for (const item of ['<local>', 'keep.example', '*.msedge.net', 'localhost', '127.*', '::1', '192.168.*']) {
        assert.ok(parts.includes(item), `ProxyOverride 应合并 ${item}: ${after.override}`);
      }
      assert.equal(after.autoConfig, '', '接管后应删除 AutoConfigURL');
      assert.ok(env.ops.some(([op, name]) => op === 'del' && name === 'AutoConfigURL'));
      assert.ok(env.ops.some(([op]) => op === 'notify'), '应通知 WinINet 刷新');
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
      await applyCapture(env.store, 10810, ['*.msedge.net'], env.io);
      // 模拟 V2RayN 又把系统代理改回 10808，并改写了 override / 写回 PAC
      env.setProxy({ enabled: true, server: '127.0.0.1:10808', override: '<local>;rewritten.example', autoConfig: 'http://new.pac' });
      env.clearOps();
      const res = await applyCapture(env.store, 10810, ['*.windowsupdate.com'], env.io);
      assert.equal(res.applied, true, '已有备份时 ensure 应走 apply');
      const after = env.getProxy();
      assert.equal(after.enabled, true);
      assert.equal(after.server, '127.0.0.1:10810', '再次 ensure 应重写 10810');
      assert.equal(after.autoConfig, '', '再次 apply 应删除 PAC');
      const parts = overrideParts(after.override);
      assert.ok(parts.includes('keep.example'), 'ProxyOverride 应基于原备份重建（保留原例外）');
      assert.ok(parts.includes('*.windowsupdate.com'), 'ProxyOverride 应合并当前额外绕过列表');
      assert.ok(!parts.includes('rewritten.example'), 'ProxyOverride 不应沿用被 V2RayN 改写的值');
      assert.equal(env.ops.filter(([op]) => op === 'backup-write').length, 0, 'apply 不应重写备份文件');
      assert.deepEqual(env.getBackup(), original, 'apply 不应覆盖磁盘备份');
      assert.deepEqual(
        JSON.parse(env.store.meta.get('proxy.original')),
        original,
        'apply 不应覆盖 SQLite 接管标记',
      );
      assert.ok(env.ops.some(([op]) => op === 'notify'));
      console.log('  ✓ 已有备份再 ensure：只 apply 不覆盖备份，跳过列表按原备份重建');
    } finally {
      env.close();
    }
  }

  // --- 3. onlyExisting 无备份：不捕获、不写注册表 ---
  {
    const env = makeEnv();
    try {
      const res = await applyCapture(env.store, 10810, [], { onlyExisting: true, ...env.io });
      assert.equal(res.applied, false, 'onlyExisting 且无备份时应返回 applied=false');
      assert.equal(env.ops.length, 0, 'onlyExisting 且无备份时不应触发任何系统代理操作');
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
      await applyCapture(env.store, 10810, [], env.io);
      env.store.meta.del('proxy.original');
      env.setProxy({ enabled: true, server: '127.0.0.1:10808' });
      env.clearOps();
      const res = await applyCapture(env.store, 10810, [], { onlyExisting: true, ...env.io });
      assert.equal(res.applied, false, 'onlyExisting 且 SQLite 标记已清除时不应从磁盘备份重新接管');
      assert.equal(env.ops.length, 0, '不应触发任何系统代理操作');
      assert.equal(env.store.meta.get('proxy.original'), null, '不应重新写回接管标记');
      assert.equal(env.getProxy().server, '127.0.0.1:10808');
      console.log('  ✓ onlyExisting 标记被清除：不从磁盘备份重新接管');
    } finally {
      env.close();
    }
  }

  // --- 4. setSystemProxyIO：启动路径/测试预加载可替换默认适配 ---
  {
    const env = makeEnv();
    try {
      setSystemProxyIO(env.io);
      const res = await captureSystemProxy(env.store, 10810, ['*.msftconnecttest.com']);
      assert.equal(res.before.server, '127.0.0.1:10808');
      assert.equal(env.getProxy().server, '127.0.0.1:10810');
      assert.deepEqual(env.getBackup(), res.before);
      const live = await readSystemProxy();
      assert.equal(live.server, '127.0.0.1:10810', 'readSystemProxy 应使用注入适配');
      console.log('  ✓ setSystemProxyIO：替换默认注册表/通知/备份适配');
    } finally {
      setSystemProxyIO(null);
      env.close();
    }
  }

  // --- 5. 标记丢失但磁盘备份仍在：restore 可按备份还原 ---
  {
    const env = makeEnv();
    try {
      const original = env.getProxy();
      await applyCapture(env.store, 10810, [], env.io);
      env.store.meta.del('proxy.original'); // 模拟 SQLite 标记丢失
      env.setProxy({ enabled: true, server: '127.0.0.1:10810' });
      const res = await restoreSystemProxy(env.store, env.io);
      assert.equal(res.restored, true, '有磁盘备份时 restore 应成功');
      assert.equal(env.getProxy().server, '127.0.0.1:10808', '应按备份还原 ProxyServer');
      assert.equal(env.getProxy().enabled, true, '应按备份还原 ProxyEnable');
      assert.equal(env.getProxy().override, original.override, '应按备份还原 ProxyOverride');
      assert.equal(env.store.meta.get('proxy.original'), null, '还原后 SQLite 标记应被清除');
      console.log('  ✓ 磁盘备份回退：SQLite 标记丢失时仍能按备份还原');
    } finally {
      env.close();
    }
  }

  // --- 6. 启动 ensure 时标记丢失但磁盘备份仍在：复用磁盘备份，不把 10810 当原值覆盖 ---
  {
    const env = makeEnv();
    try {
      const original = env.getProxy();
      await applyCapture(env.store, 10810, [], env.io);
      env.store.meta.del('proxy.original'); // 模拟 SQLite 标记丢失，系统代理仍指向 10810
      env.setProxy({ enabled: true, server: '127.0.0.1:10810', override: '<local>;rewritten' });
      env.clearOps();
      const res = await applyCapture(env.store, 10810, ['*.windowsupdate.com'], env.io);
      assert.equal(res.applied, true, '磁盘备份仍在时应按已有备份 apply，而不是重新捕获 10810');
      assert.deepEqual(env.getBackup(), original, '不应把当前 10810 覆盖进磁盘备份');
      assert.deepEqual(
        JSON.parse(env.store.meta.get('proxy.original')),
        original,
        '应从磁盘备份恢复 SQLite 标记原值',
      );
      assert.equal(env.ops.filter(([op]) => op === 'backup-write').length, 0, '不应重写备份文件');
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
