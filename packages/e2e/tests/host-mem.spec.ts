import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: pod.hostExec._memReport() (a debugging aid) with host-exec's real node Worker (fixtures/sdk-host-mem): a
// process's wasm Memories with their limits, sizes and makers, the page's buffers for its Worker, the pre-warmed
// Worker's. Needs packages/host-exec/dist (skipped without it) and the SDK's dist.
const built = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));
const PAGE = 65536;

test('hostExec._memReport lists a host process\'s wasm Memories', async ({ page, browserName }) => {
  test.skip(!built, 'packages/host-exec/dist is not built');
  await page.goto('/sdk-host-mem/index.html');
  const r = await page.evaluate(() => (window as unknown as { __hostMem: Promise<Record<string, any>> }).__hostMem);
  expect(r.error).toBeUndefined();
  expect(r.stdout).toBe('ready\n' + [16, 6, 3, 8].map((n) => n * PAGE).join(' ') + '\n');
  const proc = r.report.workers.find((w: { pid?: number }) => w.pid === r.pid);
  expect(proc.stuck).toBeUndefined();
  expect(proc.argv.slice(1)).toEqual(['mem.js']);
  // (the stack names who made a memory: the package, else the script; on WebKit not a package's, whose code has no
  // location in its stacks: host-exec's stack-trace.js maps only the project's own modules, loaded as blob: scripts)
  const label = (l: string) => (browserName === 'webkit' && !l.startsWith('/') ? null : l);
  const mine = proc.memories.map((m: Record<string, unknown>) => ({ ...m }));
  expect(mine).toEqual([
    { label: label('memlib'), origin: 'new', shared: false, initial: 8 * PAGE, maximum: 8 * PAGE, bytes: 8 * PAGE },
    { label: label('/workspace/m/mem.js'), origin: 'new', shared: true, initial: 16 * PAGE, maximum: 256 * PAGE, bytes: 16 * PAGE },
    { label: label('/workspace/m/mem.js'), origin: 'new', shared: false, initial: 4 * PAGE, maximum: null, bytes: 6 * PAGE },
    { label: label('/workspace/m/mem.js'), origin: 'instance', shared: false, initial: 3 * PAGE, maximum: 5 * PAGE, bytes: 3 * PAGE },
  ]);
  // (no engine has performance.memory in a Worker)
  expect(proc.heap === null || proc.heap.used > 0).toBe(true);
  expect(proc.buffers.ctl).toBeGreaterThan(0);
  expect(r.report.workers.some((w: { warm?: boolean }) => w.warm)).toBe(true);
  expect(r.report.totals.wasm.count).toBeGreaterThanOrEqual(4);
  expect(r.report.totals.wasm.shared.count).toBeGreaterThanOrEqual(1);
});
