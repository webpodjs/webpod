import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';
import { EXEC } from './env';

// addTree of a deferred tree (DeferredHostTree): its entries at once, its files' data in parts as host processes read
// them ("demand": only those), or all of them in the background; in this page, and in the execution origin (its parts'
// bytes asked of the app over a port). Needs packages/fs-worker, net-worker and host-exec built.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

test('a deferred tree: entries at once, parts as host processes read them, in the page and in the execution origin', async ({ page }) => {
  test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
  test.setTimeout(120_000);
  await page.goto(`/host-tree-deferred/index.html?exec=${encodeURIComponent(EXEC)}`);
  const r = await page.evaluate(() => (window as unknown as { __deferred: Promise<Record<string, any>> }).__deferred);
  for (const where of ['page', 'exec']) {
    expect(r[where].error, where).toBeUndefined();
    // a.js and b.js read, c.js only listed and stat'ed: its part not loaded
    expect(r[where].node, where).toMatchObject({ code: 0, stdout: 'a b a.js,b.js,c.js 33\n' });
    expect(r[where].demand, where).toEqual([0, 1]);
    expect(r[where].all, where).toMatchObject({ code: 0, stdout: '1000\n' });
    expect(r[where].background, where).toEqual([0, 1, 2]);
  }
});
