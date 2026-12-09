import { gzipSync } from 'node:zlib';
import { existsSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { test, expect } from './fixtures';

// Files a host process wrote as the page went (the pod's Workers terminated, as in a crash: a reload lets the SDK flush
// the workspace first), at the next boot. A tree written in a temporary directory and renamed into place (as wpm
// installs a tool package): whole, since a rename logs the files it moves first (docs/design/workspace-fs.md, "Recovery
// semantics"); before, they came back empty, as their creation logged them. A tool package whose files are not as
// installed (as such a rename left them before): downloaded again by its launcher before it runs (wpm's record of its
// files: docs/tools.md, "wpm"). A host-only pod on the real FS Worker, wpm from host-exec's dist. Needs
// packages/fs-worker/dist and packages/host-exec/dist (skipped without them).
const built = ['../../fs-worker/dist/worker.js', '../../host-exec/dist/worker.js', '../../host-exec/dist/wpm-files.json'].every((p) => existsSync(new URL(p, import.meta.url)));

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

const sizesOf = (dir: string, files: string[]) => ['-e', `console.log(${JSON.stringify(files)}.map((f) => { try { return require('fs').statSync(${JSON.stringify(dir)} + '/' + f).size; } catch (e) { return e.code; } }).join(' '))`];

test('a tree a host process renamed into place as the page went is whole at the next boot', async ({ page, browserName }) => {
  test.skip(!built, 'packages/fs-worker and host-exec are not built');
  test.setTimeout(120_000);
  await page.goto('/pod-tool-cut/index.html');
  const id = `e2e-tree-cut-${browserName}-${Date.now()}`;
  expect(await call(page, '__boot', id)).toBeNull();
  // Files in $HOME (webpod-home) and the workspace: inline, past 16 KiB, past 256 KiB. The process goes on after the
  // rename, its files closed, not fsynced.
  const files = ['a.txt', 'bin/tool.wasm', 'share/data.bin'];
  const script = "const fs = require('fs'); for (const d of [process.env.HOME + '/.tmp-1', '/workspace/.tmp-1']) { fs.mkdirSync(d + '/bin', { recursive: true }); fs.mkdirSync(d + '/share'); fs.writeFileSync(d + '/a.txt', 'a'.repeat(100)); fs.writeFileSync(d + '/bin/tool.wasm', Buffer.alloc(40000, 1)); fs.writeFileSync(d + '/share/data.bin', Buffer.alloc(300000, 2)); fs.renameSync(d, d.replace('.tmp-1', 'pkg')); } console.log('renamed'); setInterval(() => {}, 1000);";
  expect(await call(page, '__spawnUntil', 'node', ['-e', script], 'renamed')).toContain('renamed');
  await call(page, '__kill');
  expect(await call(page, '__boot', id)).toBeNull();
  for (const dir of ['/root/pkg', '/workspace/pkg']) expect((await call<{ stdout: string }>(page, '__exec', 'node', sizesOf(dir, files))).stdout.trim(), dir).toBe('100 40000 300000');
});

test('a tool package not as installed is downloaded again before it runs, at the next boot', async ({ page, browserName }) => {
  test.skip(!built, 'packages/fs-worker and host-exec are not built');
  test.setTimeout(120_000);
  await page.goto('/pod-tool-cut/index.html');
  const id = `e2e-tool-cut-${browserName}-${Date.now()}`;
  expect(await call(page, '__boot', id)).toBeNull();
  await call(page, '__wpm');
  // (data past 16 KiB and past 256 KiB: an object of its own each)
  const pkg = { name: '@webpodjs/tool-cut', version: '1.0.0', license: 'MIT', webpod: { abi: 'wasip1', commands: { wcut: { wasm: 'bin/echo.wasm' } } } };
  const data = Buffer.alloc(300_000, 'd'), more = Buffer.alloc(40_000, 'm');
  await call(page, '__put', '/workspace/cut.tgz', tgz([['package/package.json', JSON.stringify(pkg)], ['package/bin/echo.wasm', ECHO], ['package/share/data.bin', data], ['package/share/more.bin', more]]).toString('base64'));
  const installed = await call<{ code: number; stdout: string; stderr: string }>(page, '__exec', 'node', ['/workspace/wpm/bin/wpm.cjs', 'install', './cut.tgz']);
  expect(installed, installed.stderr).toMatchObject({ code: 0, stdout: 'installed @webpodjs/tool-cut@1.0.0: wcut\n' });
  const run = () => call<{ code: number; stdout: string; stderr: string }>(page, '__exec', '/root/.webpod/bin/wcut', ['a']);
  expect(await run()).toEqual({ code: 0, stdout: 'wcut\na\nPWD=/workspace\n', stderr: '' });
  // Its files as such a rename left them: empty.
  const dir = '/root/.webpod/pkgs/@webpodjs/tool-cut@1.0.0', files = ['bin/echo.wasm', 'share/data.bin', 'share/more.bin'];
  await call(page, '__exec', 'node', ['-e', `for (const f of ${JSON.stringify(files)}) require('fs').truncateSync(${JSON.stringify(dir)} + '/' + f, 0)`]);
  await call(page, '__kill');
  expect(await call(page, '__boot', id)).toBeNull();
  const ran = await run();
  expect(ran).toMatchObject({ code: 0, stdout: 'wcut\na\nPWD=/workspace\n' });
  expect(ran.stderr).toMatch(/^wpm: @webpodjs\/tool-cut@1\.0\.0: bin\/echo\.wasm is not as installed: downloading the package again\n$/);
  expect((await call<{ stdout: string }>(page, '__exec', 'node', sizesOf(dir, files))).stdout.trim()).toBe(`${ECHO.length} ${data.length} ${more.length}`);
});
