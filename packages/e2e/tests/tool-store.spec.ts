import { gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

// The origin's tool store (docs/design/tool-store.md): a package one pod installs is published once into the origin's
// storage (the FS Worker's webpod-tools share), and the next pod's install of it is a link to the same entry; its files
// are not in either pod's $HOME. Pod.listSharedStorage lists it; Pod.deleteSharedStorage deletes it, and a pod whose
// package went installs it again (wpm repair) before it runs. Host-only pods on the real FS Worker, wpm from
// host-exec's dist. Needs packages/fs-worker/dist and packages/host-exec/dist (skipped without them).
const built = ['../../fs-worker/dist/worker.js', '../../fs-worker/dist/tools.js', '../../host-exec/dist/worker.js', '../../host-exec/dist/wpm-files.json'].every((p) => existsSync(new URL(p, import.meta.url)));

const call = <T>(page: Page, fn: string, ...args: unknown[]) =>
  page.evaluate(([f, a]) => (window as any)[f as string](...(a as unknown[])), [fn, args] as const) as Promise<T>;

// A WASI program that prints its argv, then its W_* and PWD variables (host-exec's test/cases.js ECHO).
const ECHO = Buffer.from("AGFzbQEAAAABIAZgAn9/AX9gBH9/f38Bf2ABfwBgAX8Bf2ACf38AYAAAAuABBhZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxDmFyZ3Nfc2l6ZXNfZ2V0AAAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhhcmdzX2dldAAAFndhc2lfc25hcHNob3RfcHJldmlldzERZW52aXJvbl9zaXplc19nZXQAABZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxC2Vudmlyb25fZ2V0AAAWd2FzaV9zbmFwc2hvdF9wcmV2aWV3MQhmZF93cml0ZQABFndhc2lfc25hcHNob3RfcHJldmlldzEJcHJvY19leGl0AAIDBAMDBAUFAwEAAgcTAgZtZW1vcnkCAAZfc3RhcnQACAq/AgMgAQF/AkADQCAAIAFqLQAARQ0BIAFBAWohAQwACwsgAQs9AEEQIAA2AgBBFCAAEAY2AgBBAUEQQQFBGBAEGkEoIAE6AABBEEEoNgIAQRRBATYCAEEBQRBBAUEYEAQaC90BAQN/QQBBBBAAGkHAAEGAwAAQARoCQANAIABBACgCAE8NAUHAACAAQQJ0aigCACEBIAFBChAHIAEtAABBIUYEQCABQQFqLQAAQTBrIQILIABBAWohAAwACwtBCEEMEAIaQYAgQYCAAhADGkEAIQACQANAIABBCCgCAE8NAUGAICAAQQJ0aigCACEBIAEtAABB1wBGIAEtAAFB3wBGcSABLQAAQdAARiABLQABQdcARnEgAS0AAkHEAEYgAS0AA0E9RnFxcgRAIAFBChAHCyAAQQFqIQAMAAsLIAIQBQs=", 'base64');
/** A gzipped ustar of [name, data] (mtime 0). */
function tgz(entries: [string, Buffer | string][]): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, data] of entries) {
    const body = Buffer.from(data), h = Buffer.alloc(512);
    h.write(name, 0, 100, 'utf8');
    h.write('0000644\0', 100, 'latin1');
    h.write('0000000\0', 108, 'latin1');
    h.write('0000000\0', 116, 'latin1');
    h.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 'latin1');
    h.write('00000000000\0', 136, 'latin1');
    h.write('        ', 148, 'latin1');
    h[156] = 48;
    h.write('ustar\0' + '00', 257, 'latin1');
    let sum = 0;
    for (const x of h) sum += x;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'latin1');
    blocks.push(h, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
}

type Run = { code: number; stdout: string; stderr: string };

