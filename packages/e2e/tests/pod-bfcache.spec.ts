import { existsSync } from 'node:fs';
import { test, expect, type Page } from './fixtures';

//: a page going into the back/forward cache (pagehide with persisted, the SDK's bfcache.ts): its pod lets go of its
// storage, host processes and FS Worker there (iOS Safari keeps such a page frozen with them, and the next page of the
// pod could not boot), so another page of the pod boots with them; back (pageshow), the pod emits "released" and the
// page reloads unless a listener prevents it. In the page, and in an execution origin, whose frame gets its own page
// transitions (its pods let go there; the app's page decides on the reload). Synthetic page transitions (Chromium keeps
// no page with Web Locks in its cache); a host-only pod (fixtures/bfcache). Needs the FS Worker's, net Worker's and
// host-exec's dist.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));
type Ready = { error?: string; logs?: string[]; bootMs: number; storage: { workspace: string }; text?: string; node?: string };
type Bf = { ready: Promise<Ready>; hide(): Promise<Record<string, unknown>>; show(prevent: boolean): string[] };
// (f's source, on the page's window.__bf: no closures)
const bf = <T>(page: Page, f: (b: Bf) => T | Promise<T>) => page.evaluate(`(${f.toString()})(window.__bf)`) as Promise<T>;
// The execution origin's frame: its transition first (each document of the page gets one).
const transition = async (page: Page, type: 'pagehide' | 'pageshow') => {
  for (const f of page.frames().filter((x) => x !== page.mainFrame())) await f.evaluate((t) => dispatchEvent(new PageTransitionEvent(t, { persisted: true })), type);
};

for (const exec of [false, true]) {
  test(`pagehide (persisted) lets go of the pod: another page boots with its workspace; pageshow: released, then a reload unless prevented${exec ? ' [execution origin]' : ''}`, async ({ context, browserName }) => {
    test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
    test.skip(browserName !== 'chromium', 'the synthetic page transitions are the same in each engine; the FS Worker\'s side runs in each (fs-worker browser test: pageCached)');
    test.setTimeout(120_000);
    const pod = `bfcache-${exec ? 'exec-' : ''}${Date.now()}`;
    const q = `pod=${pod}${exec ? '&exec=1' : ''}`;
    const a = await context.newPage();
    await a.goto(`/bfcache/index.html?${q}&role=a`);
    const ra = await bf(a, (b) => b.ready);
    expect(ra.error, JSON.stringify(ra.logs ?? [])).toBeUndefined();
    expect(ra.storage.workspace).toBe('');
    await transition(a, 'pagehide');
    const hid = await bf(a, (b) => b.hide());
    expect(hid.disposed).toBe(true);
    expect(hid.spawn).toMatch(/^DISPOSED .*back\/forward cache/);
    if (!exec) expect(hid.running).toMatch(/^exit .*SIGKILL/);
    // (the FS Worker's waits settle in a few ms; then it is terminated)
    expect(hid.ms as number).toBeLessThan(500);
    // Another page of the pod: the workspace its own (it would be shared with A, which answered as its holder, had A
    // kept it), with A's file.
    const b = await context.newPage();
    await b.goto(`/bfcache/index.html?${q}&role=b`);
    const rb = await bf(b, (x) => x.ready);
    expect(rb.error, JSON.stringify(rb.logs ?? [])).toBeUndefined();
    expect(rb.storage.workspace).toBe('');
    expect(rb.text).toBe('from a');
    expect(rb.node).toBe('from a');
    // A back, a listener preventing the reload: released, and the page as it was (its frame too).
    for (const f of a.frames()) await f.evaluate(() => ((window as unknown as { __kept: number }).__kept = 1));
    await transition(a, 'pageshow');
    expect(await bf(a, (x) => x.show(true))).toEqual(['back-forward-cache']);
    await a.waitForTimeout(500);
    for (const f of a.frames()) expect(await f.evaluate(() => (window as unknown as { __kept?: number }).__kept)).toBe(1);
    // Another page that does not prevent it: reloaded.
    await transition(b, 'pagehide');
    await bf(b, (x) => x.hide());
    const reloaded = b.waitForEvent('load');
    await transition(b, 'pageshow');
    expect(await bf(b, (x) => x.show(false))).toEqual(['back-forward-cache']);
    await reloaded;
  });
}
