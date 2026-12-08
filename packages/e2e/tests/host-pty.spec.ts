import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: node-pty on the host (host-exec's substitute, src/impl-node-pty.js): a host process loads node-pty's binding (its
// build/Release/pty.node path) and drives it as node-pty's lib/unixTerminal.js does, on a terminal of the guest's (the
// agent's pty): its size and a resize, its input echoed, its output held back while the stream is paused (the guest's
// writer waits), its exit code, and a kill.
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));

const SCRIPT = String.raw`const fs = require('fs'), tty = require('tty');
const pty = require('./node_modules/node-pty/build/Release/pty.node');
const exits = [];
const env = ['TERM=xterm-256color', 'PS1=$ ', 'HOME=/root', 'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'];
const fork = (args) => pty.fork('sh', args, env, '/workspace/pty', 80, 24, -1, -1, true, '', (code, signal) => exits.push([code, signal]));
let out = '';
const until = (f, ms = 60000) => new Promise((res, rej) => { const end = Date.now() + ms; const t = setInterval(() => { if (f()) { clearInterval(t); res(); } else if (Date.now() > end) { clearInterval(t); rej(new Error('timed out: ' + JSON.stringify(out.slice(-300)))); } }, 10); });
const term = fork([]);
console.log(term.pid > 0, tty.isatty(term.fd), pty.process(term.fd, term.pty));
const s = new tty.ReadStream(term.fd);
s.setEncoding('utf8');
s.on('data', (d) => (out += d));
const write = (text) => new Promise((res) => fs.write(term.fd, Buffer.from(text), 0, () => res()));
const run = async (cmd, re) => { out = ''; await write(cmd + '\r'); await until(() => re.test(out)); return out; };
(async () => {
  await until(() => out.includes('$ '));
  console.log(/24 80\r\n/.test(await run('stty size', /24 80\r\n/)));
  pty.resize(term.fd, 100, 30);
  console.log(/30 100\r\n/.test(await run('stty size', /30 100\r\n/)));
  console.log(/xterm-256color\r\n/.test(await run('echo $TERM', /xterm-256color\r\n/)));
  // paused: the guest's writer waits once what is on the way fills up (its echo done not written)
  s.pause();
  out = '';
  await write('head -c 4000000 /dev/zero | tr "\\0" y; echo done > /workspace/pty/flag\r');
  await new Promise((r) => setTimeout(r, 3000));
  const held = !fs.existsSync('/workspace/pty/flag');
  s.resume();
  await until(() => fs.existsSync('/workspace/pty/flag'));
  const run4m = () => (out.match(/y+/g) || []).reduce((m, x) => Math.max(m, x.length), 0);
  await until(() => run4m() >= 4000000);
  console.log(held, run4m());
  let closed = false;
  s.on('close', () => (closed = true));
  await write('exit 3\r');
  await until(() => closed && exits.length === 1);
  console.log(JSON.stringify(exits[0]));
  const t2 = fork(['-c', 'sleep 30']), s2 = new tty.ReadStream(t2.fd);
  s2.resume();
  await new Promise((r) => setTimeout(r, 500));
  process.kill(t2.pid, 'SIGTERM');
  await until(() => exits.length === 2);
  console.log(JSON.stringify(exits[1]));
})().catch((e) => { console.error(e.message); process.exit(1); });
`;

test('node-pty on the host: a terminal of the guest\'s (size, resize, input, a paused reader, exit, kill)', async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(300_000);
  await page.goto(`/pod-live/index.html?host=1&pod=e2e-pty-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const r = await page.evaluate(async (script) => {
    const pod = (window as any).__pod;
    await pod.fs.mkdir('/workspace/pty/node_modules/node-pty/build/Release', { recursive: true });
    await pod.fs.writeFile('/workspace/pty/node_modules/node-pty/build/Release/pty.node', '');
    await pod.fs.writeFile('/workspace/pty/t.js', script);
    const p = pod.spawn('node', ['t.js'], { cwd: '/workspace/pty' });
    const [out, err, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]);
    return { runner: p.runner, code: st.code, out, err: err.slice(0, 500) };
  }, SCRIPT);
  expect(r.runner).toBe('host');
  expect(r, r.err).toMatchObject({ code: 0, out: 'true true sh\ntrue\ntrue\ntrue\ntrue 4000000\n[3,0]\n[0,15]\n' });
});
