import { existsSync } from 'node:fs';
import type { Frame } from '@playwright/test';
import { test, expect, type Page } from './fixtures';

// WebKit gives a cross-origin frame a tenth of the top origin's quota (Playwright's WPE: 100 MB,
// Safari and iOS: GBs), so a pod there fills its origin. A full origin is ENOSPC, in the guest and
// for the page, not EIO; many small files, as npm extracts them, end with ENOSPC instead of waiting
// for good;
// then the workspace still works. Staged like pod-boot (scripts/stage-pod.sh).
const enabled = !!process.env.WEBPOD_E2E_POD;
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));

async function podFrame(page: Page, pod: string, query = ''): Promise<Frame> {
  await page.goto(`/pod-frame/index.html?pod=${pod}${query}`);
  let frame: Frame | undefined;
  await expect.poll(() => (frame = page.frames().find((f) => f.url().includes('/cross-origin/pod-live/'))) !== undefined).toBe(true);
  const ready = await frame!.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  return frame!;
}

test('a full storage quota in a cross-origin frame is ENOSPC, many small files too (WebKit)', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(browserName !== 'webkit', 'only WebKit has a quota small enough to fill here');
  test.setTimeout(300_000);
  const frame = await podFrame(page, `e2e-quota-${Date.now()}`);
  const sh = (cmd: string, ms: number) =>
    frame.evaluate(([cmd, ms]) => Promise.race([(window as any).__sh(cmd), new Promise((res) => setTimeout(() => res(`TIMEOUT after ${ms} ms`), ms as number))]) as Promise<string>, [cmd, ms] as const);
  const guest = await sh('dd if=/dev/urandom of=/workspace/big bs=1M count=160 2>&1; echo exit=$?; ls -l /workspace/big; rm -f /workspace/big', 120_000);
  console.log('guest dd:', guest);
  expect(guest).toMatch(/No space left on device/);
  const pageWrite = await frame.evaluate(async () => {
    const pod = (window as any).__pod;
    const chunk = new Uint8Array(1 << 20);
    crypto.getRandomValues(chunk.subarray(0, 65536));
    let n = 0;
    const body = new ReadableStream({ pull: (c) => (++n > 160 ? c.close() : c.enqueue(chunk.slice())) });
    return pod.fs.writeFile('/workspace/big2', body).then(() => 'written', (e: { code?: string; message?: string }) => `${e.code}: ${e.message}`);
  });
  console.log('page write:', pageWrite);
  expect(pageWrite).toMatch(/^ENOSPC/);
  // The origin full, the root image's chunk cache cannot keep what the guest reads of it for the first time: those
  // reads are served all the same, and the FS Worker answers on (it panicked where a new entry was refused).
  // I/O errors of the root image's disk (serial webpod-root) while it reads: the data disk's own write-backs of the full
  // origin get theirs (what has to be kept fails), and are not counted.
  const root = await sh('r=$(for d in /sys/block/vd*; do [ "$(cat $d/serial 2>/dev/null)" = webpod-root ] && echo ${d##*/}; done); n() { dmesg | grep -ci "i/o error, dev $r"; }; before=$(n); cat $(find /usr /lib /bin /sbin -xdev -type f -size +16k 2>/dev/null) | wc -c; echo exit=$?; echo "dev=$r new=$(($(n) - before))"', 120_000);
  console.log('root reads while full:', root.replace(/\n/g, ' '));
  expect(root).toMatch(/^\d+\nexit=0\ndev=vd[a-z] new=0$/);
  expect(Number(root.split('\n')[0])).toBeGreaterThan(1 << 20);
  const t0 = Date.now();
  const loop = await sh('mkdir -p /workspace/g; i=0; while [ $i -lt 3000 ]; do dd if=/dev/zero of=/workspace/g/f$i bs=65536 count=1 2>/tmp/dd.err || { echo "failed at $i: $(grep -v records /tmp/dd.err)"; break; }; i=$((i+1)); done; echo "end $i"', 150_000);
  console.log(`small files: ${loop} (${Date.now() - t0} ms)`);
  expect(loop).toMatch(/failed at \d+: .*No space left on device/);
  const rm = await sh('rm -rf /workspace/g /workspace/big2 && echo removed', 60_000);
  expect(rm).toBe('removed');
  const again = await sh('dd if=/dev/zero of=/workspace/after bs=65536 count=1 conv=fsync 2>&1 | grep -v records; ls -l /workspace/after | cut -c1-40', 60_000);
  console.log('write after rm:', again);
  expect(again).toMatch(/65536/);
  // The image chunk cache gives way to the pod's files: for a while after an ENOSPC it keeps no new chunk, so
  // the guest reading its root image afresh does not take the room the rm freed (0.3.1: it did, and this write
  // failed), and what it holds goes first when a write finds the origin full.
  const reread = await sh('sync; echo 3 > /proc/sys/vm/drop_caches; cat $(find /usr /lib -xdev -type f -size +16k 2>/dev/null) | wc -c', 120_000);
  console.log('root read again:', reread.trim());
  const more = await sh('dd if=/dev/urandom of=/workspace/after2 bs=1M count=16 conv=fsync 2>&1 | grep -v records; ls -l /workspace/after2 | cut -c1-40; rm -f /workspace/after2', 120_000);
  console.log('16 MiB after the rm and the reads:', more);
  expect(more).toMatch(/16777216/);
  await frame.evaluate(() => (window as any).__pod.dispose());
});

