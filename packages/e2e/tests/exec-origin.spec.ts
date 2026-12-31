import { existsSync } from 'node:fs';
import * as playwright from 'playwright';
import { test, expect } from './fixtures';
import { BASE, EXEC, ports } from './env';

// The SDK's execution origin (BootOptions.executionOrigin): the security checks of
// against the real frame, and how the SDK fails when the
// execution origin is not usable. The pod is the mock engine's (fixtures/host-mock): what is
// checked is the origin, not the guest. The full engine runs there in pod-boot, pod-durable,
// pod-snapshot and pod-lan ([execution origin]).

type Probe = {
  crossOriginIsolated: boolean;
  sab: boolean;
  worker: { sab: boolean; coi: boolean; wait: string; notify: number };
  opfs: string[];
  idb: string[];
  caches: string[];
  document: { cors: string; noCors: string };
  host: { fetch: string; ws: string; xhr: string; es: string; blobImport: string; dataImport: string };
};

test('execution origin: isolated from the app, no requests to it, only the frame attaches', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/exec-security/index.html');
  const r = await page.evaluate(() => (window as unknown as { __execSecurity: Promise<Record<string, any>> }).__execSecurity);
  console.log('exec-security', JSON.stringify(r));
  expect(r.error).toBeUndefined();
  expect(r.echo).toBe('through the frame\n');
  expect(r.frames).toContain('webpod execution origin');
  expect(r.framesAfterDispose).toBe(0);
  const p = r.probe as Probe;
  // SAB and Atomics.wait work there as on a top-level page (the engine and the FS Worker need them).
  expect(p.crossOriginIsolated).toBe(true);
  expect(p.worker).toMatchObject({ sab: true, coi: true, wait: 'timed-out' });
  // The app's storage is not visible from the execution origin; its BroadcastChannel stays apart.
  expect(p.opfs).not.toContain('app-secret.txt');
  expect(p.idb).not.toContain('app-db');
  expect(p.caches).not.toContain('app-cache');
  expect(r.heard).toEqual([]);
  // Its document (the frame's CSP: connect-src 'self') cannot send requests to the app, let alone
  // read the responses; host Workers (connect-src 'none') send nothing anywhere, blob: and data: modules load.
  expect(p.document.cors).toMatch(/^blocked/);
  expect(p.document.noCors).toMatch(/^blocked/);
  for (const k of ['fetch', 'ws', 'xhr', 'es'] as const) expect(p.host[k], k).toMatch(/^blocked/);
  expect(p.host.blobImport).toBe('ok');
  expect(p.host.dataImport).toBe('ok');
  // So no request of the execution origin reached the app: no cookie, SameSite or not, went with one.
  expect(r.cookies).toEqual([]);
  expect(r.control[0].cookie).toMatch(/appsecret=s3cret/);
  expect(r.control[0].cookie).toMatch(/applax=s3cret/);
  // A third origin forging the frame's "loaded" message got nothing (the SDK answers only the
  // frame's window, from the execution origin, and posts the port to that origin only).
  expect(r.other.got).toEqual([]);
});

