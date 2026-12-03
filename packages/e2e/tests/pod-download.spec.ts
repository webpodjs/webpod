import { test, expect } from './fixtures';

// The engine's download on a slow network: a first boot on 0.45 MB/s spent more than the boot deadline (60 s
// until the engine's channels) downloading its 29 MB and failed as ENGINE_UNAVAILABLE "engine did not report its
// channels". The deadline now counts from the end of the download, which fails only when it makes no progress for
// engine.engineDownloadStallMs, saying how far it got. The engine is served through the static server's /slow/ modes
// (lib/static.mjs). Staged like pod-boot (scripts/stage-pod.sh), with an engine dist whose engine-worker.js reports
// its download (engines/qemu-wasm/host/engine-worker.js since).
const enabled = !!process.env.WEBPOD_E2E_POD;

type Ready = { error?: string; log?: string };
type BootEvent = { at: number; event: string };

/** 0.3 MB/s for each asset: the guest package (22 MB) takes 74 s, longer than the 60 s deadline. */
const RATE = 300_000;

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
  test(`a download that stalls fails after engineDownloadStallMs, saying how far it got (${how})`, async ({ page }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(120_000);
    // Each asset's first MB, then nothing: 2 of 28.8 MB (the wasm's 6.7 and the guest package's 22.1).
    const t0 = Date.now();
    await page.goto(`/pod-live/index.html?pod=e2e-stall-${Date.now()}&engine=/slow/stall-1000000/engine/engine-manifest.json&stallMs=3000${prepare ? '' : '&prepare=0'}`);
    const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<Ready> }).__ready);
    console.log(`failed after ${Date.now() - t0} ms: ${ready.error}`);
    expect(ready.error).toBe('WebPodError: ENGINE_UNAVAILABLE: downloading the engine (2.0 / 28.8 MB) made no progress for 3 s');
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
