import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

// A host-only pod opened in two tabs at the same moment (WebDSH's two tabs): its stores are one tab's, all of them or
// none. One tab holds the workspace and $HOME, in OPFS, and runs host processes; the other is served the workspace by it
// (shareTabs) and runs none (HELD_BY_ANOTHER_TAB). Before 0.8.1 the two FS Workers' probes of OPFS refused each other
// now and then (about one in four in Chromium): one tab's workspace went to memory ("no-opfs") while the other's $HOME
// did ("in memory (locked)"), and both ran a Host on storage partly in memory. Needs packages/fs-worker/dist,
// packages/net-worker/dist and packages/host-exec/dist (their builds; skipped without them) and the SDK's dist.
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));
type Tab = { storage?: { data: string; workspace: string }; status?: { node: string; reason?: string }; home?: string | null; logs: string[]; error?: string };

test('a host-only pod in two tabs at once: one holds the workspace and $HOME, the other is served by it (8 times)', async ({ context, browserName }) => {
  test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
  test.setTimeout(300_000);
  for (let i = 0; i < 8; i++) {
    const pod = `e2e-host-tabs-${browserName}-${Date.now()}-${i}`;
    const pages = [await context.newPage(), await context.newPage()];
    const tabs = await Promise.all(pages.map(async (p) => {
      await p.goto(`/host-tabs/index.html?pod=${pod}`);
      return p.evaluate(() => (window as unknown as { __tab: Promise<Tab> }).__tab);
    }));
    const said = JSON.stringify(tabs);
    for (const t of tabs) expect(t.error, said).toBeUndefined();
    const holders = tabs.filter((t) => t.status?.node === 'on');
    expect(holders.length, said).toBe(1);
    const [holder] = holders, other = tabs.find((t) => t !== holder)!;
    expect(holder.storage?.workspace, said).toBe('');
    expect(holder.home, said).toBe('home written');
    expect(other.storage?.workspace, said).toBe('shared');
    expect(other.status, said).toEqual({ node: 'unavailable', reason: expect.stringMatching(/^another tab of this pod holds its workspace/), runners: [] });
    // nothing of either in memory but the other tab's own (its served workspace)
    for (const t of tabs) expect(t.logs.filter((l) => /no-opfs|in memory \(locked\)|OPFS sync access handles\) does not work/.test(l)), said).toEqual([]);
    expect(holder.logs.filter((l) => /webpod-home: in memory/.test(l)), said).toEqual([]);
    for (const p of pages) await p.close();
  }
});