test('execution origin: refused when same-site, not admitted, given functions, or gone', async ({ page }) => {
  test.setTimeout(120_000);
  const mock = { memory: '256MiB', engine: { manifestUrl: '/host-mock/manifest.json' } };
  // The same site as the app (127.0.0.1, another port): it would get the app's SameSite cookies.
  await page.goto(`http://127.0.0.1:${ports.static}/exec-security/blank.html`);
  const sameSite = await page.evaluate(async ([exec, mock]) => {
    const { Pod } = await import('/sdk/index.js');
    return Pod.boot({ ...mock, executionOrigin: `${exec}/sdk/exec-frame.html` }).then(() => 'booted', (e) => e.message);
  }, [EXEC, mock] as const);
  expect(sameSite).toMatch(/^EINVAL: .*same site/);

  await page.goto(`${BASE}/exec-security/blank.html`);
  const r = await page.evaluate(async ([exec, mock]) => {
    const { Pod } = await import('/sdk/index.js');
    const code = (p: Promise<unknown>) => p.then(() => 'booted', (e) => e.message);
    const out: Record<string, string> = {};
    // A frame whose webpod-exec.json does not list this app (frame-ancestors does here).
    out.notAdmitted = await code(Pod.boot({ ...mock, executionOrigin: `${exec}/exec-strict/exec-frame.html` }));
    // Functions cannot cross origins: refused with what to pass instead.
    out.fsWorker = await code(Pod.boot({ ...mock, executionOrigin: `${exec}/sdk/exec-frame.html`, engine: { ...mock.engine, fs: async () => ({}) } } as never));
    out.createWorker = await code(Pod.boot({ ...mock, executionOrigin: `${exec}/sdk/exec-frame.html`, engine: { ...mock.engine, createWorker: () => ({}) } } as never));
    // The frame going away (navigated, crashed, hung) fails its pods instead of leaving them hanging.
    const pod = await Pod.boot({ ...mock, executionOrigin: `${exec}/sdk/exec-frame.html` });
    out.before = (await pod.exec('echo', ['up'])).stdout;
    const sleeping = pod.spawn('cat'); // the mock's cat runs until its stdin closes
    (window as unknown as { __sleeping: unknown }).__sleeping = sleeping;
    return out;
  }, [EXEC, mock] as const);
  expect(r.notAdmitted).toMatch(/^UNSUPPORTED: .*refused this app: http:\/\/localhost:\d+ is not in .*webpod-exec\.json/);
  expect(r.fsWorker).toMatch(/^UNSUPPORTED: engine\.fs is a Worker or a function in execution-origin mode .*\{ url, init, options \}/);
  expect(r.createWorker).toMatch(/^UNSUPPORTED: engine\.createWorker is a function in execution-origin mode/);
  expect(r.before).toBe('up\n');
  // The frame navigates away by itself; Playwright's Firefox does not list the cross-origin frame,
  // so there the page points it elsewhere.
  const frame = page.frame({ url: /\/sdk\/exec-frame\.html$/ });
  const t0 = Date.now();
  if (frame) await frame.evaluate(() => void setTimeout(() => (location.href = 'about:blank'), 0));
  else await page.evaluate(() => void (document.querySelector('iframe[title="webpod execution origin"]')!.setAttribute('src', 'about:blank')));
  const gone = await page.evaluate(async () => {
    const p = (window as unknown as { __sleeping: { exit: Promise<unknown> } }).__sleeping;
    return p.exit.then(() => 'exited', (e: { message?: string }) => String(e.message));
  });
  console.log('frame gone ->', gone, `after ${Date.now() - t0} ms`);
  expect(gone).toMatch(/^ENGINE_UNAVAILABLE: execution origin .* stopped answering/);
  expect(await page.locator('iframe[title="webpod execution origin"]').count()).toBe(0);
});

// An execution origin per embedder (docs/deploy.md, "An execution origin per embedder"): {key} in its host name is the
// page's key, <key>.localhost here (the fixture's execution origin answers every name). The frame there attaches only
// to the page whose key that is: another site's page that frames it is refused before it opens any storage.
test('execution origin per embedder: {key} is this page\'s, another embedder is refused', async ({ page }) => {
  test.setTimeout(120_000);
  const port = new URL(EXEC).port;
  await page.goto(`${BASE}/exec-security/blank.html`);
  const r = await page.evaluate(async ([port]) => {
    const { Pod, executionKey } = await import('/sdk/index.js');
    const mock = { memory: '256MiB', engine: { manifestUrl: '/host-mock/manifest.json' } };
    const template = `http://{key}.localhost:${port}/sdk/exec-frame.html`;
    const out: Record<string, unknown> = { key: await executionKey(location.origin) };
    const pod = await Pod.boot({ ...mock, executionOrigin: template });
    out.echo = (await pod.exec('echo', ['namespaced'])).stdout;
    out.frame = document.querySelector<HTMLIFrameElement>('iframe[title="webpod execution origin"]')?.src;
    out.referrerPolicy = document.querySelector<HTMLIFrameElement>('iframe[title="webpod execution origin"]')?.referrerPolicy;
    out.listed = Array.isArray(await Pod.listStorage({ executionOrigin: template }));
    await pod.dispose();
    // The execution origin of another embedder (its key), framed by this page.
    const other = await executionKey('https://other.example.test');
    out.other = await Pod.boot({ ...mock, executionOrigin: `http://${other}.localhost:${port}/sdk/exec-frame.html` }).then(() => 'booted', (e) => e.message);
    return out;
  }, [port] as const);
  console.log('exec namespace', JSON.stringify(r));
  expect(r.key).toMatch(/^[0-9a-f]{32}$/);
  expect(r.echo).toBe('namespaced\n');
  expect(r.frame).toBe(`http://${r.key}.localhost:${port}/sdk/exec-frame.html`);
  expect(r.referrerPolicy).toBe('origin');
  expect(r.listed).toBe(true);
  expect(r.other).toMatch(/^UNSUPPORTED: .*refused this app: http:\/\/localhost:\d+ is not the embedder of http:\/\/[0-9a-f]{32}\.localhost:\d+/);
});

