#!/usr/bin/env node
// Runs the feature probe in real Safari.
//
//   node scripts/macos/safari-probe.mjs [--open] [--stp] [--serve] [--base URL]
//        [--path /probe.html]... [--out FILE] [--timeout SECONDS]
//
// Default: through safaridriver (W3C WebDriver). Prerequisites (once, by a
// human in the GUI session): `sudo safaridriver --enable`, Safari > Settings >
// Advanced > "Show features for web developers", Develop > "Allow Remote
// Automation".
//
// --open: no WebDriver. Opens each page with `open -a Safari <url>?report=<id>`
// and polls the fixture server's /__report/<id>. Works over SSH without
// Remote Automation, runs in the user's normal (persistent) profile, and leaves
// the tabs open.
//
// The fixture server must be running (npm run serve) unless --serve is given.
// Hold the "safari" mac lock while this runs
// (scripts/macos/mac-lock.sh run safari <you> <purpose> -- ...).

import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : def;
};
const flag = (name) => args.includes(name);
const paths = args.flatMap((a, i) => (a === '--path' ? [args[i + 1]] : []));

const stp = flag('--stp');
const useOpen = flag('--open');
const timeoutMs = Number(opt('--timeout', 60)) * 1000;
const base = opt('--base', `http://localhost:${process.env.PORT ?? 4173}`);
const out = opt('--out');
const port = Number(opt('--port', 4444));
const driverPath = stp ? '/Applications/Safari Technology Preview.app/Contents/MacOS/safaridriver' : '/usr/bin/safaridriver';
const browserName = stp ? 'Safari Technology Preview' : 'safari';
const appName = stp ? 'Safari Technology Preview' : 'Safari';
const label = opt('--label', stp ? 'safari-tp' : 'safari');
if (paths.length === 0) paths.push('/probe.html');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = [];
const cleanup = () => children.forEach((c) => c.kill());
process.on('exit', cleanup);
process.on('SIGINT', () => process.exit(130));

async function wd(method, path, body) {
  const res = await fetch(`http://localhost:${port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${JSON.stringify(json.value ?? json)}`);
  return json.value;
}

async function waitFor(fn, what, ms = 15000) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      if (await fn()) return;
    } catch {
      // retry
    }
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}

if (flag('--serve')) {
  const server = spawn(process.execPath, [fileURLToPath(new URL('../../server.mjs', import.meta.url))], { stdio: 'inherit' });
  children.push(server);
}
await waitFor(async () => (await fetch(base + '/probe.html')).ok, `fixture server at ${base}`);

async function viaOpen() {
  const results = {};
  for (const path of paths) {
    const id = `safari-${Date.now()}-${process.pid}`;
    const url = new URL(base + path);
    url.searchParams.set('report', id);
    await new Promise((resolve, reject) =>
      spawn('open', ['-a', appName, url.href], { stdio: 'inherit' }).on('exit', (c) => (c === 0 ? resolve() : reject(new Error(`open exited ${c}`)))),
    );
    let report;
    await waitFor(async () => {
      const res = await fetch(`${base}/__report/${encodeURIComponent(id)}`);
      if (res.ok) report = await res.json();
      return res.ok;
    }, `report ${id} from ${appName}`, timeoutMs);
    results[path] = report;
  }
  return results;
}

async function viaWebDriver() {
  const driver = spawn(driverPath, ['-p', String(port)], { stdio: ['ignore', 'inherit', 'inherit'] });
  children.push(driver);
  await waitFor(async () => (await wd('GET', '/status')).ready, 'safaridriver');
  const session = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName } } });
  const id = session.sessionId;
  const results = {};
  try {
    await wd('POST', `/session/${id}/timeouts`, { script: timeoutMs, pageLoad: timeoutMs });
    for (const path of paths) {
      await wd('POST', `/session/${id}/url`, { url: base + path });
      results[path] = await wd('POST', `/session/${id}/execute/async`, {
        script: `const done = arguments[arguments.length - 1];
          const wait = () => window.__webpodProbe ? window.__webpodProbe.then(done, (e) => done({ error: String(e) })) : setTimeout(wait, 50);
          wait();`,
        args: [],
      });
    }
  } finally {
    await wd('DELETE', `/session/${id}`).catch(() => {});
  }
  return results;
}

const results = useOpen ? await viaOpen() : await viaWebDriver();

const report = paths.length === 1 ? { browser: label, ...results[paths[0]] } : { browser: label, results };
const text = JSON.stringify(report, null, 2);
if (out) {
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text + '\n');
}
console.log(text);
process.exit(0);
