import { test, expect } from './fixtures';

// Staged boot (docs/design/staged-boot.md): Pod.boot({ waitFor: "host" }) hands the pod out before the guest; a host
// node process and the workspace work then, a guest process waits for the guest. Prints the timings of both modes,
// cold and from the boot snapshot. Needs a node-fast image staged as images/base, its npm tree as /tree.bin and
// host-exec built.
test('waitFor host: host processes and the workspace before the guest; guest processes wait for it', async ({ page, browserName, request }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS (scripts/stage-pod.sh, a node-fast image, tree.bin)');
  test.skip(!(await request.get('/tree.bin', { method: 'HEAD' })).ok(), 'no npm tree staged at /tree.bin');
  test.setTimeout(600_000);
  const boot = (await request.get('/images/base/boot/boot.json')).ok();
  for (const snapshot of boot ? [true, false] : [false]) {
    for (const wait of ['host', 'guest']) {
      const pod = `staged-${browserName}-${wait}-${Date.now()}`;
      await page.goto(`/staged-boot/index.html?pod=${pod}&wait=${wait}${snapshot ? '&boot=1' : ''}`);
      const r = await page.evaluate(() => (window as any).__staged);
      console.log(browserName, wait, snapshot ? 'boot snapshot' : 'cold', JSON.stringify(r));
      expect(r.ok, r.error).toBe(true);
      expect(r.t.hostExec).toBe('on');
      expect(r.t.hostNodeOut).toMatch(/^v22\.\d+\.\d+ linux$/);
      expect(r.t.echo).toBe('up\n');
      expect(r.t.guestLs).toContain('a.js');
      if (wait === 'host') {
        expect(r.t.guestStateAtBoot).toBe('booting');
        expect(r.timeline.findIndex((e: string) => e.startsWith('host ready@'))).toBe(0);
      } else expect(r.t.guestStateAtBoot).toBe('ready');
    }
  }
  // In an execution origin: the frame answers the boot before the guest, its guest event brings the rest.
  await page.goto(`/staged-boot/index.html?pod=staged-${browserName}-exec-${Date.now()}&wait=host&exec=1${boot ? '&boot=1' : ''}`);
  const r = await page.evaluate(() => (window as any).__staged);
  console.log(browserName, 'host', 'execution origin', JSON.stringify(r));
  expect(r.ok, r.error).toBe(true);
  expect(r.t.guestStateAtBoot).toBe('booting');
  expect(r.t.hostNodeOut).toMatch(/^v22\.\d+\.\d+ linux$/);
  expect(r.t.echo).toBe('up\n');
  expect(r.agent).toMatch(/webpod-agent/);
  expect(r.bootedFrom).toBe(boot ? 'snapshot' : 'cold');
  expect(r.timeline.some((e: string) => e.startsWith('guest ready@'))).toBe(true);
});