// The frame of another embedder's key refuses before it touches anything that is the key's: no storage, lock,
// channel or service worker of that origin is opened by the frame's page (every frame of the page is watched).
test('execution origin per embedder: a refused frame opens none of its origin\'s storage', async ({ page, browserName }) => {
  test.setTimeout(120_000);
  await page.addInitScript(() => {
    const touched: string[] = ((globalThis as unknown as { __touched: string[] }).__touched = []);
    const wrap = (o: any, name: string, label: string) => {
      const f = o?.[name];
      if (typeof f !== 'function') return;
      o[name] = function (this: unknown, ...a: unknown[]) {
        touched.push(label);
        return f.apply(this, a);
      };
    };
    // (on the prototypes: in Playwright's WebKit, with other browsers busy, a frame's navigator.storage, locks and
    // indexedDB came without the wrappers set on them, and the frame's storage went unseen)
    const g = globalThis as any;
    wrap(g.IDBFactory?.prototype, 'open', 'indexedDB.open');
    wrap(g.IDBFactory?.prototype, 'databases', 'indexedDB.databases');
    wrap(g.StorageManager?.prototype, 'getDirectory', 'storage.getDirectory');
    wrap(g.LockManager?.prototype, 'request', 'locks.request');
    wrap(g.LockManager?.prototype, 'query', 'locks.query');
    wrap(g.ServiceWorkerContainer?.prototype, 'register', 'serviceWorker.register');
    wrap(g.CacheStorage?.prototype, 'open', 'caches.open');
    const BC = globalThis.BroadcastChannel;
    if (BC) (globalThis as any).BroadcastChannel = class extends BC { constructor(n: string) { super(n); touched.push('BroadcastChannel'); } };
    const ls = Object.getOwnPropertyDescriptor(Window.prototype, 'localStorage');
    if (ls?.get) Object.defineProperty(Window.prototype, 'localStorage', { configurable: true, get() { touched.push('localStorage'); return ls.get!.call(this); } });
  });
  const port = new URL(EXEC).port;
  await page.goto(`${BASE}/exec-security/blank.html`);
  const refused = await page.evaluate(async ([port]) => {
    const { Pod, executionKey } = await import('/sdk/index.js');
    const other = await executionKey('https://other.example.test');
    (window as unknown as { __other: string }).__other = other;
    const mock = { memory: '256MiB', engine: { manifestUrl: '/host-mock/manifest.json' } };
    return Pod.boot({ ...mock, executionOrigin: `http://${other}.localhost:${port}/sdk/exec-frame.html` }).then(() => 'booted', (e) => e.message);
  }, [port] as const);
  expect(refused).toMatch(/is not the embedder of/);
  // The refused frame is gone with its boot: load it again by hand and attach to it as the SDK does.
  const other = await page.evaluate(() => (window as unknown as { __other: string }).__other);
  const url = `http://${other}.localhost:${port}/sdk/exec-frame.html`;
  const answer = await page.evaluate(async (url) => {
    const iframe = document.createElement('iframe');
    iframe.referrerPolicy = 'origin';
    iframe.allow = 'cross-origin-isolated';
    iframe.src = url;
    const origin = new URL(url).origin;
    const loaded = new Promise<void>((resolve) => addEventListener('message', (e) => e.origin === origin && (e.data as { type?: string })?.type === 'webpod-exec-loaded' && resolve()));
    document.body.appendChild(iframe);
    await loaded;
    const { port1, port2 } = new MessageChannel();
    const reply = new Promise<{ type?: string; message?: string }>((resolve) => (port1.onmessage = (e) => resolve(e.data)));
    iframe.contentWindow!.postMessage({ type: 'webpod-exec-attach', version: 2 }, origin, [port2]);
    return reply;
  }, url);
  expect(answer.type).toBe('refused');
  expect(answer.message).toMatch(/is not the embedder of/);
  const frame = page.frames().find((f) => f.url() === url);
  test.skip(!frame, `${browserName}: Playwright does not list the cross-origin frame`);
  expect(await frame!.evaluate(() => (globalThis as unknown as { __touched: string[] }).__touched)).toEqual([]);
  // (the watch works: the frame of this page's own key, once a pod with storage booted there, did open some)
  const own = await page.evaluate(async ([port]) => {
    const { Pod } = await import('/sdk/index.js');
    const pod = await Pod.boot({ memory: '256MiB', engine: { manifestUrl: '/host-mock/manifest.json' }, executionOrigin: `http://{key}.localhost:${port}/sdk/exec-frame.html` });
    await Pod.listStorage({ executionOrigin: `http://{key}.localhost:${port}/sdk/exec-frame.html` });
    return pod;
  }, [port] as const).then(() => page.frames().find((f) => /^http:\/\/[0-9a-f]{32}\.localhost/.test(f.url()) && f.url() !== url));
  expect(await own!.evaluate(() => (globalThis as unknown as { __touched: string[] }).__touched.length)).toBeGreaterThan(0);
});

