import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';
import { ports } from './env';

//: HTTP field bytes between the page and a pod's servers (packages/net-worker, crates/webpod-net): a response's
// header values and reason phrase reach pod.fetch and a preview as a browser's fetch() has them, ByteStrings (one char
// per byte: raw UTF-8, latin1 and C1 bytes, 0xA0 at a value's end), and a request header's ByteString reaches the server
// as its bytes; a WebSocket's handshake with such a header opens. A guest node's server and a host process's (whose
// request header bytes are node's with http_parser). Chromium's service worker itself converts what it passes:
// a response's header values and status text reach the page as their chars' UTF-8, and a request header's bytes reach
// the worker decoded as UTF-8 (none when they are not UTF-8), so a Chromium preview has those instead.
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));

type Seen = { status: number; statusText: string | null; cd: string | null; l1: string | null; c1: string | null; nbsp: string | null; echo: string | null; echo8: string | null; ws?: string };

test('header bytes through pod.fetch and previews, to and from guest and host servers', async ({ page, browserName }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh (node-fast as images/base)');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(600_000);
  await page.goto(`/pod-live/index.html?host=1&net=1&pod=e2e-hbytes-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  // The guest's server is the guest's node: an image without one (base) has nothing to test here.
  const guestNode = await page.evaluate(() => (window as any).__sh('command -v node || echo none'));
  test.skip(guestNode.endsWith('none'), 'the staged base image has no node in the guest: stage node-fast as images/base');
  const r = await page.evaluate(async (relay) => {
    const w = window as any;
    const pod = w.__pod;
    const codes = (s: string | null) => (s === null ? null : [...s].map((c) => c.charCodeAt(0).toString(16)).join(' '));
    // In the preview: the same request from the page's own fetch(), and a WebSocket.
    const inPage = async () => {
      const codes = (s: string | null) => (s === null ? null : [...s].map((c) => c.charCodeAt(0).toString(16)).join(' '));
      // Relative URLs: a preview under a prefix (0.2's, a shared preview origin's) is the page's directory.
      const res = await fetch('h', { headers: { 'x-in': '\xe9\x80\xff', 'x-in8': '\xe4\xb8\xad' } });
      const out: Record<string, unknown> = { status: res.status, statusText: codes(res.statusText), cd: codes(res.headers.get('content-disposition')), l1: codes(res.headers.get('x-latin1')), c1: codes(res.headers.get('x-c1')), nbsp: codes(res.headers.get('x-nbsp')), echo: res.headers.get('x-echo'), echo8: res.headers.get('x-echo8') };
      const ws = new WebSocket(new URL('ws', location.href.replace(/^http/, 'ws')), 'chat');
      out.ws = await new Promise((ok) => { ws.onmessage = (e) => ok(ws.protocol + ' ' + e.data); ws.onerror = () => ok('error'); setTimeout(() => ok('timeout'), 20000); });
      parent.postMessage({ hbytes: out }, '*');
    };
    const server = (port: number, who: string) => `
      const http = require('http'), crypto = require('crypto');
      const L = (s) => Buffer.from(s).toString('latin1');
      const PAGE = ${JSON.stringify('(' + inPage.toString() + ')()')};
      const s = http.createServer((q, res) => {
        if (q.url.startsWith('/page')) { res.setHeader('content-type', 'text/html'); res.end('<script>' + PAGE + '</' + 'script>'); return; }
        res.writeHead(200, L('\u6210\u529f \u20ac'), {
          'content-disposition': L('attachment; filename="\u4e2d\u6587 \u20ac.txt"'),
          'x-latin1': '\xe9\xe0\xff', 'x-c1': '\x80\x85\x9f', 'x-nbsp': 'a\xa0',
          'x-echo': q.headers['x-in'] === undefined ? 'none' : Buffer.from(q.headers['x-in'], 'latin1').toString('hex'),
          'x-echo8': q.headers['x-in8'] === undefined ? 'none' : Buffer.from(q.headers['x-in8'], 'latin1').toString('hex'),
        });
        res.end('ok');
      });
      s.on('upgrade', (q, sock) => {
        const accept = crypto.createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
        sock.write(Buffer.from('HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: ' + accept + '\\r\\nSec-WebSocket-Protocol: chat\\r\\nX-Latin1: \xe9\xff\\r\\n\\r\\n', 'latin1'));
        const msg = Buffer.from('ws ${who}');
        sock.write(Buffer.concat([Buffer.from([0x81, msg.length]), msg]));
        sock.on('error', () => {});
      });
      s.listen(${port}, '0.0.0.0', () => console.log('up'));`;
    const up = async (p: any) => {
      const reader = p.stdout.getReader(), dec = new TextDecoder();
      let s = '';
      const until = Date.now() + 120000;
      while (!s.includes('up') && Date.now() < until) {
        const x = await Promise.race([reader.read(), p.exit.then(() => ({ done: true }))]) as { value?: Uint8Array; done?: boolean };
        if (x.value) s += dec.decode(x.value, { stream: true });
        if (x.done) break;
      }
      reader.releaseLock();
      return s;
    };
    const out: Record<string, any> = {};
    for (const [who, port, env] of [['guest', 18301, { WEBPOD_NODE: 'guest' }], ['host', 18302, {}]] as Array<[string, number, Record<string, string>]>) {
      const p = pod.spawn('node', ['-e', server(port, who)], { stdin: '', env });
      const said = await up(p);
      if (!said.includes('up')) {
        out[who] = { runner: p.runner, said, stderr: await Promise.race([new Response(p.stderr).text(), new Promise((ok) => setTimeout(() => ok('(stderr open)'), 3000))]), exit: await Promise.race([p.exit, new Promise((ok) => setTimeout(() => ok('(running)'), 1000))]) };
        p.kill();
        continue;
      }
      const res = await pod.fetch(`http://localhost:${port}/h`, { headers: { 'x-in': '\xe9\x80\xff', 'x-in8': '\xe4\xb8\xad' } });
      const fetched: Seen = { status: res.status, statusText: codes(res.statusText), cd: codes(res.headers.get('content-disposition')), l1: codes(res.headers.get('x-latin1')), c1: codes(res.headers.get('x-c1')), nbsp: codes(res.headers.get('x-nbsp')), echo: res.headers.get('x-echo'), echo8: res.headers.get('x-echo8') };
      await res.text();
      const url = await pod.net.expose(port, { relay });
      const got = new Promise((ok) => addEventListener('message', function on(e) { if (e.data?.hbytes) { removeEventListener('message', on); ok(e.data.hbytes); } }));
      const frame = document.createElement('iframe');
      frame.src = url + 'page';
      document.body.append(frame);
      const previewed = await Promise.race([got, new Promise((ok) => setTimeout(() => ok({ error: 'timeout' }), 60000))]);
      frame.remove();
      out[who] = { runner: p.runner, said: said.trim(), fetched, previewed };
      p.kill();
    }
    return out;
  }, `http://127.0.0.1:${ports.preview}/preview-relay.html?p={id}`);
  console.log('header-bytes', JSON.stringify(r));

  // A ByteString's chars' codes; on Chromium's service worker's way, its chars' UTF-8 bytes.
  const L = (s: string) => Buffer.from(s).toString('latin1');
  const hex = (b: Buffer) => [...b].map((x) => x.toString(16)).join(' ');
  const want = (sw: boolean): Seen => {
    const codes = (s: string) => hex(Buffer.from(s, sw ? 'utf8' : 'latin1'));
    return {
      status: 200,
      statusText: codes(L('\u6210\u529f \u20ac')),
      cd: codes(L('attachment; filename="\u4e2d\u6587 \u20ac.txt"')),
      l1: codes('\xe9\xe0\xff'),
      c1: codes('\x80\x85\x9f'),
      nbsp: codes('a\xa0'),
      echo: sw ? '' : 'e980ff',
      echo8: 'e4b8ad',
    };
  };
  for (const who of ['guest', 'host']) {
    expect(r[who].runner).toBe(who);
    expect(r[who].fetched).toEqual(want(false));
    expect(r[who].previewed).toEqual({ ...want(browserName === 'chromium'), ws: 'chat ws ' + who });
  }
});
