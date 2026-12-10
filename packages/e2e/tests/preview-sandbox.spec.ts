import { test, expect } from './fixtures';

//: *.webpodsandbox.top's relays, a directory a version, as webpodjs/webpod-sandbox builds them (build.sh,
// headers.mjs), from wrangler dev (its README, "Local check") or the site: WEBPOD_E2E_SANDBOX=http://{id}.localhost:8787
// (or https://{id}.webpodsandbox.top). Each version's preview of a simulated guest (preview-root's page) through its own
// relay, with its own SDK: WEBPOD_E2E_SDKS=0.2.5,0.3.0-dev.5,..., each one's dist at /sdks/<version>/ of a
// WEBPOD_E2E_ROOTS root (npm pack @webpodjs/sdk@<version>). From 0.3.0 the preview is the origin's root, its worker
// allowed there (Service-Worker-Allowed: /, headers.mjs); before, it is under /v<version>/__webpod/<podId>/8000/, its
// worker in its directory, as they were deployed.
type Load = { path: string; search: string; worker: string | null };
type Result = { error?: string; url: string; loads: Load[]; own: { contentType: string }; ws: Record<string, unknown>; seen: string[] };

const sandbox = process.env.WEBPOD_E2E_SANDBOX;
// (once each: the gate adds the candidate's version, which the site's list may already have)
const versions = [...new Set((process.env.WEBPOD_E2E_SDKS ?? '').split(',').filter(Boolean))];
const atRoot = (v: string) => {
  const [major, minor] = v.split('.').map((n) => parseInt(n, 10));
  return major > 0 || minor >= 3;
};

for (const v of versions) {
  test(`webpodsandbox.top: the relay of ${v} with its SDK`, async ({ page, browserName }) => {
    test.skip(!sandbox, 'set WEBPOD_E2E_SANDBOX to the relays\' origin with {id} (wrangler dev of webpodjs/webpod-sandbox)');
    const relay = `${sandbox}/v${v}/preview-relay.html`;
    await page.goto(`/preview-root/index.html?sdk=/sdks/${v}&relay=${encodeURIComponent(relay)}`);
    const r = await page.evaluate(() => (window as unknown as { __previewRoot: Promise<Result> }).__previewRoot);
    console.log(browserName, v, '->', r.url, JSON.stringify({ loads: r.loads, ws: r.ws, own: r.own }));
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    const path = new URL(r.url).pathname;
    const worker = `/v${v}/preview-serviceworker.js`;
    if (atRoot(v)) {
      expect(path).toBe('/');
      expect(r.loads[0]).toMatchObject({ path: '/', search: '', worker });
      // the relay's own files stay its own
      expect(r.own.contentType).toMatch(/^text\/javascript/);
    } else {
      expect(path).toMatch(new RegExp(`^/v${v.replace(/\./g, '\\.')}/__webpod/[^/]+/8000/$`));
      expect(r.loads[0]).toMatchObject({ path, worker });
    }
    // vite's HMR socket reaches the guest; a reload after pushState comes back to the same path
    expect(r.ws).toEqual({ type: 'ws', data: 'pong /?token=t1', protocol: 'vite-hmr' });
    expect(r.loads[1]).toMatchObject({ path: path + 'about', search: '?x=1' });
    expect(r.seen.at(-1)).toBe('/about?x=1');
  });
}