// The guest's requests leave from the execution origin, which the app's cookies do not follow on
// fetch (the net Worker omits credentials), but Firefox would send its SameSite-less ones with a
// WebSocket: so the frame denies the app's origin to the guest. The app must have a name the guest
// can use (not localhost, the guest's own): http://echo.webpod.test, a secure context by Firefox's
// dom.securecontext.allowlist. Chromium's --unsafely-treat-insecure-origin-as-secure leaves the
// Workers of the page's cross-origin frame without crypto.randomUUID (not a secure context), and
// WebKit has no such switch; the deny route is the frame's and the net Worker's, the same code there.
test('execution origin: the guest cannot reach the app origin, other origins it can', async ({ browserName }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(browserName !== 'firefox', 'needs the app on a name the guest can use, in a secure context: Firefox only');
  test.setTimeout(300_000);
  const app = `http://echo.webpod.test:${ports.static}`;
  const browser = await playwright.firefox.launch({ firefoxUserPrefs: { 'network.dns.localDomains': 'echo.webpod.test', 'dom.securecontext.allowlist': 'echo.webpod.test' } });
  try {
    const page = await browser.newPage();
    await page.goto(`${app}/exec-security/egress.html`);
    const r = await page.evaluate(() => (window as unknown as { __egress: Promise<Record<string, any>> }).__egress);
    console.log(browserName, 'egress', JSON.stringify({ ...r, log: undefined }));
    expect(r.error, r.log).toBeUndefined();
    expect(r.other.code, r.other.out).toBe(0);
    expect(r.other.out).toContain('"host":"echo.webpod.test:');
    expect(r.app.code, r.app.out).not.toBe(0);
    expect(r.cookies).toEqual([]);
  } finally {
    await browser.close();
  }
});

// Host node processes in the execution origin: the hostExec controller and its Workers are
// the frame's, the Workers served with connect-src 'none'. What npm's code could do there with the
// Worker's own APIs reaches nothing, the app's storage is not there, ES modules (blob:) load. The
// same probe in the app's page (executionOrigin: false) reaches the app: the contrast. (node's
// bootstrap leaves no EventSource; the Worker's WebSocket and EventSource under this CSP:
// /exec-security/host-worker.js, the first test.)
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));
const HOST_PROBE = `
const app = process.env.APP;
const attempt = (f) => new Promise((resolve) => {
  const t = setTimeout(() => resolve("timeout"), 3000);
  const done = (v) => (clearTimeout(t), resolve(v));
  try { f(() => done("allowed"), (e) => done("blocked: " + e)); } catch (e) { done("blocked: " + e); }
});
const probes = {
  xhr: (ok, no) => { const x = new XMLHttpRequest(); x.open("GET", app + "/"); x.onload = ok; x.onerror = () => no("error"); x.send(); },
  workerFetch: (ok, no) => Object.getPrototypeOf(globalThis).fetch.call(globalThis, app + "/").then(ok, no),
  appIndexedDB: (ok, no) => indexedDB.databases().then((l) => (l.some((d) => d.name === "app-secret-db") ? ok() : no("not there")), no),
};
(async () => {
  const r = {};
  for (const [k, f] of Object.entries(probes)) r[k] = await attempt(f);
  console.log(JSON.stringify(r));
})();
`;

