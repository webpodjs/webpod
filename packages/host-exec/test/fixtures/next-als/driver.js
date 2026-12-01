// next dev --webpack (NEXT_MODE=start: next start, after a native next build --webpack), then N concurrent requests
// with their own x-id header and cookie: each page must see its own (headers() and cookies() read the request's
// AsyncLocalStorage store, across awaits and timers). NO_AGENT=1: a connection per request (host sockets drop a
// kept-alive one). NEXT_NODE_ARGS: node options for next (test/acf-native.mjs, the rewrite on native node).
// In host mode (run.mjs --project, see README.md "AsyncLocalStorage"): PROJECT_SKIP the 97 MB native swc and source
// maps, PROJECT_OVERLAY a stand-in package of @next/swc-linux-x64-{gnu,musl} (its .node any text: dlopen fails, next
// goes on to wasm), NEXT_TEST_WASM_DIR next's wasm build (next would download it with npm through sh otherwise).
const { spawn } = require('child_process');
const http = require('http');
const N = Number(process.argv[2] ?? 20), port = 3000 + Math.floor(Math.random() * 1000);
const mode = process.env.NEXT_MODE || 'dev';
const child = spawn(process.execPath, [...(process.env.NEXT_NODE_ARGS ? process.env.NEXT_NODE_ARGS.split(' ') : []), 'node_modules/next/dist/bin/next', mode, ...(mode === 'dev' ? ['--webpack'] : []), '-p', String(port)], { env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
let exited = null;
child.on('exit', (code, sig) => { exited = code ?? sig; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const get = (id) => new Promise((resolve, reject) => {
  const r = http.get({ host: 'localhost', port, path: '/', ...(process.env.NO_AGENT ? { agent: false } : {}), headers: { 'x-id': id, cookie: 'k=c' + id } }, (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
  r.on('error', reject);
  r.setTimeout(300000, () => r.destroy(new Error('timeout')));
});
const field = (body, name) => { const m = new RegExp(name + '=(?:<!-- -->)?([^<=]*)(?:<!-- -->)?=').exec(body); return m ? m[1] : null; };
(async () => {
  const t0 = Date.now();
  let first;
  for (;;) {
    const gone = new Promise((_, reject) => { const t = setInterval(() => { if (exited !== null) { clearInterval(t); reject(new Error('exited')); } }, 200); get.done = () => clearInterval(t); });
    try { first = await Promise.race([get('warm'), gone]); if (first.status === 200 || first.status === 500) break; } catch {} finally { get.done(); }
    if (Date.now() - t0 > 600000 || exited !== null) throw new Error('not ready (next exited: ' + exited + ')');
    await sleep(300);
  }
  const firstMs = Date.now() - t0;
  if (first.status !== 200) process.stderr.write('first response ' + first.status + ': ' + first.body.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').slice(0, 1500) + '\n');
  const ids = Array.from({ length: N }, (_, i) => 'id' + i);
  const t1 = Date.now();
  const rs = await Promise.all(ids.map((id) => get(id).catch((e) => ({ status: 'error ' + e.message, body: '' }))));
  const burstMs = Date.now() - t1;
  const count = (f) => rs.filter((r, i) => f(r, ids[i])).length;
  console.log('status 200: ' + count((r) => r.status === 200) + '/' + N);
  const other = rs.filter((r) => r.status !== 200).map((r) => r.status);
  if (other.length) process.stderr.write('not 200: ' + JSON.stringify(other) + '\n');
  console.log('outer x-id: ' + count((r, id) => field(r.body, 'outer') === id) + '/' + N);
  console.log('inner x-id: ' + count((r, id) => field(r.body, 'inner') === id) + '/' + N);
  console.log('cookie: ' + count((r, id) => field(r.body, 'cookie') === 'c' + id) + '/' + N);
  const bad = rs.find((r, i) => field(r.body, 'outer') !== ids[i]);
  if (bad) process.stderr.write('a response: ' + bad.status + ' ' + bad.body.slice(0, 600).replace(/\s+/g, ' ') + '\n');
  const errs = [...new Set(log.match(/(Error|Invariant)[^\n]*/g) ?? [])].slice(0, 5);
  process.stderr.write(JSON.stringify({ firstMs, burstMs, errors: errs }) + '\n');
  child.kill('SIGTERM');
  setTimeout(() => process.exit(0), 500);
})().catch((e) => { process.stderr.write(String(e.stack || e) + '\n' + log.slice(0, 5000) + '\n'); child.kill('SIGKILL'); process.exit(1); });
