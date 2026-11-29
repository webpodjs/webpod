// echo-server fixture (acceptance.md §0). The same handler backs the plain
// HTTP/1.1 origin and the HTTPS (h2 + http/1.1) tls-origin.
//
//   /status/:code                 status code with JSON body {"code":N}
//   /headers                      echo request method, url, version and headers
//   /set-headers?k=v&k=v2         set response headers (repeated keys allowed)
//   /stream?chunks=N&interval=ms  headers at once, then one chunk per interval
//   /sse?n=N&interval=ms          Server-Sent Events
//   /bytes/:n                     n deterministic pseudo-random bytes, X-Sha256, Range support
//   /gzip/:n                      n bytes of text, Content-Encoding: gzip
//   /redirect/:code?to=/path      redirect
//   /upload                       POST/PUT: {length, sha256, firstByteMs, lastByteMs}
//   /ws                           WebSocket echo (subprotocol echo.v1; see handleUpgrade)
//   /ca.pem                       the test CA certificate (for guest trust stores)
//   /nocors/*                     same endpoints without CORS headers
//   /noexpose/*                   CORS allowed, but no Access-Control-Expose-Headers

import { createCipheriv, createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { WebSocketServer } from 'ws';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Expose-Headers': '*',
  'Access-Control-Allow-Headers': '*',
  'Access-Control-Allow-Methods': '*',
  'Access-Control-Max-Age': '600',
  'Timing-Allow-Origin': '*',
  'Cross-Origin-Resource-Policy': 'cross-origin',
};

const NO_EXPOSE = Object.fromEntries(Object.entries(CORS).filter(([k]) => k !== 'Access-Control-Expose-Headers'));

const MAX_BYTES = 2 ** 31;
const KEY = Buffer.alloc(16, 0x5a);
const CHUNK = 64 * 1024;
const shaCache = new Map();

// Deterministic keystream (AES-128-CTR over zeros): fast, seekable, reproducible.
function* bytes(start, end) {
  const block = Math.floor(start / 16);
  const iv = Buffer.alloc(16);
  iv.writeBigUInt64BE(BigInt(block), 8);
  const cipher = createCipheriv('aes-128-ctr', KEY, iv);
  let pos = block * 16;
  const zeros = Buffer.alloc(CHUNK);
  while (pos < end) {
    const n = Math.min(CHUNK, end - pos + 16);
    let out = cipher.update(zeros.subarray(0, n));
    const from = Math.max(0, start - pos);
    const to = Math.min(out.length, end - pos);
    pos += out.length;
    out = out.subarray(from, to);
    if (out.length) yield out;
  }
}

function sha256Of(n) {
  let hex = shaCache.get(n);
  if (!hex) {
    const h = createHash('sha256');
    for (const b of bytes(0, n)) h.update(b);
    hex = h.digest('hex');
    shaCache.set(n, hex);
  }
  return hex;
}

