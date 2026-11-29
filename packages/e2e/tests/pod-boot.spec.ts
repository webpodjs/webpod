import { test, expect } from './fixtures';

// Full Pod.boot: QEMU-Wasm engine + FS Worker (lazy EROFS base image, persistent ext4 data disk)
// + guest agent in the overlay root. Stage assets with scripts/stage-pod.sh and serve them with
// WEBPOD_E2E_ROOTS=<staged dir> (needs engines/qemu-wasm and packages/fs-worker builds).
const enabled = !!process.env.WEBPOD_E2E_POD;

test('full Pod.boot: image root, data disk persistence, agent in the pod root', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.fixme(browserName === 'webkit', 'guest does not run under Playwright WebKit yet');
  test.setTimeout(300_000);
  const pod = `e2e-${browserName}-${Date.now()}`;
  await page.goto(`/pod-boot/index.html?pod=${pod}&phase=1`);
  const first = await page.evaluate(() => (window as unknown as { __podBoot: Promise<Record<string, any>> }).__podBoot);
  console.log(browserName, 'phase 1', JSON.stringify(first.timings));
  console.log(browserName, 'boot timeline', JSON.stringify(first.timeline));
  expect(first.error, first.console).toBeUndefined();
  expect(first.devices).toEqual(['console:console0', 'agent:org.webpod.agent', 'qmp:qmp0', 'blk:webpod-root', 'blk:webpod-data']);
  // The FS Worker's indirect capability reaches the engine's device spec (docs/design/blk-indirect.md).
  expect(first.blkIndirect).toEqual(['webpod-root:true', 'webpod-data:true']);
  expect(first.osRelease).toContain('Alpine Linux');
  expect(first.df).toMatch(/^overlay\s/m);
  expect(first.wrote).toBe('survives reboot');
  await page.goto(`/pod-boot/index.html?pod=${pod}&phase=2`);
  const second = await page.evaluate(() => (window as unknown as { __podBoot: Promise<Record<string, any>> }).__podBoot);
  console.log(browserName, 'phase 2', JSON.stringify(second.timings));
  expect(second.error, second.console).toBeUndefined();
  expect(second.persisted).toBe('survives reboot');
});
