// Isolation modes of the static fixture server (acceptance.md §0, column M).
import { expect, runProbe, test, waitAcrossReloads, type Probe } from './fixtures';

test('iso mode is cross-origin isolated', async ({ page }) => {
  expect((await runProbe(page, '/probe.html')).crossOriginIsolated).toBe(true);
});

test('noiso mode is not isolated', async ({ page }) => {
  const result = await runProbe(page, '/noiso/probe.html');
  expect(result.crossOriginIsolated).toBe(false);
  expect(result.sharedArrayBuffer).toBe(false);
});

test('coi-sw mode becomes isolated through the SDK service worker (RT-003 fixture)', async ({ page }) => {
  await page.goto('/coi-sw/coi.html');
  const coi = await waitAcrossReloads(page, () => (window as unknown as { __coi?: unknown }).__coi);
  expect(coi).toEqual({ isolated: true, via: 'service-worker' });
  const result = await page.evaluate(() => (window as unknown as { __webpodProbe: Promise<Probe> }).__webpodProbe);
  expect(result.crossOriginIsolated).toBe(true);
  expect(result.wasmSharedMemory).toBe(true);
});
