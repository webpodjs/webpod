import { execFileSync, execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, expect, type Page } from './fixtures';

// What the page writes survives the page going away right after: pod.fs.writeFile is
// on storage once it resolves (the guest fsyncs it; the workspace syncs), importTar once it
// resolves (one sync at its end), and pod.dispose() once the FS Worker has flushed. Staged like pod-boot (scripts/stage-pod.sh).
const enabled = !!process.env.WEBPOD_E2E_POD;

type Ready = { storage?: { data: string; workspace: string }; error?: string; log?: string };

async function open(page: Page, pod: string, query: string): Promise<void> {
  await page.goto(`/pod-live/index.html?${query}pod=${pod}`);
  const r = await page.evaluate(() => (window as unknown as { __ready: Promise<Ready> }).__ready);
  expect(r.error, r.log).toBeUndefined();
}

const sh = (page: Page, cmd: string) => page.evaluate((c) => (window as any).__sh(c) as Promise<string>, cmd);
const read = (page: Page, path: string) =>
  page.evaluate((p) => (window as any).__pod.fs.readFile(p, 'utf8').catch((e: any) => `error ${e.code}`) as Promise<string>, path);

// Also in the execution origin (BootOptions.executionOrigin): the FS Worker flushes on the frame's
// pagehide, which it gets when the app's page goes away.
const MODES = [
  { exec: false, title: '', query: '' },
  { exec: true, title: ' [execution origin]', query: 'exec=1&' },
];

for (const m of MODES) {
  test('page writes survive a reload right after; dispose waits for the flush' + m.title, async ({ context, browserName }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(300_000);
    const pod = `e2e-durable-${m.exec ? 'x-' : ''}${browserName}-${Date.now()}`;
    const a = await context.newPage();
    await open(a, pod, m.query);
    // A small tar, which importTar writes without a sync per file, then syncs once.
    const dir = mkdtempSync(join(tmpdir(), 'durable-'));
    mkdirSync(join(dir, 'src/sub'), { recursive: true });
    for (let i = 0; i < 20; i++) writeFileSync(join(dir, 'src/sub', `f${i}`), `imported ${i}`);
    execFileSync('tar', ['-cf', join(dir, 't.tar'), '-C', join(dir, 'src'), '.']);
    const tar = readFileSync(join(dir, 't.tar')).toString('base64');
    // On the data disk (through the agent) and on the shared workspace, then the page is gone.
    await a.evaluate(async (tar) => {
      const fs = (window as any).__pod.fs;
      await fs.mkdir('/root/keep', { recursive: true });
      await fs.writeFile('/root/keep/disk.txt', 'on the data disk');
      await fs.writeFile('/workspace/ws.txt', 'on the workspace');
      const { importTar } = await import('/sdk/index.js');
      const bytes = Uint8Array.from(atob(tar), (c) => c.charCodeAt(0));
      await fs.mkdir('/root/imp', { recursive: true });
      await importTar(fs, bytes, '/root/imp');
      await fs.mkdir('/workspace/imp', { recursive: true });
      await importTar(fs, bytes, '/workspace/imp');
    }, tar);
    await a.close();

    const b = await context.newPage();
    await open(b, pod, m.query);
    expect(await read(b, '/root/keep/disk.txt')).toBe('on the data disk');
    expect(await read(b, '/workspace/ws.txt')).toBe('on the workspace');
    expect(await read(b, '/root/imp/sub/f19')).toBe('imported 19');
    expect(await read(b, '/workspace/imp/sub/f19')).toBe('imported 19');
    // A guest write just before dispose(), and the page closed as soon as it resolves.
    await sh(b, 'echo from the guest > /workspace/guest.txt');
    await b.evaluate(() => (window as any).__pod.dispose());
    await b.close();

    const c = await context.newPage();
    await open(c, pod, m.query);
    expect(await read(c, '/workspace/guest.txt')).toBe('from the guest\n');
    await c.evaluate(() => (window as any).__pod.dispose());
  });
}

// The guest's sync(2) makes its workspace files durable at once (its kernel's v9fs sync_fs: docs/design/workspace-fs.md):
// after a crash right after it, the files the guest wrote and closed are there, and so is one it still has open, which
// no sync of the FS Worker's own would have logged yet (an open new file goes at the periodic sync once open for 5 s).
// The crash: the renderers killed, no page hide. Chromium's renderer processes.
test('the guest\'s sync makes its files durable: they survive a crash right after', async ({ context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(browserName !== 'chromium', 'kills the renderer processes (Chromium\'s)');
  test.setTimeout(300_000);
  const pod = `e2e-durable-sync-${browserName}-${Date.now()}`;
  const a = await context.newPage();
  await open(a, pod, '');
  const out = await sh(
    a,
    'mkdir -p /workspace/s && for i in $(seq 1 20); do echo "file $i" > /workspace/s/f$i; done; ' +
      '(printf open-data; exec sleep 600) > /workspace/s/open.log 2>/dev/null </dev/null & ' +
      'while [ "$(cat /workspace/s/open.log)" != open-data ]; do :; done; sync && echo synced',
  );
  expect(out.trim()).toBe('synced');
  const crashed = new Promise((resolve) => a.once('crash', resolve));
  execSync("pkill -9 -f -- '--type=rendere[r]' || true");
  await crashed;
  const b = await context.newPage();
  await open(b, pod, '');
  expect(await read(b, '/workspace/s/f20')).toBe('file 20\n');
  expect(await read(b, '/workspace/s/open.log')).toBe('open-data');
  await b.evaluate(() => (window as any).__pod.dispose());
});
