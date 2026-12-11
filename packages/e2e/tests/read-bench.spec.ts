import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: host node reading every file of a generated tree (fixtures/read-bench: a large repository's sizes, most of its files
// past the inline limit), with readFileSync and with fs.promises.readFile 16 at a time: with the workspace's packs off,
// on, and after a store written with them off had its small files moved into packs in the background. Prints the
// times; checks that every byte was read. A measurement: WEBPOD_E2E_BENCH=1 to run it (WEBPOD_E2E_BENCH_FILES files,
// 30000 by default). Needs packages/fs-worker, net-worker and host-exec built.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));
const bench = !!process.env.WEBPOD_E2E_BENCH;
const files = Number(process.env.WEBPOD_E2E_BENCH_FILES ?? 30000);

for (const mode of ['packs=0', 'packs=1', 'migrate=1']) {
  test(`host reads of ${files} files (${mode})`, async ({ page, browserName }) => {
    test.skip(!bench || !built, 'set WEBPOD_E2E_BENCH=1 (and build packages/fs-worker, net-worker and host-exec)');
    test.skip(mode === 'migrate=1' && browserName === 'webkit', "WebKit moves a page's share at a time, where packs are on (not by default in Linux WebKit): scripts/boot-bench.mjs");
    test.setTimeout(1_200_000);
    await page.goto(`/read-bench/index.html?files=${files}&${mode}`);
    const r = await page.evaluate(() => (window as unknown as { __readBench: Promise<Record<string, any>> }).__readBench);
    expect(r.error, JSON.stringify(r.logs ?? [])).toBeUndefined();
    expect(r.gen.code, r.gen.err).toBe(0);
    const { bytes } = JSON.parse(r.gen.out);
    if (r.migrated) expect(r.migrated.files).toBeGreaterThan(0);
    for (const run of r.runs) expect(run, JSON.stringify(run)).toMatchObject({ files, bytes });
    console.log(`[${browserName}] ${mode}: gen ${r.gen.ms} ms${r.migrated ? `, ${r.migrated.files} files moved into packs in ${r.migrated.ms} ms (the page's stats waiting ${r.migrated.statMs.p99} ms at p99, ${r.migrated.statMs.max} at most)` : ''}; ` + r.runs.map((x: Record<string, number>) => `${x.how}: ${x.readMs} ms (${x.perFileUs} µs a file)`).join(', '));
  });
}
