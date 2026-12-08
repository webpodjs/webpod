#!/usr/bin/env node
// WebPod E2E fixture servers (acceptance.md §0):
//
//   static      http://localhost:$PORT        iso / noiso / coi-sw pages, SDK at /sdk/
//   echo-server http://localhost:$ECHO_PORT   HTTP/1.1, CORS, WebSocket
//   tls-origin  https://localhost:$TLS_PORT   same endpoints over TLS (h2 + http/1.1), test CA
//   proxy       http://127.0.0.1:$PROXY_PORT  HTTP proxy mapping echo.webpod.test to loopback (WebKit)
//   preview     http://127.0.0.1:$PREVIEW_PORT preview origin for the static pages (another site
//                                             than localhost: SDK preview relay, pod-boot &relay=)
//   exec        http://127.0.0.1:$EXEC_PORT   execution origin for the static pages: the static files
//                                             with its headers (executionOrigin, pod-boot &exec=1)
//
// Env: PORT (4173), ECHO_PORT (4174), TLS_PORT (4175), PROXY_PORT (4176), PREVIEW_PORT (4177), EXEC_PORT (4178), HOST (localhost),
//      WEBPOD_E2E_ROOTS (extra static roots, path-delimiter separated),
//      WEBPOD_E2E_SDK (the SDK dist served at /sdk/, before every root; default ../sdk/dist),
//      WEBPOD_E2E_CERT_DIR (where the test CA is cached; default .certs/).
// HOST=localhost listens on both 127.0.0.1 and ::1: browsers and tools differ in
// which one they try first (macOS resolves ::1 first).

import { createServer } from 'node:http';
import { createSecureServer } from 'node:http2';
import { delimiter, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachWebSocket, createEchoHandler } from './lib/echo.mjs';
import { createExecOriginHandler } from './lib/exec-origin.mjs';
import { createPreviewOriginHandler } from './lib/preview-origin.mjs';
import { createResolverProxy } from './lib/proxy.mjs';
import { createStaticHandler } from './lib/static.mjs';
import { loadTestCertificates } from './lib/tls.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const host = process.env.HOST ?? 'localhost';
const ports = {
  static: Number(process.env.PORT ?? 4173),
  echo: Number(process.env.ECHO_PORT ?? 4174),
  tls: Number(process.env.TLS_PORT ?? 4175),
  proxy: Number(process.env.PROXY_PORT ?? 4176),
  preview: Number(process.env.PREVIEW_PORT ?? 4177),
  exec: Number(process.env.EXEC_PORT ?? 4178),
};

const sdkDist = process.env.WEBPOD_E2E_SDK ? resolve(process.env.WEBPOD_E2E_SDK) : here('../sdk/dist');
const certs = loadTestCertificates(process.env.WEBPOD_E2E_CERT_DIR ?? here('./.certs'));
const echo = createEchoHandler({ caPem: certs.ca });

const staticHandler = createStaticHandler({
  roots: [here('./fixtures'), ...(process.env.WEBPOD_E2E_ROOTS ?? '').split(delimiter).filter(Boolean)],
  sdkDist,
  prefixes: { '/host-exec': here('../host-exec'), '/pkg/fs-worker': here('../fs-worker'), '/pkg/net-worker': here('../net-worker') },
});

const addresses = host === 'localhost' ? ['127.0.0.1', '::1'] : [host];
const listen = (server, port, address) =>
  new Promise((resolve, reject) => server.once('error', reject).listen(port, address, resolve));

async function serve(create, port, ws) {
  for (const [i, address] of addresses.entries()) {
    const server = create();
    if (ws) attachWebSocket(server);
    try {
      await listen(server, port, address);
    } catch (err) {
      // No IPv6 loopback (some containers): the IPv4 one is enough.
      if (i === 0 || !['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(err.code)) throw err;
    }
  }
}

await serve(() => createServer(staticHandler), ports.static, false);
await serve(() => createServer(echo), ports.echo, true);
await serve(() => createSecureServer({ cert: certs.cert, key: certs.key, allowHTTP1: true }, echo), ports.tls, true);
await listen(createResolverProxy({ 'echo.webpod.test': '127.0.0.1' }), ports.proxy, '127.0.0.1');
const pages = [`http://${host}:${ports.static}`, ...(host === 'localhost' ? [`http://127.0.0.1:${ports.static}`, `http://[::1]:${ports.static}`] : [])];
await listen(createServer(createPreviewOriginHandler({ sdkDist, hosts: pages })), ports.preview, '127.0.0.1');
// echo.webpod.test: the app on a name the guest can reach (exec-origin.spec.ts, the guest's egress).
await listen(createServer(createExecOriginHandler({ staticHandler, hosts: [...pages, `http://echo.webpod.test:${ports.static}`] })), ports.exec, '127.0.0.1');
console.log(
  `webpod e2e: static http://${host}:${ports.static}/ (/sdk/ = ${sdkDist})  echo http://${host}:${ports.echo}/  tls https://${host}:${ports.tls}/  proxy http://127.0.0.1:${ports.proxy}/  preview http://127.0.0.1:${ports.preview}/  exec http://127.0.0.1:${ports.exec}/`,
);
