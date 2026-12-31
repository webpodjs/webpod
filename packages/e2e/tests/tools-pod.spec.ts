import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { delimiter, join } from 'node:path';
import { test, expect } from './fixtures';
import { ports } from './env';
import type { Page } from '@playwright/test';

//: the tool packages (@webpodjs/tool-<name>, R3) in a real pod before they go to npm: wpm installs each from its
// tarball, and the guest's shell runs its commands through the launchers ($HOME/.webpod/bin, the guest's node shim, a
// host process that runs the wasm), as a user's terminal does. Pipes, files, stdin a process ignores, the guest's
// fallbacks (a subcommand the manifest gives the guest, guestRun "none"), needs, memoryMB, servers reached from the
// guest, pod.fetch and a preview, and wpm's lazy install (pod.tools.register, then a first run that downloads) from a
// registry here, and without one.
// The node-fast image (its boot snapshot, its host shares), staged by scripts/stage-pod.sh (engine, Workers) and
// scripts/stage-tools.sh (images/node-fast, tools/tree.bin: npm's tree with wpm, tools/pkgs/: the packages) in one
// WEBPOD_E2E_ROOTS. A registry (a port of each test worker's) serves tools/pkgs/'s packages with CORS; host processes
// reach it as echo.webpod.test, which the browsers map to loopback (playwright.config.ts).
// WEBPOD_E2E_TOOLS_NPM=1: the packages published on npm instead, from registry.npmjs.org through the net Worker's
// fetch, as a user's pod gets them (wpm install <name>; the lazy install with the registry's integrity), and the npm
// cases at the end (a project's pins and their integrity, a registry that fails or is slow); tools/pkgs/ is not needed.
const npm = process.env.WEBPOD_E2E_TOOLS_NPM === '1';
const NPM_REGISTRY = 'https://registry.npmjs.org/';
const roots = (process.env.WEBPOD_E2E_ROOTS ?? '').split(delimiter).filter(Boolean);
const toolsRoot = roots.map((r) => join(r, 'tools')).find((d) => existsSync(join(d, npm ? 'tree.bin' : join('pkgs', 'pkgs.json'))));
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));
// The node image too (scripts/stage-tools.sh's fifth argument): no host shares.
const nodeImage = roots.some((r) => existsSync(join(r, 'images', 'node', 'root.erofs')));
const pkgs: string[] = toolsRoot && !npm ? JSON.parse(readFileSync(join(toolsRoot, 'pkgs', 'pkgs.json'), 'utf8')) : [];

/** The package file of @webpodjs/tool-<name> in tools/pkgs/, or undefined (the test skips); with npm, its name. */
const pkgOf = (name: string) => (npm ? `@webpodjs/tool-${name}` : pkgs.find((f) => f.startsWith(`webpodjs-tool-${name}-`)));
/** A version's metadata on npm (its dist: tarball, integrity). */
const npmMeta = async (name: string, spec = 'latest') => (await (await fetch(NPM_REGISTRY + name.replace('/', '%2f') + '/' + spec)).json()) as { version: string; dist: { integrity: string; tarball: string } };
const skipUnless = (...names: string[]) => {
  test.skip(!process.env.WEBPOD_E2E_POD || !toolsRoot, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh and scripts/stage-tools.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  const missing = names.filter((n) => !pkgOf(n));
  test.skip(missing.length > 0, `no ${missing.join(', ')} package in tools/pkgs/`);
};

// A registry of tools/pkgs/'s packages: a packument per name (its versions, their tarball URL and integrity), the
// tarballs; CORS, as the net Worker's fetch() comes from the page.
let registry: Server | undefined;
let REGISTRY = '';
const registryHits: string[] = [];
test.beforeAll(async () => {
  if (npm) REGISTRY = NPM_REGISTRY;
  if (!toolsRoot || npm) return;
  const meta = new Map<string, { name: string; versions: Record<string, unknown>; latest: string }>();
  const files = new Map<string, Buffer>();
  for (const f of pkgs) {
    const m = /^webpodjs-tool-(.+)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/.exec(f);
    if (!m) continue;
    const bytes = readFileSync(join(toolsRoot, 'pkgs', f)), name = '@webpodjs/tool-' + m[1], version = m[2];
    files.set('/' + f, bytes);
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    const e = meta.get(name) ?? { name, versions: {}, latest: version };
    e.versions[version] = { name, version, dist: { tarball: f, integrity, shasum: createHash('sha1').update(bytes).digest('hex') } };
    meta.set(name, e);
  }
  registry = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    registryHits.push(path);
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' };
    if (req.method === 'OPTIONS') return void res.writeHead(204, cors).end();
    // /<name> (the packument), /<name>/<version or dist-tag> (one version's manifest)
    const at = path.lastIndexOf('/'), whole = meta.get(path.slice(1)), one = whole ? undefined : meta.get(path.slice(1, at));
    const p = whole ?? one;
    const versions = p && Object.fromEntries(Object.entries(p.versions).map(([v, m]: [string, any]) => [v, { ...m, dist: { ...m.dist, tarball: REGISTRY + m.dist.tarball } }]));
    const json = (x: unknown) => void res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(x));
    if (whole) return json({ name: p!.name, 'dist-tags': { latest: p!.latest }, versions });
    if (one) {
      const v = path.slice(at + 1), m = versions![v === 'latest' ? one.latest : v];
      if (m) return json(m);
    }
    const t = files.get(path);
    if (t) return void res.writeHead(200, { ...cors, 'content-type': 'application/octet-stream' }).end(t);
    res.writeHead(404, cors).end('{"error":"Not found"}');
  });
  await new Promise<void>((ok, fail) => registry!.once('error', fail).listen(0, '127.0.0.1', ok));
  REGISTRY = `http://echo.webpod.test:${(registry.address() as { port: number }).port}/`;
});
test.afterAll(async () => {
  await new Promise((ok) => (registry ? registry.close(ok) : ok(null)));
});

type Run = { code: number | null; out: string };
/**
 * A node-fast pod with host processes, its net Worker and npm's tree with wpm (pod-live), and in the page
 * window.__t.sh(cmd): the guest's root shell (stdout and stderr together, the exit code), PATH with wpm's launchers as
 * the image has them; window.__t.put(file): a package of tools/pkgs/ copied to /workspace/pkgs/.
 */
