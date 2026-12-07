import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';
import { ports } from './env';

// (@webpodjs/tool-pyodide, claude/t253-pyodide and after): Pyodide's python as a host process in a pod, its
// servers as has host processes' (packages/e2e/tests/host-listen.spec.ts): flask run, uvicorn with FastAPI,
// python -m http.server and flask run --debug (its reloader: a node supervisor that keeps the port while the program
// starts again), each reached from the guest (busybox wget on 127.0.0.1, localhost and the guest's own address), by
// pod.fetch and by a preview; listen semantics through Python (0.0.0.0,::, port 0, EADDRINUSE both ways).
// The base image: no node in the guest, and no host shares (a host process's /tmp is not writable, which the reloader
// must not need). Staged by scripts/stage-pod.sh, and in the same roots by scripts/stage-pyodide.sh: pyo/tool.tgz (the
// package) and pyo/site.tar (flask, fastapi and uvicorn, installed by its own pip --target).
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));
const PY = '/workspace/pyo/package/bin/python.mjs';

// In the page: the package and the site-packages unpacked into /workspace, the app's files, and helpers.
async function setup() {
  const w = window as any;
  const pod = w.__pod;
  const sh = (cmd: string): Promise<string> => w.__sh(cmd);
  const { importTar } = await import('/sdk/index.js' as string);
  const gz = (res: Response) => res.body!.pipeThrough(new DecompressionStream('gzip'));
  await importTar(pod.fs, gz(await fetch('/pyo/tool.tgz')), '/workspace/pyo');
  await importTar(pod.fs, (await fetch('/pyo/site.tar')).body!, '/workspace/site');
  // The guest's DHCP lease first (host-listen.spec.ts).
  await sh("for i in $(seq 1 100); do grep -q '^eth0\\s00000000' /proc/net/route && break; sleep 0.1; done");
  await sh('mkdir -p /workspace/app /workspace/home');
  const pv = (who: string) => '<script>parent.postMessage({ pyo: ' + JSON.stringify(who) + ' + " " + location.pathname }, "*")</' + 'script>';
  await pod.fs.writeFile('/workspace/app/app.py', [
    'from flask import Flask, request',
    'app = Flask(__name__)',
    '@app.get("/hello")',
    'def hello(): return "flask hello from " + request.remote_addr',
    '@app.post("/echo")',
    'def echo(): return {"got": request.get_json()}',
    '@app.get("/pv")',
    'def pv(): return ' + JSON.stringify(pv('flask')),
    '',
  ].join('\n'));
  await pod.fs.writeFile('/workspace/app/api.py', [
    'from fastapi import FastAPI',
    'from fastapi.responses import HTMLResponse',
    'app = FastAPI()',
    '@app.get("/hello")',
    'async def hello(): return {"fastapi": "hello"}',
    '@app.get("/sync")',
    'def sync(): return {"fastapi": "sync"}',
    '@app.get("/pv", response_class=HTMLResponse)',
    'def pv(): return ' + JSON.stringify(pv('fastapi')),
    '',
  ].join('\n'));
  await pod.fs.writeFile('/workspace/app/index.html', pv('http.server'));
}

