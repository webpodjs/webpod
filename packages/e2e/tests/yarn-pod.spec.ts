import { createHash } from 'node:crypto';
import { execFile, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test, expect } from './fixtures';

//: yarn 1 on the host in a real pod. The images link /usr/local/bin/yarn and yarnpkg to yarn 1's bin/yarn.js, and
// the release's tree has /opt/yarn-v1.22.22 with those links: the guest's yarn reaches the host through the node shim
// (the SDK follows the guest's link: corepack enable's leads elsewhere), and makes what native yarn 1 makes (yarn.lock,
// node_modules) from a registry of the test's own. npm's commands on its global packages start in the guest.
// The node-fast image and the tree as scripts/stage-tools.sh stages them (images/node-fast, tools/tree.bin: a tree of
// 0.3.2 or later, with yarn 1) in WEBPOD_E2E_ROOTS, with scripts/stage-pod.sh's engine and Workers. Host processes
// reach the registry as echo.webpod.test (playwright.config.ts); native yarn 1 (the tree's, extracted) as 127.0.0.1.
const roots = (process.env.WEBPOD_E2E_ROOTS ?? '').split(delimiter).filter(Boolean);
const treeFile = roots.map((r) => join(r, 'tools', 'tree.bin')).find((f) => existsSync(f));
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));

/** The tree's files under a prefix (packages/host-exec/test/npm-tree.mjs's format), path -> bytes and mode. */
function treeFiles(prefix: string): Map<string, { mode: number; data: Buffer }> {
  const b = readFileSync(treeFile!), out = new Map<string, { mode: number; data: Buffer }>();
  for (let o = 0; o < b.length; ) {
    const pl = b.readUInt32LE(o), path = b.toString('utf8', o + 4, o + 4 + pl);
    o += 4 + pl;
    const mode = b.readUInt32LE(o), dl = b.readUInt32LE(o + 4);
    o += 8;
    if (path.startsWith(prefix)) out.set(path, { mode, data: b.subarray(o, o + dl) });
    o += dl;
  }
  return out;
}
const yarnFiles = treeFile ? treeFiles('/opt/yarn-v') : new Map();

