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

const staticServer = createServer(
  createStaticHandler({
    roots: [here('./fixtures'), ...(process.env.WEBPOD_E2E_ROOTS ?? '').split(delimiter).filter(Boolean)],
    sdkDist: here('../sdk/dist'),
  }),
);
const echoServer = createServer(echo);
const tlsServer = createSecureServer({ cert: certs.cert, key: certs.key, allowHTTP1: true }, echo);
attachWebSocket(echoServer);
attachWebSocket(tlsServer);

const listen = (server, port) => new Promise((resolve, reject) => server.once('error', reject).listen(port, host, resolve));
await Promise.all([listen(staticServer, ports.static), listen(echoServer, ports.echo), listen(tlsServer, ports.tls)]);
console.log(`webpod e2e: static http://${host}:${ports.static}/  echo http://${host}:${ports.echo}/  tls https://${host}:${ports.tls}/`);