//: on an origin the guest filled, a host process writing in $HOME (webpod-home, the same origin) gets ENOSPC and
// exits at once. The files it wrote whose objects cannot be made fail the share's periodic sync, which warns once (it
// warned every second, and made those objects again each time) and succeeds again once rm made room; writes in $HOME
// work then.
const HOME_WRITES = `
const fs = require("fs"), t0 = performance.now(), codes = {};
const count = (k) => (codes[k] = (codes[k] || 0) + 1);
fs.mkdirSync("/root/fill", { recursive: true });
for (let i = 0; i < 40; i++) { try { fs.writeFileSync("/root/fill/s" + i, Buffer.alloc(100000, 2)); count("ok"); } catch (e) { count(e.code); } }
let left = 20;
for (let i = 0; i < 20; i++) {
  const ws = fs.createWriteStream("/root/fill/w" + i);
  let err = "ok";
  ws.on("error", (e) => (err = e.code));
  ws.on("close", () => { count(err); if (--left === 0) console.log(JSON.stringify({ codes, ms: Math.round(performance.now() - t0) })); });
  for (let o = 0; o < 200000; o += 16384) ws.write(Buffer.alloc(16384, 3));
  ws.end();
}
`;
const HOME_AFTER = `
const fs = require("fs");
fs.writeFileSync("/root/after", Buffer.alloc(1 << 20, 5));
const fd = fs.openSync("/root/after", "r+");
fs.fsyncSync(fd);
fs.closeSync(fd);
console.log(fs.statSync("/root/after").size);
`;

test('a full origin: a host process writing in $HOME gets ENOSPC and exits; its share\'s sync warns once, recovers (WebKit)', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(browserName !== 'webkit', 'only WebKit has a quota small enough to fill here');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(300_000);
  const frame = await podFrame(page, `e2e-quota-home-${Date.now()}`, '&host=1&shares=1');
  const sh = (cmd: string) => frame.evaluate((cmd) => (window as any).__sh(cmd), cmd) as Promise<string>;
  const node = (script: string) =>
    frame.evaluate(async (script) => {
      const t0 = Date.now();
      const p = (window as any).__pod.spawn('node', ['-e', script], { stdin: '' });
      const td = new TextDecoder();
      let out = '';
      const read = async (s: ReadableStream<Uint8Array>) => { for await (const c of s as any) out += td.decode(c); };
      const [st] = await Promise.all([p.exit, read(p.stdout), read(p.stderr)]);
      return { code: st.code as number, runner: p.runner as string, out: out.trim(), ms: Date.now() - t0 };
    }, script);
  const log = () => frame.evaluate(() => document.getElementById('out')!.textContent ?? '');
  const syncWarnings = (text: string) => text.split('\n').filter((l) => /^\[fs warn\] webpod-home sync: /.test(l));
  // (files of 1 MiB, each synced: their objects made, until there is no room for one)
  const filled = await sh('mkdir -p /workspace/m; i=0; while dd if=/dev/zero of=/workspace/m/f$i bs=1M count=1 conv=fsync 2>/dev/null; do i=$((i+1)); done; echo $i');
  console.log(`guest: ${filled} files of 1 MiB until ENOSPC`);
  expect(Number(filled)).toBeGreaterThan(10);
  const wrote = await node(HOME_WRITES);
  console.log(`host writes in $HOME: ${JSON.stringify(wrote)}`);
  expect(wrote.runner).toBe('host');
  expect(wrote.code, wrote.out).toBe(0);
  expect(Object.keys(JSON.parse(wrote.out).codes)).toContain('ENOSPC');
  expect(wrote.ms).toBeLessThan(60_000);
  const at = (await log()).length;
  await page.waitForTimeout(20_000);
  const warned = syncWarnings((await log()).slice(at));
  console.log(`webpod-home sync warnings: ${syncWarnings(await log()).length}, ${warned.length} in the 20 s after the exit`);
  expect(warned.length).toBeLessThanOrEqual(1);
  expect(await sh('rm -rf /workspace/m /root/fill && echo removed')).toBe('removed');
  const after = await node(HOME_AFTER);
  expect(after.code, after.out).toBe(0);
  expect(after.out).toBe(String(1 << 20));
  if (syncWarnings(await log()).length) await expect.poll(async () => (await log()).includes('[fs info] webpod-home sync: ok again'), { timeout: 15_000 }).toBe(true);
  await frame.evaluate(() => (window as any).__pod.dispose());
});