//: the FS Worker's host shares give host processes a writable $HOME and /tmp, which the guest mounts too, in the
// app's page and in the execution origin alike.
for (const exec of [false, true]) {
  test(`host shares: $HOME and /tmp of host processes, shared with the guest${exec ? ' [execution origin]' : ''}`, async ({ page, browserName }) => {
    test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
    test.setTimeout(300_000);
    await page.goto(`/pod-live/index.html?host=1&shares=1${exec ? '&exec=1' : ''}&pod=e2e-shares-${exec ? 'exec' : 'page'}-${Date.now()}`);
    const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
    expect(ready.error, ready.log).toBeUndefined();
    const r = await page.evaluate(async () => {
      const w = window as any;
      const node = async (args: string[]) => {
        const p = w.__pod.spawn('node', args, { stdin: '' });
        const [stdout, st] = await Promise.all([new Response(p.stdout).text(), p.exit]);
        return { runner: p.runner as string, code: st.code as number, stdout: (stdout as string).trim() };
      };
      const dirs = await node(['-p', "const os = require('os'), fs = require('fs'); fs.writeFileSync(os.homedir() + '/.h', 'home'); fs.writeFileSync(os.tmpdir() + '/t', 'tmp'); [os.homedir(), os.tmpdir()].join(' ')"]);
      const mounts = await w.__sh("grep -E ' (/root|/tmp) ' /proc/mounts | grep 9p | cut -d' ' -f1,2 | sort | tr '\\n' ,");
      const seen = await w.__sh('cat /root/.h /tmp/t; echo g > /tmp/g');
      const back = await node(['-p', "require('fs').readFileSync('/tmp/g', 'utf8').trim()"]);
      return { dirs, mounts, seen, back };
    });
    expect(r.dirs).toEqual({ runner: 'host', code: 0, stdout: '/root /tmp' });
    expect(r.mounts).toBe('webpod-home /root,webpod-tmp /tmp,');
    expect(r.seen).toBe('hometmp');
    expect(r.back.stdout).toBe('g');
  });
}

test('execution origin: host processes run there, apart from the app', async ({ page, browserName }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(600_000);
  const run = async (exec: boolean) => {
    await page.goto(`/pod-live/index.html?host=1${exec ? '&exec=1' : ''}&pod=e2e-host-${exec ? 'exec' : 'page'}-${Date.now()}`);
    const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
    expect(ready.error, ready.log).toBeUndefined();
    return page.evaluate(async (probe) => {
      // The app's own storage, which host processes in the execution origin must not see.
      await new Promise((res) => {
        const r = indexedDB.open('app-secret-db');
        r.onsuccess = () => (r.result.close(), res(null));
        r.onerror = () => res(null);
      });
      const pod = (window as any).__pod;
      const node = async (args: string[], opts = {}) => {
        const p = pod.spawn('node', args, { stdin: '', ...opts });
        const [stdout, stderr, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]);
        return { runner: p.runner as string, code: st.code as number, stdout: stdout as string, stderr: (stderr as string).slice(0, 500) };
      };
      await pod.fs.writeFile('/workspace/probe.mjs', "import { join } from 'node:path'; import x from './probe-dep.mjs'; console.log(join('esm', x));");
      await pod.fs.writeFile('/workspace/probe-dep.mjs', "export default 'ok';");
      // Every fallback, a process's at run time too (node:sqlite without its wasm would be one).
      const events: unknown[] = [];
      pod.hostExec.on('fallback', (e: unknown) => events.push(e));
      const r = {
        executionOrigin: pod.backend.executionOrigin ?? null,
        status: pod.hostExec.status,
        version: await node(['-p', 'process.version']),
        probe: await node(['-e', probe], { env: { APP: location.origin } }),
        esm: await node(['probe.mjs'], { cwd: '/workspace' }),
        // node:sqlite's sqlite3.wasm, which the Worker cannot fetch: the controller gives it (an asset).
        sqlite: await node(['-e', "const { DatabaseSync } = require('node:sqlite'); console.log(new DatabaseSync(':memory:').prepare('SELECT sqlite_version() AS v').get().v)"]),
        // zlib's brotli and zstd: their wasm too (assets).
        codecs: await node(['-e', "const z = require('zlib'); console.log(z.brotliDecompressSync(z.brotliCompressSync('br')).toString(), z.zstdDecompressSync(z.zstdCompressSync('zstd')).toString())"]),
        // deflate: pako, a chunk of host-node.js's (host-node-pako.js), an asset as well.
        chunk: await node(['-e', "const z = require('zlib'); console.log(z.inflateSync(z.deflateSync('chunk')).toString())"]),
        // pod.hostExec over the control channel: fallback events, enabled. (The guest may have no
        // node: only where each runs is looked at.)
        routed: {} as Record<string, unknown>,
      };
      const where = async (args: string[]) => {
        const p = pod.spawn('node', args, { stdin: '' });
        await p.exit.catch(() => {});
        return p.runner;
      };
      r.routed.cpuProf = await where(['--cpu-prof', '-e', '0']);
      // (the inspector's options stay on the host: the host inspector)
      r.routed.inspect = await where(['--inspect=0', '-e', '0']);
      pod.hostExec.enabled = false;
      r.routed.disabled = await where(['-e', '0']);
      pod.hostExec.enabled = true;
      r.routed.enabled = await where(['-e', '0']);
      r.routed.events = events;
      await pod.dispose();
      return r;
    }, HOST_PROBE);
  };
  for (const exec of [true, false]) {
    const r = await run(exec);
    console.log(browserName, exec ? 'execution origin' : 'page', JSON.stringify(r));
    expect(r.executionOrigin).toEqual(exec ? expect.stringContaining('/sdk/exec-frame.html') : null);
    expect(r.status).toEqual({ node: 'on', runners: ['node'] });
    for (const x of [r.version, r.probe, r.esm, r.sqlite, r.codecs, r.chunk]) expect(x, x.stderr).toMatchObject({ runner: 'host', code: 0 });
    expect(r.version.stdout).toMatch(/^v24\./);
    expect(r.esm.stdout).toBe('esm/ok\n');
    expect(r.sqlite.stdout).toBe('3.54.1\n');
    expect(r.codecs.stdout).toBe('br zstd\n');
    expect(r.chunk.stdout).toBe('chunk\n');
    expect(r.routed).toEqual({ cpuProf: 'guest', inspect: 'host', disabled: 'guest', enabled: 'host', events: [{ pid: null, argv: ['node', '--cpu-prof', '-e', '0'], reason: 'node option --cpu-prof', rerun: false }] });
    const p = JSON.parse(r.probe.stdout);
    if (exec) {
      for (const k of ['xhr', 'workerFetch'] as const) expect(p[k], k).toMatch(/^blocked/);
      expect(p.appIndexedDB).toBe('blocked: not there');
    } else {
      // Host processes have no XMLHttpRequest, as in node.
      expect(p.xhr).toMatch(/^blocked: ReferenceError/);
      expect(p.workerFetch).toBe('allowed');
      expect(p.appIndexedDB).toBe('allowed');
    }
  }
});

