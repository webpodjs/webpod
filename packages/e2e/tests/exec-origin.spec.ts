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
  host: { fetch: string; ws: string; xhr: string; es: string; blobImport: string };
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
  // read the responses; host Workers (connect-src 'none') send nothing anywhere, blob: modules load.
  expect(p.document.cors).toMatch(/^blocked/);
  expect(p.document.noCors).toMatch(/^blocked/);
  for (const k of ['fetch', 'ws', 'xhr', 'es'] as const) expect(p.host[k], k).toMatch(/^blocked/);
  expect(p.host.blobImport).toBe('ok');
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
