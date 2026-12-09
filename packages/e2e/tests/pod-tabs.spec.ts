import { execSync } from 'node:child_process';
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
  // (none in either tab: a second tab's FS Worker threw at its sync of every second's review)
  const errors: string[] = [];
  const a = await context.newPage();
  a.on('pageerror', (e) => errors.push('a: ' + e.message));
  const ta = await open(a, pod);
  expect(ta.error, ta.log).toBeUndefined();
  // (a new pod: its stores all new)
  expect(ta.storage).toEqual({ data: '', workspace: '', fresh: true });
  await write(a, '/workspace/a.txt', 'from page a');

  const b = await context.newPage();
  b.on('pageerror', (e) => errors.push('b: ' + e.message));
  const tb = await open(b, pod);
  expect(tb.error, tb.log).toBeUndefined();
  // (A's stores: not new)
  expect(tb.storage).toEqual({ data: 'locked', workspace: 'shared', fresh: false });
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
  expect(errors).toEqual([]);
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

// A tab that took the workspace over keeps it durable by its sync of every second ( review: a second tab's timer
// called periodicSync, which its stand-in for the holder's workspace had not, threw, and stopped for good, also once
// the tab held the workspace: a guest's file was in the log without its contents after a crash). The crash: the
// renderers killed, no page hide. Chromium's renderer processes.
test('a tab that took the workspace over syncs it every second: its guest\'s write survives a crash', async ({ context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(browserName !== 'chromium', 'kills the renderer processes (Chromium\'s)');
  test.setTimeout(300_000);
  const pod = `e2e-tabs-crash-${browserName}-${Date.now()}`;
  const a = await context.newPage();
  const ta = await open(a, pod);
  expect(ta.error, ta.log).toBeUndefined();
  const b = await context.newPage();
  const errors: string[] = [];
  b.on('pageerror', (e) => errors.push(e.message));
  const tb = await open(b, pod);
  expect(tb.error, tb.log).toBeUndefined();
  expect(tb.storage?.workspace).toBe('shared');
  await b.waitForTimeout(3000);
  await a.close();
  await expect.poll(async () => (await b.evaluate(() => (window as any).__log() as string)).includes('taken over'), { timeout: 30_000 }).toBe(true);
  expect(await sh(b, 'echo from-guest-b > /workspace/g.txt; cat /workspace/g.txt')).toBe('from-guest-b');
  await b.waitForTimeout(4000); // its syncs of every second
  expect(errors).toEqual([]);
  const crashed = new Promise((resolve) => b.once('crash', resolve));
  execSync("pkill -9 -f -- '--type=rendere[r]' || true");
  await crashed;
  const c = await context.newPage();
  const tc = await open(c, pod);
  expect(tc.error, tc.log).toBeUndefined();
  expect(await read(c, '/workspace/g.txt')).toBe('from-guest-b\n');
  await c.evaluate(() => (window as any).__pod.dispose());
});

// The holder goes while the other tab's guest is busy on /workspace: of its requests, the one in flight then
// fails (EIO), the others go on, with the fids it made and clunked up to then (its own record of them, FidTracker: the
// holder's last push of its session missed the last moments, EBADF), and the mount answers on (the request in flight
// used to stop the guest's 9P pump: nothing answered it again). Those it sends while this tab takes over (from the
// lock's grant to the open workspace) wait for it: a Tclunk then failed, the new holder kept its fid, and the guest,
// which makes each new fid with the lowest free number, made that one again and again (EBADF). A user's close:
// no dispose. Three takeovers in a row.
test('the holder closes while the other tab\'s guest uses /workspace: its guest goes on', async ({ context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  const pod = `e2e-tabs-busy-${browserName}-${Date.now()}`;
  const logOf = (p: Page) => p.evaluate(() => (window as any).__log() as string);
  const within = <T>(ms: number, p: Promise<T>) => Promise.race([p, new Promise<string>((r) => setTimeout(() => r(`no answer in ${ms} ms`), ms))]);
  let holder = await context.newPage();
  const t0 = await open(holder, pod);
  expect(t0.error, t0.log).toBeUndefined();
  await write(holder, '/workspace/h.txt', 'holder');
  for (let round = 0; round < 3; round++) {
    const next = await context.newPage();
    const t = await open(next, pod);
    expect(t.error, t.log).toBeUndefined();
    // (its data disk: in memory while another tab has it; a takeover is the workspace's only)
    expect(t.storage?.workspace).toBe('shared');
    await sh(next, 'rm -f /tmp/stop; (while [ ! -e /tmp/stop ]; do cat /workspace/h.txt > /dev/null; ls /workspace > /dev/null; echo x > /workspace/loop.txt; done) > /tmp/loop.log 2>&1 &');
    await next.waitForTimeout(500);
    await holder.close();
    await expect.poll(async () => (await logOf(next)).includes('taken over'), { timeout: 30_000 }).toBe(true);
    // A dentry its guest looked up before (h.txt), a new file, a listing; then what the loop met: no EBADF.
    const out = await within(30_000, sh(next, `cat /workspace/h.txt; echo; echo r${round} > /workspace/r.txt; cat /workspace/r.txt; ls /workspace | grep -c loop.txt; touch /tmp/stop; sleep 0.5; grep -c 'Bad file descriptor' /tmp/loop.log`));
    expect(out, `round ${round}`).toBe(`holder\nr${round}\n1\n0`);
    holder = next;
  }
  await holder.evaluate(() => (window as any).__pod.dispose());
});

// A constrained device's budgets (limitBuffered: here 32 MiB of new files' bytes held in memory) on the workspace a tab
// takes over, as on one it opens: the takeover went on with the defaults (and in WebKit with 16 OPFS objects created at
// once rather than 4). Constrained: navigator.deviceMemory 2 (GB).
test('a tab that takes the workspace over sets its budgets on it, as one that opens it', async ({ context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => 2, configurable: true }));
  const pod = `e2e-tabs-limits-${browserName}-${Date.now()}`;
  const bufferedMax = (p: Page) => p.evaluate(() => (window as any).__fsStats().then((s: any) => s.workspace?.bufferedMax as number | undefined));
  const a = await context.newPage();
  const ta = await open(a, pod);
  expect(ta.error, ta.log).toBeUndefined();
  await expect.poll(() => bufferedMax(a)).toBe(32 << 20);
  const b = await context.newPage();
  const tb = await open(b, pod);
  expect(tb.error, tb.log).toBeUndefined();
  expect(tb.storage?.workspace).toBe('shared');
  await a.close();
  await expect.poll(async () => (await b.evaluate(() => (window as any).__log() as string)).includes('taken over'), { timeout: 30_000 }).toBe(true);
  await expect.poll(() => bufferedMax(b)).toBe(32 << 20);
  await b.evaluate(() => (window as any).__pod.dispose());
});

