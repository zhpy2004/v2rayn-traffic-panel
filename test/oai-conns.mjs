import { DatabaseSync } from 'node:sqlite';

const db = new DatabaseSync('data/traffic.db', { readOnly: true });
const rows = db
  .prepare("SELECT ts, host, route, up, down, dur FROM conns WHERE host LIKE '%oaistatic%' ORDER BY down DESC LIMIT 12")
  .all();
const mb = (n) => (n / 1048576).toFixed(1);
for (const r of rows) {
  console.log(
    new Date(r.ts).toLocaleString('zh-CN'),
    String(r.route).padEnd(7),
    `↓${mb(r.down).padStart(8)} MB`,
    `↑${mb(r.up).padStart(6)} MB`,
    `${String(r.dur).padStart(7)} ms`,
  );
}
console.log('\n按小时分布:');
const hours = db
  .prepare("SELECT strftime('%Y-%m-%d %H', ts/1000, 'unixepoch', 'localtime') h, COUNT(*) n, SUM(down) down FROM conns WHERE host LIKE '%oaistatic%' GROUP BY h ORDER BY down DESC LIMIT 8")
  .all();
for (const r of hours) console.log(`${r.h}:00  ${String(r.n).padStart(3)} 次  ${mb(r.down).padStart(8)} MB`);
db.close();