test('Pyodide python servers in a pod: the guest, pod.fetch and previews reach them', async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh and scripts/stage-pyodide.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(900_000);
  await page.goto('/pod-live/index.html?host=1&net=1&pod=e2e-pyo-' + Date.now());
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  await page.evaluate(setup);
  const r = await page.evaluate(async ([relay, py0]) => {
    const w = window as any;
    const pod = w.__pod;
    const sh = (cmd: string): Promise<string> => w.__sh(cmd);
    const out: Record<string, any> = {};
    let t = performance.now();
    const lap = () => { const n = performance.now(), d = Math.round(n - t); t = n; return d; };
    const wait = (p: Promise<unknown>, ms: number) => Promise.race([p, new Promise((ok) => setTimeout(() => ok('still running'), ms))]);
    // A python process (the package's bin/python.mjs, as its manifest's launcher runs it), its output kept.
    const py = (args: string[], env: Record<string, string> = {}) => {
      const p = pod.spawn('node', [py0, '--webpod-as', 'python', ...args], { cwd: '/workspace/app', env: { HOME: '/workspace/home', PYTHONPATH: '/workspace/site', ...env }, stdin: '' });
      const log = { out: '', err: '' };
      const drain = async (s: ReadableStream<Uint8Array>, k: 'out' | 'err') => { const rd = s.getReader(), d = new TextDecoder(); for (;;) { const x = await rd.read(); if (x.done) break; log[k] += d.decode(x.value, { stream: true }); } };
      drain(p.stdout, 'out').catch(() => {});
      drain(p.stderr, 'err').catch(() => {});
      return { p, log };
    };
    // Until the guest gets an answer on 127.0.0.1:port (up to 90 s).
    const up = async (port: number, path: string) => {
      const said = (await sh('for i in $(seq 1 450); do wget -qO- -T 3 http://127.0.0.1:' + port + path + ' >/dev/null 2>&1 && echo up && exit 0; sleep 0.2; done; echo down')).trim();
      return { said, ms: lap() };
    };
    const wget = async (url: string) => (await sh('wget -qO- -T 10 ' + url + '; echo " [exit $?]"')).trim();
    const fetched = async (url: string, init?: RequestInit) => { try { const res = await pod.fetch(url, init); return res.status + ' ' + (await res.text()).trim(); } catch (e) { return 'error ' + ((e as Error)?.message ?? e); } };
    const preview = async (port: number, path: string) => {
      const url = await pod.net.expose(port, { relay });
      const got = new Promise((ok) => addEventListener('message', function on(e) { if (e.data?.pyo) { removeEventListener('message', on); ok(e.data.pyo); } }));
      const frame = document.createElement('iframe');
      frame.src = url + path.slice(1);
      document.body.append(frame);
      const said = await Promise.race([got, new Promise((ok) => setTimeout(() => ok('timeout'), 60000))]);
      frame.remove();
      return { url, said };
    };
    const reach = async (port: number, path: string) => ({ guest: await wget('http://127.0.0.1:' + port + path), guestLocalhost: await wget('http://localhost:' + port + path), fetch: await fetched('http://localhost:' + port + path) });
    const stop = async (s: { p: any; log: { err: string } }) => { s.p.kill('SIGINT'); return { exit: await wait(s.p.exit, 20000), stderr: s.log.err.slice(-1500) }; };

    // flask run
    const flask = py(['-m', 'flask', '--app', 'app', 'run', '--port', '5000']);
    out.flask = { runner: flask.p.runner, up: await up(5000, '/hello'), ...(await reach(5000, '/hello')) };
    out.flask.post = await fetched('http://localhost:5000/echo', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: [1, 2] }) });
    out.flask.preview = await preview(5000, '/pv');
    Object.assign(out.flask, await stop(flask));

    // uvicorn with FastAPI (an async and a sync endpoint)
    const api = py(['-m', 'uvicorn', 'api:app', '--port', '8000']);
    out.uvicorn = { runner: api.p.runner, up: await up(8000, '/hello'), ...(await reach(8000, '/hello')) };
    out.uvicorn.sync = await fetched('http://localhost:8000/sync');
    out.uvicorn.preview = await preview(8000, '/pv');
    Object.assign(out.uvicorn, await stop(api));

    // python -m http.server
    const hs = py(['-m', 'http.server', '8080', '--bind', '127.0.0.1']);
    out.httpServer = { runner: hs.p.runner, up: await up(8080, '/index.html'), ...(await reach(8080, '/app.py')) };
    out.httpServer.preview = await preview(8080, '/index.html');
    Object.assign(out.httpServer, await stop(hs));

    // listen semantics: 0.0.0.0 (the guest's own address too),:: (0.0.0.0 in the guest, which has no IPv6),
    // port 0, EADDRINUSE against a host process and against the guest, both ways.
    const ip = (await sh("ip -4 addr show eth0 | sed -n 's/.*inet \\([0-9.]*\\).*/\\1/p'")).trim();
    const any = py(['-m', 'flask', '--app', 'app', 'run', '--host', '0.0.0.0', '--port', '5003']);
    out.any = { up: await up(5003, '/hello'), guestIp: await wget('http://' + ip + ':5003/hello'), fetch: await fetched('http://localhost:5003/hello'), stderr: any.log.err.slice(-1500) };
    const v6 = py(['-m', 'uvicorn', 'api:app', '--host', '::', '--port', '8001']);
    out.v6 = { up: await up(8001, '/hello'), guestIp: await wget('http://' + ip + ':8001/hello'), fetch: await fetched('http://localhost:8001/hello'), stderr: v6.log.err.slice(-1500) };
    const zero = py(['-u', '-m', 'http.server', '0', '--bind', '127.0.0.1']);
    for (let i = 0; i < 300 && !/port \d+/.test(zero.log.out); i++) await new Promise((ok) => setTimeout(ok, 200));
    const port0 = Number(/port (\d+)/.exec(zero.log.out)?.[1] ?? 0);
    out.zero = { stderr: zero.log.err.slice(-1500), port: port0, guest: port0 ? (await sh('wget -qO- -T 10 http://127.0.0.1:' + port0 + '/index.html >/dev/null; echo "exit $?"')).trim() : 'no port', fetch: port0 ? (await fetched('http://localhost:' + port0 + '/index.html')).slice(0, 3) : 'no port' };
    const clash = py(['-c', 'import asyncio\nasync def main():\n    try:\n        await asyncio.start_server(lambda r, w: None, "127.0.0.1", 5003)\n        print("listening")\n    except OSError as e:\n        print(type(e).__name__, e.strerror)\nasyncio.run(main())']);
    await wait(clash.p.exit, 60000);
    await new Promise((ok) => setTimeout(ok, 300));
    out.inuse = { asyncio: clash.log.out.trim() };
    out.inuse.guest = (await sh('timeout 3 nc -l -p 5003 2>&1; echo exit $?')).trim();
    const g = pod.spawn('sh', ['-c', 'exec nc -l -p 5004'], { stdin: '' });
    await sh('sleep 1');
    const late = py(['-m', 'flask', '--app', 'app', 'run', '--port', '5004']);
    out.inuse.ofGuest = { exit: await wait(late.p.exit, 60000) };
    await new Promise((ok) => setTimeout(ok, 300));
    out.inuse.ofGuest.stderr = late.log.err;
    g.kill();
    for (const x of [any, v6, zero]) x.p.kill('SIGINT');
    await Promise.all([any, v6, zero].map((x) => x.p.exit.catch(() => {})));
    lap();

    // flask run --debug, its reloader as it is (no TMPDIR: the base image's /tmp is not a host process's): an edit
    // in the guest (sed -i), the program again on the same port.
    const dbg = py(['-m', 'flask', '--app', 'app', 'run', '--debug', '--port', '5001']);
    out.reload = { up: await up(5001, '/hello') };
    out.reload.before = (await sh('wget -qO- -T 10 http://127.0.0.1:5001/hello')).trim();
    await sh("sed -i 's/flask hello/flask howdy/' /workspace/app/app.py");
    lap();
    out.reload.after = (await sh('for i in $(seq 1 300); do r=$(wget -qO- -T 5 http://127.0.0.1:5001/hello 2>/dev/null); case "$r" in *howdy*) echo "$r"; exit 0;; esac; sleep 0.2; done; echo timeout')).trim();
    out.reload.ms = lap();
    out.reload.fetch = await fetched('http://localhost:5001/hello');
    out.reload.preview = await preview(5001, '/pv');
    Object.assign(out.reload, await stop(dbg));
    return out;
  }, ['http://127.0.0.1:' + ports.preview + '/preview-relay.html?p={id}', PY] as const);
  console.log('pyodide-pod', JSON.stringify(r, null, 1));

  const from = /^flask hello from 127\.0\.0\.1 \[exit 0\]$/;
  const said = (x: { url: string; said: unknown }, who: string, path: string) => expect(x.said).toBe(who + ' ' + new URL(x.url).pathname + path);
  expect(r.flask).toMatchObject({ runner: 'host', up: { said: 'up' }, fetch: '200 flask hello from 127.0.0.1', post: '200 {"got":{"a":[1,2]}}' });
  expect(r.flask.guest).toMatch(from);
  expect(r.flask.guestLocalhost).toMatch(from);
  said(r.flask.preview, 'flask', 'pv');
  expect(r.uvicorn).toMatchObject({ runner: 'host', up: { said: 'up' }, guest: '{"fastapi":"hello"} [exit 0]', guestLocalhost: '{"fastapi":"hello"} [exit 0]', fetch: '200 {"fastapi":"hello"}', sync: '200 {"fastapi":"sync"}' });
  said(r.uvicorn.preview, 'fastapi', 'pv');
  expect(r.httpServer).toMatchObject({ runner: 'host', up: { said: 'up' } });
  expect(r.httpServer.guest).toMatch(/^from flask import Flask/);
  expect(r.httpServer.fetch).toMatch(/^200 from flask import Flask/);
  said(r.httpServer.preview, 'http.server', 'index.html');

  expect(r.any, r.any.stderr).toMatchObject({ up: { said: 'up' }, guestIp: 'flask hello from 127.0.0.1 [exit 0]', fetch: '200 flask hello from 127.0.0.1' });
  expect(r.v6, r.v6.stderr).toMatchObject({ up: { said: 'up' }, guestIp: '{"fastapi":"hello"} [exit 0]', fetch: '200 {"fastapi":"hello"}' });
  expect(r.zero.port).toBeGreaterThan(1023);
  expect(r.zero).toMatchObject({ guest: 'exit 0', fetch: '200' });
  // CPython's words (errno 3 is emscripten's EADDRINUSE), werkzeug's two lines
  expect(r.inuse.asyncio).toBe("OSError error while attempting to bind on address ('127.0.0.1', 5003): [errno 3] address already in use");
  expect(r.inuse.guest).toBe('nc: bind: Address in use\nexit 1');
  expect(r.inuse.ofGuest.exit).toEqual({ code: 1, signal: null });
  expect(r.inuse.ofGuest.stderr).toBe('Address already in use\nPort 5004 is in use by another program. Either identify and stop that program, or start the server with a different port.\n');

  expect(r.reload).toMatchObject({ up: { said: 'up' }, before: 'flask hello from 127.0.0.1', after: 'flask howdy from 127.0.0.1', fetch: '200 flask howdy from 127.0.0.1' });
  said(r.reload.preview, 'flask', 'pv');
});

