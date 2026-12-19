import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('data/traffic.db', { readOnly: true });
const targets = [
  ['2026-11-19T01:09:58', '1GB 下载'],
  ['2026-11-18T16:24:53', '527MB 下载'],
];
for (const [iso, label] of targets) {
  const ts = new Date(iso.replace('T', ' ')).getTime();
  console.log(`\n=== ${label} 前后 3 分钟 ===`);
  const rows = db
    .prepare('SELECT ts, host, route, down FROM conns WHERE ts BETWEEN ? AND ? ORDER BY ts')
    .all(ts - 180_000, ts + 180_000);
  for (const r of rows) {
    console.log(new Date(r.ts).toLocaleTimeString('zh-CN'), String(r.route).padEnd(6), String((r.down / 1048576).toFixed(1)).padStart(8), 'MB', r.host);
  }
}
db.close();
