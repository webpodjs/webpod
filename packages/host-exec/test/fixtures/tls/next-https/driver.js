// next dev --webpack over https: with the given certificate (--experimental-https-key / -cert: "key"), or
// next's own (mkcert, which next downloads from GitHub and runs: "mkcert"; in host mode the binary runs in the guest, and
// without a CORS proxy the download fails, then next serves http); then a request from the pod over https, else http.
// In host mode (run.mjs --project): PROJECT_SKIP next's native SWC, PROJECT_OVERLAY swc-overlay (stand-ins whose
// .node does not load: next goes on to its wasm build, NEXT_TEST_WASM_DIR).
const { spawn } = require('child_process');
const https = require('https'), http = require('http');
const how = process.argv[2] ?? 'key', port = 3000 + Math.floor(Math.random() * 1000);
const args = ['node_modules/next/dist/bin/next', 'dev', '--webpack', '--experimental-https', ...(how === 'key' ? ['--experimental-https-key', 'certs/key.pem', '--experimental-https-cert', 'certs/cert.pem'] : []), '-p', String(port)];
const child = spawn(process.execPath, args, { env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '', exited = null;
child.stdout.on('data', (d) => { log += d; }); child.stderr.on('data', (d) => { log += d; });
child.on('exit', (code, sig) => { exited = code ?? sig; });
const get = (mod) => new Promise((resolve, reject) => {
  const r = mod.get({ host: 'localhost', port, path: '/', agent: false, rejectUnauthorized: false, headers: { 'x-id': 'tls', cookie: 'k=ctls' } }, (res) => { let b = ''; res.setEncoding('utf8'); res.on('data', (d) => { b += d; }); res.on('end', () => resolve({ status: res.statusCode, body: b })); });
  r.on('error', reject);
  r.setTimeout(300000, () => r.destroy(new Error('timeout')));
});
(async () => {
  const t0 = Date.now();
  let res, scheme;
  for (;;) {
    for (const [s, mod] of [['https', https], ['http', http]]) {
      try { res = await get(mod); scheme = s; break; } catch {}
    }
    if (res || exited !== null || Date.now() - t0 > 600000) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const local = /Local:\s+(\S+)/.exec(log.replace(/\x1b\[[0-9;]*m/g, ''))?.[1]?.replace(String(port), 'PORT');
  console.log('next said Local:', local);
  console.log(res ? scheme + ' ' + res.status + ' ' + /outer=(?:<!-- -->)?tls/.test(res.body) : 'no answer (next exited: ' + exited + ')');
  if (!res || res.status !== 200) process.stderr.write(log.slice(0, 4000) + '\n');
  const notes = [...new Set(log.match(/(Error|Failed|Falling|mkcert)[^\n]*/g) ?? [])].slice(0, 6);
  process.stderr.write(JSON.stringify({ ms: Date.now() - t0, notes }) + '\n');
  child.kill('SIGTERM');
  setTimeout(() => process.exit(0), 500);
})();