function text(n) {
  const line = 'webpod echo-server gzip fixture 0123456789abcdefghijklmnopqrstuvwxyz\n';
  return Buffer.from(line.repeat(Math.ceil(n / line.length)).slice(0, n));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function intParam(url, name, def, max) {
  const v = Number(url.searchParams.get(name) ?? def);
  return Number.isInteger(v) && v >= 0 && v <= max ? v : def;
}

async function write(res, chunk) {
  if (!res.write(chunk)) await new Promise((r) => res.once('drain', r));
}

export function createEchoHandler({ caPem }) {
  return async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let path = url.pathname;
    const prefix = ['/nocors', '/noexpose'].find((p) => path === p || path.startsWith(p + '/')) ?? '';
    path = path.slice(prefix.length) || '/';
    const headers = prefix === '/noexpose' ? NO_EXPOSE : prefix === '/nocors' ? {} : CORS;
    const base = { 'Cache-Control': 'no-store', ...headers };
    const json = (status, obj, extra = {}) => {
      const body = JSON.stringify(obj);
      res.writeHead(status, { ...base, 'Content-Type': 'application/json', ...extra });
      res.end(status === 204 || status === 304 ? undefined : body);
    };
    if (req.method === 'OPTIONS') {
      res.writeHead(204, base);
      return res.end();
    }

    let m;
    try {
      if ((m = path.match(/^\/status\/(\d{3})$/))) {
        const code = Number(m[1]);
        if (code < 200 || code > 599) return json(400, { error: 'status must be 200-599' });
        return json(code, { code });
      }
      if (path === '/headers') {
        const raw = [];
        for (let i = 0; i < req.rawHeaders.length; i += 2) raw.push([req.rawHeaders[i], req.rawHeaders[i + 1]]);
        return json(200, { method: req.method, url: req.url, httpVersion: req.httpVersion, headers: req.headers, rawHeaders: raw });
      }
      if (path === '/set-headers') {
        const set = {};
        for (const [k, v] of url.searchParams) (set[k] ??= []).push(v);
        res.statusCode = 200;
        for (const [k, v] of Object.entries(base)) res.setHeader(k, v);
        for (const [k, v] of Object.entries(set)) res.setHeader(k, v.length === 1 ? v[0] : v);
        if (!set['Content-Type'] && !set['content-type']) res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify(set));
      }
      if (path === '/stream') {
        const chunks = intParam(url, 'chunks', 5, 10000);
        const interval = intParam(url, 'interval', 1000, 60000);
        const size = intParam(url, 'size', 0, 1 << 20);
        res.writeHead(200, { ...base, 'Content-Type': 'text/plain; charset=utf-8', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        const t0 = Date.now();
        for (let i = 0; i < chunks && !res.destroyed; i++) {
          await sleep(interval);
          const line = `chunk ${i} t=${Date.now() - t0}\n`;
          await write(res, size > line.length ? line.padEnd(size - 1, '.') + '\n' : line);
        }
        return res.end();
      }
      if (path === '/sse') {
        const n = intParam(url, 'n', 3, 10000);
        const interval = intParam(url, 'interval', 500, 60000);
        res.writeHead(200, { ...base, 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        for (let i = 0; i < n && !res.destroyed; i++) {
          if (i) await sleep(interval);
          await write(res, `id: ${i}\nevent: tick\ndata: {"i":${i},"t":${Date.now()}}\n\n`);
        }
        return res.end();
      }
      if ((m = path.match(/^\/bytes\/(\d+)$/))) {
        const n = Number(m[1]);
        if (n > MAX_BYTES) return json(400, { error: `max ${MAX_BYTES} bytes` });
        const headers = { ...base, 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', 'X-Sha256': sha256Of(n) };
        let start = 0;
        let end = n;
        let status = 200;
        const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
        if (range && (range[1] || range[2])) {
          if (range[1]) {
            start = Number(range[1]);
            end = range[2] ? Math.min(n, Number(range[2]) + 1) : n;
          } else {
            start = Math.max(0, n - Number(range[2]));
          }
          if (start >= end) {
            res.writeHead(416, { ...headers, 'Content-Range': `bytes */${n}` });
            return res.end();
          }
          status = 206;
          headers['Content-Range'] = `bytes ${start}-${end - 1}/${n}`;
        }
        res.writeHead(status, { ...headers, 'Content-Length': String(end - start) });
        if (req.method === 'HEAD') return res.end();
        for (const b of bytes(start, end)) {
          if (res.destroyed) return;
          await write(res, b);
        }
        return res.end();
      }
      if ((m = path.match(/^\/gzip\/(\d+)$/))) {
        const n = Number(m[1]);
        if (n > 64 << 20) return json(400, { error: 'max 64 MiB' });
        const plain = text(n);
        const body = gzipSync(plain);
        res.writeHead(200, {
          ...base,
          'Content-Type': 'text/plain; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Content-Length': String(body.length),
          'X-Uncompressed-Length': String(n),
          'X-Sha256': createHash('sha256').update(plain).digest('hex'),
        });
        return res.end(req.method === 'HEAD' ? undefined : body);
      }
      if ((m = path.match(/^\/redirect\/(30[1278])$/))) {
        const to = url.searchParams.get('to') ?? '/headers';
        if (!to.startsWith('/') || to.startsWith('//')) return json(400, { error: 'to must be a local path' });
        res.writeHead(Number(m[1]), { ...base, Location: prefix + to });
        return res.end();
      }
      if (path === '/upload' && (req.method === 'POST' || req.method === 'PUT')) {
        const t0 = Date.now();
        const h = createHash('sha256');
        let length = 0;
        let firstByteMs = null;
        for await (const chunk of req) {
          firstByteMs ??= Date.now() - t0;
          length += chunk.length;
          h.update(chunk);
        }
        return json(200, { length, sha256: h.digest('hex'), firstByteMs, lastByteMs: Date.now() - t0 });
      }
      if (path === '/ca.pem') {
        res.writeHead(200, { ...base, 'Content-Type': 'application/x-pem-file' });
        return res.end(caPem);
      }
      return json(404, { error: 'not found', path });
    } catch (err) {
      if (!res.headersSent) return json(500, { error: String(err?.message ?? err) });
      res.destroy();
    }
  };
}

// /ws (and /nocors/ws): echoes text and binary frames. Subprotocol echo.v1 is
// selected when offered. Close on demand with ?close=<code>&reason=<text>
// (right after open) or by sending the text message "close:<code>:<reason>".
export function attachWebSocket(server) {
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 << 20,
    handleProtocols: (protocols) => (protocols.has('echo.v1') ? 'echo.v1' : false),
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname !== '/ws' && url.pathname !== '/nocors/ws') return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const code = Number(url.searchParams.get('close'));
      if (code) return ws.close(code, url.searchParams.get('reason') ?? '');
      ws.on('message', (data, isBinary) => {
        const m = !isBinary && data.toString().match(/^close:(\d{4}):?(.*)$/s);
        if (m) return ws.close(Number(m[1]), m[2]);
        ws.send(data, { binary: isBinary });
      });
    });
  });
  return wss;
}