// A registry of two packages, packed here: t401-cli (a bin) depends on t401-dep.
let registry: Server | undefined;
let port = 0;
const tarballs = new Map<string, Buffer>();
const work = mkdtempSync(join(tmpdir(), 'webpod-t401-'));
test.beforeAll(async () => {
  if (!yarnFiles.size) return;
  const npmCli = join(dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js');
  const pkgs: Record<string, Record<string, string>> = {
    't401-dep': { 'package.json': JSON.stringify({ name: 't401-dep', version: '1.0.0', main: 'index.js' }), 'index.js': 'module.exports = (s) => "dep:" + s;\n' },
    't401-cli': { 'package.json': JSON.stringify({ name: 't401-cli', version: '1.0.0', bin: { 't401-cli': 'cli.js' }, dependencies: { 't401-dep': '^1.0.0' } }), 'cli.js': '#!/usr/bin/env node\nconsole.log(require("t401-dep")(process.argv[2] || "x"));\n' },
  };
  for (const [name, files] of Object.entries(pkgs)) {
    const d = join(work, 'src', name);
    mkdirSync(d, { recursive: true });
    for (const [f, text] of Object.entries(files)) writeFileSync(join(d, f), text);
    const r = spawnSync(process.execPath, [npmCli, 'pack', '--silent', '--pack-destination', work], { cwd: d, encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    tarballs.set(name, readFileSync(join(work, r.stdout.trim())));
  }
  registry = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (req.method === 'OPTIONS') return void res.writeHead(204, cors).end();
    const origin = 'http://' + req.headers.host;
    const name = path.slice(1);
    const tgz = tarballs.get(name);
    if (tgz) {
      const integrity = 'sha512-' + createHash('sha512').update(tgz).digest('base64'), shasum = createHash('sha1').update(tgz).digest('hex');
      const manifest = JSON.parse(readFileSync(join(work, 'src', name, 'package.json'), 'utf8'));
      const body = { name, 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': { ...manifest, dist: { tarball: origin + '/' + name + '/-/' + name + '-1.0.0.tgz', integrity, shasum } } } };
      return void res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(body));
    }
    const m = /^\/([^/]+)\/-\/[^/]+\.tgz$/.exec(path);
    if (m && tarballs.has(m[1])) return void res.writeHead(200, { ...cors, 'content-type': 'application/octet-stream' }).end(tarballs.get(m[1]));
    res.writeHead(404, cors).end('{"error":"Not found"}');
  });
  await new Promise<void>((ok, fail) => registry!.once('error', fail).listen(0, '127.0.0.1', ok));
  port = (registry.address() as { port: number }).port;
});
test.afterAll(async () => {
  await new Promise((ok) => (registry ? registry.close(ok) : ok(null)));
  rmSync(work, { recursive: true, force: true });
});

// node_modules (entries, links' targets, files' sizes and modes) and yarn.lock with the registry's origin taken out,
// hashed: run in the pod and natively.
const HASH = [
  'const fs = require("fs"), c = require("crypto"), out = [];',
  'const walk = (d) => { for (const n of fs.readdirSync(d).sort()) { const p = d + "/" + n; if (p === "node_modules/.yarn-integrity") continue; const st = fs.lstatSync(p);',
  '  if (st.isSymbolicLink()) out.push(p + " -> " + fs.readlinkSync(p)); else if (st.isDirectory()) { out.push(p + "/"); walk(p); } else out.push(p + " " + st.size + " " + (st.mode & 0o777).toString(8)); } };',
  'walk("node_modules");',
  'const lock = fs.readFileSync("yarn.lock", "utf8").replace(/http:\\/\\/[^/]+\\//g, "REGISTRY/");',
  'console.log(out.length + " " + c.createHash("sha256").update(out.join("\\n") + "\\n" + lock).digest("hex").slice(0, 16));',
].join('\n');

const project = (registryUrl: string) => ({
  'package.json': JSON.stringify({ name: 'y1', version: '1.0.0', private: true, dependencies: { 't401-cli': '1.0.0' }, scripts: { hello: 't401-cli hi' } }, null, 2) + '\n',
  '.yarnrc': 'registry "' + registryUrl + '"\n',
});

test('yarn 1 on the host: the images\' links, the guest\'s own link, an install as native yarn 1\'s; npm -g in the guest', async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD || !treeFile, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh and scripts/stage-tools.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.skip(!yarnFiles.size, 'the tree has no yarn 1 (a release before 0.3.2)');
  test.setTimeout(10 * 60_000);
  // Native yarn 1: the tree's, in the same project with the registry at 127.0.0.1.
  const yarnDir = join(work, 'yarn');
  for (const [p, f] of yarnFiles) {
    const to = join(yarnDir, p.split('/').slice(3).join('/'));
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, f.data);
    chmodSync(to, f.mode & 0o777);
  }
  const native = join(work, 'native');
  mkdirSync(native);
  for (const [f, text] of Object.entries(project('http://127.0.0.1:' + port + '/'))) writeFileSync(join(native, f), text);
  // (not spawnSync: the registry is this process's)
  const yarnRun = await new Promise<{ code: number; err: string }>((ok) => execFile(process.execPath, [join(yarnDir, 'bin/yarn.js'), 'install', '--non-interactive', '--no-progress', '--cache-folder', join(work, 'cache')], { cwd: native, encoding: 'utf8' }, (e, _out, err) => ok({ code: e ? 1 : 0, err })));
  expect(yarnRun.code, yarnRun.err).toBe(0);
  const nativeHash = spawnSync(process.execPath, ['-e', HASH], { cwd: native, encoding: 'utf8' }).stdout.trim();

  await page.goto('/pod-live/index.html?image=node-fast&host=1&net=1&tree=/tools/tree.bin&pod=e2e-yarn-' + Date.now());
  const ready = await page.evaluate(() => (window as any).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  await page.evaluate(() => {
    const w = window as any;
    w.__fallbacks = [];
    w.__pod.hostExec.on('fallback', (e: unknown) => w.__fallbacks.push(e));
  });
  // The guest's root shell, as a terminal's (PATH the image's), stdout and stderr together.
  const sh = (cmd: string) => page.evaluate(async (c) => {
    const r = await (window as any).__pod.exec('sh', ['-c', 'cd /workspace; export WEBPOD_NODE_TRACE=1; { ' + c + '\n} 2>&1'], { user: '0:0' });
    return { code: r.code, out: r.stdout };
  }, cmd);
  const runs: Record<string, { code: number; out: string }> = {};
  runs.version = await sh('yarn --version && yarnpkg --version && readlink /usr/local/bin/yarn && printenv YARN_DISABLE_SELF_UPDATE_CHECK');
  await page.evaluate(async (files) => {
    const pod = (window as any).__pod;
    await pod.fs.mkdir('/workspace/y1', { recursive: true });
    for (const [f, text] of Object.entries(files)) await pod.fs.writeFile('/workspace/y1/' + f, text);
  }, project('http://echo.webpod.test:' + port + '/'));
  runs.install = await sh('cd y1 && yarn install --non-interactive --no-progress');
  runs.hash = await sh('cd y1 && node -e \'' + HASH.replace(/'/g, "'\\''") + '\'');
  runs.run = await sh('cd y1 && yarn run --silent hello');
  // On a terminal (a user's): no check of yarn's latest version (yarnpkg.com sends no CORS headers: yarn threw, exit 1),
  // on the host without the image's YARN_DISABLE_SELF_UPDATE_CHECK too (host-exec's compat.js), and in the guest.
  const tty = (cmd: string) => page.evaluate(async (c) => {
    const p = (window as any).__pod.spawn('sh', ['-c', 'cd /workspace/y1 && ' + c], { user: '0:0', pty: true });
    const [out, st] = await Promise.all([new Response(p.stdout).text(), p.exit]);
    return { code: st.code, out: out.replace(/\r\n/g, '\n') };
  }, cmd);
  runs.tty = await tty('env -u YARN_DISABLE_SELF_UPDATE_CHECK yarn install');
  runs.ttyGuest = await tty('WEBPOD_NODE=guest yarn install');
  // The guest's link elsewhere (as corepack enable makes it: here npm's, a file of the tree): what it leads to.
  runs.relinked = await sh('ln -sf ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/yarn && yarn --version; ln -sf /opt/yarn-v1.22.22/bin/yarn.js /usr/local/bin/yarn');
  const npmVersion = JSON.parse(treeFiles('/usr/local/lib/node_modules/npm/package.json').get('/usr/local/lib/node_modules/npm/package.json')!.data.toString('utf8')).version;
  // npm -g: in the guest from its start (a package file: no registry), which has it in its /usr/local then.
  await page.evaluate(async (tgz) => {
    const pod = (window as any).__pod;
    await pod.fs.mkdir('/workspace/pkgs', { recursive: true });
    await pod.fs.writeFile('/workspace/pkgs/t401-dep-1.0.0.tgz', new Uint8Array(tgz));
  }, [...tarballs.get('t401-dep')!]);
  runs.global = await sh('npm i -g --no-audit --no-fund --no-update-notifier ./pkgs/t401-dep-1.0.0.tgz >/dev/null; echo exit=$?; ls /usr/local/lib/node_modules');
  const fallbacks = await page.evaluate(() => (window as any).__fallbacks);
  console.log(JSON.stringify({ runs, fallbacks, nativeHash }));
  expect(runs.version).toEqual({ code: 0, out: '1.22.22\n1.22.22\n/opt/yarn-v1.22.22/bin/yarn.js\ntrue\n' });
  expect(runs.install.code, runs.install.out).toBe(0);
  expect(runs.install.out).not.toMatch(/node runs in the guest/);
  expect(runs.hash).toEqual({ code: 0, out: nativeHash + '\n' });
  expect(runs.run).toEqual({ code: 0, out: 'dep:hi\n' });
  for (const r of [runs.tty, runs.ttyGuest]) {
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/Already up-to-date/);
  }
  expect(runs.relinked).toEqual({ code: 0, out: npmVersion + '\n' });
  expect(runs.global.out).toMatch(/^webpod: node runs in the guest: npm -g: the global packages are the guest's \(\/usr\/local\)\nexit=0\n(?:.*\n)*t401-dep\n/);
  // (the shim's fallbacks: npm -g's alone)
  expect(fallbacks.map((e: { reason: string }) => e.reason)).toEqual(["npm -g: the global packages are the guest's (/usr/local)"]);
});
