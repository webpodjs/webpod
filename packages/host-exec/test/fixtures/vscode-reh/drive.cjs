// The REH server (out/server-main.js) as a child: wait for its port, GET /version, then (PHASE2) an ExtensionHost
// connection (exthost.cjs) and what its extension host read of /proc (trace-proc.cjs). stdout: the steps; stderr: the
// server's output and that record.
const cp = require('child_process'), http = require('http'), fs = require('fs'), path = require('path');
const t0 = Date.now(), ms = () => Date.now() - t0;
const data = path.join(process.cwd(), '.vsdata');
fs.mkdirSync(data, { recursive: true });
// NAMED_PIPE: the server's extension host connection as on Windows (it passes the socket over IPC elsewhere)
if (process.env.NAMED_PIPE) {
  const f = 'out/server-main.js', t = fs.readFileSync(f, 'utf8'), from = 'this.c=!ve||!this.n.args["socket-path"]';
  if (t.includes(from)) fs.writeFileSync(f, t.replace(from, 'this.c=!1'));
  else if (!t.includes('this.c=!1,this.f=!1')) throw new Error('NAMED_PIPE: ' + f + ' is not the build this fixture knows');
}
const args = ['out/server-main.js', '--host', '127.0.0.1', '--port', '3999', '--without-connection-token', '--accept-server-license-terms', '--server-data-dir', data, ...(process.env.SKIP_SHELL_ENV ? ['--force-disable-user-env'] : [])];
const traceFile = path.join(data, 'trace-proc.jsonl');
fs.rmSync(traceFile, { force: true });
const env = { ...process.env, ...(process.env.PHASE2 ? { NODE_OPTIONS: '--require ' + path.join(process.cwd(), 'trace-proc.cjs'), TRACE_PROC_FILE: traceFile } : {}) };
const s = cp.spawn(process.execPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
let out = '';
s.stdout.on('data', (d) => { out += d; process.stderr.write('[server] ' + d); });
s.stderr.on('data', (d) => process.stderr.write('[server:err] ' + d));
s.on('exit', (code, sig) => process.stderr.write('[server exit] ' + code + ' ' + sig + ' at ' + ms() + ' ms\n'));
const until = (re, t) => new Promise((res, rej) => { const i = setInterval(() => { if (re.test(out)) { clearInterval(i); res(); } else if (ms() > t) { clearInterval(i); rej(new Error('timeout waiting for ' + re)); } }, 20); });
(async () => {
  await until(/listening on/, 60000);
  console.log('listening');
  process.stderr.write('[drive] listening at ' + ms() + ' ms\n');
  const v = await new Promise((res) => http.get('http://127.0.0.1:3999/version', (r) => { r.resume(); r.on('end', () => res(r.statusCode)); }).on('error', (e) => res('error ' + e.code)));
  console.log('version', v);
  if (!process.env.PHASE2) return;
  await require('./exthost.cjs')(console.log, ms, s.pid);
  // What the extension host read of /proc and ran (stat calls left out), and the ports in /proc/net/tcp and tcp6 as
  // VS Code takes them (rows in state 0A)
  const lines = fs.existsSync(traceFile) ? fs.readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  for (const l of lines) if (l.op !== 'stat') process.stderr.write('[trace] ' + JSON.stringify(l).slice(0, 800) + '\n');
  const tcp = lines.filter((l) => l.op === 'readFile' && /^\/proc\/net\/tcp6?$/.test(l.p) && typeof l.ok === 'string').map((l) => l.ok);
  const ports = tcp.flatMap((t) => t.trim().split('\n').slice(1).map((r) => r.trim().split(/\s+/)).filter((r) => r[3] === '0A').map((r) => parseInt(r[1].split(':')[1], 16)));
  console.log('/proc/net/tcp read', tcp.length > 0, 'ports 5173', ports.includes(5173), '3999', ports.includes(3999));
})().catch((e) => { console.log('failed', e.message); process.exitCode = 1; }).finally(() => {
  // (the extension host waits for its connection's return a long while once the server is gone: it ends too)
  const ext = /<(\d+)> Launched Extension Host Process/.exec(out);
  if (ext) try { process.kill(Number(ext[1])); } catch {}
  s.kill();
});
