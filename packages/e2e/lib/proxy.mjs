// resolver proxy: an HTTP proxy for browsers that cannot map a host name to loopback themselves.
// Playwright WebKit on Linux resolves through the system resolver (no --host-resolver-rules), so
// without an /etc/hosts entry the net Worker's fetch() to echo.webpod.test fails and the guest
// sees 502. The webkit project sends its traffic here (playwright.config.ts): aliased names are
// connected to their target, everything else as named. Plain HTTP is forwarded, TLS goes through
// CONNECT tunnels. Subdomains of localhost are localhost (RFC 6761): macOS 15's resolver (the CI
// runner's) does not resolve them, so Playwright WebKit on macOS sends them here too.

import { createServer, request } from 'node:http';
import { connect } from 'node:net';

const HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'upgrade'];

export function createResolverProxy(aliases) {
  const resolve = (host) => {
    const h = host.toLowerCase();
    return aliases[h] ?? (h.endsWith('.localhost') ? 'localhost' : host);
  };
  const server = createServer((req, res) => {
    let url;
    try {
      url = new URL(req.url);
    } catch {
      res.writeHead(400).end('absolute-form request target expected');
      return;
    }
    const headers = { ...req.headers };
    for (const h of HOP) delete headers[h];
    const upstream = request(
      { host: resolve(url.hostname), port: url.port || 80, method: req.method, path: url.pathname + url.search, headers },
      (up) => {
        res.writeHead(up.statusCode, up.statusMessage, up.rawHeaders);
        up.pipe(res);
      },
    );
    upstream.on('error', () => res.destroy());
    req.pipe(upstream);
  });
  server.on('connect', (req, socket, head) => {
    const at = req.url.lastIndexOf(':');
    const host = req.url.slice(0, at).replace(/^\[|\]$/g, '');
    const upstream = connect(Number(req.url.slice(at + 1)), resolve(host), () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  return server;
}