async function bootPod(page: Page, { net = true, query = '', image = 'node-fast', pod = `e2e-tools-${Date.now()}` } = {}) {
  await page.goto(`/pod-live/index.html?image=${image}&host=1${net ? '&net=1' : ''}&tree=/tools/tree.bin&pod=${pod}${query}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string; bootedFrom?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  await page.evaluate((registry) => {
    const w = window as any;
    const pod = w.__pod;
    // Releases before 0.3.0-dev.3: no wpm in the image, nor its launchers on PATH (scripts/stage-tools.sh puts wpm in
    // the host's tree).
    const prelude = 'command -v wpm >/dev/null 2>&1 || wpm() { node /usr/local/lib/node_modules/@webpodjs/wpm/bin/wpm.cjs "$@"; }; case ":$PATH:" in *":$HOME/.webpod/bin:"*) ;; *) PATH="$HOME/.webpod/bin:$PATH:$HOME/.webpod/bin-low" ;; esac; export PATH npm_config_registry=' + registry + '; cd /workspace; ';
    w.__t = {
      sh: async (cmd: string) => {
        const r = await pod.exec('sh', ['-c', prelude + '{ ' + cmd + '\n} 2>&1'], { user: '0:0' });
        return { code: r.code, out: r.stdout };
      },
      // A command left running (a server): its output kept; stop() sends SIGINT and waits for its exit (20 s).
      spawn: (cmd: string) => {
        const p = pod.spawn('sh', ['-c', prelude + 'exec ' + cmd], { user: '0:0' });
        const log = { out: '' };
        const drain = async (s: ReadableStream<Uint8Array>) => { const r = s.getReader(), d = new TextDecoder(); for (;;) { const x = await r.read(); if (x.done) break; log.out += d.decode(x.value, { stream: true }); } };
        drain(p.stdout).catch(() => {});
        drain(p.stderr).catch(() => {});
        const id = Math.random().toString(36).slice(2);
        (w.__running ??= {})[id] = { p, log };
        return id;
      },
      stop: async (id: string) => {
        const { p, log } = w.__running[id];
        p.kill('SIGINT');
        const exit = await Promise.race([p.exit, new Promise((ok) => setTimeout(() => ok('still running'), 20000))]);
        return { exit, out: log.out.slice(-3000) };
      },
      // A terminal's shell (pty): what it printed, \r\n as \n.
      tty: async (cmd: string) => {
        const p = pod.spawn('sh', ['-c', prelude + cmd], { user: '0:0', pty: true });
        const [out, st] = await Promise.all([new Response(p.stdout).text(), p.exit]);
        return { code: st.code, out: out.replace(/\r\n/g, '\n') };
      },
      put: async (file: string) => {
        await pod.fs.mkdir('/workspace/pkgs', { recursive: true });
        await pod.fs.writeFile('/workspace/pkgs/' + file, new Uint8Array(await (await fetch('/tools/pkgs/' + file)).arrayBuffer()));
        return '/workspace/pkgs/' + file;
      },
    };
  }, REGISTRY);
  const sh = (cmd: string): Promise<Run> => page.evaluate((c) => (window as any).__t.sh(c), cmd);
  const tty = (cmd: string): Promise<Run> => page.evaluate((c) => (window as any).__t.tty(c), cmd);
  const spawn = (cmd: string): Promise<string> => page.evaluate((c) => (window as any).__t.spawn(c), cmd);
  const stop = (id: string): Promise<{ exit: unknown; out: string }> => page.evaluate((i) => (window as any).__t.stop(i), id);
  // Until cmd exits 0 in the guest (a server's port answers), up to 90 s.
  const until = async (cmd: string) => (await sh('for i in $(seq 1 450); do ' + cmd + ' >/dev/null 2>&1 && echo up && exit 0; sleep 0.2; done; echo down')).out.trim();
  const install = async (...names: string[]) => {
    // (npm: by its short name, as a user types it)
    if (!npm) for (const n of names) await page.evaluate((f) => (window as any).__t.put(f), pkgOf(n)!);
    const r = await sh('wpm install ' + names.map((n) => (npm ? n : './pkgs/' + pkgOf(n))).join(' '));
    expect(r.code, r.out).toBe(0);
    return r.out;
  };
  return { sh, tty, spawn, stop, until, install, bootedFrom: ready.bootedFrom };
}

test('jq, ripgrep, sqlite and coreutils: pipes, files, stdin a process ignores, the image\'s programs first', async ({ page }) => {
  skipUnless('jq', 'ripgrep', 'sqlite', 'coreutils');
  test.setTimeout(300_000);
  const { sh, tty, install, bootedFrom } = await bootPod(page);
  expect(bootedFrom).toBe('snapshot');
  const installed = await install('jq', 'ripgrep', 'sqlite', 'coreutils');
  expect(installed).toMatch(/installed @webpodjs\/tool-jq@\S+: jq/);
  await sh("mkdir -p data/sub && printf 'alpha needle\\nbeta\\n' > data/a.txt && printf 'needle gamma\\n' > data/sub/b.txt && echo '{\"name\":\"p\",\"n\":[1,2,3]}' > data/p.json");
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    jqPipe: "echo '{\"a\":[1,2,3]}' | jq -c '.a | map(. * 2)'",
    jqFile: 'jq -r .name data/p.json',
    jqNull: "jq -n '[range(4)] | add'",
    jqError: "echo '{' | jq . ; echo exit=$?",
    // no stdin (/dev/null): rg searches its cwd, as native rg (a pipe it would read)
    rg: 'cd data && rg -n --sort path needle < /dev/null',
    rgPipe: "printf 'x\\nneedle y\\n' | rg -c needle",
    // a host process that runs rg with stdin ignored: rg searches its cwd (as native rg, whose stdin is /dev/null)
    rgIgnored: "cd data && node -e \"process.stdout.write(require('child_process').spawnSync('rg', ['-l', '--sort', 'path', 'needle'], { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8' }).stdout)\"",
    sqliteArg: 'sqlite3 :memory: "select 1 + 1, upper(\'x\')"',
    sqlitePipe: "printf 'create table t(x);\\ninsert into t values (1), (2), (3);\\nselect sum(x) from t;\\n' | sqlite3",
    sqliteFile: 'sqlite3 data/db.sqlite "create table k(v); insert into k values (\'kept\')" && sqlite3 data/db.sqlite "select v from k"',
    // coreutils ("shadow": false): after the image's programs (busybox's sha256sum), before what it has not (b2sum)
    which: 'command -v sha256sum; command -v b2sum',
    b2sum: 'printf abc | b2sum',
    coreutilsLs: 'coreutils ls data',
  })) runs[k] = await sh(cmd);
  // a terminal (the user's): rg searches its cwd, its matches under each file's name as on a terminal
  runs.rgTty = await tty('cd data && rg -n --color never --sort path needle');
  console.log(JSON.stringify(runs));
  expect(runs.rgTty).toEqual({ code: 0, out: 'a.txt\n1:alpha needle\n\nsub/b.txt\n1:needle gamma\n' });
  expect(runs.jqPipe).toEqual({ code: 0, out: '[2,4,6]\n' });
  expect(runs.jqFile).toEqual({ code: 0, out: 'p\n' });
  expect(runs.jqNull).toEqual({ code: 0, out: '6\n' });
  expect(runs.jqError).toEqual({ code: 0, out: 'jq: parse error: Unfinished JSON term at EOF at line 2, column 0\nexit=5\n' });
  expect(runs.rgPipe).toEqual({ code: 0, out: '1\n' });
  expect(runs.rgIgnored).toEqual({ code: 0, out: 'a.txt\nsub/b.txt\n' });
  expect(runs.sqliteArg).toEqual({ code: 0, out: '2|X\n' });
  expect(runs.sqlitePipe).toEqual({ code: 0, out: '6\n' });
  expect(runs.sqliteFile).toEqual({ code: 0, out: 'kept\n' });
  expect(runs.which).toEqual({ code: 0, out: '/usr/bin/sha256sum\n/root/.webpod/bin-low/b2sum\n' });
  expect(runs.b2sum).toEqual({ code: 0, out: 'ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d17d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923  -\n' });
  expect(runs.coreutilsLs).toEqual({ code: 0, out: 'a.txt\ndb.sqlite\np.json\nsub\n' });
  // (last: the guest's /dev/null reaches the host process as an empty pipe, which rg reads)
  expect(runs.rg).toEqual({ code: 0, out: 'a.txt:1:alpha needle\nsub/b.txt:1:needle gamma\n' });
});

test('git: a repository on the host, and the subcommands its manifest gives the guest (the image\'s own git there)', async ({ page }) => {
  skipUnless('git');
  test.setTimeout(300_000);
  const { sh, install } = await bootPod(page);
  await install('git');
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    version: 'git --version',
    commit: "mkdir repo && cd repo && git init -q -b main && git config user.email t@example.com && git config user.name T && echo hi > f && git add f && git commit -q -m first && echo more >> f && git commit -qam second && git log --format=%s && git status --short | wc -l",
    diff: 'cd repo && git diff HEAD~1 --stat',
    // submodule: the guest's git (wp.1's manifest and wp.2's): node-fast's own (Alpine's, since 0.8's images)
    submodule: 'cd repo && git submodule status; echo exit=$?',
  })) runs[k] = await sh(cmd);
  console.log(JSON.stringify(runs));
  expect(runs.version.out).toMatch(/^git version 2\.56\.1/);
  expect(runs.commit).toEqual({ code: 0, out: 'second\nfirst\n0\n' });
  expect(runs.diff).toEqual({ code: 0, out: ' f | 1 +\n 1 file changed, 1 insertion(+)\n' });
  expect(runs.submodule.out).toBe('exit=0\n');
});

//: a login shell (sh -l, as webpod.top's terminal starts one: a PodTerminal with no user or env) reads /etc/profile,
// which sets PATH anew: the image's /etc/profile.d/webpod.sh puts wpm's launchers back, and the agent gives a spawn
// without a user its own HOME (root's). Before, git was not found there, and HOME was empty.
const LOGIN_PATH = '/usr/local/sbin:/root/.webpod/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/root/.webpod/bin-low';
async function loginShell(page: Page, image: string) {
  const { install } = await bootPod(page, { image });
  await install('git');
  const script = 'echo HOME=$HOME; echo PATH=$PATH; command -v git; git --version; echo exit=$?; command -v node; which node';
  const runs = await page.evaluate(async (script) => {
    const pod = (window as any).__pod;
    // (in /workspace, as the terminal's project directory: host mode runs git there, not in /)
    const exec = await pod.exec('sh', ['-l', '-c', script], { cwd: '/workspace' });
    // the terminal's way: a pty, the commands typed
    const p = pod.spawn('sh', ['-l'], { cwd: '/workspace', pty: { cols: 200, rows: 40 } });
    const w = p.stdin.getWriter();
    await w.write(new TextEncoder().encode(script + '; exit\n'));
    const [out] = await Promise.all([new Response(p.stdout).text(), p.exit]);
    return { exec: exec.stdout + exec.stderr, tty: out.replace(/\r\n/g, '\n') };
  }, script);
  console.log(JSON.stringify(runs));
  for (const line of ['HOME=/root', 'PATH=' + LOGIN_PATH, '/root/.webpod/bin/git', '/usr/local/sbin/node']) {
    expect(runs.exec.split('\n')).toContain(line);
    expect(runs.tty.split('\n')).toContain(line);
  }
  return runs;
}

test('a login shell, as a terminal starts one: HOME, wpm\'s launchers on PATH, git', async ({ page }) => {
  skipUnless('git');
  test.setTimeout(300_000);
  const runs = await loginShell(page, 'node-fast');
  for (const out of [runs.exec, runs.tty]) expect(out).toMatch(/\ngit version 2\.56\.1\S*\nexit=0\n/);
});

// The node image (regular mode): the same PATH and HOME; git runs in the guest there, the image's own (Alpine's, since
// 0.8's images).
test('node image: a login shell has HOME and wpm\'s launchers on PATH', async ({ page }) => {
  skipUnless('git');
  test.skip(!nodeImage, 'no images/node in WEBPOD_E2E_ROOTS (scripts/stage-tools.sh, its fifth argument)');
  test.setTimeout(300_000);
  const runs = await loginShell(page, 'node');
  for (const out of [runs.exec, runs.tty]) expect(out).toMatch(/\ngit version 2\.\d+\.\d+\nexit=0\n/);
});

//: a host process's stdout and stderr on one terminal come in the order it wrote them: the guest agent writes
// both from one thread when they are one file (from a thread each they passed each other: python's prompt, on stderr,
// before the result of the line before, on stdout).
test('a host process\'s stdout and stderr on a terminal keep their order', async ({ page }) => {
  skipUnless();
  test.setTimeout(300_000);
  await bootPod(page);
  const out = await page.evaluate(async () => {
    const pod = (window as any).__pod;
    const p = pod.spawn('sh', ['-l'], { cwd: '/workspace', pty: { cols: 120, rows: 40 } });
    const w = p.stdin.getWriter();
    await w.write(new TextEncoder().encode('node -e \'for (let i = 0; i < 400; i++) (i % 2 ? process.stderr : process.stdout).write(i + "\\n")\'; exit\n'));
    const [o] = await Promise.all([new Response(p.stdout).text(), p.exit]);
    return o.replace(/\r\n/g, '\n');
  });
  expect(out).toContain('\n' + Array.from({ length: 400 }, (_, i) => i).join('\n') + '\n');
});

//: a tool's stdin piped from the guest's shell. The wasix-lite tools' launchers (git wp.2, curl, cpython wp.2) run
// the wasm in a child process with the stdin they inherit; the guest's pipe comes when a reader asks for it (the shim's
// stdin-want), which such a child did not: it waited for good. (wp.1's preview1 tools ran in the launcher's own process.)
const onNpm = async (name: string) => !npm || (await fetch(NPM_REGISTRY + '@webpodjs%2ftool-' + name + '/latest')).ok;
for (const [tool, cmd, want] of [
  ['git', 'echo hello | git hash-object --stdin', 'ce013625030ba8dba906f756967f9e9ca394464a\n'],
  ['curl', "printf 'from stdin' | curl -sS -T - file:///tmp/t361.txt && cat /tmp/t361.txt", 'from stdin'],
] as const) {
  test(`${tool}: its stdin piped from the guest's shell`, async ({ page }) => {
    skipUnless(tool);
    test.skip(!(await onNpm(tool)), `@webpodjs/tool-${tool} is not on npm yet`);
    test.setTimeout(300_000);
    const { sh, install } = await bootPod(page);
    await install(tool);
    const r = await sh(cmd);
    console.log(tool, JSON.stringify(r));
    expect(r).toEqual({ code: 0, out: want });
  });
}

