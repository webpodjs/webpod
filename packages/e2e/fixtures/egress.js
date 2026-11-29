// Browser egress primitives: what fetch() and WebSocket really expose in
// this browser, measured against the echo-server fixture. webpod-net's
// browser-fetch / browser-ws egress is built on exactly these primitives.
//
// runEgress() works in a window and in a dedicated worker (the Net Worker runs
// in one). Each check returns raw measurements; tests and the matrix decide
// what they mean. Check names carry the acceptance.md IDs they inform.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();
const round = (x) => Math.round(x);

function errorInfo(e) {
  return { name: e?.name ?? 'Error', message: String(e?.message ?? e) };
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms} ms`), { name: 'Timeout' })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function hex(buf) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function readTimes(response, t0) {
  const times = [];
  let bytes = 0;
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    times.push(round(now() - t0));
  }
  return { times, bytes };
}

function wsSession(url, protocols, run) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols);
    ws.binaryType = 'arraybuffer';
    const queue = [];
    let waiter = null;
    const next = () =>
      new Promise((res) => {
        if (queue.length) res(queue.shift());
        else waiter = res;
      });
    ws.onmessage = (e) => {
      if (waiter) {
        const w = waiter;
        waiter = null;
        w(e.data);
      } else {
        queue.push(e.data);
      }
    };
    const closed = new Promise((res) => {
      ws.onclose = (e) => res({ code: e.code, reason: e.reason, wasClean: e.wasClean });
    });
    ws.onerror = () => {};
    ws.onopen = () => run(ws, next, closed).then(resolve, reject);
    closed.then((c) => {
      if (ws.readyState === WebSocket.CLOSED && !ws.__opened) reject(Object.assign(new Error('closed before open: ' + c.code), { name: 'WebSocketError' }));
    });
    ws.addEventListener('open', () => (ws.__opened = true));
  });
}

// The usual feature test for request streams (web.dev / Chrome docs).
function requestStreamsDetected() {
  try {
    let duplexAccessed = false;
    const hasContentType = new Request('https://example.invalid/', {
      body: new ReadableStream(),
      method: 'POST',
      get duplex() {
        duplexAccessed = true;
        return 'half';
      },
    }).headers.has('Content-Type');
    return duplexAccessed && !hasContentType;
  } catch {
    return false;
  }
}

export const CHECKS = {
  // NET-001/002: non-2xx responses keep their body.
  async status_body({ echo }) {
    const codes = [400, 401, 403, 404, 409, 422, 500, 502, 503];
    const out = {};
    for (const code of codes) {
      const r = await fetch(`${echo}/status/${code}`);
      out[code] = { status: r.status, ok: r.ok, body: await r.text() };
    }
    const r204 = await fetch(`${echo}/status/204`);
    return {
      allBodiesIntact: codes.every((c) => out[c].status === c && out[c].body === JSON.stringify({ code: c })),
      statuses: out,
      status204: { status: r204.status, bodyLength: (await r204.arrayBuffer()).byteLength },
    };
  },

  // NET-010/011: readable response headers with Access-Control-Expose-Headers: *.
  async headers_readable({ echo }) {
    const r = await fetch(`${echo}/set-headers?Content-Type=application/json&ETag=%22abc%22&X-Custom=1&Cache-Control=max-age%3D5&Last-Modified=Wed,%2021%20Oct%202015%2007:28:00%20GMT`);
    const names = [...r.headers.keys()].sort();
    return { names, etag: r.headers.get('etag'), custom: r.headers.get('x-custom'), date: r.headers.get('date'), cacheControl: r.headers.get('cache-control') };
  },

  // NET-012: without Expose-Headers only the CORS-safelisted headers are readable.
  async headers_noexpose({ echo }) {
    const r = await fetch(`${echo}/noexpose/set-headers?Content-Type=application/json&ETag=%22abc%22&X-Custom=1&Cache-Control=max-age%3D5`);
    return { names: [...r.headers.keys()].sort() };
  },

  // NET-020/021: repeated response headers and Set-Cookie.
  async headers_multi({ echo }) {
    const q = 'Link=%3C%2Fa%3E%3B%20rel%3Dx&Link=%3C%2Fb%3E%3B%20rel%3Dy&Vary=Accept&Vary=Origin&X-Multi=a&X-Multi=b&Set-Cookie=a%3D1&Set-Cookie=b%3D2';
    const r = await fetch(`${echo}/set-headers?${q}`);
    return {
      link: r.headers.get('link'),
      vary: r.headers.get('vary'),
      xMulti: r.headers.get('x-multi'),
      setCookie: r.headers.get('set-cookie'),
      getSetCookie: typeof r.headers.getSetCookie === 'function' ? r.headers.getSetCookie() : 'unsupported',
    };
  },

  // NET-022/102/401: what the page can send. Forbidden headers are dropped silently.
  async request_headers({ echo }) {
    const h = new Headers();
    h.append('X-A', '1');
    h.append('X-A', '2');
    const attempted = { 'User-Agent': 'webpod-guest/1.0', Cookie: 'guest=1', Referer: 'http://guest.invalid/', Host: 'guest.invalid', Origin: 'http://guest.invalid', 'Accept-Encoding': 'identity', Connection: 'close', 'Content-Length': '0' };
    const rejected = [];
    for (const [k, v] of Object.entries(attempted)) {
      try {
        h.set(k, v);
      } catch {
        rejected.push(k);
      }
    }
    const r = await fetch(`${echo}/headers`, { headers: h, credentials: 'omit' });
    const got = (await r.json()).headers;
    const seen = {};
    for (const k of Object.keys(attempted)) seen[k] = got[k.toLowerCase()] ?? null;
    return { xA: got['x-a'] ?? null, rejectedBySetter: rejected, serverSaw: seen };
  },

  // NET-030/032: when fetch() resolves (headers) vs when body chunks arrive.
  async stream_timing({ echo }) {
    let t0 = now();
    let r = await fetch(`${echo}/stream?chunks=3&interval=1000`);
    const resolveMs = round(now() - t0);
    const { times } = await readTimes(r, t0);
    t0 = now();
    r = await fetch(`${echo}/stream?chunks=1&interval=3000`);
    const headersFirstResolveMs = round(now() - t0);
    await r.arrayBuffer();
    return { resolveMs, chunkMs: times, headersFirstResolveMs, headersFirstTotalMs: round(now() - t0) };
  },

  // NET-031: Server-Sent Events through EventSource (not available in every worker).
  async sse_eventsource({ echo }) {
    if (typeof EventSource !== 'function') return { supported: false };
    const t0 = now();
    const times = await new Promise((resolve, reject) => {
      const got = [];
      const es = new EventSource(`${echo}/sse?n=3&interval=500`);
      es.addEventListener('tick', () => {
        got.push(round(now() - t0));
        if (got.length === 3) {
          es.close();
          resolve(got);
        }
      });
      es.onerror = () => {
        es.close();
        reject(new Error('EventSource error after ' + got.length + ' events'));
      };
    });
    return { supported: true, eventMs: times };
  },

  // NET-031: SSE read as a fetch stream (what the Net Worker would do).
  async sse_fetch({ echo }) {
    const t0 = now();
    const r = await fetch(`${echo}/sse?n=3&interval=500`);
    const { times } = await readTimes(r, t0);
    return { resolveMs: times.length ? undefined : round(now() - t0), chunkMs: times };
  },

  // NET-050/051: automatic decompression and what the headers then claim.
  async gzip({ echo }) {
    const r = await fetch(`${echo}/gzip/100000`);
    const body = await r.arrayBuffer();
    return {
      contentEncoding: r.headers.get('content-encoding'),
      contentLength: r.headers.get('content-length'),
      uncompressedLength: r.headers.get('x-uncompressed-length'),
      bodyLength: body.byteLength,
      shaMatches: (await hex(body)) === r.headers.get('x-sha256'),
    };
  },

  // NET-052: Range requests.
  async range({ echo }) {
    const r = await fetch(`${echo}/bytes/1000`, { headers: { Range: 'bytes=0-99' } });
    return { status: r.status, contentRange: r.headers.get('content-range'), length: (await r.arrayBuffer()).byteLength };
  },

  // NET-090: redirect modes.
  async redirect({ echo }) {
    const url = `${echo}/redirect/302?to=/status/200`;
    const follow = await fetch(url);
    const manual = await fetch(url, { redirect: 'manual' });
    let errorMode = null;
    try {
      await fetch(url, { redirect: 'error' });
    } catch (e) {
      errorMode = errorInfo(e);
    }
    return {
      follow: { status: follow.status, redirected: follow.redirected, finalPath: new URL(follow.url).pathname },
      manual: { type: manual.type, status: manual.status, location: manual.headers.get('location') },
      errorMode,
    };
  },

  // NET-100: a cross-origin response without CORS headers.
  async nocors_error({ echo }) {
    const t0 = now();
    try {
      const r = await fetch(`${echo}/nocors/status/200`);
      return { failed: false, status: r.status };
    } catch (e) {
      return { failed: true, ...errorInfo(e), ms: round(now() - t0) };
    }
  },

  // NET-101: DNS failure.
  async dns_error() {
    const t0 = now();
    try {
      await fetch('http://webpod-does-not-exist.invalid/');
      return { failed: false };
    } catch (e) {
      return { failed: true, ...errorInfo(e), ms: round(now() - t0) };
    }
  },

  // NET-060/061: 20 concurrent slow requests, HTTP/1.1 vs HTTP/2, with the
  // protocol the browser negotiated (Resource Timing nextHopProtocol).
  async concurrency({ echo, tls }) {
    const run = async (origin) => {
      const t0 = now();
      const tag = Math.random().toString(36).slice(2);
      try {
        await Promise.all(Array.from({ length: 20 }, (_, i) => fetch(`${origin}/stream?chunks=1&interval=1000&i=${i}&t=${tag}`).then((r) => r.arrayBuffer())));
        const totalMs = round(now() - t0);
        const entry = performance.getEntriesByType('resource').find((e) => e.name.includes(`t=${tag}`));
        return { totalMs, protocol: entry?.nextHopProtocol || null };
      } catch (e) {
        return errorInfo(e);
      }
    };
    return { http1: await run(echo), http2: await run(tls) };
  },

  // NET-070: small-request latency.
  async latency({ echo }) {
    const samples = [];
    for (let i = 0; i < 30; i++) {
      const t0 = now();
      await (await fetch(`${echo}/status/204`)).arrayBuffer();
      samples.push(now() - t0);
    }
    samples.sort((a, b) => a - b);
    return { medianMs: +samples[15].toFixed(2), p90Ms: +samples[27].toFixed(2) };
  },

  // NET-080/033: streamed download throughput without buffering the body.
  async download({ echo }) {
    const n = 64 << 20;
    const t0 = now();
    const r = await fetch(`${echo}/bytes/${n}`);
    const { bytes } = await readTimes(r, t0);
    const s = (now() - t0) / 1000;
    return { bytes, complete: bytes === n, MBps: round(n / (1 << 20) / s) };
  },

  // NET-040: buffered upload.
  async upload({ echo }) {
    const data = new Uint8Array(16 << 20).map((_, i) => (i * 7) & 0xff);
    const t0 = now();
    const r = await (await fetch(`${echo}/upload`, { method: 'POST', body: data })).json();
    return { length: r.length, shaMatches: r.sha256 === (await hex(data)), ms: round(now() - t0) };
  },

  // NET-041: streaming upload (duplex: "half"), HTTP/1.1 and HTTP/2. "outcome" is
  // what the server actually received: streamed (first byte well before the
  // last), buffered, stringified (the browser sent "[object ReadableStream]"),
  // or failed.
  async upload_stream({ echo, tls }) {
    const parts = ['part 0\n', 'part 1\n', 'part 2\n'];
    const enc = new TextEncoder();
    const intact = await hex(enc.encode(parts.join('')));
    const stringified = await hex(enc.encode(String(new ReadableStream())));
    const run = async (origin) => {
      const body = new ReadableStream({
        async start(c) {
          for (const part of parts) {
            c.enqueue(enc.encode(part));
            await sleep(500);
          }
          c.close();
        },
      });
      try {
        const r = await fetch(`${origin}/upload`, { method: 'POST', body, duplex: 'half' });
        const j = await r.json();
        const spread = j.lastByteMs - j.firstByteMs;
        const outcome = j.sha256 === stringified ? 'stringified' : j.sha256 !== intact ? 'corrupted' : spread > 500 ? 'streamed' : 'buffered';
        return { outcome, length: j.length, serverSpreadMs: spread };
      } catch (e) {
        return { outcome: 'failed', ...errorInfo(e) };
      }
    };
    return { featureDetected: requestStreamsDetected(), http1: await run(echo), http2: await run(tls) };
  },

  // NET-300/301/305: WebSocket echo, subprotocol, binary, a 1 MiB frame, 1000 messages in order.
  async ws_echo({ ws }) {
    return wsSession(`${ws}/ws`, ['echo.v1', 'other'], async (s, next) => {
      const out = { protocol: s.protocol, extensions: s.extensions };
      s.send('hello');
      out.text = (await next()) === 'hello';
      s.send(new Uint8Array([0, 1, 2, 255]));
      const bin = await next();
      out.binary = bin instanceof ArrayBuffer && new Uint8Array(bin).join() === '0,1,2,255';
      const big = new Uint8Array(1 << 20).map((_, i) => i & 0xff);
      let t0 = now();
      s.send(big);
      const back = new Uint8Array(await next());
      out.mib = { ok: back.length === big.length && back[12345] === big[12345] && back.at(-1) === big.at(-1), ms: round(now() - t0) };
      t0 = now();
      for (let i = 0; i < 1000; i++) s.send(String(i));
      let inOrder = true;
      for (let i = 0; i < 1000; i++) if ((await next()) !== String(i)) inOrder = false;
      out.thousand = { inOrder, ms: round(now() - t0) };
      out.bufferedAmountAfter = s.bufferedAmount;
      s.close(1000, 'done');
      return out;
    });
  },

  // NET-302: close codes and reasons from the server.
  async ws_close({ ws }) {
    const onMessage = await wsSession(`${ws}/ws`, [], async (s, _next, closed) => {
      s.send('close:4001:bye');
      return closed;
    });
    const onOpen = await new Promise((resolve) => {
      const s = new WebSocket(`${ws}/ws?close=4002&reason=at-open`);
      s.onclose = (e) => resolve({ code: e.code, reason: e.reason, wasClean: e.wasClean });
    });
    let clientCode = null;
    try {
      new WebSocket(`${ws}/ws`).close(4999, 'x');
      clientCode = 'accepted';
    } catch (e) {
      clientCode = errorInfo(e).name;
    }
    return { onMessage, onOpen, clientClose4999: clientCode };
  },

  // NET-303: wss:// to the tls-origin (needs the test CA trusted, or ignoreHTTPSErrors).
  async ws_tls({ wss }) {
    return wsSession(`${wss}/ws`, ['echo.v1'], async (s, next) => {
      s.send('tls');
      const ok = (await next()) === 'tls';
      s.close();
      return { protocol: s.protocol, ok };
    });
  },
};

export function defaultOrigins(loc) {
  const p = Number(loc.port || 80);
  const q = new URLSearchParams(loc.search);
  const host = loc.hostname.includes(':') ? `[${loc.hostname}]` : loc.hostname;
  const echo = q.get('echo') ?? `http://${host}:${p + 1}`;
  const tls = q.get('tls') ?? `https://${host}:${p + 2}`;
  return { echo, tls, ws: echo.replace(/^http/, 'ws'), wss: tls.replace(/^http/, 'ws') };
}

export async function runEgress({ origins, only, timeoutMs = 30000 }) {
  const names = Object.keys(CHECKS).filter((n) => !only?.length || only.includes(n));
  const checks = {};
  const durationsMs = {};
  for (const name of names) {
    const t0 = now();
    try {
      checks[name] = await withTimeout(CHECKS[name](origins), timeoutMs, name);
    } catch (e) {
      checks[name] = { error: errorInfo(e) };
    }
    durationsMs[name] = round(now() - t0);
  }
  return {
    context: typeof WorkerGlobalScope !== 'undefined' ? 'worker' : 'window',
    userAgent: navigator.userAgent,
    crossOriginIsolated: self.crossOriginIsolated === true,
    checks,
    durationsMs,
  };
}
