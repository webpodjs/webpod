import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

// npm's tree for host processes from its gzip copy (tree.bin.gz: a quarter of tree.bin, which CDNs do not compress as
// application/octet-stream): fixtures/host-tree-gz's gz/ has one, whose program says so; raw/ has none (a 404, then
// tree.bin). Needs packages/fs-worker, net-worker and host-exec built.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

test("npm's tree: its gzip copy when it has one, decoded in the page; the tree itself when not", async ({ page }) => {
  test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
  test.setTimeout(120_000);
  await page.goto('/host-tree-gz/index.html');
  const r = await page.evaluate(() => (window as unknown as { __treeGz: Promise<Record<string, any>> }).__treeGz);
  expect(r.error).toBeUndefined();
  expect(r.decompressionStream).toBe(true);
  expect(r.gz.node).toMatchObject({ code: 0, stdout: 'tree.bin.gz\n' });
  expect(r.gz.fetched).toEqual(['/host-tree-gz/gz/tree.bin.gz']);
  expect(r.raw.node).toMatchObject({ code: 0, stdout: 'tree.bin\n' });
  expect(r.raw.fetched).toEqual(['/host-tree-gz/raw/tree.bin.gz', '/host-tree-gz/raw/tree.bin']);
});
