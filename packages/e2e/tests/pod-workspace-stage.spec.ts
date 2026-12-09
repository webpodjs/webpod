import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

// Pod.boot({ waitFor: "workspace" }) (docs/design/staged-boot.md): the workspace in pod.fs before the host stage (the net
// Worker, host processes) is done, in this page and in the fixture's execution origin. A host-only pod on the real FS
// Worker, net Worker and host-exec's node Worker. Needs their builds (skipped without them) and the SDK's dist.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

type Stage = Record<string, any>;

for (const exec of [false, true]) {
  const title = exec ? ' [execution origin]' : '';
  const query = exec ? '?exec=1' : '';

  test('waitFor: workspace: pod.fs and a recursive watch at once, a host process once the host stage is done' + title, async ({ page }) => {
    test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
    test.setTimeout(120_000);
    await page.goto('/pod-workspace-stage/index.html' + query);
    const r = await page.evaluate(() => (window as any).__stage()) as Stage;
    expect(r.boot, JSON.stringify(r.logs ?? [])).toBeUndefined();
    expect(r.error).toBeUndefined();
    // (in this page the host stage is not done when Pod.boot resolves; in an execution origin it may be by the reply)
    if (!exec) expect(r.status).toBe('starting');
    expect(r.read).toBe('from the page');
    expect(r.host).toBe('ready');
    expect(r.statusAfter).toBe('on');
    expect(r.node).toMatchObject({ code: 0, stdout: 'v22.23.5\n', runner: 'host' });
    expect(r.hostFile).toBe('from node');
    expect(r.seen).toEqual(expect.arrayContaining(['/workspace/sub/page.txt', '/workspace/sub/host.txt']));
    if (!exec) expect(r.timeline).toEqual(['workspace ready', 'host ready']);
  });

  test('waitFor: workspace, the net Worker does not load: ready.host and the host process reject, the workspace goes on' + title, async ({ page }) => {
    test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
    test.setTimeout(120_000);
    await page.goto('/pod-workspace-stage/index.html' + query);
    const r = await page.evaluate(() => (window as any).__stage({ netUrl: '/pkg/net-worker/dist/missing.js' })) as Stage;
    expect(r.boot, JSON.stringify(r.logs ?? [])).toBeUndefined();
    expect(r.read).toBe('from the page');
    expect(r.host.code).toBe('ENGINE_UNAVAILABLE');
    expect(r.error.code).toBe('ENGINE_UNAVAILABLE');
    expect(r.after).toBe('from the page');
    // waitFor: host: the boot itself rejects.
    const h = await page.evaluate(() => (window as any).__stage({ waitFor: 'host', netUrl: '/pkg/net-worker/dist/missing.js' })) as Stage;
    expect(h.boot.code).toBe('ENGINE_UNAVAILABLE');
  });
}
