import { existsSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

// pod.backend.storage.lost (docs/design/storage.md, "Storage the browser cleared"): the app's page notes where a pod
// has storage, and a boot that finds it gone says so, as when Safari's tracking prevention deletes a cross-site
// execution origin's storage. Host-only pods on the real FS Worker, in this page and in the fixture's execution origin,
// their storage wiped where they run. Needs packages/fs-worker/dist and packages/host-exec/dist (skipped without them).
const built = ['../../fs-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

type Storage = { fresh?: boolean; lost?: { since: number; seen: number } };
const call = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as any)[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;

for (const exec of [false, true]) {
  const title = exec ? ' [execution origin]' : '';

  test('pod.backend.storage.lost: the app\'s page notes where the pod has storage; a boot that finds it gone says so' + title, async ({ page, browserName }) => {
    test.skip(!built, 'packages/fs-worker and host-exec are not built');
    test.setTimeout(120_000);
    await page.goto('/pod-storage-lost/index.html' + (exec ? '?exec=1' : ''));
    const id = `e2e-lost-${browserName}-${Date.now()}`;
    const boot = async () => {
      const b = await call<{ storage?: Storage; error?: string; logs?: string }>(page, '__boot', id);
      expect(b.error, b.logs).toBeUndefined();
      return b.storage!;
    };
    const warned = async () => (await call<string>(page, '__logs')).split('\n').filter((l) => l.startsWith(`warn storage: pod ${id} had storage in`));
    // The first boot: every store new; noted in this page's localStorage, under the origin the pod's storage is in.
    let s = await boot();
    expect(s.fresh).toBe(true);
    expect(s.lost).toBeUndefined();
    await call(page, '__write', '/workspace/a.txt', 'from the page');
    await call(page, '__dispose');
    const noted = await call<{ since: number; seen: number } | null>(page, '__registry', id);
    expect(noted).toMatchObject({ since: expect.any(Number), seen: expect.any(Number) });
    // Again: its stores there.
    s = await boot();
    expect(s.fresh).toBe(false);
    expect(s.lost).toBeUndefined();
    expect(await call(page, '__read', '/workspace/a.txt')).toBe('from the page');
    await call(page, '__dispose');
    // Its storage gone where it runs: this page's origin, or the execution origin's partition, from a frame there. That
    // origin notes nothing of its own: its storage is what goes.
    const wiped = await call<{ stores: string[]; notes: string[] }>(page, '__wipe', id);
    expect(wiped.stores).toEqual(expect.arrayContaining(['webpod-ws', 'webpod-home']));
    if (exec) expect(wiped.notes).toEqual([]);
    s = await boot();
    expect(s.fresh).toBe(true);
    expect(s.lost?.since).toBe(noted!.since);
    expect(s.lost!.seen).toBeGreaterThanOrEqual(noted!.seen);
    expect(await warned()).toHaveLength(1);
    expect(await call(page, '__read', '/workspace/a.txt')).toBe('ENOENT');
    await call(page, '__dispose');
    // Its new storage from then on.
    s = await boot();
    expect(s.fresh).toBe(false);
    expect(s.lost).toBeUndefined();
    expect(await warned()).toHaveLength(1);
    await call(page, '__dispose');
    expect((await call<{ since: number } | null>(page, '__registry', id))?.since).toBeGreaterThan(noted!.since);
  });
}
