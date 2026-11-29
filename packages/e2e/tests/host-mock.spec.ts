import { test, expect } from './fixtures';

//: the SDK's webpod-host control plane in each browser, against a mock engine Worker
// (fixtures/host-mock). Covers ring pumps (waitAsync + watchdog), agent protocol over rings,
// console, dispose + immediate re-boot (RT-022). Needs cross-origin isolation (iso mode).
test('host control plane boots a mock engine and runs commands', async ({ page }) => {
  await page.goto('/host-mock/index.html');
  const r = await page.evaluate(() => (window as unknown as { __hostMock: Promise<Record<string, any>> }).__hostMock);
  expect(r.error).toBeUndefined();
  expect(r.ok).toBe(true);
  expect(r.isolated).toBe(true);
  expect(r.agent).toBe('mock-agent 0.0.0');
  expect(r.echo).toEqual({ code: 0, signal: null, stdout: 'hello browser\n', stderr: '' });
  expect(r.bigOutput).toEqual({ bytes: 4_000_000, exit: { code: 0, signal: null } });
  expect(r.catBytes).toBe(1_000_000);
  expect(r.stat.type).toBe('dir');
  expect(r.missing).toBe('ENOENT');
  expect(r.forAwait).toBe(1000);
  expect(r.console).toBe('mock engine booted');
  expect(r.reboot).toBe('again\n');
});
