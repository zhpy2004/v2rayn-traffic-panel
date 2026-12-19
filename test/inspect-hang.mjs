/**
 * 采样卡死 Node 进程的主线程调用栈多次。
 * 用法: node test/inspect-hang.mjs <pid> [采样次数]
 */
const pid = Number(process.argv[2]);
const samples = Number(process.argv[3] ?? 4);
process._debugProcess(pid);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let list = [];
for (let i = 0; i < 20 && !list.length; i += 1) {
  try {
    const res = await fetch('http://127.0.0.1:9229/json/list');
    list = await res.json();
  } catch {
    /* retry */
  }
  if (!list.length) await sleep(250);
}
if (!list.length) {
  console.log('inspector not reachable');
  process.exit(1);
}
const target = list.find((t) => t.type === 'node') ?? list[0];
console.log('target:', target.title, target.url);

const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0;
let pending = null;
const send = (method, params = {}) => ws.send(JSON.stringify({ id: ++id, method, params }));

ws.addEventListener('open', () => {
  send('Debugger.enable');
  send('Debugger.pause');
});

let current = 0;
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.method !== 'Debugger.paused') return;
  const frames = msg.params.callFrames
    .slice(0, 8)
    .map((f) => `${f.functionName || '(anon)'}@${f.url.split('/').pop()}:${f.location.lineNumber + 1}`);
  console.log(`\n#${++current} ${frames.join('  <-  ')}`);
  if (current >= samples) {
    ws.close();
    process.exit(0);
  }
  setTimeout(() => {
    send('Debugger.resume');
    setTimeout(() => send('Debugger.pause'), 300);
  }, 50);
});

setTimeout(() => {
  console.log('timeout');
  process.exit(2);
}, 20_000);
