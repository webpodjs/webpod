import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';
import { ports } from './env';

//: host processes' servers in a pod (the agent holds their ports in the guest, docs/design/agent-protocol.md "Host
// listen"; the net Worker takes the page's connections, packages/net-worker/README.md): the addresses node listens
// on, port 0, EADDRINUSE as node has it (against another host process, the same one, the guest's), half-open
// connections, and who reaches them: the guest (wget, nc), host processes, pod.fetch, pod.net.connect and previews;
// the other way, a host process reaching a guest server on the pod's localhost. The guest's kernel has no IPv6: a
// host server on :: or ::1 is held there as 0.0.0.0 or 127.0.0.1, and the guest reaches it over IPv4.
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));

type Listened = { address?: string; family?: string; port?: number; error?: string; errno?: number; syscall?: string; message?: string };

test('host processes listen as node does, and the guest, the page and previews reach them', async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(600_000);
  await page.goto(`/pod-live/index.html?host=1&net=1&pod=e2e-listen-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const r = await page.evaluate(async (relay) => {
    const w = window as any;
    const pod = w.__pod;
    const sh = (cmd: string): Promise<string> => w.__sh(cmd);
    const text = (s: ReadableStream<Uint8Array>) => new Response(s).text();
    // The first n lines a process prints (it goes on running).
    const lines = async (p: any, n: number) => {
      const reader = p.stdout.getReader(), dec = new TextDecoder();
      const ended = p.exit.then(() => ({ done: true }), () => ({ done: true }));
      let s = '', read: Promise<{ value?: Uint8Array; done?: boolean }> | null = null;
      const until = Date.now() + 60000;
      while (s.split('\n').length <= n && Date.now() < until) {
        // One read at a time: a read given up on would take the bytes the next one waits for.
        read ??= reader.read();
        const x = await Promise.race([read, ended, new Promise((ok) => setTimeout(() => ok(null), 1000))]) as { value?: Uint8Array; done?: boolean } | null;
        if (x === null) continue;
        read = null;
        if (x.value) s += dec.decode(x.value, { stream: true });
        if (x.done) break;
      }
      // (A read may be pending: an engine that does not take the lock back then keeps it; the stream is not read again.)
      try { reader.releaseLock(); } catch {}
      return s.split('\n').slice(0, n);
    };
    const host = (code: string) => pod.spawn('node', ['-e', code], { stdin: '' });
    const node = async (code: string) => {
      const p = host(code);
      const [stdout, stderr, st] = await Promise.all([text(p.stdout), text(p.stderr), p.exit]);
      return { runner: p.runner as string, code: st.code as number, stdout: (stdout as string).trim(), stderr: (stderr as string).slice(0, 300) };
    };
    // An HTTP server on host:port that says who asked and where; it prints server.address() or its error.
    const server = (h: string | undefined, port: number, more = '') => host(`
      const http = require('http');
      const s = http.createServer((q, res) => res.end(q.url + ' from ' + q.socket.remoteAddress + ':' + q.socket.remotePort + ' at ' + q.socket.localAddress + ':' + q.socket.localPort));
      s.on('error', (e) => console.log(JSON.stringify({ error: e.code, errno: e.errno, syscall: e.syscall, address: e.address, port: e.port, message: e.message })));
      s.listen(${port}, ${h === undefined ? 'undefined' : JSON.stringify(h)}, () => console.log(JSON.stringify(s.address())));
      ${more}`);
    const listened = async (p: any): Promise<Listened> => JSON.parse((await lines(p, 1))[0] || '{}');
    const fetched = async (url: string) => { try { const res = await pod.fetch(url); return res.status + ' ' + (await res.text()); } catch (e) { return 'error ' + ((e as Error)?.message ?? e); } };
    const get = (url: string) => node(`require('http').get('${url}', (r) => { let b = ''; r.on('data', (c) => (b += c)); r.on('end', () => console.log(r.statusCode, b.trim())); }).on('error', (e) => console.log('error', e.code))`).then((x) => x.stdout);
    const out: Record<string, any> = {};
    // The guest's DHCP lease first: boot does not wait for it, and an engine's agent before resets a guest
    // connection to a host server made before it (this tree's waits for it: crates/webpod-agent/tests/hostlisten.rs).
    await sh("for i in $(seq 1 100); do grep -q '^eth0\\s00000000' /proc/net/route && break; sleep 0.1; done");

    // Addresses: each server reached from the guest (127.0.0.1, localhost), by pod.fetch and by another host process.
    out.addresses = [];
    const keep: any[] = [];
    for (const [h, port] of [['127.0.0.1', 18001], ['0.0.0.0', 18002], ['::', 18003], ['localhost', 18004], [undefined, 18005], ['::1', 18006], ['127.0.0.1', 0]] as Array<[string | undefined, number]>) {
      const p = server(h, port);
      const address = await listened(p);
      const at = address.port ?? port;
      out.addresses.push({
        host: h ?? null, runner: p.runner, address,
        guest: await sh(`wget -qO- -T 10 http://127.0.0.1:${at}/g; echo " [exit $?]"`), guestLocalhost: await sh(`wget -qO- -T 10 http://localhost:${at}/g; echo " [exit $?]"`),
        fetch: await fetched(`http://localhost:${at}/f`), fetch127: await fetched(`http://127.0.0.1:${at}/f`),
        fromHost: await get(`http://localhost:${at}/h`),
      });
      keep.push(p);
    }
    // The guest's own address: a server on 0.0.0.0 is there, one on 127.0.0.1 is not.
    const ip = (await sh("ip -4 addr show eth0 | sed -n 's/.*inet \\([0-9.]*\\).*/\\1/p'")).trim();
    out.guestIp = { any: await sh(`wget -qO- -T 5 http://${ip}:18002/ip`), loopback: await sh(`wget -qO- -T 5 http://${ip}:18001/ip`) };
    // A host client's own end of a connection to the pod's localhost: loopback.
    out.clientEnd = (await node("const s = require('net').connect(18001, 'localhost', () => { console.log(s.localAddress, s.localPort > 0, s.remoteAddress, s.remotePort); s.end(); })")).stdout;
    for (const p of keep) p.kill();
    await Promise.all(keep.map((p) => p.exit.catch(() => {})));

    // EADDRINUSE: another host process on the address or on 0.0.0.0, the same process again, the guest on the host's
    // port, a host process on the guest's.
    const first = server('127.0.0.1', 18010);
    out.inuse = { first: await listened(first) };
    out.inuse.again = await listened(server('127.0.0.1', 18010));
    out.inuse.any = await listened(server('0.0.0.0', 18010));
    const twice = server('127.0.0.1', 18011, `const s2 = http.createServer(); s2.on('error', (e) => console.log(JSON.stringify({ error: e.code, errno: e.errno, syscall: e.syscall }))); setTimeout(() => s2.listen(18011, '127.0.0.1'), 300);`);
    out.inuse.sameProcess = (await lines(twice, 2)).map((l) => JSON.parse(l || '{}'));
    twice.kill();
    out.inuse.guest = await sh('timeout 3 nc -l -p 18010 2>&1; echo exit $?');
    out.inuse.guestLoopback = await sh('timeout 3 nc -l -s 127.0.0.1 -p 18010 2>&1; echo exit $?');
    first.kill();
    const g = pod.spawn('sh', ['-c', `WEBPOD_NODE=guest exec node -e "require('http').createServer((q, r) => r.end('guest ' + q.url)).listen(18020, '127.0.0.1', () => console.log('listening'))"`], { stdin: '' });
    out.guestServer = { runner: g.runner, up: (await lines(g, 1))[0] };
    out.inuse.ofGuest = await listened(server('127.0.0.1', 18020));
    out.inuse.ofGuestAny = await listened(server(undefined, 18020));
    // The other way: a host process reaches the guest's server on the pod's localhost.
    out.toGuest = { localhost: await get('http://localhost:18020/x'), loopback: await get('http://127.0.0.1:18020/y') };
    g.kill();

    // A port is free again once its server closed, or its process ended.
    const again = host(`const http = require('http'); const s = http.createServer((q, r) => r.end('one')); s.listen(18014, () => { console.log('up'); s.close(() => { const s2 = http.createServer((q, r) => r.end('two')); s2.on('error', (e) => console.log(e.code)); s2.listen(18014, () => console.log('again')); }); });`);
    out.relisten = { lines: await lines(again, 2), guest: await sh('wget -qO- -T 5 http://127.0.0.1:18014/') };
    again.kill();
    await again.exit.catch(() => {});
    const after = server('127.0.0.1', 18014);
    out.relisten.afterExit = await listened(after);
    after.kill();

    // allowHalfOpen: the server answers after the client ended its side, to the guest, a host process and the page.
    const half = host(`const s = require('net').createServer({ allowHalfOpen: true }, (c) => { let b = ''; c.on('data', (d) => (b += d)); c.on('end', () => setTimeout(() => c.end('got ' + b.trim() + ' after end'), 200)); }); s.listen(18030, () => console.log('up'));`);
    await lines(half, 1);
    out.halfOpen = {
      guest: await sh('echo hi | timeout 5 nc 127.0.0.1 18030'),
      host: (await node(`const c = require('net').connect(18030, 'localhost', () => c.end('hi')); let b = ''; c.on('data', (d) => (b += d)); c.on('end', () => console.log(b)); c.on('error', (e) => console.log('error', e.code))`)).stdout,
    };
    const sock = await pod.net.connect(18030);
    const wr = sock.writable.getWriter();
    await wr.write(new TextEncoder().encode('hi'));
    await wr.close();
    out.halfOpen.page = await text(sock.readable);
    half.kill();

    // A preview of a host server.
    const pv = host(`const s = require('http').createServer((q, res) => { res.setHeader('content-type', 'text/html'); res.end('<script>parent.postMessage({ hostListen: location.pathname + \\' from \\' + ' + JSON.stringify('host') + ' }, \\'*\\')<' + '/script>'); }); s.listen(18040, '127.0.0.1', () => console.log('up'));`);
    await lines(pv, 1);
    const url = await pod.net.expose(18040, { relay });
    const got = new Promise((ok) => addEventListener('message', (e) => e.data?.hostListen && ok(e.data.hostListen)));
    const frame = document.createElement('iframe');
    frame.src = url + 'pv';
    document.body.append(frame);
    out.preview = { url, said: await Promise.race([got, new Promise((ok) => setTimeout(() => ok('timeout'), 30000))]) };
    pv.kill();
    return out;
  }, `http://127.0.0.1:${ports.preview}/preview-relay.html?p={id}`);
  console.log('host-listen', JSON.stringify(r));

  // A local end and a peer as node has them for a loopback connection: the address it came to (an unspecified one's
  // loopback, IPv4-mapped on ::) and that family's loopback, on a port of the ephemeral range.
  const via = (path: string, peer: string, local: string, port: number, tail = '') =>
    new RegExp(`^${path} from ${peer.replace(/\./g, '\\.')}:(3[2-9]|[4-5]\\d|60)\\d{3} at ${local.replace(/\./g, '\\.')}:${port}${tail.replace(/[[\]]/g, (c) => '\\' + c)}$`);
  const want: Array<[string | null, string, string, string, string]> = [
    ['127.0.0.1', '127.0.0.1', 'IPv4', '127.0.0.1', '127.0.0.1'],
    ['0.0.0.0', '0.0.0.0', 'IPv4', '127.0.0.1', '127.0.0.1'],
    ['::', '::', 'IPv6', '::ffff:127.0.0.1', '::ffff:127.0.0.1'],
    // host processes resolve localhost to 127.0.0.1 (the guest's IPv4 loopback)
    ['localhost', '127.0.0.1', 'IPv4', '127.0.0.1', '127.0.0.1'],
    // no address: :: as node takes it where IPv6 is there
    [null, '::', 'IPv6', '::ffff:127.0.0.1', '::ffff:127.0.0.1'],
    ['::1', '::1', 'IPv6', '::1', '::1'],
    ['127.0.0.1', '127.0.0.1', 'IPv4', '127.0.0.1', '127.0.0.1'],
  ];
  want.forEach(([h, address, family, peer, local], i) => {
    const x = r.addresses[i];
    expect(x.host).toBe(h);
    expect(x.runner).toBe('host');
    expect(x.address).toMatchObject({ address, family });
    const port = x.address.port as number;
    if (i === want.length - 1) expect(port).toBeGreaterThan(1023);
    else expect(port).toBe(18001 + i);
    expect(x.guest, `${h} from the guest`).toMatch(via('/g', peer, local, port, ' [exit 0]'));
    expect(x.guestLocalhost).toMatch(via('/g', peer, local, port, ' [exit 0]'));
    expect(x.fetch.slice(4)).toMatch(via('/f', peer, local, port));
    expect(x.fetch.slice(0, 4)).toBe('200 ');
    expect(x.fetch127.slice(4)).toMatch(via('/f', peer, local, port));
    expect(x.fromHost.slice(4)).toMatch(via('/h', peer, local, port));
  });
  expect(r.guestIp.any).toMatch(/^\/ip from /);
  expect(r.clientEnd).toBe('127.0.0.1 true 127.0.0.1 18001');
  expect(r.guestIp.loopback).toMatch(/Connection refused/);

  const inuse = (address: string, port: number) => ({ error: 'EADDRINUSE', errno: -98, syscall: 'listen', address, port, message: `listen EADDRINUSE: address already in use ${address}:${port}` });
  expect(r.inuse.first).toEqual({ address: '127.0.0.1', family: 'IPv4', port: 18010 });
  expect(r.inuse.again).toEqual(inuse('127.0.0.1', 18010));
  expect(r.inuse.any).toEqual(inuse('0.0.0.0', 18010));
  expect(r.inuse.sameProcess).toEqual([{ address: '127.0.0.1', family: 'IPv4', port: 18011 }, { error: 'EADDRINUSE', errno: -98, syscall: 'listen' }]);
  expect(r.inuse.guest).toBe('nc: bind: Address in use\nexit 1');
  expect(r.inuse.guestLoopback).toBe('nc: bind: Address in use\nexit 1');
  expect(r.guestServer).toEqual({ runner: 'guest', up: 'listening' });
  expect(r.inuse.ofGuest).toEqual(inuse('127.0.0.1', 18020));
  expect(r.inuse.ofGuestAny).toEqual(inuse('::', 18020));
  expect(r.toGuest).toEqual({ localhost: '200 guest /x', loopback: '200 guest /y' });

  expect(r.relisten).toEqual({ lines: ['up', 'again'], guest: 'two', afterExit: { address: '127.0.0.1', family: 'IPv4', port: 18014 } });
  expect(r.halfOpen).toEqual({ guest: 'got hi after end', host: 'got hi after end', page: 'got hi after end' });
  expect(r.preview.said).toBe(new URL(r.preview.url).pathname + 'pv from host');
});

