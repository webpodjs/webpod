import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: FIFOs between host processes (host-exec's src/fifo.js) in a host-only pod. Needs packages/fs-worker/dist,
// packages/net-worker/dist and packages/host-exec/dist (skipped without them) and the SDK's dist.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

test('host processes: FIFOs, as Linux has them', async ({ page, browserName }) => {
  test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
  test.setTimeout(120_000);
  await page.goto(`/host-fifo/index.html?pod=host-fifo-${browserName}-${Date.now()}`);
  const r = await page.evaluate(() => (window as unknown as { __hostFifo: Promise<Record<string, any>> }).__hostFifo);
  expect(r.error, JSON.stringify(r.logs ?? [])).toBeUndefined();
  expect(r.make).toEqual({ code: 0, stdout: 'fifo\n600\n', stderr: "mkfifo: can't create fifo 'f': File exists\n" });
  expect(r.builtins).toEqual({ code: 0, stdout: 'hello\n', stderr: '' });
  expect(r.nodeWrites).toEqual({ code: 0, stdout: 'from node\n', stderr: '' });
  expect(r.nodeReads).toEqual({ code: 0, stdout: 'to node\n', stderr: '' });
  // (each 25 times: the race of a reader's open with a writer that goes on at once)
  expect(r.race).toEqual({ reads: 25, writes: 25 });
  expect(r.nodeToNode).toEqual({ writer: 0, reader: JSON.stringify('line 0\nline 1\nline 2\n') });
  expect(r.stdin).toEqual({ code: 0, stdout: 'piped\n', stderr: '' });
  expect(r.stdout).toEqual({ code: 0, stdout: 'out of node\n', stderr: '' });
  expect(JSON.parse(r.nonblock)).toEqual({ w: 'ENXIO', read: 0, self: 1, epipe: 'EPIPE', stat: true });
  expect(r.after).toEqual({ code: 0, stdout: 'still\nagain\n', stderr: '' });
});