// A vite dev server in a node-fast pod (host processes; vite from the npm registry), its preview through the relay of the
// last version of WEBPOD_E2E_SDKS: at the origin's root, and an edit shows without a reload (HMR). The app's module
// tells the test page what it shows, with a mark its window keeps (a reload would make another) and its worker.
const mainJs = (v: string) => `document.getElementById("msg").textContent = "${v}";
window.__mark ??= Math.random();
const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
parent.postMessage({ app: "${v}", mark: window.__mark, path: location.pathname, worker: sw ? new URL(sw.scriptURL).pathname : null }, "*");
if (import.meta.hot) import.meta.hot.accept();
`;
test('webpodsandbox.top: a vite dev server\'s preview through the relay of the newest version, and its HMR', async ({ page }) => {
  const v = versions.at(-1);
  test.skip(!sandbox || !v || !atRoot(v), 'set WEBPOD_E2E_SANDBOX and WEBPOD_E2E_SDKS (its last version 0.3.0 or later)');
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a node-fast pod (scripts/stage-pod.sh, images/node-fast, tools/tree.bin)');
  test.setTimeout(300_000);
  await page.goto(`/pod-live/index.html?image=node-fast&host=1&net=1&tree=/tools/tree.bin&pod=e2e-sandbox-${Date.now()}`);
  const ready = await page.evaluate(() => (window as any).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const relay = `${sandbox}/v${v}/preview-relay.html`;
  const r = await page.evaluate(async ([relay, v1]) => {
    const w = window as any, pod = w.__pod, enc = (s: string) => new TextEncoder().encode(s);
    w.__app = [];
    addEventListener('message', (e) => e.data?.app && w.__app.push(e.data));
    await pod.fs.mkdir('/workspace/app', { recursive: true });
    await pod.fs.writeFile('/workspace/app/package.json', enc(JSON.stringify({ name: 'app', private: true, type: 'module', devDependencies: { vite: '7.1.12' } })));
    await pod.fs.writeFile('/workspace/app/index.html', enc('<!doctype html><title>app</title><div id="msg"></div><script type="module" src="/main.js"></script>'));
    await pod.fs.writeFile('/workspace/app/main.js', enc(v1));
    const i = await pod.exec('npm', ['install', '--no-audit', '--no-fund'], { cwd: '/workspace/app' });
    if (i.code !== 0) return { error: 'npm install: ' + i.code + ' ' + (i.stdout + i.stderr).slice(-1500) };
    const vite = pod.spawn('npx', ['vite', '--host', '0.0.0.0', '--port', '5173', '--strictPort'], { cwd: '/workspace/app' });
    let out = '';
    const drain = async (s: ReadableStream<Uint8Array>) => { const rd = s.getReader(), d = new TextDecoder(); for (;;) { const x = await rd.read(); if (x.done) break; out += d.decode(x.value, { stream: true }); } };
    drain(vite.stdout).catch(() => {});
    drain(vite.stderr).catch(() => {});
    for (let k = 0; k < 600 && !/Local:/.test(out); k++) await new Promise((ok) => setTimeout(ok, 200));
    if (!/Local:/.test(out)) return { error: 'vite: ' + out.slice(-1500) };
    w.__vite = vite;
    w.__viteOut = () => out.slice(-1500);
    const url = await pod.net.expose(5173, { relay });
    const f = document.createElement('iframe');
    f.src = url;
    document.body.append(f);
    return { url };
  }, [relay, mainJs('v1')]);
  expect(r.error).toBeUndefined();
  expect(new URL(r.url!).pathname).toBe('/');
  const shown = (text: string) =>
    page.waitForFunction((t) => (window as any).__app.find((m: { app: string }) => m.app === t), text, { timeout: 90_000 }).then(
      (h) => h.jsonValue(),
      async (e) => { throw new Error(`${e.message}: ${JSON.stringify(await page.evaluate(() => [(window as any).__app, (window as any).__viteOut?.(), (window as any).__log().slice(-1500)]))}`); },
    );
  const v1 = await shown('v1');
  expect(v1).toMatchObject({ path: '/', worker: `/v${v}/preview-serviceworker.js` });
  // The edit, again every 3 s: an update vite sends before its client's socket is open does not reach it.
  const edit = (n: number) => page.evaluate((v2) => (window as any).__pod.fs.writeFile('/workspace/app/main.js', new TextEncoder().encode(v2)), mainJs('v2') + `// ${n}\n`);
  let n = 0;
  await edit(n);
  const editing = setInterval(() => void edit(++n).catch(() => {}), 3000);
  const v2 = await shown('v2').finally(() => clearInterval(editing));
  // the same document: HMR, not a reload
  expect(v2.mark).toBe(v1.mark);
  await page.evaluate(() => (window as any).__vite.kill('SIGINT'));
});
