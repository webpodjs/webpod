import type { Frame } from '@playwright/test';
import { test, expect, type Page } from './fixtures';

// WebKit gives a cross-origin frame a tenth of the top origin's quota (Playwright's WPE: 100 MB,
// Safari and iOS: GBs), so a pod there fills its origin. A full origin is ENOSPC, in the guest and
// for the page, not EIO; many small files, as npm extracts them, end with ENOSPC instead of waiting
// for good;
// then the workspace still works. Staged like pod-boot (scripts/stage-pod.sh).
const enabled = !!process.env.WEBPOD_E2E_POD;

async function podFrame(page: Page, pod: string): Promise<Frame> {
  await page.goto(`/pod-frame/index.html?pod=${pod}`);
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