//: a host process fills $HOME with files kept in the log (10 KB) and files with objects, and the page reloads. On
// the full origin the new page's stores opened in memory (the OPFS probe makes a new file, which WebKit refuses there):
// $HOME empty to its processes. And an rm failed with ENOSPC: an unlink is a record in the store's metadata log, whose
// file WebKit charges the power of two above its last byte, in a new page its size: `rm -rf` could remove nothing.
// Now a full origin's stores open from it, and the log keeps room after its records, made while the origin has room:
// after the reload the files are there, the rm works, a write after it too.
const FILL_HOME = `
const fs = require("fs"), out = {}, codes = {};
const count = (k) => (codes[k] = (codes[k] || 0) + 1);
fs.mkdirSync("/root/fill", { recursive: true });
const fd = fs.openSync("/root/fill/big", "w"), buf = Buffer.alloc(1 << 20, 1);
try { for (;;) fs.writeSync(fd, buf); } catch (e) { out.big = e.code; }
try { fs.closeSync(fd); } catch {}
const put = (name, n) => { try { fs.writeFileSync("/root/fill/" + name, Buffer.alloc(n, 2)); count("ok"); } catch (e) { count(e.code); } };
for (let i = 0; i < 100; i++) put("s" + i, 10000);
for (let i = 0; i < 20; i++) put("m" + i, 300000);
const all = (n, start) => new Promise((done) => { let left = n; for (let i = 0; i < n; i++) start(i, (k) => { count(k); if (--left === 0) done(); }); });
(async () => {
  await all(100, (i, end) => fs.writeFile("/root/fill/a" + i, Buffer.alloc(10000, 3), (e) => end(e ? e.code : "ok")));
  await all(50, (i, end) => {
    const ws = fs.createWriteStream("/root/fill/w" + i);
    let err = "ok";
    ws.on("error", (e) => (err = e.code));
    ws.on("close", () => end(err));
    for (let o = 0; o < 200000; o += 16384) ws.write(Buffer.alloc(16384, 4));
    ws.end();
  });
  try { fs.fsyncSync(fs.openSync("/root/fill/s0", "r+")); } catch {}
  out.codes = codes;
  console.log(JSON.stringify(out));
})();
`;

test('a full origin, then a reload: rm -rf in $HOME works, and a write after it (WebKit)', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(browserName !== 'webkit', 'only WebKit has a quota small enough to fill here');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(300_000);
  const pod = `e2e-quota-rm-${Date.now()}`;
  let frame = await podFrame(page, pod, '&host=1&shares=1');
  const node = (script: string) =>
    frame.evaluate(async (script) => {
      const p = (window as any).__pod.spawn('node', ['-e', script], { stdin: '' });
      const td = new TextDecoder();
      let out = '';
      const read = async (s: ReadableStream<Uint8Array>) => { for await (const c of s as any) out += td.decode(c); };
      const [st] = await Promise.all([p.exit, read(p.stdout), read(p.stderr)]);
      return { code: st.code as number, out: out.trim() };
    }, script);
  const fill = await node(FILL_HOME);
  console.log(`fill: ${fill.out.split('\n').pop()}`);
  expect(fill.code, fill.out).toBe(0);
  expect(JSON.parse(fill.out.split('\n').pop()!).big).toBe('ENOSPC');
  // (the objects of the files closed last made by then, all of it synced)
  await page.waitForTimeout(5_000);
  await frame.evaluate(() => (window as any).__pod.dispose());
  // A reload: the same pod, its stores opened again on the full origin.
  frame = await podFrame(page, pod, '&host=1&shares=1');
  const rm = await node("require('fs').rmSync('/root/fill', { recursive: true }); console.log('removed')");
  console.log(`rm after the reload: ${rm.out.split('\n')[0]}`);
  expect(rm.code, rm.out).toBe(0);
  expect(rm.out).toBe('removed');
  const write = "const fs = require('fs'); fs.writeFileSync('/root/after', Buffer.alloc(1 << 20, 5)); const fd = fs.openSync('/root/after', 'r+'); fs.fsyncSync(fd); fs.closeSync(fd); console.log(fs.statSync('/root/after').size, fs.existsSync('/root/fill'))";
  expect((await node(write)).out).toBe(`${1 << 20} false`);
  await frame.evaluate(() => (window as any).__pod.dispose());
});
