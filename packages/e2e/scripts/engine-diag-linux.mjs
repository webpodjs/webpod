#!/usr/bin/env node
// Linux engine boot diagnostics: drives fixtures/engine-diag.html in Playwright
// Chromium / Firefox / WebKit and also records every Worker's console and errors
// (engine-worker.js and the emscripten pthread Workers), which engine-diag.html cannot see.
//
// WEBPOD_E2E_ROOTS=<dir with engine + demo + abi/> node server.mjs &
//   node scripts/engine-diag-linux.mjs --browser webkit --q 'agent=1&qmp=1&smp=1' --limit 240 \
//        --out results/engine-linux/webkit-smp1.json [--xterm <dir with xterm.js, xterm.css>]
//
// --xterm serves unpkg.com/xterm@5.3.0 from local files (sandboxes with TLS interception).
import { chromium, firefox, webkit } from '@playwright/test';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
const browserName = args.browser ?? 'chromium';
const base = args.base ?? 'http://localhost:4173';
const q = args.q ?? 'agent=1&qmp=1&smp=1';
const limit = Number(args.limit ?? 240);
const interval = Number(args.interval ?? 5000);
const out = args.out;
const headed = args.headed === '1';

const t0 = Date.now();
const rel = () => Date.now() - t0;
const events = [];
const ev = (src, type, text) => {
  events.push({ tMs: rel(), src, type, text: String(text).slice(0, 2000) });
  if (args.verbose === '1') console.log(rel(), src, type, String(text).slice(0, 300));
};

// --env 'JSC_useOMGJIT=0,JSC_jitMemoryReservationSize=1073741824': extra browser environment
// (JSC_* options reach JavaScriptCore in the WebKit web process).
const extraEnv = Object.fromEntries((args.env ?? '').split(',').filter(Boolean).map((kv) => kv.split('=')));
const browser = await { chromium, firefox, webkit }[browserName].launch({ headless: !headed, env: { ...process.env, ...extraEnv } });
const page = await browser.newPage();
if (args.xterm) {
  const files = { 'xterm.js': 'text/javascript', 'xterm.css': 'text/css' };
  await page.route('https://unpkg.com/xterm@5.3.0/**', async (route) => {
    const name = route.request().url().split('/').pop();
    if (!files[name]) return route.abort();
    await route.fulfill({ status: 200, body: await readFile(join(args.xterm, name)),
      headers: { 'Content-Type': files[name], 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' } });
  });
}
const workers = [];
const watchWorker = (w) => {
  const id = 'w' + workers.length + ':' + w.url().split('/').pop().slice(0, 60);
  workers.push({ id, url: w.url(), createdMs: rel(), closedMs: null });
  ev(id, 'worker-created', w.url());
  w.on('console', (m) => ev(id, 'console.' + m.type(), m.text()));
  w.on('close', () => { workers.find((x) => x.id === id).closedMs = rel(); ev(id, 'worker-closed', ''); });
};
page.on('worker', watchWorker);
page.on('console', (m) => ev('page', 'console.' + m.type(), m.text()));
page.on('pageerror', (e) => ev('page', 'pageerror', e.stack ?? e.message));
page.on('crash', () => ev('page', 'crash', ''));
page.on('requestfailed', (r) => ev('net', 'requestfailed', r.url() + ' ' + r.failure()?.errorText));
page.on('frameattached', (f) => ev('page', 'frameattached', f.url()));

const url = base + '/engine-diag.html?q=' + encodeURIComponent(q) + '&limit=' + limit + '&interval=' + interval;
ev('driver', 'goto', url);
await page.goto(url);
let diag = null;
const deadline = Date.now() + (limit + 30) * 1000;
while (Date.now() < deadline) {
  await page.waitForTimeout(2000);
  diag = await page.evaluate(() => window.__engineDiag).catch((e) => ({ evalError: String(e) }));
  if (diag?.done || diag?.evalError) break;
}
const version = browser.version();
await browser.close();
const result = { browser: browserName, version, q, limit, env: extraEnv, workers, events, diag };
if (out) {
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, JSON.stringify(result, null, 1));
}
const last = diag?.samples?.at(-1);
console.log(JSON.stringify({ browser: browserName, version, q, env: extraEnv, outcome: diag?.outcome, final: diag?.final, workers: workers.length,
  tb: diag?.samples?.map((s) => [Math.round(s.tMs / 1000), s.jit?.tbCount ?? (s.qmpStatus?.timeout ? 'qmp-timeout' : null)]),
  console: last?.console, events: events.length }));
