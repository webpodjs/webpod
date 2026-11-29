import { test, expect } from './fixtures';

// milestone: real QEMU-Wasm engine + guest agent through webpod-host. Needs the engine build
// served under /dist/: WEBPOD_E2E_ROOTS=<repo>/engines/qemu-wasm (after engines/qemu-wasm/build.sh).
const enabled = !!process.env.WEBPOD_E2E_ROOTS?.includes('qemu-wasm');

test('Pod.boot with the real engine runs commands through the agent', async ({ page, browserName }) => {
  test.skip(!enabled, 'engine dist not served (set WEBPOD_E2E_ROOTS to engines/qemu-wasm)');
  // Playwright WebKit: the engine reports channels/started but the guest never writes to the
  // console; host pumps themselves pass host-mock.spec in WebKit.
  test.fixme(browserName === 'webkit', 'guest does not run under Playwright WebKit yet');
  test.setTimeout(240_000);
  await page.goto('/engine-boot/index.html');
  const r = await page.evaluate(() => (window as unknown as { __engineBoot: Promise<Record<string, any>> }).__engineBoot);
  console.log(browserName, JSON.stringify({ timings: r.timings, stream: r.stream, agent: r.agent }));
  expect(r.error).toBeUndefined();
  expect(r.ok).toBe(true);
  expect(r.uname.stdout).toMatch(/^Linux 6\.\S+ x86_64/);
  expect(r.shell).toEqual({ code: 3, signal: null, stdout: 'sum=42\n', stderr: 'err\n' });
  expect(r.env).toBe('bar\n/tmp\n');
  expect(r.cat).toBe('from the page');
  expect(r.readBack).toBe('from the page');
  expect(r.wc).toBe('1000000');
  expect(r.stream.bytes).toBe(4_000_000);
  expect(r.kill).toEqual({ code: null, signal: 'SIGTERM' });
});
