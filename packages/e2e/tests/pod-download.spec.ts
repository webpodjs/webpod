import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test, expect } from './fixtures';

// Downloads on a slow network. The engine's: a first boot on 0.45 MB/s spent more than the boot deadline (60 s
// until the engine's channels) downloading its 29 MB and failed as ENGINE_UNAVAILABLE "engine did not report its
// channels". The deadline now counts from the end of the download, which fails only when it makes no progress for
// engine.downloadStallMs, saying how far it got. A boot snapshot's import and a cold boot's image reads: the
// import was one FS Worker request with 30 s to answer, the image's reads counted in the agent's hello timeout; both
// wait on now while the FS Worker's downloads make progress, and an import cut short leaves what it stored to the
// next one. Served through the static server's /slow/ modes (lib/static.mjs). Staged like pod-boot
// (scripts/stage-pod.sh), with an engine dist whose engine-worker.js reports its download
// (engines/qemu-wasm/host/engine-worker.js since); the boot snapshot tests need images/base/boot/.
const enabled = !!process.env.WEBPOD_E2E_POD;

type Ready = { error?: string; log?: string; bootedFrom?: string };
type BootEvent = { at: number; event: string };

/**
 * The staged engine's downloads (bytes): its wasm and its guest package, the package's gzip copy where the engine has
 * one (engine-manifest.json's dataGzip, which every browser here decodes).
 */
const engineBytes = (() => {
  const root = (process.env.WEBPOD_E2E_ROOTS ?? '').split(':').find((r) => r && existsSync(join(r, 'engine/engine-manifest.json')));
  if (!root) return null;
  const m = JSON.parse(readFileSync(join(root, 'engine/engine-manifest.json'), 'utf8'));
  return [m.wasm, m.dataGzip ?? m.data].map((f: string) => statSync(join(root, 'engine', f)).size);
})();
/** The staged engine's download as the boot reports it (MB of 10^6 bytes). */
const engineMb = engineBytes ? ((engineBytes[0] + engineBytes[1]) / 1e6).toFixed(1) : '?';

/** Each asset at this rate: the larger (the wasm's 6.7 MB, the guest package's gzip copy 5.9) takes 75 s, longer than the 60 s deadline. */
const RATE = engineBytes ? Math.floor(Math.max(...engineBytes) / 75) : 300_000;

test('a first boot on a slow network downloads the engine longer than the boot deadline and boots', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(360_000);
  const t0 = Date.now();
  await page.goto(`/pod-live/index.html?pod=e2e-slow-${Date.now()}&engine=/slow/${RATE}/engine/engine-manifest.json`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<Ready> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const timeline = await page.evaluate(() => (window as any).__pod.backend.timeline as BootEvent[]);
  const at = (event: string) => timeline.find((e) => e.event === event)?.at;
  console.log(browserName, `ready after ${Date.now() - t0} ms`, 'downloaded@' + at('downloaded'), 'channels@' + at('channels'));
  // From the start of the boot: longer than the deadline that used to count it.
  expect(at('downloaded')).toBeGreaterThan(60_000);
  expect(at('channels')).toBeGreaterThan(at('downloaded')!);
  expect(await page.evaluate(() => (window as any).__sh('echo booted') as Promise<string>)).toBe('booted');
  await page.evaluate(() => (window as any).__pod.dispose());
});

for (const prepare of [true, false]) {
  const how = prepare ? 'prepared ahead' : 'downloaded by the boot';
  test(`a download that stalls fails after downloadStallMs, saying how far it got (${how})`, async ({ page }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(120_000);
    // Each asset's first MB, then nothing: 2 MB of the staged engine's (0.4.2's 12.5: the wasm's 6.7, the guest package's gzip copy 5.9).
    const t0 = Date.now();
    await page.goto(`/pod-live/index.html?pod=e2e-stall-${Date.now()}&engine=/slow/stall-1000000/engine/engine-manifest.json&stallMs=3000${prepare ? '' : '&prepare=0'}`);
    const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<Ready> }).__ready);
    console.log(`failed after ${Date.now() - t0} ms: ${ready.error}`);
    expect(ready.error).toBe(`WebPodError: ENGINE_UNAVAILABLE: downloading the engine (2.0 / ${engineMb} MB) made no progress for 3 s`);
    expect(Date.now() - t0).toBeLessThan(30_000);
  });

  test(`a download cut short fails saying which asset (${how})`, async ({ page }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(120_000);
    await page.goto(`/pod-live/index.html?pod=e2e-reset-${Date.now()}&engine=/slow/reset-1000000/engine/engine-manifest.json${prepare ? '' : '&prepare=0'}`);
    const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<Ready> }).__ready);
    console.log(ready.error);
    expect(ready.error).toMatch(/^WebPodError: ENGINE_UNAVAILABLE: engine stopped during boot: (prepare: )?(guest package|engine wasm) http:\/\/\S+\/slow\/reset-1000000\/engine\/(webpod-guest\.data|qemu-system-x86_64\.wasm): \S/);
  });
}