//: a script's loop of git commands, a host process each. Each one's session with the FS Worker took its rings with
// it, but a wait on them left pending kept them, and Chromium had no room for an ArrayBuffer at about the 900th: that
// git ran in the guest, which has none.
test('git: 1000 git rev-parse in a shell loop, a host process each', async ({ page, browserName }) => {
  skipUnless('git');
  // A host process each: about 0.35 s in Chromium and WebKit and 0.5 s in Firefox on an idle Linux box (the guest's
  // fork and exec under TCG, the route and the launcher about 0.27 s, the WASI runner 0.1 s), 6 to 9 minutes in all.
  // WebKit's took more than 15 on a loaded one where the others did not: twice as long there.
  test.setTimeout(browserName === 'webkit' ? 1_800_000 : 900_000);
  const { sh, install } = await bootPod(page);
  await install('git');
  const r = await sh('mkdir r && cd r && git init -q && ok=0 && for i in $(seq 1 1000); do git rev-parse --git-dir > /dev/null 2> /tmp/err && ok=$((ok+1)) || { echo "fail at $i: $(head -c 300 /tmp/err)"; break; }; done; echo ok=$ok');
  expect(r).toEqual({ code: 0, out: 'ok=1000\n' });
});

test('cpython: -c, a script on stdin, and the guest, where it does not run (guestRun "none": 126)', async ({ page }) => {
  skipUnless('cpython');
  test.setTimeout(300_000);
  const { sh, install } = await bootPod(page);
  await install('cpython');
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    c: 'python3.15 -c "import sys; print(sum(range(10)), sys.version_info[:2])"',
    stdin: "echo abc | python3.15 -c 'import sys; print(sys.stdin.read().strip()[::-1])'",
    script: "printf 'import json\\nprint(json.dumps({\"x\": [1, 2]}))\\n' > s.py && python3.15 s.py",
    guest: 'WEBPOD_NODE=guest python3.15 -c 1; echo exit=$?',
  })) runs[k] = await sh(cmd);
  console.log(JSON.stringify(runs));
  expect(runs.c).toEqual({ code: 0, out: '45 (3, 15)\n' });
  expect(runs.stdin).toEqual({ code: 0, out: 'cba\n' });
  expect(runs.script).toEqual({ code: 0, out: '{"x": [1, 2]}\n' });
  expect(runs.guest.out).toMatch(/runs on webpod's host only[^\n]*\nexit=126\n$/);
});

