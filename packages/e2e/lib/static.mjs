// Static fixture server with three isolation modes (acceptance.md §0, column M):
//
//   /<path>           iso     COOP same-origin + COEP require-corp + CORP same-origin
//   /noiso/<path>     noiso   no isolation headers
//   /coi-sw/<path>    coi-sw  no isolation headers; pages register the SDK's
//                             coi-serviceworker (served at /coi-sw/coi-serviceworker.js)
//   /coep-credentialless/<path>  COOP same-origin + COEP credentialless
//   /csp/<path>       iso + a CSP without 'unsafe-eval' (only 'wasm-unsafe-eval'), on every
//                     response: pages and Worker scripts (fixtures/pod-csp)
//   /cross-origin/<path>  iso with CORP cross-origin: a cross-origin iframe of an iso page (pod-frame)
//   /dip/<path>       Document-Isolation-Policy isolate-and-require-corp, no COOP / COEP: a page isolated by DIP
//                     (Chromium), which embeds the execution origin (exec-origin.spec.ts)
//
// /slow/<rate>/<path> (iso) is a slow network: the file (or the range asked for) at <rate> bytes per second.
// /slow/stall-<n>/<path> sends a response's first n bytes and then nothing, the connection kept open;
// /slow/reset-<n>/<path> resets the connection after them. Responses of at most n bytes are sent whole.
//
// /host-exec/* maps to packages/host-exec (its dist/ and test/; build it first); /pkg/fs-worker/* and /pkg/net-worker/*
// to packages/fs-worker and packages/net-worker (their dist/: build.sh).
// /sdk/* maps to packages/sdk/dist (build the SDK first), as do /coi-serviceworker.js and
// /preview-serviceworker.js (root scope). Results posted to
// /__report?id=<id> can be read back from /__report/<id>; /__cookie?id=<id>&from=<f> records the
// request's Cookie header, read back from /__report/cookie-<id>.

import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.css': 'text/css; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const ISOLATION = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'";

const MODES = {
  noiso: {},
  'coi-sw': {},
  'coep-credentialless': { ...ISOLATION, 'Cross-Origin-Embedder-Policy': 'credentialless' },
  csp: { ...ISOLATION, 'Content-Security-Policy': CSP },
  'cross-origin': { ...ISOLATION, 'Cross-Origin-Resource-Policy': 'cross-origin' },
  dip: { 'Document-Isolation-Policy': 'isolate-and-require-corp', 'Cross-Origin-Resource-Policy': 'same-origin' },
};
const MAX_REPORT = 1 << 20;

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A response sent as /slow/ says (rate in bytes per second, or stall / reset after n bytes). */
async function sendSlow(res, status, body, headers, { rate, stall, reset }) {
  res.writeHead(status, { 'Cache-Control': 'no-store', 'Content-Length': body.length, ...headers });
  let closed = false;
  res.on('close', () => (closed = true));
  const cut = stall ?? reset;
  if (cut === undefined || body.length <= cut) {
    // 10 writes a second, each waiting for the last to drain.
    const step = rate ? Math.max(1, Math.round(rate / 10)) : body.length;
    for (let off = 0; off < body.length && !closed; off += step) {
      const t = Date.now();
      await new Promise((r) => res.write(body.subarray(off, off + step), r));
      if (rate) await sleep(Math.max(0, 100 - (Date.now() - t)));
    }
    return res.end();
  }
  await new Promise((r) => res.write(body.subarray(0, cut), r));
  if (reset !== undefined) res.socket?.destroy();
}

async function isFile(p) {
  return (await stat(p).catch(() => null))?.isFile() ?? false;
}

async function resolveIn(root, rel) {
  const file = normalize(join(root, rel));
  if (file !== root && !file.startsWith(root + sep)) return null;
  if (await isFile(file)) return file;
  const index = join(file, 'index.html');
  return (await isFile(index)) ? index : null;
}