// The execution origin here serves host-exec's files as webpodexec.top does (webpodjs/webpod-exec's headers.mjs: the vite
// plugin's executionHeaders), so the host processes above run under the CSP of a real deployment (connect-src 'none').
const pluginDist = new URL('../../vite-plugin/dist/index.js', import.meta.url);
test("execution origin: host-exec's files have the headers webpodexec.top gives them", async ({ request }) => {
  test.skip(!existsSync(pluginDist), 'packages/vite-plugin/dist is not built (npm run build -w @webpodjs/vite-plugin)');
  const { executionHeaders } = (await import(pluginDist.href)) as { executionHeaders: (path: string, hosts: string[]) => Record<string, string> };
  const want = executionHeaders('/webpod/v0.0.0/host-exec/worker.js', ['*']);
  const got = (await request.get(`${EXEC}/host-exec/package.json`)).headers();
  for (const k of ['Content-Security-Policy', 'Cross-Origin-Embedder-Policy', 'Cross-Origin-Resource-Policy', 'Document-Isolation-Policy']) expect(got[k.toLowerCase()], k).toBe(want[k]);
});

// Document-Isolation-Policy (Chromium): the execution origin's frame is isolated by its own DIP header, under a page
// isolated by DIP rather than COOP / COEP (an editor embedded in another site's page), and under a page not isolated at
// all: a host-only pod there, a host node process with a SharedArrayBuffer, the workspace the page writes.
const workersBuilt = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));
test('execution origin: isolated by Document-Isolation-Policy under a page that is not isolated by COOP / COEP (Chromium)', async ({ page, browserName }) => {
  test.skip(browserName !== 'chromium', "Document-Isolation-Policy is Chromium's");
  test.skip(!hostBuilt || !workersBuilt, 'packages/fs-worker, net-worker and host-exec are not built');
  test.setTimeout(120_000);
  for (const [mode, isolated] of [['dip', true], ['noiso', false]] as const) {
    await page.goto(`/${mode}/exec-dip/index.html?exec=${encodeURIComponent(EXEC)}`);
    const r = await page.evaluate(() => (window as unknown as { __execDip: Promise<Record<string, any>> }).__execDip);
    expect(r.error, mode).toBeUndefined();
    expect(r.page, mode).toEqual({ crossOriginIsolated: isolated, sab: isolated ? 'function' : 'undefined' });
    expect(r.status, mode).toEqual({ node: 'on', runners: ['node'] });
    expect(r.node, mode).toMatchObject({ code: 0, stdout: 'host linux 7\n' });
    expect(r.cat, mode).toMatchObject({ code: 0, stdout: 'from the page' });
  }
});