test('valkey: the server on the host, valkey-cli and the guest\'s own client reach it', async ({ page }) => {
  skipUnless('valkey');
  test.setTimeout(300_000);
  const { sh, spawn, stop, until, install } = await bootPod(page);
  await install('valkey');
  const server = await spawn("valkey-server --port 6390 --save ''");
  const up = await until('valkey-cli -p 6390 ping');
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    cli: 'valkey-cli -p 6390 set k v && valkey-cli -p 6390 get k && redis-cli -p 6390 incrby n 41 && valkey-cli -p 6390 incr n',
    stdin: "printf 'rpush l a b c\\nlrange l 0 -1\\n' | valkey-cli -p 6390",
    // busybox's nc in the guest: the RESP protocol by hand
    guest: "(printf 'PING\\r\\nGET k\\r\\n'; sleep 1) | nc 127.0.0.1 6390",
  })) runs[k] = await sh(cmd);
  const stopped = await stop(server);
  console.log(JSON.stringify({ up, runs, stopped }));
  expect(up).toBe('up');
  expect(runs.cli).toEqual({ code: 0, out: 'OK\nv\n41\n42\n' });
  expect(runs.stdin).toEqual({ code: 0, out: '3\na\nb\nc\n' });
  expect(runs.guest.out).toBe('+PONG\r\n$1\r\nv\r\n');
});

// A phone's memory budget (768 MB): postgres (800) takes it alone, and psql and pg_isready (48) start in
// hostExec.memoryReserveMB beside it.
test('postgres: the server on the host, psql with -c and a script piped in, pg_isready, in a phone\'s memory budget', async ({ page }) => {
  skipUnless('postgres');
  test.setTimeout(300_000);
  const { sh, spawn, stop, until, install } = await bootPod(page, { query: '&memoryBudgetMB=768' });
  await install('postgres');
  const server = await spawn('postgres -D /workspace/pgdata -p 5433');
  const up = await until('pg_isready -h 127.0.0.1 -p 5433');
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    c: "psql -h 127.0.0.1 -p 5433 -U postgres -At -c 'select 1 + 1, upper($$x$$)'",
    pipe: "printf 'create table t (x int);\\ninsert into t values (1), (2), (3);\\nselect sum(x) from t;\\n' > q.sql && cat q.sql | psql -h 127.0.0.1 -p 5433 -U postgres -At",
    ready: 'pg_isready -h 127.0.0.1 -p 5433',
  })) runs[k] = await sh(cmd);
  const stopped = await stop(server);
  console.log(JSON.stringify({ up, runs, stopped }));
  expect(up).toBe('up');
  expect(runs.c).toEqual({ code: 0, out: '2|X\n' });
  expect(runs.pipe).toEqual({ code: 0, out: 'CREATE TABLE\nINSERT 0 3\n6\n' });
  expect(runs.ready).toEqual({ code: 0, out: '127.0.0.1:5433 - accepting connections\n' });
});

