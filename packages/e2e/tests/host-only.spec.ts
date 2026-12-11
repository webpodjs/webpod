import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: a host-only pod (docs/design/host-only.md): Pod.boot({ guest: false }) on the real FS Worker, net Worker and
// host-exec's node Worker, no engine. Needs packages/fs-worker/dist, packages/net-worker/dist and packages/host-exec/dist
// (their builds; skipped without them) and the SDK's dist.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

test('a host-only pod: host processes, the workspace, previews, no engine', async ({ page, browserName }) => {
  test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
  test.setTimeout(120_000);
  await page.goto(`/host-only/index.html?pod=host-only-${browserName}-${Date.now()}`);
  const r = await page.evaluate(() => (window as unknown as { __hostOnly: Promise<Record<string, any>> }).__hostOnly);
  expect(r.error, JSON.stringify(r.logs ?? [])).toBeUndefined();
  expect(r.guestState).toBe('none');
  expect(r.status).toEqual({ node: 'on', runners: ['node'] });
  expect(r.hello).toEqual({ code: 0, stdout: 'hello v22.23.5 linux\n', stderr: '' });
  expect(r.fetch).toBe('from host /x');
  expect(r.refused).toBe('ECONNREFUSED');
  expect(r.portOwner).toBe(true);
  expect(r.scan).toMatch(/^lrwx------ 1 root root 64 .* \/proc\/\d+\/fd\/3 -> socket:\[\d+\]$/m);
  expect(r.selfFds).toEqual(expect.arrayContaining([expect.stringMatching(/^0 pipe:\[\d+\]$/), expect.stringMatching(/^1 pipe:\[\d+\]$/)]));
  expect(r.sh).toEqual({ code: 0, stdout: 'a\n2\n/tmp\n' });
  expect(r.missing.code).toBe(127);
  expect(r.missing.stderr).toMatch(/nosuchprogram: not found/);
  expect(r.child).toBe('ENOENT');
  expect(r.git).toMatch(/^UNSUPPORTED: .*git needs the guest/);
  expect(r.needs).toEqual([
    { host: true, argv: ['nosuchprogram', '/workspace'], reason: 'not found on the host' },
    { host: true, argv: ['git', 'status'], reason: 'not found on the host' },
    { host: false, argv: ['git', 'status'], reason: 'not a host program' },
  ]);
  expect(r.childOption).toEqual({ code: 0, stdout: 'ENOENT\nENOENT\nalive\n', stderr: '', needs: ['node option --cpu-prof', 'node option --cpu-prof'] });
  expect(r.tool).toEqual({ runner: 'host', stdout: 'a|b c\n', code: 0 });
  expect(r.toolPwd).toBe('/tmp\n');
  expect(r.toolEnv).toBe('/workspace\n');
  // WEBPOD_HOST_STATS: the FS Worker's time on a process's requests by mount and type ([count, ms]), a WASI program's
  // calls by name.
  const counted = (o: Record<string, [number, number]> | undefined) => !!o && Object.keys(o).length > 0 && Object.values(o).every(([n, ms]) => n > 0 && ms >= 0);
  // (node -e's: busyMs, no argv after node's options)
  const node = r.stats.find((s: { busyMs?: number }) => s.busyMs !== undefined), probe = r.stats.find((s: { argv: string }) => s.argv === 'probe cat /workspace/s.txt');
  expect(counted(node?.server['/workspace']) && counted(node?.server['/root']), JSON.stringify(r.stats)).toBe(true);
  expect(node.p9.types.Twalk).toBeGreaterThan(0);
  expect(counted(probe?.server['/workspace']) && counted(probe?.calls) && probe.calls.fd_read[0] > 0, JSON.stringify(r.stats)).toBe(true);
  // (node-pty's terminal is a host one: host-terminal.spec.ts)
  expect(r.pty).toBe('forked');
  expect(r.etc).toBe('ENOENT');
  expect(r.home).toBe('h');
  expect(r.homeFromPage).toBe('h');
  expect(r.ready).toBe('UNSUPPORTED');
  // A watcher gets a host process's changes in batches (a call per change before: 2000 and 800 of them), without the
  // excluded ones.
  expect(r.watch.created).toBe(1000);
  expect(r.watch.excluded).toBe(0);
  expect(r.watch.calls * 5, JSON.stringify(r.watch)).toBeLessThan(r.watch.events);
  expect(r.watchHome.created).toBe(400);
  expect(r.watchHome.calls * 5, JSON.stringify(r.watchHome)).toBeLessThan(r.watchHome.events);
  // Nothing of an engine or an image was fetched.
  const fetched = (r.resources as { name: string; bytes: number }[]).map((x) => x.name);
  // (host-exec's own chunks, fetched ahead once the page is idle, are no engine's: host-node-prisma-engine.js)
  expect(fetched.filter((n) => !n.startsWith('/host-exec/') && /engine|qemu|erofs|bzImage|initramfs/.test(n))).toEqual([]);
  const total = (r.resources as { bytes: number }[]).reduce((t, x) => t + (x.bytes || 0), 0);
  console.log(`[${browserName}] host-only pod: boot ${r.timing.boot} ms, first output ${r.timing.firstOutput} ms, ${(total / 1e6).toFixed(1)} MB fetched by the page (Workers' own fetches not counted)`);
});
