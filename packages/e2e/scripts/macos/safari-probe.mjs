#!/usr/bin/env node
// Runs the feature probe in real Safari through safaridriver (W3C WebDriver).
//
//   node scripts/macos/safari-probe.mjs [--stp] [--base URL] [--path /probe.html]... [--out FILE]
//
// Prerequisites (once, by a human): `sudo safaridriver --enable` and
// Safari > Settings > Advanced > "Show features for web developers", then
// Develop > "Allow Remote Automation". The fixture server must be running
// (npm run serve), unless --serve is given. Hold the "safari" mac lock while
// this runs (scripts/macos/mac-lock.sh run safari <you> <purpose> -- ...).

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
const base = opt('--base', `http://localhost:${process.env.PORT ?? 4173}`);
const out = opt('--out');
const port = Number(opt('--port', 4444));
const driverPath = stp ? '/Applications/Safari Technology Preview.app/Contents/MacOS/safaridriver' : '/usr/bin/safaridriver';
const browserName = stp ? 'Safari Technology Preview' : 'safari';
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

async function waitFor(fn, what, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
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

const driver = spawn(driverPath, ['-p', String(port)], { stdio: ['ignore', 'inherit', 'inherit'] });
children.push(driver);
await waitFor(async () => (await wd('GET', '/status')).ready, 'safaridriver');

const session = await wd('POST', '/session', { capabilities: { alwaysMatch: { browserName } } });
const id = session.sessionId;
const results = {};
try {
  await wd('POST', `/session/${id}/timeouts`, { script: 30000, pageLoad: 30000 });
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

const report = paths.length === 1 ? { browser: label, ...results[paths[0]] } : { browser: label, results };
const text = JSON.stringify(report, null, 2);
if (out) {
  await mkdir(dirname(out), { recursive: true });
  await writeFile(out, text + '\n');
}
console.log(text);
process.exit(0);