/** The staged boot snapshot's data disk size (the pod's must be the same to resume it), or null without one. */
async function bootSnapshotData(request: import('@playwright/test').APIRequestContext): Promise<number | null> {
  const r = await request.get('/images/base/boot/boot.json');
  return r.ok() ? Number((await r.json()).data.size) : null;
}

const ready = (page: import('@playwright/test').Page) => page.evaluate(() => (window as unknown as { __ready: Promise<Ready> }).__ready);
const podLog = (page: import('@playwright/test').Page) => page.evaluate(() => (window as any).__log() as string);
/** The pod's boot timeline, its events' names. */
const timeline = (page: import('@playwright/test').Page) => page.evaluate(() => ((window as any).__pod.backend.timeline as BootEvent[]).map((e) => e.event));
/** "boot snapshot <url>: 9.5 MB fetched" of the engine's log. */
const fetchedMb = (log: string) => Number(/boot snapshot \S+: ([\d.]+) MB fetched/.exec(log)?.[1]);
/** The MB a first import of the staged boot snapshot fetches: its packs and its device state (boot.json's). */
async function bootSnapshotMb(request: import('@playwright/test').APIRequestContext): Promise<number> {
  const b = await (await request.get('/images/base/boot/boot.json')).json();
  return (b.ram.packedBytes + b.data.packedBytes + b.devstate.size) / 1e6;
}

// 50 kB/s for each response, four ranges at a time: the base image's boot snapshot (8 to 10 MB, as each build's RAM
// packs) takes about a minute.
const SLOW_BOOT = '/slow/50000/images/base/boot/';

