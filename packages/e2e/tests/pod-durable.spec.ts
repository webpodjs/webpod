import { test, expect, type Page } from './fixtures';

// What the page writes survives the page going away right after: pod.fs.writeFile is
// on storage once it resolves (the guest fsyncs it; the workspace syncs), and pod.dispose()
// resolves once the FS Worker has flushed. Staged like pod-boot (scripts/stage-pod.sh).
const enabled = !!process.env.WEBPOD_E2E_POD;

type Ready = { storage?: { data: string; workspace: string }; error?: string; log?: string };

async function open(page: Page, pod: string): Promise<void> {
  await page.goto(`/pod-live/index.html?pod=${pod}`);
  const r = await page.evaluate(() => (window as unknown as { __ready: Promise<Ready> }).__ready);
  expect(r.error, r.log).toBeUndefined();
}

const sh = (page: Page, cmd: string) => page.evaluate((c) => (window as any).__sh(c) as Promise<string>, cmd);
const read = (page: Page, path: string) =>
  page.evaluate((p) => (window as any).__pod.fs.readFile(p, 'utf8').catch((e: any) => `error ${e.code}`) as Promise<string>, path);

test('page writes survive a reload right after; dispose waits for the flush', async ({ context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  const pod = `e2e-durable-${browserName}-${Date.now()}`;
  const a = await context.newPage();
  await open(a, pod);
  // On the data disk (through the agent) and on the shared workspace, then the page is gone.
  await a.evaluate(async () => {
    const fs = (window as any).__pod.fs;
    await fs.mkdir('/root/keep', { recursive: true });
    await fs.writeFile('/root/keep/disk.txt', 'on the data disk');
    await fs.writeFile('/workspace/ws.txt', 'on the workspace');
  });
  await a.close();

  const b = await context.newPage();
  await open(b, pod);
  expect(await read(b, '/root/keep/disk.txt')).toBe('on the data disk');
  expect(await read(b, '/workspace/ws.txt')).toBe('on the workspace');
  // A guest write just before dispose(), and the page closed as soon as it resolves.
  await sh(b, 'echo from the guest > /workspace/guest.txt');
  await b.evaluate(() => (window as any).__pod.dispose());
  await b.close();

  const c = await context.newPage();
  await open(c, pod);
  expect(await read(c, '/workspace/guest.txt')).toBe('from the guest\n');
  await c.evaluate(() => (window as any).__pod.dispose());
});
