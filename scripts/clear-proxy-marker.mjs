/**
 * 读取/清除面板的“已接管系统代理”标记（SQLite meta['proxy.original']）。
 * 仅由 scripts/restore-proxy.ps1（卸载流程内部还原）调用，面板没运行也能生效。
 * 用法:
 *   node --disable-warning=ExperimentalWarning scripts/clear-proxy-marker.mjs <traffic.db>
 *   node --disable-warning=ExperimentalWarning scripts/clear-proxy-marker.mjs --read <traffic.db>
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const readMode = args.includes('--read');
const dbFile = args.find((arg) => arg !== '--read');
if (!dbFile) {
  console.error('usage: node clear-proxy-marker.mjs [--read] <traffic.db>');
  process.exit(2);
}
if (!existsSync(dbFile)) {
  if (!readMode) console.log(`DB not found, nothing to clear: ${dbFile}`);
  process.exit(0);
}

let changes = 0;
const db = new DatabaseSync(resolve(dbFile), { timeout: 5000 });
try {
  const hasMeta = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (hasMeta) {
    if (readMode) {
      const row = db.prepare("SELECT v FROM meta WHERE k = 'proxy.original'").get();
      if (row?.v) process.stdout.write(String(row.v));
      process.exitCode = 0;
    } else {
      const res = db.prepare("DELETE FROM meta WHERE k = 'proxy.original'").run();
      changes = Number(res.changes ?? 0);
    }
  }
} finally {
  db.close();
}
if (!readMode) {
  console.log(
    changes > 0
      ? 'Cleared panel proxy capture marker (meta.proxy.original)'
      : 'No panel proxy capture marker found',
  );
}
