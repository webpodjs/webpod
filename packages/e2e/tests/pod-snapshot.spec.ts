import { test, expect } from './fixtures';

// Memory snapshot (route (c)) and warm resume on the real engine + FS Worker (stage with
// scripts/stage-pod.sh, WEBPOD_E2E_POD=1): Alpine root (lazy EROFS) + data disk + agent.
const enabled = !!process.env.WEBPOD_E2E_POD;

test('memory snapshot, then a fresh engine resumes from it', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.fixme(browserName === 'webkit', 'guest does not run under Playwright WebKit yet');
  test.setTimeout(300_000);
  const pod = `snap-${browserName}-${Date.now()}`;
  const run = async (phase: string) => {
    await page.goto(`/pod-snapshot/index.html?pod=${pod}&phase=${phase}`);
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
