#!/usr/bin/env node
// WebPod E2E fixture servers (acceptance.md §0):
//
//   static      http://localhost:$PORT        iso / noiso / coi-sw pages, SDK at /sdk/
//   echo-server http://localhost:$ECHO_PORT   HTTP/1.1, CORS, WebSocket
//   tls-origin  https://localhost:$TLS_PORT   same endpoints over TLS (h2 + http/1.1), test CA
//
// Env: PORT (4173), ECHO_PORT (4174), TLS_PORT (4175), HOST (localhost),
//      WEBPOD_E2E_ROOTS (extra static roots, path-delimiter separated),
//      WEBPOD_E2E_CERT_DIR (where the test CA is cached; default .certs/).
// HOST=localhost listens on both 127.0.0.1 and ::1: browsers and tools differ in
// which one they try first (macOS resolves ::1 first).

import { createServer } from 'node:http';
import { createSecureServer } from 'node:http2';
import { delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { attachWebSocket, createEchoHandler } from './lib/echo.mjs';
import { createStaticHandler } from './lib/static.mjs';
import { loadTestCertificates } from './lib/tls.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const host = process.env.HOST ?? 'localhost';
const ports = {
  static: Number(process.env.PORT ?? 4173),
  echo: Number(process.env.ECHO_PORT ?? 4174),
  tls: Number(process.env.TLS_PORT ?? 4175),
};

const certs = loadTestCertificates(process.env.WEBPOD_E2E_CERT_DIR ?? here('./.certs'));
const echo = createEchoHandler({ caPem: certs.ca });

const staticHandler = createStaticHandler({
  roots: [here('./fixtures'), ...(process.env.WEBPOD_E2E_ROOTS ?? '').split(delimiter).filter(Boolean)],
  sdkDist: here('../sdk/dist'),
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
console.log(`webpod e2e: static http://${host}:${ports.static}/  echo http://${host}:${ports.echo}/  tls https://${host}:${ports.tls}/`);