// The guest's node running Pyodide (WEBPOD_NODE=guest), which the engine's x86 emulation got wrong on 0.2.3: "memory
// access out of bounds" after about two minutes (natively, the same image's node runs it in 2 s). Not something
// the package does (without JSPI it stops with an error instead of running in the guest): a check for the engine.
// PYO_GUEST=1, with an image that has node staged as images/base (webpod-images/build.sh node-fast) and PYO_POD_QS=&shares=1.
test('Pyodide on the guest node (the engine)', async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD || process.env.PYO_GUEST !== '1', 'PYO_GUEST=1, WEBPOD_E2E_POD=1 and an image with node staged as images/base');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(900_000);
  await page.goto('/pod-live/index.html?host=1&net=1&pod=e2e-pyo-guest-' + Date.now() + (process.env.PYO_POD_QS ?? ''));
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  await page.evaluate(setup);
  const r = await page.evaluate(async (py0) => {
    const pod = (window as any).__pod;
    const t0 = performance.now();
    const p = pod.spawn('node', ['--experimental-wasm-jspi', py0, '--webpod-as', 'python', '-c', 'import sys; print("guest", sys.version.split()[0])'], { cwd: '/workspace/app', env: { HOME: '/workspace/home', WEBPOD_NODE: 'guest' }, stdin: '' });
    const [stdout, stderr, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), Promise.race([p.exit, new Promise((ok) => setTimeout(() => ok('still running'), 600000))])]);
    return { runner: p.runner, exit, stdout: stdout.trim(), stderr: stderr.slice(-1500), ms: Math.round(performance.now() - t0) };
  }, PY);
  console.log('pyodide-guest', JSON.stringify(r));
  expect(r).toMatchObject({ runner: 'guest', exit: { code: 0, signal: null }, stdout: expect.stringMatching(/^guest 3\.\d+\.\d+$/) });
});