// WebKit gives a cross-origin frame a tenth of the top origin's quota (Playwright's WPE: 100 MB,
// Safari and iOS: GBs). A full origin is ENOSPC, in the guest and for the page, not EIO.
test('execution origin: a full storage quota is ENOSPC (WebKit, 100 MB in a cross-origin frame)', async ({ page, browserName }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(browserName !== 'webkit', 'only WebKit has a quota small enough to fill here');
  test.setTimeout(300_000);
  await page.goto(`/pod-live/index.html?exec=1&pod=e2e-quota-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const guest = await page.evaluate(() => (window as any).__sh('dd if=/dev/urandom of=/workspace/big bs=1M count=160 2>&1; echo exit=$?; ls -l /workspace/big; rm -f /workspace/big') as Promise<string>);
  console.log('guest dd:', guest);
  // FS Workers before d263f2e (v0.1.2 included) report a full origin as EIO.
  test.skip(/I\/O error/.test(guest), 'the staged FS Worker reports a full origin as EIO (before d263f2e): stage packages/fs-worker/dist');
  expect(guest).toMatch(/No space left on device/);
  const pageWrite = await page.evaluate(async () => {
    const pod = (window as any).__pod;
    const chunk = new Uint8Array(1 << 20);
    crypto.getRandomValues(chunk.subarray(0, 65536));
    let n = 0;
    const body = new ReadableStream({ pull: (c) => (++n > 160 ? c.close() : c.enqueue(chunk.slice())) });
    return pod.fs.writeFile('/workspace/big2', body).then(() => 'written', (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`);
  });
  console.log('page write:', pageWrite);
  expect(pageWrite).toMatch(/^ENOSPC/);
  // Many small files, as npm extracts them: the guest's writes end with ENOSPC (each new
  // file's object may not be made: WebKit refuses its sync access handle with InvalidStateError),
  // not stuck behind retries; then the workspace still works: rm, and a write once there is room.
  const sh = (cmd: string, ms: number) =>
    page.evaluate(([cmd, ms]) => Promise.race([(window as any).__sh(cmd), new Promise((res) => setTimeout(() => res(`TIMEOUT after ${ms} ms`), ms as number))]) as Promise<string>, [cmd, ms] as const);
  const t0 = Date.now();
  const loop = await sh('mkdir -p /workspace/g; i=0; while [ $i -lt 3000 ]; do dd if=/dev/zero of=/workspace/g/f$i bs=65536 count=1 2>/tmp/dd.err || { echo "failed at $i: $(grep -v records /tmp/dd.err)"; break; }; i=$((i+1)); done; echo "end $i"', 150_000);
  console.log(`small files: ${loop} (${Date.now() - t0} ms)`);
  expect(loop).toMatch(/failed at \d+: .*No space left on device/);
  const rm = await sh('rm -rf /workspace/g /workspace/big2 && echo removed', 60_000);
  expect(rm).toBe('removed');
  const again = await sh('dd if=/dev/zero of=/workspace/after bs=65536 count=1 conv=fsync 2>&1 | grep -v records; ls -l /workspace/after | cut -c1-40', 60_000);
  console.log('write after rm:', again);
  expect(again).toMatch(/65536/);
  await page.evaluate(() => (window as any).__pod.dispose());
});