// Host processes of a pod in two tabs: only the tab that holds the workspace serves host sessions, so only its
// host processes use it. One of them in a SQLite transaction when that tab closes leaves its lock and journal: the
// next holder's host processes take the lock over (its session is gone, as after a reload) and roll the journal back.
const holder = "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('/workspace/t262.db'); db.exec('CREATE TABLE IF NOT EXISTS t (a); DELETE FROM t; INSERT INTO t VALUES (1)'); db.exec('BEGIN IMMEDIATE'); db.exec('INSERT INTO t VALUES (2)'); console.log('holding ' + require('fs').readlinkSync('/workspace/t262.db.lock')); setInterval(() => {}, 1000);";
const writer = "const { DatabaseSync } = require('node:sqlite'); const t0 = Date.now(); const d = new DatabaseSync('/workspace/t262.db', { timeout: Number(process.argv[1]) }); try { d.exec('INSERT INTO t VALUES (3)'); console.log('write ok ' + d.prepare('SELECT group_concat(a) v FROM t').get().v + ' ' + (Date.now() - t0)); } catch (e) { console.log('write error ' + e.message + ' ' + (Date.now() - t0)); } d.close();";

test('host processes of two tabs: a lock the holder\'s process left when it closed is taken over by the next holder\'s', async ({ context, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  const pod = `e2e-tabs-locks-${browserName}-${Date.now()}`;
  const a = await context.newPage();
  const ta = await open(a, pod, '&host=1');
  expect(ta.error, ta.log).toBeUndefined();
  const b = await context.newPage();
  const tb = await open(b, pod, '&host=1');
  expect(tb.error, tb.log).toBeUndefined();
  expect(tb.storage?.workspace).toBe('shared');
  // A host process of A in a write transaction (BEGIN IMMEDIATE, a row not committed), running on.
  const held = await a.evaluate(async (code) => {
    const p = (window as any).__pod.spawn('node', ['-e', code], { stdin: '' });
    const reader = p.stdout.getReader();
    let text = '';
    while (!text.includes('\n')) {
      const { value, done } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    return { runner: p.runner as string, text: text.trim() };
  }, holder);
  expect(held.runner).toBe('host');
  expect(held.text).toMatch(/^holding \d+\.0\.[0-9a-f]+\./);
  await b.waitForTimeout(1500); // synced by A (every second)

  // A closes: B takes the workspace over, then the lock A's process left.
  const closed = Date.now();
  await a.close();
  const bLog = () => b.evaluate(() => (window as any).__log() as string);
  await expect.poll(async () => (await bLog()).includes('taken over'), { timeout: 30_000 }).toBe(true);
  const after = await b.evaluate(async (code) => {
    const p = (window as any).__pod.spawn('node', ['-e', code, '10000'], { stdin: '' });
    const [stdout, st] = await Promise.all([new Response(p.stdout).text(), p.exit]);
    return { runner: p.runner as string, code: st.code as number | null, stdout: (stdout as string).trim() };
  }, writer);
  console.log(`[${browserName}] B's write after A closed: ${JSON.stringify(after)}, ${Date.now() - closed} ms after the close`);
  expect(after.runner).toBe('host');
  // A's row 2 rolled back, B's 3 written, within 5 s of its start.
  const m = /^write ok 1,3 (\d+)$/.exec(after.stdout);
  expect(m, after.stdout).not.toBeNull();
  expect(Number(m![1])).toBeLessThanOrEqual(5000);
  expect(await b.evaluate(() => (window as any).__sh('ls /workspace | grep t262'))).toBe('t262.db');
  await b.evaluate(() => (window as any).__pod.dispose());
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
const fsMemory = (page: Page) => page.evaluate(() => (window as any).__fsStats().then((s: { wasmBytes: number }) => s.wasmBytes) as Promise<number>);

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
  expect(tb.storage).toEqual({ data: 'locked', workspace: 'shared', fresh: false });
  expect(await sh(b, 'cat /workspace/a.txt')).toBe('from page a');
  // B's own data disk (the overlay's upper layer): 32 MiB written, read back.
  const before = await fsMemory(b);
  expect(await sh(b, 'dd if=/dev/urandom of=/var/big bs=1M count=32 2>/dev/null && md5sum /var/big > /tmp/big.md5 && sync && echo 3 > /proc/sys/vm/drop_caches && md5sum /var/big | cmp - /tmp/big.md5 && wc -c < /var/big')).toBe('33554432');
  const after = await fsMemory(b);
  console.log(browserName, `second tab's FS Worker: ${(before / 2 ** 20).toFixed(0)} MiB of wasm memory, ${(after / 2 ** 20).toFixed(0)} MiB after 32 MiB written`);
  expect(after).toBeLessThan(512 * 2 ** 20);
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
  console.log(browserName, `FS Worker with a 2 GiB disk in memory: ${(before / 2 ** 20).toFixed(0)} MiB of wasm memory, ${(after / 2 ** 20).toFixed(0)} MiB after 80 MiB written (64 of zeros)`);
  expect(after).toBeLessThan(512 * 2 ** 20);
  await page.evaluate(() => (window as any).__pod.dispose());
});