test('a tool package is kept once for every pod, listed, deleted, and installed again when it went', async ({ page, browserName }) => {
  test.skip(!built, 'packages/fs-worker and host-exec are not built');
  test.setTimeout(180_000);
  await page.goto('/tool-store/index.html');
  const stamp = browserName + '-' + Date.now();
  const pkg = { name: '@webpodjs/tool-shared-' + stamp, version: '1.0.0', license: 'MIT', webpod: { abi: 'wasip1', commands: { wshared: { wasm: 'bin/echo.wasm' } } } };
  // (more than a pod's workspace and $HOME hold here, wpm in the workspace and WebKit's log reserves too)
  const data = Buffer.alloc(6 << 20, 'd');
  const tarball = tgz([['package/package.json', JSON.stringify(pkg)], ['package/bin/echo.wasm', ECHO], ['package/share/data.bin', data]]);
  const hex = createHash('sha512').update(tarball).digest('hex');
  const integrity = 'sha512-' + createHash('sha512').update(tarball).digest('base64');
  const dir = '/root/.webpod/pkgs/' + pkg.name + '@1.0.0';
  const install = async (id: string) => {
    expect(await call(page, '__boot', id)).toBeNull();
    await call(page, '__wpm');
    await call(page, '__put', '/workspace/s.tgz', tarball.toString('base64'));
    const r = await call<Run>(page, '__exec', 'node', ['/workspace/wpm/bin/wpm.cjs', 'install', './s.tgz']);
    expect(r, r.stderr).toMatchObject({ code: 0, stdout: 'installed ' + pkg.name + '@1.0.0: wshared\n' });
    const link = await call<Run>(page, '__exec', 'node', ['-e', 'const fs = require("fs"); console.log(fs.lstatSync(process.argv[1]).isSymbolicLink(), fs.readlinkSync(process.argv[1]))', dir]);
    expect(link.stdout.trim(), JSON.stringify(link)).toBe('true /run/webpod/tools/' + hex);
    // Through the link: the directories on the way to the store's mount point are there (node's realpath, as of a
    // node entry of a package, lstats each one).
    const real = await call<Run>(page, '__exec', 'node', ['-e', 'console.log(require("fs").realpathSync(process.argv[1] + "/package.json"))', dir]);
    expect(real.stdout.trim(), JSON.stringify(real)).toBe('/run/webpod/tools/' + hex + '/package.json');
    expect(await call<Run>(page, '__exec', '/root/.webpod/bin/wshared', ['a'])).toEqual({ code: 0, stdout: 'wshared\na\nPWD=/workspace\n', stderr: '' });
  };
  const a = 'e2e-tools-a-' + stamp, b = 'e2e-tools-b-' + stamp;
  await install(a);
  // Listed in the origin's shared storage, in use while the pod is up.
  const shared = await call<{ tools: { name: string; integrity: string; bytes: number; inUse: boolean }[] }>(page, '__shared');
  expect(shared.tools.find((t) => t.name === pkg.name)).toMatchObject({ integrity, inUse: true });
  expect(shared.tools.find((t) => t.name === pkg.name)!.bytes).toBeGreaterThan(data.length);
  await call(page, '__dispose');
  // The second pod's install takes the same entry; neither pod's $HOME holds the package's files.
  await install(b);
  await call(page, '__dispose');
  const pods = await call<{ id: string; bytes: number }[]>(page, '__storage');
  for (const id of [a, b]) expect(pods.find((p) => p.id === id)!.bytes, id).toBeLessThan(data.length);
  // Deleted (no Worker uses it now); the next run of its command installs it again (the tarball is still there).
  const deleted = await call<{ removed: string[]; inUse: string[] }>(page, '__deleteShared', [integrity]);
  expect(deleted).toEqual({ removed: [integrity], inUse: [] });
  expect((await call<{ tools: { name: string }[] }>(page, '__shared')).tools.find((t) => t.name === pkg.name)).toBeUndefined();
  expect(await call(page, '__boot', a)).toBeNull();
  expect(await call<Run>(page, '__exec', '/root/.webpod/bin/wshared', ['b'])).toMatchObject({ code: 0, stdout: 'wshared\nb\nPWD=/workspace\n' });
  expect((await call<{ tools: { name: string }[] }>(page, '__shared')).tools.find((t) => t.name === pkg.name)).toBeDefined();
  await call(page, '__dispose');
});
