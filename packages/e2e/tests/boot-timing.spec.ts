import { test, expect } from './fixtures';

// The image's boot snapshot as `webpod-build snapshot` makes it by default (2 GiB data disk, a NIC, the image's
// host shares, as fixtures/boot-timing boots): a pod's first visit resumes from it (the engine starts while it is
// imported), and so does its next boot, on its own data disk, when the snapshot was taken before the data disk
// (boot.json point "pre-root"); with an older one the next boot is cold.
test('first visit resumes from the boot snapshot, the next boot too (pre-root) or cold', async ({ page, browserName, request }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS (scripts/stage-pod.sh)');
  const boot = await request.get('/images/base/boot/boot.json');
  test.skip(!boot.ok(), 'no boot snapshot staged under images/base/boot/');
  test.setTimeout(300_000);
  const preRoot = (await boot.json()).point === 'pre-root';
  const pod = `boot-${browserName}-${Date.now()}`;
  for (const want of ['snapshot', preRoot ? 'snapshot' : 'cold']) {
    await page.goto(`/boot-timing/index.html?pod=${pod}&boot=1`);
    const r = await page.evaluate(() => (window as any).__timing);
    expect(r.ok, r.error).toBe(true);
    expect(r.bootedFrom, JSON.stringify(r.t.log)).toBe(want);
    expect(r.echo).toBe('up\n');
    console.log(browserName, want, JSON.stringify(r.t), JSON.stringify(r.timeline.map((e: { at: number; event: string }) => e.event + '@' + e.at)));
  }
});

// A pre-root boot snapshot's guest has probed its data disk: a pod whose disk has another size boots cold, and says why.
test('a data disk of another size than the boot snapshot\'s boots cold, and says why', async ({ page, browserName, request }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS (scripts/stage-pod.sh)');
  const boot = await request.get('/images/base/boot/boot.json');
  test.skip(!boot.ok(), 'no boot snapshot staged under images/base/boot/');
  const snap = await boot.json();
  test.skip(snap.point !== 'pre-root', 'the staged boot snapshot was taken with the data disk mounted');
  test.setTimeout(300_000);
  const size = snap.data.size / 2;
  await page.goto(`/boot-timing/index.html?pod=boot-size-${browserName}-${Date.now()}&boot=1&data=${size}`);
  const r = await page.evaluate(() => (window as any).__timing);
  expect(r.ok, r.error).toBe(true);
  expect(r.bootedFrom).toBe('cold');
  expect(r.t.log ?? [], JSON.stringify(r.t.log)).toContain(`boot snapshot: the pod's data disk has ${size} bytes, the snapshot's ${snap.data.size} (webpod-build snapshot --data): booting cold`);
  expect(r.timeline.map((e: { event: string }) => e.event)).toContain('boot snapshot: another data disk size, cold boot');
  expect(r.echo).toBe('up\n');
});

// engine.bootSnapshotResume "always": every boot of the pod resumes from the boot snapshot, the next one too.
test('bootSnapshotResume always: the next boot resumes from the boot snapshot too', async ({ page, browserName, request }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS (scripts/stage-pod.sh)');
  test.skip(!(await request.get('/images/base/boot/boot.json')).ok(), 'no boot snapshot staged under images/base/boot/');
  test.setTimeout(300_000);
  const pod = `boot-always-${browserName}-${Date.now()}`;
  for (const visit of [1, 2]) {
    await page.goto(`/boot-timing/index.html?pod=${pod}&boot=1&resume=always`);
    const r = await page.evaluate(() => (window as any).__timing);
    expect(r.ok, r.error).toBe(true);
    expect(r.bootedFrom, JSON.stringify(r.t.log)).toBe('snapshot');
    expect(r.echo).toBe('up\n');
    console.log(browserName, 'always, visit', visit, JSON.stringify(r.t), JSON.stringify(r.timeline.map((e: { at: number; event: string }) => e.event + '@' + e.at)));
  }
});

//: where Pod.boot's time goes, with WebKit's one-time OPFS cost (about 0.3-0.4 ms per OPFS file of the origin,
// on the first sync access handle use after a page load) made visible with 1000 files. Prints the timings; checks
// that each pod boots as asked. WEBPOD_E2E_TIMING=1 to run it (it is a measurement).
const timing = !!process.env.WEBPOD_E2E_POD && !!process.env.WEBPOD_E2E_TIMING;
for (const boot of [false, true]) {
  test(`boot timing with 1000 OPFS files${boot ? ' (boot snapshot)' : ' (cold)'}`, async ({ page, browserName }) => {
    test.skip(!timing, 'set WEBPOD_E2E_POD=1, WEBPOD_E2E_TIMING=1 and WEBPOD_E2E_ROOTS (scripts/stage-pod.sh)');
    test.setTimeout(300_000);
    const runs = Number(process.env.WEBPOD_E2E_TIMING_RUNS ?? 2);
    for (const seed of [0, 1000]) {
      if (seed) {
        await page.goto('/boot-timing/index.html?seed=' + seed);
        await page.evaluate(() => (window as any).__timing);
      }
      for (let i = 0; i < runs; i++) {
        await page.goto(`/boot-timing/index.html?pod=timing-${browserName}-${Date.now()}${boot ? '&boot=1' : ''}`);
        const r = await page.evaluate(() => (window as any).__timing);
        expect(r.ok, r.error).toBe(true);
        expect(r.bootedFrom).toBe(boot ? 'snapshot' : 'cold');
        console.log(browserName, boot ? 'snapshot' : 'cold', 'opfs files', seed, r.bootedFrom, JSON.stringify(r.t), JSON.stringify(r.timeline.map((e: { at: number; event: string }) => e.event + '@' + e.at)));
      }
    }
  });
}
