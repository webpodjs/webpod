import { test, expect } from '@playwright/test';

//: A page that boots and disposes pod after pod keeps none of their engines' memory (fixtures/pod-memory): iOS Safari
// ran out of it at the third pod a page booted, held by closures and handlers that outlived each pod (the bfcache
// listeners' scope, terminated Workers' handlers, the workspace's port). Chromium only, for gc().
test.skip(({ browserName }) => browserName !== 'chromium', 'gc() needs --js-flags=--expose-gc (Chromium)');
test.use({ launchOptions: { args: ['--js-flags=--expose-gc'] } });

test('a disposed pod leaves none of its engine memory in the page', async ({ page }) => {
  await page.goto('/pod-memory/index.html');
  await page.waitForFunction(() => (window as unknown as { __ready?: boolean }).__ready === true);
  const seen = await page.evaluate(() => (window as unknown as { __bootAndDispose: (n: number) => Promise<number> }).__bootAndDispose(4));
  expect(seen).toBe(4);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __alive: () => Promise<number> }).__alive()), { timeout: 15000 }).toBe(0);
});
