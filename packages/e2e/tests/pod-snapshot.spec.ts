import { test, expect } from './fixtures';

// Memory snapshot (route (c)) and warm resume on the real engine + FS Worker (stage with
// scripts/stage-pod.sh, WEBPOD_E2E_POD=1): Alpine root (lazy EROFS) + data disk + agent.
const enabled = !!process.env.WEBPOD_E2E_POD;

// Both also in the execution origin (BootOptions.executionOrigin): snapshotMemory over the control port.
const MODES = [
  { exec: false, title: '', query: '' },
  { exec: true, title: ' [execution origin]', query: 'exec=1&' },
];

for (const m of MODES) {
  test('memory snapshot, then a fresh engine resumes from it' + m.title, async ({ page, browserName }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(300_000);
    const pod = `snap-${browserName}-${Date.now()}`;
    const run = async (phase: string) => {
      await page.goto(`/pod-snapshot/index.html?${m.query}pod=${pod}&phase=${phase}`);
      return page.evaluate(() => (window as unknown as { __podSnapshot: Promise<Record<string, any>> }).__podSnapshot);
    };
    const take = await run('take');
    expect(take.error, take.log).toBeUndefined();
    expect(take.info.meta.kind).toBe('memory');
    expect(take.afterSnapshot).toBe('before snapshot');
    console.log(browserName, 'snapshot ms', take.timings.snapshot);
    const resume = await run('resume');
    expect(resume.error, resume.log).toBeUndefined();
    expect(resume.bootedFrom).toBe('snapshot');
    // The data disk and RAM-only state (a file on the guest's tmpfs) came back, the root is the
    // image's, and the clock was reset.
    expect(resume.marker).toBe('before snapshot');
    expect(resume.ram).toBe('tmpfs only');
    expect(resume.osRelease).toContain('Alpine Linux');
    expect(Math.abs(Number(resume.date) - resume.hostNow)).toBeLessThan(5);
    console.log(browserName, 'resume ready ms', resume.timings.ready, JSON.stringify(resume.timeline));
  });

  // With /workspace (mounted by the SDK): the FS Worker saves the guest's 9P session with the memory
  // snapshot and restores it, so the resumed guest keeps its mount and open files.
  test('memory snapshot with /workspace: the resumed guest uses the share again' + m.title, async ({ page, browserName }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(300_000);
    const pod = `snap-ws-${browserName}-${Date.now()}`;
    const run = async (phase: string) => {
      await page.goto(`/pod-snapshot/index.html?${m.query}pod=${pod}&phase=${phase}&ws=1`);
      return page.evaluate(() => (window as unknown as { __podSnapshot: Promise<Record<string, any>> }).__podSnapshot);
    };
    const take = await run('take');
    expect(take.error, take.log).toBeUndefined();
    expect(take.wsBefore).toBe('ws before');
    const resume = await run('resume');
    expect(resume.error, resume.log).toBeUndefined();
    expect(resume.bootedFrom).toBe('snapshot');
    expect(resume.wsMounts).toMatch(/^webpod-ws \/workspace 9p /m);
    expect(resume.wsAfter).toBe('ws before');
    expect(resume.wsPage).toBe('guest after\n');
    // The FS Worker restored the guest's 9P session ( (B)): no remount, and a file a process held
    // open across the snapshot still reads.
    expect(resume.wsRemounted).toBe(false);
    expect(resume.wsHeld).toBe('ws before');
  });
}

// A 1 GiB pod (node-fast's boot snapshot, the Vite plugin's cold boots): the engine takes its RAM from above the break,
// as a smaller pod's (it went through emscripten's anonymous mmap, which memsets it whole), and the snapshot keeps
// it as well.
test('memory snapshot of a 1 GiB pod, then a fresh engine resumes from it', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  const pod = `snap-1g-${browserName}-${Date.now()}`;
  const run = async (phase: string) => {
    await page.goto(`/pod-snapshot/index.html?pod=${pod}&phase=${phase}&memory=1GiB`);
    return page.evaluate(() => (window as unknown as { __podSnapshot: Promise<Record<string, any>> }).__podSnapshot);
  };
  const take = await run('take');
  expect(take.error, take.log).toBeUndefined();
  expect(take.afterSnapshot).toBe('before snapshot');
  const resume = await run('resume');
  expect(resume.error, resume.log).toBeUndefined();
  expect(resume.bootedFrom).toBe('snapshot');
  expect(resume.marker).toBe('before snapshot');
  expect(resume.ram).toBe('tmpfs only');
  expect(Number(/MemTotal:\s+(\d+)/.exec(resume.memTotal)?.[1])).toBeGreaterThan(900 * 1024);
});
