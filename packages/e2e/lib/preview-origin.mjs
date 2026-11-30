// Preview origin (ExposeOptions.relay): the SDK's relay page and preview worker from
// packages/sdk/dist, usable only by the static server's pages (webpod-preview.json and
// frame-ancestors list them). pod-boot &relay= shows a preview through it.

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const FILES = {
  '/preview-relay.html': 'text/html; charset=utf-8',
  '/preview-relay.js': 'text/javascript; charset=utf-8',
  '/preview-serviceworker.js': 'text/javascript; charset=utf-8',
};

export function createPreviewOriginHandler({ sdkDist, hosts }) {
  sdkDist = resolve(sdkDist);
  const headers = {
    'Cache-Control': 'no-store',
    // Embedded by cross-origin isolated pages of another origin.
    'Cross-Origin-Embedder-Policy': 'require-corp',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Content-Security-Policy': `frame-ancestors ${hosts.join(' ')}`,
  };
  return async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path === '/webpod-preview.json') {
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify({ hosts }));
      return;
    }
    const type = FILES[path];
    const body = type && (req.method === 'GET' || req.method === 'HEAD') ? await readFile(join(sdkDist, path)).catch(() => null) : null;
    if (!body) {
      res.writeHead(404, headers).end('not found\n');
      return;
    }
    res.writeHead(200, { ...headers, 'Content-Type': type }).end(req.method === 'HEAD' ? '' : body);
  };
}