export function createStaticHandler({ roots, sdkDist, prefixes = {} }) {
  const reports = new Map();
  roots = roots.map((r) => resolve(r));
  sdkDist = resolve(sdkDist);
  const mapped = Object.entries(prefixes).map(([p, dir]) => [p, resolve(dir)]);

  async function find(path) {
    if (path === '/coi-serviceworker.js') return resolveIn(sdkDist, 'coi-serviceworker.js');
    // Root scope: also covers the pod's Worker scripts (pod-boot &sw=/preview-serviceworker.js).
    if (path === '/preview-serviceworker.js') return resolveIn(sdkDist, 'preview-serviceworker.js');
    if (path === '/sdk' || path.startsWith('/sdk/')) return resolveIn(sdkDist, path.slice('/sdk'.length));
    for (const [prefix, dir] of mapped) if (path.startsWith(prefix + '/')) return resolveIn(dir, path.slice(prefix.length));
    for (const root of roots) {
      const file = await resolveIn(root, path);
      if (file) return file;
    }
    return null;
  }

  async function report(req, res, url) {
    if (req.method === 'POST') {
      const id = url.searchParams.get('id');
      if (!id) return send(res, 400, 'missing id\n');
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_REPORT) return send(res, 413, 'too large\n');
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks).toString('utf8');
      try {
        JSON.parse(body);
      } catch {
        return send(res, 400, 'body must be JSON\n');
      }
      reports.set(id, body);
      return send(res, 204, '');
    }
    const body = reports.get(decodeURIComponent(url.pathname.slice('/__report/'.length)));
    if (body === undefined) return send(res, 404, 'no report yet\n');
    return send(res, 200, body, { 'Content-Type': TYPES['.json'] });
  }

  return async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/__report' || url.pathname.startsWith('/__report/')) return await report(req, res, url);
      // Records the Cookie header of requests (exec-security: what other origins' requests carry).
      if (url.pathname === '/__cookie') {
        const key = `cookie-${url.searchParams.get('id')}`;
        const seen = JSON.parse(reports.get(key) ?? '[]');
        seen.push({ from: url.searchParams.get('from'), cookie: req.headers.cookie ?? null });
        reports.set(key, JSON.stringify(seen));
        return send(res, 200, 'recorded\n', ISOLATION);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'method not allowed\n');

      let path = decodeURIComponent(url.pathname);
      let headers = ISOLATION;
      let slow;
      const s = /^\/slow\/(?:(\d+)|stall-(\d+)|reset-(\d+))(\/.*)$/.exec(path);
      if (s) {
        const n = (v) => (v === undefined ? undefined : Number(v));
        slow = { rate: n(s[1]), stall: n(s[2]), reset: n(s[3]) };
        path = s[4];
      }
      const mode = Object.keys(MODES).find((m) => path === '/' + m || path.startsWith('/' + m + '/'));
      if (mode) {
        path = path.slice(mode.length + 1) || '/';
        headers = MODES[mode];
      }
      // exec-security/other.html is embedded by another origin's isolated page.
      if (path.startsWith('/exec-security/')) headers = { ...headers, 'Cross-Origin-Resource-Policy': 'cross-origin' };
      const file = await find(path);
      if (!file) return send(res, 404, 'not found\n', headers);
      const type = TYPES[extname(file)] ?? 'application/octet-stream';
      // Byte ranges: lazily loaded images (webpod-fs HttpRangeFetcher) read root.erofs in chunks.
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      if (range) {
        const size = (await stat(file)).size;
        const start = Number(range[1]);
        const end = Math.min(range[2] ? Number(range[2]) : size - 1, size - 1);
        if (start >= size || end < start) return send(res, 416, '', { 'Content-Range': `bytes */${size}`, ...headers });
        const body = req.method === 'HEAD' ? '' : (await readFile(file)).subarray(start, end + 1);
        const ranged = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, ...headers };
        if (slow && body.length) return await sendSlow(res, 206, body, ranged, slow);
        return send(res, 206, body, ranged);
      }
      const body = req.method === 'HEAD' ? '' : await readFile(file);
      if (slow && body.length) return await sendSlow(res, 200, body, { 'Content-Type': type, ...headers }, slow);
      return send(res, 200, body, { 'Content-Type': type, 'Accept-Ranges': 'bytes', ...headers });
    } catch (err) {
      return send(res, 500, String(err?.message ?? err) + '\n');
    }
  };
}
