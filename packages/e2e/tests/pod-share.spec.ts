import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: pod.share() and Pod.attach() (docs/design/pod-share.md): a host-only pod shared with an iframe of its page and with a
// window it opens, in the page and in the fixture's execution origin. Needs packages/fs-worker, net-worker and
// host-exec's builds (skipped without them) and the SDK's dist.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

for (const exec of [false, true]) {
  test(`pod.share: another page drives the pod${exec ? ' (execution origin)' : ''}`, async ({ page }) => {
    test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
    test.setTimeout(150_000);
    await page.goto(`/pod-share/index.html${exec ? '?exec=1' : ''}`);
    const r = await page.evaluate(() => (window as unknown as { __share: () => Promise<Record<string, any>> }).__share());
    console.log('pod-share', JSON.stringify({ removedHup: r.removedHup, iframeHup: r.iframeHup, attachMs: [r.iframe?.attachMs, r.opener?.attachMs] }));
    expect(r.boot, JSON.stringify(r.logs)).toBeUndefined();
    expect(r.error, JSON.stringify(r.logs)).toBeUndefined();
    // The iframe: the sharer's files, its own writes seen by the sharer, host processes, a server it reaches.
    expect(r.iframe).toMatchObject({ attached: true, guestState: 'none', node: 'on', read: "the sharer's", exec: { code: 0, stdout: true }, fetch: 'served /a', listening: true });
    expect(r.iframe.error).toBeUndefined();
    expect(r.fromAttached).toBe("the attached page's");
    expect(r.states).toEqual(['waiting', 'attach', 'detach']);
    // Its process got SIGHUP when it detached, and when the second iframe went away without detaching.
    expect(r.iframeHup.text).toBe('hup');
    expect(r.removed.error).toBeUndefined();
    expect(r.removedHup.text, JSON.stringify(r.removedHup)).toBe('hup');
    expect(r.removedState).toBe('detached');
    // A window it opened: the port over window.opener's postMessage.
    expect(r.opener).toMatchObject({ attached: true, read: "the sharer's", exec: { code: 0, stdout: true }, fetch: 'served /a' });
    expect(r.opener.error).toBeUndefined();
    // Revoked: the attached page's calls fail.
    expect(r.revoked.afterRevoke).toBe('DISPOSED');
  });
}

for (const exec of [false, true]) {
  test(`pod.share: the back/forward cache${exec ? ' (execution origin)' : ''}`, async ({ page, browserName }) => {
    test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
    test.skip(browserName !== 'chromium', 'synthetic page transitions: the same in each engine');
    test.setTimeout(120_000);
    await page.goto(`/pod-share/index.html${exec ? '?exec=1' : ''}`);
    const r = await page.evaluate(() => (window as unknown as { __shareBfcache: () => Promise<Record<string, any>> }).__shareBfcache());
    expect(r.error).toBeUndefined();
    expect(r.attached.error).toBeUndefined();
    // The attached page going in detaches: its process got SIGHUP; back, its pod is released (disposed).
    expect(r.hup.text).toBe('hup');
    expect(r.released).toEqual({ reason: 'back-forward-cache', disposed: true });
    if (!exec) {
      // The sharing page going in ends its shares: the attached page's pod is disposed.
      expect(r.shareState).toBe('detached');
      expect(r.afterSharerCached).toBe('DISPOSED');
    }
  });
}
