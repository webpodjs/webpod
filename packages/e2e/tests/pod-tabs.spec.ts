import { test, expect, type Page } from './fixtures';

// A pod open in two tabs (docs/design/workspace-fs.md §4): the second gets an in-memory data disk
// but the same /workspace, served by the tab holding it, for its page and its guest; when the
// holder closes, the other takes the workspace over and its guest goes on using its mount.
// Staged like pod-boot (scripts/stage-pod.sh).
const enabled = !!process.env.WEBPOD_E2E_POD;

type Tab = { storage?: { data: string; workspace: string }; error?: string; log?: string };

async function open(page: Page, pod: string, extra = ''): Promise<Tab> {
  await page.goto(`/pod-tabs/index.html?pod=${pod}${extra}`);
  return page.evaluate(() => (window as unknown as { __tab: Promise<Tab> }).__tab);
}

const sh = (page: Page, cmd: string) => page.evaluate((c) => (window as any).__sh(c) as Promise<string>, cmd);
const read = (page: Page, path: string) =>
  page.evaluate((p) => (window as any).__pod.fs.readFile(p, 'utf8').catch((e: any) => `error ${e.code}`) as Promise<string>, path);
const write = (page: Page, path: string, text: string) => page.evaluate(([p, t]) => (window as any).__pod.fs.writeFile(p, t), [path, text]);