test('php: -r, a script, and php -S reached by the guest, pod.fetch and a preview', async ({ page }) => {
  skipUnless('php');
  test.setTimeout(300_000);
  const { sh, spawn, stop, until, install } = await bootPod(page);
  await install('php');
  await sh("mkdir -p www && printf '<?php echo \"php \", PHP_VERSION, \" \", $_SERVER[\"REQUEST_URI\"];\\n' > www/index.php && printf '<script>parent.postMessage({ php: location.pathname }, \"*\")</script>' > www/pv.html");
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    r: "php -r 'echo 1 + 1, PHP_EOL;'",
    stdin: "echo '<?php echo strrev(\"abc\"), PHP_EOL;' | php",
  })) runs[k] = await sh(cmd);
  const server = await spawn('php -S 127.0.0.1:8090 -t www');
  const up = await until('wget -qO- http://127.0.0.1:8090/index.php');
  const guest = await sh('wget -qO- http://127.0.0.1:8090/index.php?x=1');
  const fetched = await page.evaluate(async () => { const r = await (window as any).__pod.fetch('http://localhost:8090/index.php?f=1'); return r.status + ' ' + (await r.text()); });
  // on the fixture's preview origin (another site), its relay frame's {id} an origin of the preview's own
  const preview = await page.evaluate(async (relay) => {
    const url = await (window as any).__pod.net.expose(8090, { relay });
    const got = new Promise((ok) => addEventListener('message', function on(e) { if (e.data?.php) { removeEventListener('message', on); ok(e.data.php); } }));
    const frame = document.createElement('iframe');
    frame.src = url + 'pv.html';
    document.body.append(frame);
    const said = await Promise.race([got, new Promise((ok) => setTimeout(() => ok('timeout'), 60000))]);
    frame.remove();
    return said;
  }, 'http://127.0.0.1:' + ports.preview + '/preview-relay.html?p={id}');
  const stopped = await stop(server);
  console.log(JSON.stringify({ runs, up, guest, fetched, preview, stopped }));
  expect(runs.r).toEqual({ code: 0, out: '2\n' });
  expect(runs.stdin).toEqual({ code: 0, out: 'cba\n' });
  expect(up).toBe('up');
  expect(guest.out).toBe('php 8.4.28 /index.php?x=1');
  expect(fetched).toBe('200 php 8.4.28 /index.php?f=1');
  expect(preview).toMatch(/\/pv\.html$/);
});

test('lazy install: pod.tools.register writes launchers, the first run downloads the package, and without the network says so (69)', async ({ page }) => {
  skipUnless('jq');
  test.setTimeout(300_000);
  const file = pkgOf('jq')!, meta = npm ? await npmMeta(file) : null, bytes = npm ? null : readFileSync(join(toolsRoot!, 'pkgs', file));
  const lock = meta
    ? { name: file, version: meta.version, integrity: meta.dist.integrity, commands: ['jq'] }
    : { name: '@webpodjs/tool-jq', version: /^webpodjs-tool-jq-(.+)\.tgz$/.exec(file)![1], integrity: 'sha512-' + createHash('sha512').update(bytes!).digest('base64'), commands: ['jq'] };
  const register = () => page.evaluate((l) => (window as any).__pod.tools.register([l]), lock);
  // online: registered, then downloaded by its first run (from the registry here)
  let pod = await bootPod(page);
  const registered = await register();
  const before = await pod.sh('wpm list');
  const hits0 = registryHits.length;
  const first = await pod.sh("echo '[1,2]' | jq -c 'map(. + 1)'");
  const fetched = registryHits.slice(hits0);
  const after = await pod.sh('wpm list');
  const second = await pod.sh('jq -n 1');
  console.log(JSON.stringify({ registered, before, first, fetched, after, second }));
  expect(registered).toEqual([expect.objectContaining({ name: lock.name, version: lock.version, commands: ['jq'], lazy: lock.integrity })]);
  expect(before.out).toContain(lock.name + '@' + lock.version + ' (not downloaded yet)');
  expect(first).toEqual({ code: 0, out: '[2,3]\n' });
  // (from npm: what the page fetches is not seen here)
  if (!npm) expect(fetched).toContain('/' + file);
  expect(after.out).not.toContain('not downloaded yet');
  expect(second).toEqual({ code: 0, out: '1\n' });
  // offline (no net Worker): the first run fails, saying why
  pod = await bootPod(page, { net: false });
  await register();
  const offline = await pod.sh('jq -n 1; echo exit=$?');
  console.log(JSON.stringify({ offline }));
  expect(offline.out).toMatch(new RegExp('jq: ' + lock.name.replace('/', '\\/') + '@' + lock.version.replace(/\./g, '\\.') + ' is not downloaded yet, and downloading it failed \\(it needs the network\\)[^\\n]*\\nexit=69\\n$'));
});

test('lazy install under landlock-run: a confined command\'s first run downloads its package on the pod\'s account; the command still cannot write the home', async ({ page }) => {
  skipUnless('jq');
  test.setTimeout(300_000);
  const file = pkgOf('jq')!, meta = npm ? await npmMeta(file) : null, bytes = npm ? null : readFileSync(join(toolsRoot!, 'pkgs', file));
  const lock = meta
    ? { name: file, version: meta.version, integrity: meta.dist.integrity, commands: ['jq'] }
    : { name: '@webpodjs/tool-jq', version: /^webpodjs-tool-jq-(.+)\.tgz$/.exec(file)![1], integrity: 'sha512-' + createHash('sha512').update(bytes!).digest('base64'), commands: ['jq'] };
  const pod = await bootPod(page);
  await page.evaluate((l) => (window as any).__pod.tools.register([l]), lock);
  // landlock-run as an agent's sandbox runs commands (the launcher's path is what host processes recognize), from a
  // host node process
  const L = '/workspace/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run';
  await pod.sh(`mkdir -p ${L.slice(0, L.lastIndexOf('/'))} && { printf '\\177ELF\\2\\1\\1'; head -c 57 /dev/zero; } > ${L} && chmod 755 ${L}`);
  const confined = (argv: string[], grants = '--rw /workspace') => pod.sh(`node -e 'const r = require("child_process").spawnSync(process.argv[1], ["--ro", "/", ...process.argv[2].split(" "), "--rw", "/dev/null", "--", ...process.argv.slice(3)], { encoding: "utf8" }); console.log(r.status, JSON.stringify(r.stdout))' ${L} '${grants}' ${argv.map((a) => "'" + a + "'").join(' ')}`);
  // A home of the process's own (read-only to it now, a copy of the pod's state it wrote before) is not taken: only
  // the pod's tool home is.
  await pod.sh('mkdir -p /workspace/fh && cp $HOME/.webpod/state.json /workspace/fh/');
  const key = lock.name + '@' + lock.version;
  const other = await confined(['node', '-e', `console.log(globalThis[Symbol.for("webpod.host")].installTool("/workspace/fh", "${key}"), require("fs").existsSync("/workspace/fh/pkgs"))`], '--ro /workspace');
  const first = await confined(['jq', '-n', '1']);
  const after = await pod.sh('wpm list');
  // (and a child of its that it would have the pod's: a spawn's pod is none of the process's to give)
  await pod.sh(`cat > w.js <<'EOF'
const write = () => { try { require('fs').writeFileSync(process.env.HOME + '/.webpod/x', '1'); return 'written'; } catch (e) { return e.code; } };
if (process.argv[2]) console.log(write());
else { Object.prototype.pod = true; console.log(write(), require('child_process').spawnSync(process.execPath, [__filename, 'child'], { encoding: 'utf8' }).stdout.trim()); }
EOF`);
  const home = await confined(['node', '/workspace/w.js']);
  console.log(JSON.stringify({ other, first, after, home }));
  expect(other).toEqual({ code: 0, out: '0 "null false\\n"\n' });
  expect(first).toEqual({ code: 0, out: '0 "1\\n"\n' });
  expect(after.out).not.toContain('not downloaded yet');
  expect(home).toEqual({ code: 0, out: '0 "EACCES EACCES\\n"\n' });
});

