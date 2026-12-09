import { existsSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

// Pod.listStorage and Pod.deleteStorage (docs/design/storage.md, "Deleting a pod's storage"): host-only pods on the
// real FS Worker (its workspace and home share), in this page and in the fixture's execution origin. The data disk,
// snapshot store, pod CA and IndexedDB fallback of a pod with an engine are made by the fixture in the page's origin.
// Needs packages/fs-worker/dist and packages/host-exec/dist (skipped without them).
const built = ['../../fs-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

type Info = { id: string; inUse: boolean; bytes?: number };
const call = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as any)[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;
const mine = (list: Info[] | { error: string }, id: string) => (Array.isArray(list) ? list.find((p) => p.id === id) : list);
type Storage = { fresh?: boolean; lost?: { since: number; seen: number } };

for (const exec of [false, true]) {
  const title = exec ? ' [execution origin]' : '';
  const query = exec ? '?exec=1' : '';

  test('Pod.deleteStorage: the pod\'s stores go, the next boot is a first one; Pod.listStorage' + title, async ({ page, browserName }) => {
    test.skip(!built, 'packages/fs-worker and host-exec are not built');
    test.setTimeout(120_000);
    await page.goto('/pod-storage/index.html' + query);
    const id = `e2e-storage-${browserName}-${Date.now()}`;
    const booted = await call<{ error?: string; logs?: string }>(page, '__boot', id);
    expect(booted.error, booted.logs).toBeUndefined();
    expect(await call(page, '__write')).toBe(0);
    // In use while booted: listed so, and not deleted.
    expect(mine(await call(page, '__list', false), id)).toEqual({ id, inUse: true });
    const busy = await call<{ error: string; message: string }>(page, '__delete', id);
    expect(busy.error).toBe('EBUSY');
    expect(busy.message).toMatch(/is in use/);
    await call(page, '__dispose');
    const listed = mine(await call(page, '__list', true), id) as Info;
    expect(listed).toMatchObject({ id, inUse: false });
    expect(listed.bytes).toBeGreaterThan(100000);
    if (!exec) await call(page, '__seed', id);
    const { removed } = await call<{ removed: string[] }>(page, '__delete', id);
    const expected = [`webpod-ws/${id}`, `webpod-home/${id}`];
    if (!exec) expected.push(`webpod-pods/${id}`, `webpod-snapshots/${id}`, `webpod-net/${id}.ca.pem`, `indexedDB webpod-pod-${id}`);
    expect(removed).toEqual(expect.arrayContaining(expected));
    expect(mine(await call(page, '__list', false), id)).toBeUndefined();
    // The origin's shared chunks stay (the FS Worker's sweep removes those no pod refers to).
    if (!exec) expect(await call(page, '__stores', id)).toEqual(['webpod-snapshot-chunks']);
    // Again: nothing to remove.
    expect(await call(page, '__delete', id)).toEqual({ removed: [] });
    // The next boot of the id starts empty.
    expect((await call<{ error?: string }>(page, '__boot', id)).error).toBeUndefined();
    expect(await call(page, '__read', '/workspace/a.txt')).toBe('ENOENT');
    expect(await call(page, '__read', '/root/b.txt')).toBe('ENOENT');
    await call(page, '__dispose');
    await call(page, '__delete', id);
    // A frame opened for the call alone goes after it.
    if (exec) await expect.poll(() => call(page, '__frames')).toBe(0);
  });

  test('Pod.deleteStorage: EBUSY while another tab has the pod, wait: true until it closes, abort' + title, async ({ context, browserName }) => {
    test.skip(!built, 'packages/fs-worker and host-exec are not built');
    test.setTimeout(120_000);
    const a = await context.newPage();
    const b = await context.newPage();
    await a.goto('/pod-storage/index.html' + query);
    await b.goto('/pod-storage/index.html' + query);
    const id = `e2e-storage-tabs-${browserName}-${Date.now()}`;
    const booted = await call<{ error?: string; logs?: string }>(a, '__boot', id);
    expect(booted.error, booted.logs).toBeUndefined();
    expect(await call(a, '__write')).toBe(0);
    const busy = await call<{ error: string; message: string }>(b, '__delete', id);
    expect(busy.error).toBe('EBUSY');
    expect(busy.message).toMatch(new RegExp(`webpod:(pod|ws):${id}`));
    expect(mine(await call(b, '__list', false), id)).toEqual({ id, inUse: true });
    expect(await call(b, '__deleteAborted', id)).toMatchObject({ error: 'ABORTED' });
    await call(b, '__deleteWaiting', id);
    await b.waitForTimeout(300);
    // Still there while A has it.
    expect(await call(a, '__read', '/workspace/a.txt')).toBe('from the page');
    await call(a, '__dispose');
    const waited = await call<{ removed?: string[]; error?: string }>(b, '__waited');
    expect(waited.removed).toEqual(expect.arrayContaining([`webpod-ws/${id}`, `webpod-home/${id}`]));
    expect(mine(await call(a, '__list', false), id)).toBeUndefined();
  });

  test('pod.backend.storage.lost: the app\'s page notes where the pod has storage; a boot that finds it gone says so' + title, async ({ page, browserName }) => {
    test.skip(!built, 'packages/fs-worker and host-exec are not built');
    test.setTimeout(120_000);
    await page.goto('/pod-storage/index.html' + query);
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
    expect(await call(page, '__write')).toBe(0);
    await call(page, '__dispose');
    const noted = await call<{ since: number; seen: number } | null>(page, '__registry', id);
    expect(noted).toMatchObject({ since: expect.any(Number), seen: expect.any(Number) });
    // Again: its stores there.
    s = await boot();
    expect(s.fresh).toBe(false);
    expect(s.lost).toBeUndefined();
    expect(await call(page, '__read', '/workspace/a.txt')).toBe('from the page');
    await call(page, '__dispose');
    // Its storage gone where it runs (as Safari clears a cross-site execution origin's): this page's origin, or the
    // execution origin's partition, from a frame there. That origin notes nothing of its own: its storage is what goes.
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
    // Pod.deleteStorage forgets it.
    expect((await call<{ removed: string[] }>(page, '__delete', id)).removed).toEqual(expect.arrayContaining([`webpod-ws/${id}`]));
    expect(await call(page, '__registry', id)).toBeNull();
  });
}