//: host processes in a full origin (the same 100 MB in Playwright's WPE). A write is ENOSPC, synchronous or not;
// the next host process and the guest still answer; once files are removed, a host process writes again. (With
// engines before 0.2.0-rc.0, WebKit's garbage collector could stop a host Worker for good here.)
test('execution origin: host processes in a full storage quota get ENOSPC, then write again (WebKit)', async ({ page, browserName }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.skip(browserName !== 'webkit', 'only WebKit has a quota small enough to fill here');
  test.setTimeout(300_000);
  await page.goto(`/pod-live/index.html?host=1&exec=1&pod=e2e-host-quota-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const node = (code: string, ms: number) =>
    page.evaluate(async ([code, ms]) => {
      const p = (window as any).__pod.spawn('node', ['-e', code], { stdin: '' });
      const done = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]).then(([out, err, st]) => ({ runner: p.runner as string, code: st.code as number, out: (out as string).trim(), err: (err as string).slice(0, 300) }));
      return Promise.race([done, new Promise((res) => setTimeout(() => res({ code: `TIMEOUT after ${ms} ms` }), ms as number))]);
    }, [code, ms] as const) as Promise<{ runner?: string; code: number | string; out?: string; err?: string }>;
  const t0 = Date.now();
  const fill = await node("const fs = require('fs'); fs.mkdirSync('/workspace/fill', { recursive: true }); const b = Buffer.alloc(1 << 20, 7); let i = 0; try { for (; i < 400; i++) fs.writeFileSync('/workspace/fill/f' + i, b); console.log('no error'); } catch (e) { console.log(e.code, i); }", 150_000);
  console.log(`fill: ${JSON.stringify(fill)} (${Date.now() - t0} ms)`);
  expect(fill).toMatchObject({ runner: 'host', code: 0, out: expect.stringMatching(/^ENOSPC \d+$/) });
  // Asynchronous writes (fs.promises, a write stream) end, not stuck on their callbacks: with ENOSPC, or written when
  // the origin has room again meanwhile (the FS Worker's background work, another test's files removed).
  const later = await node("const fs = require('fs'); const b = Buffer.alloc(2 << 20, 9); (async () => { const a = await fs.promises.writeFile('/workspace/fill/p', b).then(() => 'written', (e) => e.code); const s = await new Promise((res) => { const w = fs.createWriteStream('/workspace/fill/s'); w.on('error', (e) => res(e.code)); w.end(b, () => res('written')); }); console.log(a, s); })()", 60_000);
  console.log('async writes:', JSON.stringify(later));
  expect(later).toMatchObject({ code: 0, out: expect.stringMatching(/^(ENOSPC|written) (ENOSPC|written)$/) });
  const guest = await page.evaluate(() => Promise.race([(window as any).__sh('ls /workspace/fill | wc -l'), new Promise((res) => setTimeout(() => res('TIMEOUT'), 60_000))]) as Promise<string>);
  expect(Number(guest), guest).toBeGreaterThan(0);
  const rm = await node("require('fs').rmSync('/workspace/fill', { recursive: true }); console.log('removed')", 60_000);
  expect(rm).toMatchObject({ code: 0, out: 'removed' });
  const again = await node("const fs = require('fs'); const fd = fs.openSync('/workspace/after', 'w'); fs.writeSync(fd, Buffer.alloc(1 << 20, 1)); fs.fsyncSync(fd); fs.closeSync(fd); console.log(fs.statSync('/workspace/after').size)", 60_000);
  console.log('write after rm:', JSON.stringify(again));
  expect(again).toMatchObject({ code: 0, out: String(1 << 20) });
  await page.evaluate(() => (window as any).__pod.dispose());
});

// pod.hostExec.addTree across the control port: an ArrayBuffer transferred to the execution origin, its files for the
// host processes started after it.
test('execution origin: addTree gives host processes started after it its files', async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(600_000);
  await page.goto(`/pod-live/index.html?host=1&exec=1&pod=e2e-add-tree-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const r = await page.evaluate(async () => {
    const pod = (window as any).__pod;
    const enc = new TextEncoder(), parts: Uint8Array[] = [];
    const u32 = (n: number) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; };
    for (const [path, text] of [['/opt/added/x.js', "console.log('from the added tree')"]]) { const p = enc.encode(path), d = enc.encode(text); parts.push(u32(p.length), p, u32(0o100644), u32(d.length), d); }
    const tree = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
    let o = 0;
    for (const b of parts) { tree.set(b, o); o += b.length; }
    const run = async (file = '/opt/added/x.js') => { const p = pod.spawn('node', [file]); const [out, err, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]); return { runner: p.runner, code: st.code, out, ...(st.code ? { err: err.slice(0, 300) } : {}) }; };
    const before = await run();
    await pod.hostExec.addTree(tree.buffer, { roots: ['/opt/added'] });
    const transferred = tree.buffer.byteLength === 0;
    const after = await run();
    // Several (a tree in parts), each transferred.
    const one = (path: string, text: string) => { const p = enc.encode(path), d = enc.encode(text), b = new Uint8Array(12 + p.length + d.length), v = new DataView(b.buffer); v.setUint32(0, p.length, true); b.set(p, 4); v.setUint32(4 + p.length, 0o100644, true); v.setUint32(8 + p.length, d.length, true); b.set(d, 12 + p.length); return b; };
    const a = one('/opt/parts/a.js', "console.log('a', require('./b.js'))"), b = one('/opt/parts/b.js', "module.exports = 'b'");
    await pod.hostExec.addTree([a.buffer, b.buffer], { roots: ['/opt/parts'] });
    const parts2 = { run: await run('/opt/parts/a.js'), transferred: a.buffer.byteLength === 0 && b.buffer.byteLength === 0 };
    await pod.dispose();
    return { before, after, transferred, parts: parts2 };
  });
  expect(r.before.code).not.toBe(0);
  expect(r.after).toEqual({ runner: 'host', code: 0, out: 'from the added tree\n' });
  expect(r.transferred).toBe(true);
  expect(r.parts).toEqual({ run: { runner: 'host', code: 0, out: 'a b\n' }, transferred: true });
});