test('wpm\'s lock left by a pod that went while a wpm held it: the next boot\'s wpm takes it over at once', async ({ page }) => {
  skipUnless('jq');
  test.setTimeout(300_000);
  // A wpm of the pod holds $HOME/.webpod/.lock, naming itself in it (the host's lockOwner()), when the pod goes (a tab
  // that took the pod over, then gave it back while its boot's tool registration ran): the lock stays in the pod's home.
  // The next boot's wpm (another page session) takes it over at once; before, it waited 60 s, then failed ("is held by
  // another wpm").
  const id = `e2e-tools-lock-${Date.now()}`;
  const first = await bootPod(page, { pod: id });
  const held = await first.sh(`node -e 'const fs = require("fs"), l = process.env.HOME + "/.webpod/.lock"; fs.mkdirSync(l, { recursive: true }); fs.writeFileSync(l + "/owner", globalThis[Symbol.for("webpod.host")].lockOwner()); console.log("held")' && sync`);
  expect(held).toEqual({ code: 0, out: 'held\n' });
  await page.evaluate(() => (window as any).__pod.dispose());
  const pod = await bootPod(page, { pod: id });
  expect((await pod.sh('ls -a $HOME/.webpod/.lock')).out).toContain('owner');
  const t0 = Date.now();
  const out = await pod.install('jq');
  const ms = Date.now() - t0;
  console.log(JSON.stringify({ ms, out }));
  expect(out).toMatch(/took \S+\.lock over from \d+\.\d+\.[0-9a-f]+, which is gone/);
  expect(ms).toBeLessThan(30_000);
  expect(await pod.sh('jq -n 1; test -e $HOME/.webpod/.lock || echo no lock')).toEqual({ code: 0, out: '1\nno lock\n' });
});

test('pyodide: python and its standard library\'s server reached by the guest, pod.fetch and a preview; without JSPI, 126', async ({ page, browserName }) => {
  skipUnless('pyodide');
  test.setTimeout(600_000);
  const { sh, spawn, stop, until, install } = await bootPod(page);
  await install('pyodide');
  const jspi = await page.evaluate(() => typeof (WebAssembly as any).Suspending === 'function');
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    c: 'python -c "import sys; print(sum(range(10)), sys.version_info[:2])"',
    stdin: "printf 'print(input()[::-1])\\n' > r.py && echo abc | python3 r.py",
    noJspi: 'WEBPOD_PY_JSPI=0 python -c 1; echo exit=$?',
  })) runs[k] = await sh(cmd);
  console.log(browserName, 'jspi', jspi, JSON.stringify(runs));
  expect(runs.noJspi.out).toMatch(/^python: this browser has no WebAssembly JavaScript Promise Integration \(JSPI\)[^\n]*\nexit=126\n$/);
  if (!jspi) {
    expect(runs.c.out).toMatch(/^python: this browser has no WebAssembly JavaScript Promise Integration/);
    return;
  }
  expect(runs.c).toEqual({ code: 0, out: '45 (3, 14)\n' });
  expect(runs.stdin).toEqual({ code: 0, out: 'cba\n' });
  await sh("mkdir -p site && printf '<script>parent.postMessage({ py: location.pathname }, \"*\")</script>' > site/pv.html && echo hello > site/hi.txt");
  const server = await spawn('python -m http.server 8000 --bind 127.0.0.1 --directory site');
  const up = await until('wget -qO- http://127.0.0.1:8000/hi.txt');
  const guest = await sh('wget -qO- http://127.0.0.1:8000/hi.txt');
  const fetched = await page.evaluate(async () => { const r = await (window as any).__pod.fetch('http://localhost:8000/hi.txt'); return r.status + ' ' + (await r.text()); });
  const preview = await page.evaluate(async (relay) => {
    const url = await (window as any).__pod.net.expose(8000, { relay });
    const got = new Promise((ok) => addEventListener('message', function on(e) { if (e.data?.py) { removeEventListener('message', on); ok(e.data.py); } }));
    const frame = document.createElement('iframe');
    frame.src = url + 'pv.html';
    document.body.append(frame);
    const said = await Promise.race([got, new Promise((ok) => setTimeout(() => ok('timeout'), 60000))]);
    frame.remove();
    return said;
  }, 'http://127.0.0.1:' + ports.preview + '/preview-relay.html?p={id}');
  const stopped = await stop(server);
  console.log(JSON.stringify({ up, guest, fetched, preview, stopped }));
  expect(up).toBe('up');
  expect(guest).toEqual({ code: 0, out: 'hello\n' });
  expect(fetched).toBe('200 hello\n');
  expect(preview).toMatch(/\/pv\.html$/);
});

test('duckdb: -c, SQL on stdin, a database file and parquet', async ({ page }) => {
  skipUnless('duckdb');
  test.setTimeout(300_000);
  const { sh, install } = await bootPod(page);
  await install('duckdb');
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    c: 'duckdb -csv -c "select 40 + 2 as x"',
    stdin: "echo 'select sum(i) as s from range(5) t(i);' | duckdb -csv",
    file: 'duckdb db.duckdb -c "create table t as select * from range(3) t(i)" && duckdb db.duckdb -csv -c "select count(*) as n from t"',
    parquet: "duckdb -csv -c \"copy (select 7 as a) to 'x.parquet'; select * from 'x.parquet'\"",
  })) runs[k] = await sh(cmd);
  console.log(JSON.stringify(runs));
  expect(runs.c).toEqual({ code: 0, out: 'x\n42\n' });
  expect(runs.stdin).toEqual({ code: 0, out: 's\n10\n' });
  expect(runs.file).toEqual({ code: 0, out: 'n\n3\n' });
  expect(runs.parquet).toEqual({ code: 0, out: 'a\n7\n' });
});

