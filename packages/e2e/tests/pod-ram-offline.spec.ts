import { test, expect } from './fixtures';

// A first boot resumed from its image's boot snapshot at 2 Mbit/s, its RAM lazily (docs/design/snapshot.md, "Lazy RAM
// restore"), the network gone for 45 s while the RAM comes in, longer than the 30 s without progress that end a pod
// whose RAM's server fails: the guest waits for it (the timeline says so), its RAM comes in once the network is back,
// and it runs on. Staged like pod-boot (scripts/stage-pod.sh), with the image's boot snapshot of the staged engine.
const enabled = !!process.env.WEBPOD_E2E_POD;

test('a network gone while the RAM of a resumed first boot comes in: the guest waits for it, and goes on', async ({ page, context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(240_000);
  await page.goto(`/pod-live/index.html?pod=e2e-ram-offline-${browserName}-${Date.now()}&boot=/slow/250000/images/base/boot/&data=2147483648&net=1`);
  const r = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(r.error, r.log).toBeUndefined();
  const events = () => page.evaluate(() => (window as any).__pod.backend.timeline.map((e: any) => e.event as string));
  const lazily = (await events()).some((e) => e.startsWith('ram restored (lazily'));
  test.skip(!lazily || (await events()).some((e) => e.startsWith('ram loaded')), 'no lazy RAM restore still coming in (the image has no boot snapshot of this engine)');
  await context.setOffline(true);
  await page.waitForTimeout(45_000);
  await context.setOffline(false);
  await expect.poll(async () => (await events()).some((e) => e.startsWith('ram loaded')), { timeout: 120_000 }).toBe(true);
  const ev = await events();
  const at = (p: string) => ev.findIndex((e) => e.startsWith(p));
  expect(at('ram waits for the network'), JSON.stringify(ev)).toBeGreaterThan(0);
  expect(at('ram network back'), JSON.stringify(ev)).toBeGreaterThan(at('ram waits for the network'));
  expect(at('ram loaded'), JSON.stringify(ev)).toBeGreaterThan(at('ram network back'));
  expect(await page.evaluate(() => (window as any).__sh('echo on'))).toBe('on');
  await page.evaluate(() => (window as any).__pod.dispose());
});
