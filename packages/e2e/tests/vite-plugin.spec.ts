import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Plugin, ViteDevServer } from 'vite';
import { test, expect } from './fixtures';

// @webpodjs/vite-plugin's dev server in the browsers. Vite answers a revalidation with a 304 that has none of
// server.headers, and WebKit takes the headers of a Worker script revalidated under a service worker from the 304: in a
// page the preview service worker controls (bootPod registers it), a Worker started from Vite's files the second or
// third time was refused under require-corp (pnpm's threads in WebKit).

const pluginDist = new URL('../../vite-plugin/dist/index.js', import.meta.url);
const sdkBuilt = existsSync(new URL('../../sdk/dist/preview-serviceworker.js', import.meta.url));

test.describe('vite plugin dev server', () => {
  test.skip(!existsSync(pluginDist) || !sdkBuilt, 'build packages/vite-plugin and packages/sdk first');

  let dir: string;
  let server: ViteDevServer;
  // The dev server's status codes for the Worker scripts.
  const statuses: Record<string, number[]> = {};

  test.beforeAll(async () => {
    const { createServer } = await import('vite');
    const { default: webpod } = await import(pluginDist.href);
    dir = mkdtempSync(join(tmpdir(), 'webpod-e2e-vite-'));
    for (const d of ['engine', 'fsw', 'app/public']) mkdirSync(join(dir, d), { recursive: true });
    writeFileSync(join(dir, 'app/index.html'), '<!doctype html><title>vite</title>');
    // A public file (Vite's static middleware) and a module (its transform middleware): both revalidate with a 304.
    writeFileSync(join(dir, 'app/public/w.js'), "postMessage('up');");
    writeFileSync(join(dir, 'app/m.js'), "postMessage('up');");
    const record: Plugin = {
      name: 'record',
      configureServer: (s) => {
        s.middlewares.use((req, res, next) => {
          const path = req.url ?? '';
          if (path === '/w.js' || path === '/m.js') res.on('finish', () => (statuses[path] ??= []).push(res.statusCode));
          next();
        });
      },
    };
    server = await createServer({
      configFile: false,
      root: join(dir, 'app'),
      logLevel: 'silent',
      plugins: [record, webpod({ engine: join(dir, 'engine'), fsWorker: join(dir, 'fsw'), netWorker: false })],
      server: { host: '127.0.0.1', port: 0 },
    });
    await server.listen();
  });

  test.afterAll(async () => {
    await server?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('a Worker script starts again when it is revalidated (304)', async ({ page }) => {
    await page.goto(server.resolvedUrls!.local[0]);
    expect(await page.evaluate(() => crossOriginIsolated)).toBe(true);
    // The plugin's preview service worker (urls.serviceWorker), as bootPod registers it.
    await page.evaluate(async () => {
      const sw = navigator.serviceWorker;
      await sw.register('/webpod-sw.js?coep=require-corp', { scope: '/' });
      await sw.ready;
      if (!sw.controller) await new Promise((resolve) => sw.addEventListener('controllerchange', resolve, { once: true }));
    });
    const start = (path: string, type: WorkerType) =>
      page.evaluate(({ path, type }) => {
        const w = new Worker(path, { type });
        return new Promise<string>((resolve) => {
          w.onmessage = (e) => resolve(String(e.data));
          w.onerror = () => resolve('error');
          setTimeout(() => resolve('timeout'), 10_000);
        }).finally(() => w.terminate());
      }, { path, type });
    for (const [path, type] of [['/w.js', 'classic'], ['/m.js', 'module']] as const) {
      for (let i = 1; i <= 3; i++) expect(await start(path, type), `${path} #${i}`).toBe('up');
      expect(statuses[path], path).toContain(304);
    }
  });
});