// pod.net.on("listen" | "close") and pod.net.listening() (docs/design/listen-events.md): a host process's server, in the
// page and in an execution origin (the events cross its control port).
for (const exec of [false, true]) {
  test(`pod.net.on: a host process's listen and close${exec ? ' [execution origin]' : ''}`, async ({ page }) => {
    test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
    test.setTimeout(600_000);
    await page.goto(`/pod-live/index.html?host=1&net=1${exec ? '&exec=1' : ''}&pod=e2e-listen-events-${exec ? 'exec' : 'page'}-${Date.now()}`);
    const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
    expect(ready.error, ready.log).toBeUndefined();
    const r = await page.evaluate(async () => {
      const pod = (window as any).__pod;
      const events: unknown[] = [];
      const until = async (f: () => boolean) => { for (const end = Date.now() + 60000; !f() && Date.now() < end; ) await new Promise((ok) => setTimeout(ok, 50)); };
      const offs = ['listen', 'close'].map((type) => pod.net.on(type, (e: any) => e.runner === 'host' && events.push({ type, port: e.port, address: e.address, pid: typeof e.pid, command: e.command })));
      const p = pod.spawn('node', ['-e', "require('http').createServer().listen(18030, '127.0.0.1', () => console.log('up'))"]);
      const reader = p.stdout.getReader();
      await reader.read();
      await until(() => events.length === 1);
      const listening = (await pod.net.listening()).filter((e: any) => e.runner === 'host').map((e: any) => e.port);
      p.kill('SIGTERM');
      await p.exit.catch(() => {});
      await until(() => events.length === 2);
      offs.forEach((off: () => void) => off());
      await pod.dispose();
      return { runner: p.runner, events, listening };
    });
    expect(r.runner).toBe('host');
    const command = "/usr/local/bin/node -e require('http').createServer().listen(18030, '127.0.0.1', () => console.log('up'))";
    expect(r.events).toEqual([
      { type: 'listen', port: 18030, address: '127.0.0.1', pid: 'number', command },
      { type: 'close', port: 18030, address: '127.0.0.1', pid: 'number', command },
    ]);
    expect(r.listening).toEqual([18030]);
  });
}

