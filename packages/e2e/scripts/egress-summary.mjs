#!/usr/bin/env node
// Builds the egress matrix from egress results:
//   - Playwright: test-results/egress/<browser>-<context>-<test>.json (partial runs)
//   - full runs of fixtures/egress.html ({ window, worker }), e.g. from
//     safari-probe.mjs / ios-sim-probe.sh (label taken from "browser" or the file name)
// Usage: node scripts/egress-summary.mjs <file-or-dir>... > table.md

import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

async function files(p) {
  if (!(await stat(p)).isDirectory()) return [p];
  const out = [];
  for (const e of await readdir(p, { withFileTypes: true })) {
    const q = join(p, e.name);
    if (e.isDirectory()) out.push(...(await files(q)));
    else if (e.name.endsWith('.json')) out.push(q);
  }
  return out;
}

const browsers = new Map();
function merge(label, context, run) {
  const b = browsers.get(label) ?? { userAgent: run.userAgent, window: {}, worker: {} };
  Object.assign(b[context], run.checks);
  browsers.set(label, b);
}

for (const arg of process.argv.slice(2)) {
  for (const f of await files(arg)) {
    let data = JSON.parse(await readFile(f, 'utf8'));
    const label = data.browser ?? basename(f, '.json');
    if (data.results) data = Object.values(data.results)[0];
    if (data.checks && data.context) merge(label, data.context, data);
    else if (data.window || data.worker) for (const ctx of ['window', 'worker']) if (data[ctx]?.checks) merge(label, ctx, data[ctx]);
  }
}

const yes = (v) => (v === true ? '✅' : v === false ? '❌' : v);
const ms = (v) => (typeof v === 'number' ? `${v} ms` : '—');
const err = (c) => (c?.error ? `error: ${c.error.message}` : undefined);
const outcome = (o) => o?.outcome ?? o?.message ?? '—';

const ROWS = [
  ['NET-001 non-2xx keeps body', (c) => yes(c.status_body?.allBodiesIntact)],
  ['NET-010 custom headers readable (Expose *)', (c) => yes(['etag', 'x-custom', 'date'].every((h) => c.headers_readable?.names?.includes(h)))],
  ['NET-012 readable without Expose', (c) => c.headers_noexpose?.names?.join(', ')],
  ['NET-020 repeated response header', (c) => c.headers_multi && `\`${c.headers_multi.xMulti}\``],
  ['NET-021 Set-Cookie readable', (c) => c.headers_multi && yes(c.headers_multi.setCookie !== null || c.headers_multi.getSetCookie?.length > 0)],
  ['NET-022 repeated request header', (c) => c.request_headers && `\`${c.request_headers.xA}\``],
  ['page-set User-Agent reaches server', (c) => c.request_headers && yes(c.request_headers.serverSaw['User-Agent'] === 'webpod-guest/1.0')],
  ['Referer sent (page URL)', (c) => c.request_headers && yes(!!c.request_headers.serverSaw.Referer)],
  ['NET-102 cookies sent', (c) => c.request_headers && yes(c.request_headers.serverSaw.Cookie !== null)],
  ['NET-032 fetch() resolves (body delayed 3 s)', (c) => ms(c.stream_timing?.headersFirstResolveMs)],
  ['NET-030 chunk arrival (1 s interval)', (c) => c.stream_timing?.chunkMs?.join(' / ')],
  ['NET-031 EventSource in this context', (c) => err(c.sse_eventsource) ?? yes(c.sse_eventsource?.supported)],
  ['NET-050 after gzip decode: Content-Encoding / Content-Length', (c) => c.gzip && `${c.gzip.contentEncoding} / ${c.gzip.contentLength} (body ${c.gzip.bodyLength})`],
  ['NET-052 Range', (c) => c.range?.status],
  ['NET-090 redirect: "manual"', (c) => c.redirect && `${c.redirect.manual.type}, status ${c.redirect.manual.status}`],
  ['NET-100 CORS failure message', (c) => c.nocors_error?.message],
  ['NET-101 DNS failure message', (c) => c.dns_error?.message],
  ['NET-060 20 × 1 s requests, HTTP/1.1', (c) => ms(c.concurrency?.http1?.totalMs) ],
  ['NET-060 20 × 1 s requests, HTTP/2', (c) => c.concurrency && (c.concurrency.http2.totalMs ? ms(c.concurrency.http2.totalMs) : 'n/a (test CA untrusted)')],
  ['NET-061 negotiated protocol (tls-origin)', (c) => c.concurrency && (c.concurrency.http2.protocol ?? '—')],
  ['NET-070 small request, median', (c) => ms(c.latency?.medianMs)],
  ['NET-080 64 MiB streamed download', (c) => c.download && `${c.download.MBps} MB/s`],
  ['NET-040 16 MiB buffered upload', (c) => c.upload && yes(c.upload.shaMatches)],
  ['NET-041 request streams: feature test', (c) => c.upload_stream && yes(c.upload_stream.featureDetected)],
  ['NET-041 streaming upload HTTP/1.1', (c) => c.upload_stream && outcome(c.upload_stream.http1)],
  ['NET-041 streaming upload HTTP/2', (c) => c.upload_stream && outcome(c.upload_stream.http2)],
  ['NET-300/301/305 WS echo, subprotocol, 1 MiB, 1000 msgs', (c) => c.ws_echo && yes(c.ws_echo.protocol === 'echo.v1' && c.ws_echo.text && c.ws_echo.binary && c.ws_echo.mib?.ok && c.ws_echo.thousand?.inOrder)],
  ['NET-302 server close 4001 + reason', (c) => c.ws_close && yes(c.ws_close.onMessage?.code === 4001 && c.ws_close.onMessage?.reason === 'bye')],
  ['NET-303 wss://', (c) => c.ws_tls && (c.ws_tls.error ? 'n/a (test CA untrusted)' : yes(c.ws_tls.ok))],
];

const labels = [...browsers.keys()];
const lines = [`| Case | ${labels.join(' | ')} |`, `|---|${labels.map(() => '---').join('|')}|`];
for (const [name, fn] of ROWS) {
  const cells = labels.map((l) => {
    const b = browsers.get(l);
    const cell = (ctx) => {
      try {
        return String(fn(b[ctx]) ?? '—');
      } catch {
        return '—';
      }
    };
    const w = cell('window');
    const k = cell('worker');
    return w === k || k === '—' ? w : `${w} (worker: ${k})`;
  });
  lines.push(`| ${name} | ${cells.join(' | ')} |`);
}
lines.push('', ...labels.map((l) => `- **${l}**: \`${browsers.get(l).userAgent}\``), '');
process.stdout.write(lines.join('\n'));