test('memoryMB: two Pyodide processes (220 MB each) in a 300 MB budget run one after the other, duckdb (544 MB) then alone, a node program (none declared) beside them', async ({ page }) => {
  skipUnless('pyodide', 'duckdb');
  test.setTimeout(600_000);
  // each python logs its start and end (seconds since the epoch), duckdb and the node program their end
  const hold = "printf 'import sys, time\\nopen(\"log\", \"a\").write(sys.argv[1] + \" start \" + str(time.time()) + \"\\\\n\")\\ntime.sleep(3)\\nopen(\"log\", \"a\").write(sys.argv[1] + \" end \" + str(time.time()) + \"\\\\n\")\\n' > hold.py";
  const duck = "duckdb -csv -c 'select 1 as d' > /dev/null && node -e \"require('fs').appendFileSync('log', 'd end ' + Date.now() / 1000 + '\\\\n')\"";
  // (a node program declares no memoryMB: only maxProcesses counts it; every tool package declares its own)
  const plain = "node -e \"require('fs').appendFileSync('log', 's end ' + Date.now() / 1000 + '\\\\n')\"";
  const phase = async (query: string) => {
    const { sh, install } = await bootPod(page, { query });
    await install('pyodide', 'duckdb');
    const jspi = await page.evaluate(() => typeof (WebAssembly as any).Suspending === 'function');
    if (!jspi) return null;
    const r = await sh(hold + ' && (python hold.py a & sleep 1; python hold.py b & sleep 1; ' + duck + ' & sleep 0.5; ' + plain + ' & wait) && cat log');
    expect(r.code, r.out).toBe(0);
    const at = (who: string, what: string) => Number(r.out.split('\n').find((l) => l.startsWith(who + ' ' + what + ' '))?.split(' ')[2]);
    return { a: [at('a', 'start'), at('a', 'end')], b: [at('b', 'start'), at('b', 'end')], d: at('d', 'end'), s: at('s', 'end'), out: r.out };
  };
  const queued = await phase('&memoryBudgetMB=300');
  test.skip(!queued, 'Pyodide needs JSPI on the host');
  // the default budget (2048 MB): all at once
  const together = await phase('');
  console.log(JSON.stringify({ queued, together }));
  // 300 MB: b waits for a; duckdb, more than the budget, waits to be alone (after b: first come, first served)
  expect(queued!.b[0]).toBeGreaterThanOrEqual(queued!.a[1]);
  expect(queued!.d).toBeGreaterThan(queued!.b[1]);
  expect(queued!.s).toBeLessThan(queued!.a[1]);
  expect(together!.b[0]).toBeLessThan(together!.a[1]);
  expect(together!.d).toBeLessThan(together!.b[1]);
});

//: the node image has no host shares: $HOME is read-only to host processes, and wpm's packages are the guest's.
// wpm runs there (pod.tools', and the shell's through the node shim), and so do the tools it installs, as without host
// mode: the guest's node runs rg's wasm, and git, whose manifest runs only the guest's own git there, runs the image's
// (Alpine's, since 0.8's images).
test('node image: wpm runs in the guest, where its packages are, and so do its tools', async ({ page }) => {
  skipUnless('ripgrep', 'git');
  test.skip(!nodeImage, 'no images/node in WEBPOD_E2E_ROOTS (scripts/stage-tools.sh, its fifth argument)');
  test.setTimeout(600_000);
  const { sh } = await bootPod(page, { image: 'node' });
  const tools = await page.evaluate(async ([rg, git, fromNpm]) => {
    const w = window as any, pod = w.__pod;
    const installed = (await pod.tools.install(fromNpm ? [rg, git] : [await w.__t.put(rg), await w.__t.put(git)])).map((p: { name: string }) => p.name);
    return { installed, list: (await pod.tools.list()).map((p: { name: string }) => p.name), which: (await pod.tools.which('rg'))?.package };
  }, [pkgOf('ripgrep')!, pkgOf('git')!, npm] as const);
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    list: 'wpm list --json | node -p "JSON.parse(require(\'fs\').readFileSync(0)).list.map((p) => p.name).join(\' \')"',
    rg: "printf 'a needle\\nno\\n' > n.txt && rg needle n.txt",
    git: 'git --version; echo exit=$?',
  })) runs[k] = await sh(cmd);
  console.log(JSON.stringify({ tools, runs }));
  expect(tools).toEqual({ installed: ['@webpodjs/tool-ripgrep', '@webpodjs/tool-git'], list: ['@webpodjs/tool-git', '@webpodjs/tool-ripgrep'], which: '@webpodjs/tool-ripgrep' });
  expect(runs.list).toEqual({ code: 0, out: '@webpodjs/tool-git @webpodjs/tool-ripgrep\n' });
  expect(runs.rg).toEqual({ code: 0, out: 'a needle\n' });
  expect(runs.git.out).toMatch(/^git version 2\.\d+\.\d+\nexit=0\n$/);
});

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

//, npm only: a project's.webpod/tools.json pins a version with its integrity (the registry's): wpm install, with no
// spec or the package's name alone, installs that one; a pin whose integrity is another package's is refused, saying so,
// and installs nothing.
test('npm: a project\'s pins and their integrity', async ({ page }) => {
  test.skip(!npm, 'set WEBPOD_E2E_TOOLS_NPM=1 (registry.npmjs.org)');
  skipUnless('jq');
  test.setTimeout(300_000);
  const [jq, git] = await Promise.all([npmMeta('@webpodjs/tool-jq'), npmMeta('@webpodjs/tool-git')]);
  const { sh } = await bootPod(page);
  const pin = (dir: string, integrity: string) => sh(`mkdir -p ${dir}/.webpod && printf '%s' '${JSON.stringify({ tools: { jq: { version: jq.version, integrity } } })}' > ${dir}/.webpod/tools.json`);
  await pin('good', jq.dist.integrity);
  await pin('bad', git.dist.integrity);
  const runs: Record<string, Run> = {};
  for (const [k, cmd] of Object.entries({
    bad: 'cd bad && wpm install; echo exit=$?; wpm list',
    badName: 'cd bad && wpm install jq; echo exit=$?',
    good: "cd good && wpm install && wpm which jq && echo '[1]' | jq -c .",
    name: 'cd good && wpm install jq',
  })) runs[k] = await sh(cmd);
  console.log(JSON.stringify(runs));
  const refused = `the registry's integrity is ${esc(jq.dist.integrity)}, not the expected ${esc(git.dist.integrity)}\nexit=1\n`;
  expect(runs.bad.out).toMatch(new RegExp(refused + 'no tools in '));
  expect(runs.badName.out).toMatch(new RegExp(refused + '$'));
  expect(runs.good.out).toMatch(new RegExp(`^installed @webpodjs/tool-jq@${esc(jq.version)}: jq\njq: /root/\\.webpod/bin/jq runs @webpodjs/tool-jq@${esc(jq.version)} .*\\(pinned by [^)]*good/\\.webpod/tools\\.json\\)\n\\[1\\]\n$`));
  expect(runs.name).toEqual({ code: 0, out: `installed @webpodjs/tool-jq@${jq.version}: jq\n` });
});