test('a pod in two tabs: one /workspace for both pages and both guests, taken over when the holder closes', async ({ context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  const pod = `e2e-tabs-${browserName}-${Date.now()}`;
  const a = await context.newPage();
  const ta = await open(a, pod);
  expect(ta.error, ta.log).toBeUndefined();
  expect(ta.storage).toEqual({ data: '', workspace: '' });
  await write(a, '/workspace/a.txt', 'from page a');

  const b = await context.newPage();
  const tb = await open(b, pod);
  expect(tb.error, tb.log).toBeUndefined();
  expect(tb.storage).toEqual({ data: 'locked', workspace: 'shared' });
  // B's guest and page see A's page write.
  expect(await sh(b, 'cat /workspace/a.txt')).toBe('from page a');
  expect(await read(b, '/workspace/a.txt')).toBe('from page a');
  // A's guest and page see B's guest write, and A's watcher B's page write.
  await sh(b, 'mkdir -p /workspace/d && echo from guest b > /workspace/d/b.txt');
  expect(await sh(a, 'cat /workspace/d/b.txt')).toBe('from guest b');
  expect(await read(a, '/workspace/d/b.txt')).toBe('from guest b\n');
  const seen = a.evaluate(() => new Promise<string[]>((resolve) => {
    const got: string[] = [];
    void (window as any).__pod.fs.watch('/workspace', (events: { type: string; path: string }[]) => {
      for (const e of events) got.push(`${e.type} ${e.path}`);
      if (got.some((g) => g.endsWith('/workspace/from-b-page'))) resolve(got);
    }, { recursive: true });
  }));
  await a.waitForTimeout(200);
  await write(b, '/workspace/from-b-page', 'x');
  expect(await seen).toContain('create /workspace/from-b-page');
  // A long-lived guest process in B with its cwd and an open file on the share.
  await sh(b, 'cd /workspace/d && (exec 3</workspace/d/b.txt; sleep 600) > /dev/null 2>&1 &');
  await b.waitForTimeout(1000); // its 9P session reaches B (SESSION_PUSH_MS)

  // A closes: B takes the workspace over, its guest keeps its mount.
  await a.close();
  const bLog = () => b.evaluate(() => (window as any).__log() as string);
  await expect.poll(async () => (await bLog()).includes('taken over'), { timeout: 30_000 }).toBe(true).catch(async (e) => {
    throw new Error(`${e.message}\n${(await bLog()).split('\n').filter((l: string) => l.startsWith('[fs')).join('\n')}`);
  });
  expect(await sh(b, 'cat /workspace/a.txt; echo; ls /workspace/d; echo after > /workspace/c.txt; cat /workspace/c.txt')).toBe('from page a\nb.txt\nafter');
  // Its cwd and open file (fids from before the takeover) still work.
  expect(await sh(b, 'p=$(pgrep -x sleep); readlink /proc/$p/cwd; cat /proc/$p/fd/3; ls /proc/$p/cwd')).toBe('/workspace/d\nfrom guest b\nb.txt');
  expect(await read(b, '/workspace/c.txt')).toBe('after\n');
  await b.evaluate(() => (window as any).__pod.dispose());
  await b.close();

  // Persisted by B: a new tab holds the workspace and finds it all.
  const c = await context.newPage();
  const tc = await open(c, pod);
  expect(tc.error, tc.log).toBeUndefined();
  expect(tc.storage?.workspace).toBe('');
  expect(await read(c, '/workspace/c.txt')).toBe('after\n');
  expect(await sh(c, 'cat /workspace/d/b.txt')).toBe('from guest b');
  await c.evaluate(() => (window as any).__pod.dispose());
});

// hostExec in a tab that does not hold the workspace: unavailable (another tab holds it), node in the guest at
// once (no host Worker tried); once this tab has taken the workspace over, node on the host. The guest has node.
test('hostExec in a tab that does not hold the workspace: node in the guest, on the host once it holds it', async ({ context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  const pod = `e2e-tabs-hx-${browserName}-${Date.now()}`;
  const a = await context.newPage();
  const ta = await open(a, pod, '&host=1');
  expect(ta.error, ta.log).toBeUndefined();
  const b = await context.newPage();
  const tb = await open(b, pod, '&host=1');
  expect(tb.error, tb.log).toBeUndefined();
  expect(tb.storage?.workspace).toBe('shared');
  const status = (page: Page) => page.evaluate(() => (window as any).__pod.hostExec.status as { node: string; reason?: string });
  expect((await status(a)).node).toBe('on');
  const sb = await status(b);
  expect(sb.node).toBe('unavailable');
  expect(sb.reason).toMatch(/another tab of this pod holds its workspace/);
  const run = (page: Page) => page.evaluate(async () => {
    const p = (window as any).__pod.spawn('node', ['-p', "require('fs').readFileSync('/workspace/hx.txt', 'utf8') + ' ' + process.version"], { stdin: '' });
    const [stdout, st] = await Promise.all([new Response(p.stdout).text(), p.exit]);
    return { runner: p.runner as string, code: st.code as number | null, stdout: (stdout as string).trim() };
  });
  await write(a, '/workspace/hx.txt', 'from a');
  expect(await run(a)).toMatchObject({ runner: 'host', code: 0, stdout: expect.stringMatching(/^from a v\d+/) });
  expect(await run(b)).toMatchObject({ runner: 'guest', code: 0, stdout: expect.stringMatching(/^from a v\d+/) });

  // A closes: B holds the workspace, its hostExec turns on.
  await a.close();
  await expect.poll(async () => (await status(b)).node, { timeout: 30_000 }).toBe('on');
  expect(await b.evaluate(() => (window as any).__pod.hostExec.enabled)).toBe(true);
  expect(await run(b)).toMatchObject({ runner: 'host', code: 0, stdout: expect.stringMatching(/^from a v\d+/) });
  await b.evaluate(() => (window as any).__pod.dispose());
});

//: a data disk in memory (a second tab's, onConflict "ephemeral"; dataBackend "memory") of 2 GiB, the vite plugin's
// default dataSize and that of every image's boot snapshot: it was one allocation of 2^31 bytes, past wasm32's isize::MAX,
// and the FS Worker panicked ("RuntimeError: unreachable"). It is sparse now: memory for what the guest writes.
const GIB2 = 2 ** 31;
// (0.2.x's FS Worker has no wasmBytes in its stats's: there the boot and the writes are the check, which failed
// before: the Worker panicked)
const fsMemory = (page: Page) => page.evaluate(() => (window as any).__fsStats().then((s: { wasmBytes?: number }) => s.wasmBytes ?? null) as Promise<number | null>);
const mib = (n: number | null) => (n === null ? 'n/a' : (n / 2 ** 20).toFixed(0));

test('a second tab of a pod with a 2 GiB data disk: in memory, sparse', async ({ context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  const pod = `e2e-tabs-2g-${browserName}-${Date.now()}`;
  const a = await context.newPage();
  const ta = await open(a, pod, `&data=${GIB2}`);
  expect(ta.error, ta.log).toBeUndefined();
  await write(a, '/workspace/a.txt', 'from page a');
  const b = await context.newPage();
  const tb = await open(b, pod, `&data=${GIB2}`);
  expect(tb.error, tb.log).toBeUndefined();
  expect(tb.storage).toEqual({ data: 'locked', workspace: 'shared' });
  expect(await sh(b, 'cat /workspace/a.txt')).toBe('from page a');
  // B's own data disk (the overlay's upper layer): 32 MiB written, read back.
  const before = await fsMemory(b);
  expect(await sh(b, 'dd if=/dev/urandom of=/var/big bs=1M count=32 2>/dev/null && md5sum /var/big > /tmp/big.md5 && sync && echo 3 > /proc/sys/vm/drop_caches && md5sum /var/big | cmp - /tmp/big.md5 && wc -c < /var/big')).toBe('33554432');
  const after = await fsMemory(b);
  console.log(browserName, `second tab's FS Worker: ${mib(before)} MiB of wasm memory, ${mib(after)} MiB after 32 MiB written`);
  if (after !== null) expect(after).toBeLessThan(512 * 2 ** 20);
  await b.evaluate(() => (window as any).__pod.dispose());
  await a.evaluate(() => (window as any).__pod.dispose());
});

test('dataBackend "memory" with a 2 GiB data disk boots, sparse', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  const t = await open(page, `e2e-memdisk-${browserName}-${Date.now()}`, `&data=${GIB2}&backend=memory`);
  expect(t.error, t.log).toBeUndefined();
  expect(t.storage?.data).toBe('memory');
  const before = await fsMemory(page);
  const out = await sh(page, 'dd if=/dev/zero of=/var/zero bs=1M count=64 2>/dev/null; dd if=/dev/urandom of=/var/rand bs=1M count=16 2>/dev/null; sync; echo 3 > /proc/sys/vm/drop_caches; cat /var/zero /var/rand | wc -c');
  expect(out).toBe('83886080');
  const after = await fsMemory(page);
  console.log(browserName, `FS Worker with a 2 GiB disk in memory: ${mib(before)} MiB of wasm memory, ${mib(after)} MiB after 80 MiB written (64 of zeros)`);
  if (after !== null) expect(after).toBeLessThan(512 * 2 ** 20);
  await page.evaluate(() => (window as any).__pod.dispose());
});