// A host process's connection to a guest server, idle for 30 s (js-debug's inspector connection while the program is
// paused): it goes on both ways. The agent's HostConnect forwarder ended it after 10 s (its offer's receive timeout).
test("a host process's connection to a guest server stays open while idle", async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(600_000);
  await page.goto(`/pod-live/index.html?host=1&net=1&pod=e2e-idle-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const r = await page.evaluate(async () => {
    const pod = (window as any).__pod;
    const echo = pod.spawn('sh', ['-c', `WEBPOD_NODE=guest exec node -e "require('net').createServer((c) => c.pipe(c)).listen(18050, '127.0.0.1', () => console.log('listening'))"`], { stdin: '' });
    const reader = echo.stdout.getReader();
    let up = '';
    while (!up.includes('listening')) {
      const { value, done } = await reader.read();
      if (done) break;
      up += new TextDecoder().decode(value);
    }
    const client = pod.spawn('node', ['-e', `
      const c = require('net').connect(18050, 'localhost'), got = [], t0 = Date.now();
      c.on('data', (d) => got.push(String(d)));
      c.on('close', () => console.log('closed at ' + Math.round((Date.now() - t0) / 1000) + ' s'));
      c.on('error', (e) => console.log('error ' + e.code));
      c.write('one');
      setTimeout(() => c.write('two'), 30000);
      setTimeout(() => { console.log(got.join('|')); c.destroy(); }, 31500);`], { stdin: '' });
    const [out, st] = await Promise.all([new Response(client.stdout).text(), client.exit]);
    echo.kill();
    await pod.dispose();
    return { runner: client.runner, code: st.code, lines: out.trim().split('\n') };
  });
  expect(r.runner).toBe('host');
  expect(r.code).toBe(0);
  // (an early end prints its close first)
  expect(r.lines[0]).toBe('one|two');
});

// The guest's own listeners (an agent with listen-watch): a guest server's listen and close.
test("pod.net.on: a guest process's listen and close (listen-watch)", async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(600_000);
  await page.goto(`/pod-live/index.html?net=1&pod=e2e-listen-guest-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const r = await page.evaluate(async () => {
    const pod = (window as any).__pod;
    if (!/(^|\s)listen-watch(\s|$)/.test(pod.backend.agent ?? '')) return { skipped: pod.backend.agent };
    const events: unknown[] = [];
    const until = async (f: () => boolean) => { for (const end = Date.now() + 60000; !f() && Date.now() < end; ) await new Promise((ok) => setTimeout(ok, 50)); };
    const offs = ['listen', 'close'].map((type) => pod.net.on(type, (e: any) => e.port === 18031 && events.push({ type, runner: e.runner, address: e.address, pid: typeof e.pid, command: e.command })));
    const p = pod.spawn('nc', ['-l', '-p', '18031']);
    await until(() => events.length === 1);
    const listening = (await pod.net.listening()).some((e: any) => e.port === 18031 && e.runner === 'guest');
    p.kill('SIGKILL');
    await p.exit.catch(() => {});
    await until(() => events.length === 2);
    offs.forEach((off: () => void) => off());
    await pod.dispose();
    return { events, listening };
  });
  test.skip('skipped' in r, `the image's agent has no listen-watch (${(r as { skipped?: string }).skipped})`);
  expect(r.listening).toBe(true);
  expect(r.events).toEqual([
    { type: 'listen', runner: 'guest', address: '0.0.0.0', pid: 'number', command: 'nc -l -p 18031' },
    { type: 'close', runner: 'guest', address: '0.0.0.0', pid: 'number', command: 'nc -l -p 18031' },
  ]);
});
