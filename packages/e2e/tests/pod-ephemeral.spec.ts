import { existsSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

// Ephemeral pods (BootOptions.ephemeral) and pod.dispose({ deleteStorage }): host-only pods on the real FS Worker (its
// workspace and home share), in this page and in the fixture's execution origin. Needs packages/fs-worker/dist and
// packages/host-exec/dist (skipped without them).
const built = ['../../fs-worker/dist/worker.js', '../../host-exec/dist/worker.js'].every((p) => existsSync(new URL(p, import.meta.url)));

type Info = { id: string; inUse: boolean };
const call = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as any)[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;
const listed = async (page: Page, id: string) => ((await call<Info[]>(page, '__list')) ?? []).some((p) => p.id === id);

for (const exec of [false, true]) {
  const title = exec ? ' [execution origin]' : '';
  const query = exec ? '?exec=1' : '';

  test('an ephemeral pod keeps nothing: in memory, no locks, its own in each tab, gone after dispose' + title, async ({ context, browserName }) => {
    test.skip(!built, 'packages/fs-worker and host-exec are not built');
    test.setTimeout(120_000);
    const a = await context.newPage();
    const b = await context.newPage();
    await a.goto('/pod-ephemeral/index.html' + query);
    await b.goto('/pod-ephemeral/index.html' + query);
    const id = `e2e-ephemeral-${browserName}-${Date.now()}`;
    const booted = await call<{ error?: string; logs?: string[]; storage: Record<string, unknown>; config: Record<string, unknown> }>(a, '__boot', id, true);
    expect(booted.error, JSON.stringify(booted.logs)).toBeUndefined();
    expect(booted.storage).toMatchObject({ pod: true, workspace: 'memory' });
    expect(booted.config).toEqual({ persist: null, ephemeral: true });
    expect(await call(a, '__write', 'a')).toBe(0);
    expect(await call(a, '__read', '/root/b.txt')).toBe('home a');
    // Nothing in the origin's storage, no lock of the pod's.
    expect(await listed(a, id)).toBe(false);
    if (!exec) {
      expect(await call(a, '__opfs', id)).toEqual([]);
      expect(await call(a, '__locks', id)).toEqual([]);
    }
    // Another tab's ephemeral pod of the id: a pod of its own.
    expect((await call<{ error?: string }>(b, '__boot', id, { maxBytes: 100000 })).error).toBeUndefined();
    expect(await call(b, '__read', '/workspace/a.txt')).toBe('ENOENT');
    expect(await call(b, '__write', 'b')).not.toBe(0); // its 200 kB file is past maxBytes
    expect(await call(b, '__read', '/workspace/a.txt')).toBe('page b');
    expect(await call(b, '__writeBig', 200000)).toBe('ENOSPC');
    expect(await call(a, '__read', '/workspace/a.txt')).toBe('page a');
    await call(b, '__dispose');
    // Gone with it: the next boot of the id is empty.
    expect(await call(a, '__dispose', { deleteStorage: true })).toEqual({ ok: true });
    expect((await call<{ error?: string }>(a, '__boot', id, true)).error).toBeUndefined();
    expect(await call(a, '__read', '/workspace/a.txt')).toBe('ENOENT');
    expect(await call(a, '__read', '/root/b.txt')).toBe('ENOENT');
    await call(a, '__dispose');
    expect(await listed(a, id)).toBe(false);
  });

  test('ephemeral: refused with persist, and (this page) for an FS Worker whose init keeps the pod' + title, async ({ page, browserName }) => {
    test.skip(!built, 'packages/fs-worker and host-exec are not built');
    test.setTimeout(60_000);
    await page.goto('/pod-ephemeral/index.html' + query);
    const id = `e2e-ephemeral-bad-${browserName}-${Date.now()}`;
    // (refused before anything opens)
    expect(await call(page, '__boot', id, true, { persist: id })).toMatchObject({ error: 'EINVAL' });
    expect(await call(page, '__boot', id, { maxBytes: -1 })).toMatchObject({ error: 'EINVAL' });
    expect(await listed(page, id)).toBe(false);
    // (refused once its FS Worker says it keeps the pod: what it opened stays)
    if (!exec) expect(await call(page, '__bootFactory', id)).toMatchObject({ error: 'EINVAL' });
  });

  test('pod.dispose({ deleteStorage: true }) deletes a persistent pod\'s storage; EBUSY while another tab has it' + title, async ({ context, browserName }) => {
    test.skip(!built, 'packages/fs-worker and host-exec are not built');
    test.setTimeout(120_000);
    const a = await context.newPage();
    await a.goto('/pod-ephemeral/index.html' + query);
    const id = `e2e-dispose-delete-${browserName}-${Date.now()}`;
    expect((await call<{ error?: string }>(a, '__boot', id, false, { persist: id })).error).toBeUndefined();
    expect(await call(a, '__write', 'kept')).toBe(0);
    expect(await call(a, '__dispose')).toEqual({ ok: true });
    expect(await listed(a, id)).toBe(true);
    // Kept: the next boot has the files; then disposed with deleteStorage.
    expect((await call<{ error?: string }>(a, '__boot', id, false, { persist: id })).error).toBeUndefined();
    expect(await call(a, '__read', '/workspace/a.txt')).toBe('page kept');
    expect(await call(a, '__dispose', { deleteStorage: true })).toEqual({ ok: true });
    expect(await listed(a, id)).toBe(false);
    expect((await call<{ error?: string }>(a, '__boot', id, false, { persist: id })).error).toBeUndefined();
    expect(await call(a, '__read', '/workspace/a.txt')).toBe('ENOENT');
    // Another tab has it: EBUSY after this tab's own dispose; the storage stays.
    expect(await call(a, '__write', 'again')).toBe(0);
    const b = await context.newPage();
    await b.goto('/pod-ephemeral/index.html' + query);
    expect((await call<{ error?: string }>(b, '__boot', id, false, { persist: id })).error).toBeUndefined();
    expect(await call(b, '__dispose', { deleteStorage: true })).toMatchObject({ error: 'EBUSY' });
    expect(await call(a, '__read', '/workspace/a.txt')).toBe('page again');
    await call(a, '__dispose', { deleteStorage: true });
    expect(await listed(a, id)).toBe(false);
  });
}