//, npm only: the registry unreachable (the page's fetch fails), answering 503, or slow (4 s a request), as the
// page's network has it (the net Worker's fetch, which the browser context routes here).
test('npm: a registry that fails, answers 503, or is slow', async ({ page }) => {
  test.skip(!npm, 'set WEBPOD_E2E_TOOLS_NPM=1 (registry.npmjs.org)');
  skipUnless('jq');
  test.setTimeout(300_000);
  let mode = 'fail', routed = 0;
  await page.context().route(NPM_REGISTRY + '**', async (route) => {
    routed++;
    if (mode === 'fail') return route.abort('connectionfailed');
    if (mode === '503') return route.fulfill({ status: 503, body: 'busy', headers: { 'access-control-allow-origin': '*' } });
    await new Promise((ok) => setTimeout(ok, 4000));
    return route.continue();
  });
  const { sh } = await bootPod(page);
  const meta = await npmMeta('@webpodjs/tool-jq');
  await page.evaluate((l) => (window as any).__pod.tools.register([l]), { name: '@webpodjs/tool-jq', version: meta.version, integrity: meta.dist.integrity, commands: ['jq'] });
  const runs: Record<string, Run> = {};
  runs.fail = await sh('wpm install jq; echo exit=$?');
  test.skip(routed === 0, "this browser's routes do not see a Worker's fetch");
  runs.lazy = await sh('jq -n 1; echo exit=$?');
  mode = '503';
  runs.busy = await sh('wpm install jq; echo exit=$?');
  mode = 'slow';
  const t0 = Date.now();
  runs.slow = await sh('wpm install jq && jq -n 1');
  const slowMs = Date.now() - t0;
  console.log(JSON.stringify({ runs, slowMs, routed }));
  const latest = 'https://registry\\.npmjs\\.org/@webpodjs%2ftool-jq/latest';
  expect(runs.fail.out).toMatch(new RegExp(`^wpm: ${latest}: HTTP 502 Bad Gateway \\(webpod network: [^\\n]+\\)\\nexit=1\\n$`));
  expect(runs.lazy.out).toMatch(new RegExp(`^jq: @webpodjs/tool-jq@${esc(meta.version)} is not downloaded yet, and downloading it failed \\(it needs the network\\)[^\\n]*\\nexit=69\\n$`));
  expect(runs.busy.out).toMatch(new RegExp(`^wpm: ${latest}: HTTP 503[^\\n]*\\nexit=1\\n$`));
  expect(runs.slow).toEqual({ code: 0, out: `installed @webpodjs/tool-jq@${meta.version}: jq\n1\n` });
  expect(slowMs).toBeGreaterThan(8000);
});

//: python on a terminal, typed into a login shell's pty as a user does: CPython's REPL (its banner, >>>, an
// expression, input()), ^C in it a KeyboardInterrupt out of the statement and its prompt again (while it sleeps; at
// >>>, in input() and in a computation once host mode gives the program its signal word: webpod.host.useSignals,
// 0.3.2), ^D back to the shell, which goes on. Pyodide's python (@webpodjs/tool-pyodide) and CPython's python3.15
// (@webpodjs/tool-cpython, wasix-lite).
async function terminal(page: Page) {
  await page.evaluate(() => {
    const w = window as any;
    const p = w.__pod.spawn('sh', ['-l'], { cwd: '/workspace', pty: { cols: 120, rows: 40 } });
    const t = { p, w: p.stdin.getWriter(), out: '' };
    (async () => { const r = p.stdout.getReader(), d = new TextDecoder(); for (;;) { const x = await r.read(); if (x.done) break; t.out += d.decode(x.value, { stream: true }); } })();
    w.__tty = t;
  });
  const out = () => page.evaluate(() => (window as any).__tty.out as string);
  // What the terminal shows after typing input, \r\n as \n and without colours (CPython's tracebacks on a terminal
  // with TERM), once it matches re (within ms).
  return async (input: string, re: RegExp, ms = 15000) => {
    const from = (await out()).length;
    await page.evaluate((s) => (window as any).__tty.w.write(new TextEncoder().encode(s)), input);
    for (const end = Date.now() + ms; ; ) {
      const o = (await out()).slice(from).replace(/\r\n/g, '\n').replace(/\x1b\[[0-9;]*m/g, '');
      if (re.test(o)) return o;
      if (Date.now() > end) throw new Error('typed ' + JSON.stringify(input) + ': no ' + re + ' in ' + JSON.stringify(o.slice(-1500)));
      await page.waitForTimeout(100);
    }
  };
}

for (const [tool, cmd, banner] of [
  ['pyodide', 'python', /Python 3\.14\.\d+ [^\n]*\nType "help", "copyright", "credits" or "license" for more information\.\n>>> $/],
  ['cpython', 'python3.15', /Python 3\.15\.\d+[^\n]*\nType "help", "copyright", "credits" or "license" for more information\.\n>>> $/],
] as const) {
  test(`${tool}: ${cmd} on a terminal is CPython's REPL, ^C a KeyboardInterrupt in it`, async ({ page }) => {
    skipUnless(tool);
    test.setTimeout(300_000);
    const { sh, install } = await bootPod(page);
    await install(tool);
    // (host mode's signal word: ^C at >>>, in input() and in a computation)
    const signals = (await sh("node -e \"console.log(typeof globalThis[Symbol.for('webpod.host')]?.useSignals)\"")).out.trim() === 'function';
    const type = await terminal(page);
    // A result (stdout) and the prompt after it (stderr), in their order (the guest agent's one writer for both).
    const result = (re: string) => new RegExp('\\n' + re + '\\n>>> $');
    await type('cd /workspace && ' + cmd + '\r', banner, 120_000);
    await type('1+1\r', result('2'));
    await type("x = input('n? ')\r", /n\? $/);
    await type('bob\r', /\n>>> $/);
    await type('x, __import__("sys").stdin.isatty()\r', result("\\('bob', True\\)"));
    // (the statement ends there, as CPython's: no "slept", the prompt before the sleep would have ended)
    await type('import time; t = time.monotonic(); time.sleep(6); print("slept")\r', /print\("slept"\)\n$/);
    await page.waitForTimeout(1000);
    expect(await type('\x03', /KeyboardInterrupt\n>>> $/, 4000)).not.toMatch(/^slept$/m);
    await type('time.monotonic() - t < 5\r', result('True'));
    if (signals) {
      await type('\x03', /KeyboardInterrupt\n>>> $/, 10000);
      await type("input('q? ')\r", /q\? $/);
      await type('\x03', /KeyboardInterrupt\n>>> $/, 10000);
      await type('while True: pass\r', /\.\.\. $/);
      await type('\r', /\n$/);
      await page.waitForTimeout(1000);
      await type('\x03', /KeyboardInterrupt\n>>> $/, 10000);
    } else {
      // (without it a ^C at >>> comes once Python waits, in the next statement, which it leaves alone)
      await type('\x03', /\^C$/);
      await page.waitForTimeout(500);
      await type('time.sleep(1); print("next")\r', result('next'));
    }
    await type('2*21\r', result('42'));
    await type('\x04', /\n/);
    await type('echo ok-$((1+1))\r', /\nok-2\n/);
  });
}