test('a boot snapshot imported on a slow network takes longer than a request has to answer and resumes', async ({ page, request, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  const data = await bootSnapshotData(request);
  test.skip(data === null, 'no boot snapshot staged under images/base/boot/');
  test.setTimeout(300_000);
  const t0 = Date.now();
  await page.goto(`/pod-live/index.html?pod=e2e-slow-boot-${Date.now()}&boot=${SLOW_BOOT}&data=${data}&net=1`);
  const r = await ready(page);
  expect(r.error, r.log).toBeUndefined();
  const log = await podLog(page);
  const mb = await bootSnapshotMb(request);
  // With lazy RAM (0.5's engine and FS Worker: "ram restored (lazily: <n> chunks, <MB> MB to load)" on the timeline)
  // the import fetches the data disk and the device state before the resume, the RAM after it, what the guest touches
  // first ahead of the rest; without, all of it before.
  const lazy = Number(/ram restored \(lazily: \d+ chunks, ([\d.]+) MB to load\)/.exec((await timeline(page)).join('\n'))?.[1] ?? 0);
  console.log(browserName, `ready after ${Date.now() - t0} ms from ${r.bootedFrom}, ${fetchedMb(log)} MB fetched before the resume, ${lazy} MB after, of ${mb.toFixed(1)} MB`);
  expect(r.bootedFrom, log).toBe('snapshot');
  expect(Date.now() - t0).toBeGreaterThan(30_000);
  // All of it, before the resume and after (v0.2.6's is 8.4 MB, its rc.0's was 9.5 MB: not the 9 MB this asked for before)
  expect(fetchedMb(log) + lazy).toBeGreaterThan(0.9 * mb);
  if (lazy > 0) {
    expect(fetchedMb(log)).toBeLessThan(0.9 * mb);
    await expect.poll(async () => (await timeline(page)).some((e) => e.startsWith('ram loaded')), { timeout: 180_000, message: 'the rest of the RAM did not come in ("ram loaded" on the timeline)' }).toBe(true);
  }
  expect(await page.evaluate(() => (window as any).__sh('echo resumed') as Promise<string>)).toBe('resumed');
  await page.evaluate(() => (window as any).__pod.dispose());
});

test('a boot snapshot import cut short leaves what it stored to the next one', async ({ page, request, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  const data = await bootSnapshotData(request);
  test.skip(data === null, 'no boot snapshot staged under images/base/boot/');
  test.setTimeout(420_000);
  const pod = `e2e-resume-boot-${Date.now()}`;
  const mb = await bootSnapshotMb(request);
  // The first visit leaves after 50 s, its import cut short: what came in is stored as it came.
  await page.goto(`/pod-live/index.html?pod=${pod}&boot=${SLOW_BOOT}&data=${data}&net=1`);
  await page.waitForTimeout(50_000);
  await page.goto('about:blank');
  // The second: a later boot of the pod, whose store lacks the complete snapshot, boots cold, and the FS Worker fetches
  // the rest of it in the background for the next boot: what the first visit did not store.
  await page.goto(`/pod-live/index.html?pod=${pod}&boot=/images/base/boot/&data=${data}&net=1`);
  let r = await ready(page);
  expect(r.error, r.log).toBeUndefined();
  expect(r.bootedFrom, await podLog(page)).toBe('cold');
  expect(await podLog(page)).toContain("not in this pod's store yet; cold boot, and the snapshot fetched for the next one");
  const next = /fetched for the next boot \(([\d.]+) MB\)/;
  await expect.poll(async () => next.test(await podLog(page)), { timeout: 120_000, message: 'no "fetched for the next boot" in the log: the background fetch did not end' }).toBe(true);
  const rest = Number(next.exec(await podLog(page))![1]);
  console.log(browserName, `second visit cold, ${rest} MB fetched for the next boot, of ${mb.toFixed(1)} MB`);
  expect(rest).toBeGreaterThan(0);
  expect(rest).toBeLessThan(mb);
  await page.evaluate(() => (window as any).__pod.dispose());
  // The third: from the store, nothing imported.
  await page.goto(`/pod-live/index.html?pod=${pod}&boot=/images/base/boot/&data=${data}&net=1`);
  r = await ready(page);
  expect(r.error, r.log).toBeUndefined();
  const log = await podLog(page);
  expect(r.bootedFrom, log).toBe('snapshot');
  expect(await timeline(page)).toContain('boot snapshot in the store');
  expect(fetchedMb(log) || 0).toBeLessThan(0.5);
  expect(await page.evaluate(() => (window as any).__sh('echo resumed') as Promise<string>)).toBe('resumed');
  await page.evaluate(() => (window as any).__pod.dispose());
});

test('a boot snapshot import that stalls gives up after downloadStallMs, saying how far it got, and boots cold', async ({ page, request, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  const data = await bootSnapshotData(request);
  test.skip(data === null, 'no boot snapshot staged under images/base/boot/');
  test.setTimeout(180_000);
  // Each response's first 200 kB, then nothing: boot.json and the manifests come, the RAM's ranges stall.
  await page.goto(`/pod-live/index.html?pod=e2e-stall-boot-${Date.now()}&boot=/slow/stall-200000/images/base/boot/&data=${data}&net=1&stallMs=3000`);
  const r = await ready(page);
  expect(r.error, r.log).toBeUndefined();
  const log = await podLog(page);
  const why = /boot snapshot not resumed \((.*)\); cold boot/.exec(log)?.[1];
  console.log(browserName, r.bootedFrom, why);
  expect(r.bootedFrom).toBe('cold');
  expect(why).toMatch(/^ENGINE_UNAVAILABLE: device worker \/fs-worker\/worker\.js: fetch-boot-snapshot: its download made no progress for 3 s \([\d.]+ MB downloaded\)$/);
  expect(await page.evaluate(() => (window as any).__sh('echo cold') as Promise<string>)).toBe('cold');
  await page.evaluate(() => (window as any).__pod.dispose());
});

test('a cold boot that reads the image slowly takes longer than the hello timeout and boots', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(240_000);
  // The base image's cold boot reads about 1 MB of it, at 50 kB/s for each response: past the 8 s hello timeout.
  const t0 = Date.now();
  await page.goto(`/pod-live/index.html?pod=e2e-slow-image-${Date.now()}&image=/slow/50000/images/base/&helloMs=8000`);
  const r = await ready(page);
  expect(r.error, r.log).toBeUndefined();
  const timeline = await page.evaluate(() => (window as any).__pod.backend.timeline as BootEvent[]);
  const at = (event: string) => timeline.find((e) => e.event === event)?.at ?? NaN;
  console.log(browserName, `ready after ${Date.now() - t0} ms, channels@${at('channels')} hello@${at('agent hello')}`);
  expect(at('agent hello') - at('channels')).toBeGreaterThan(8000);
  expect(await page.evaluate(() => (window as any).__sh('echo booted') as Promise<string>)).toBe('booted');
  await page.evaluate(() => (window as any).__pod.dispose());
});
