import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: a host-only pod's tools (docs/design/host-terminal.md, section 5): the host shell's builtins as programs, wpm on the
// host (pod.tools), a tool from a tarball, the default tools registered at boot. Needs packages/fs-worker/dist,
// packages/net-worker/dist and packages/host-exec/dist (with its wpm-files.json).
const built = ['../../fs-worker/dist/worker.js', '../../net-worker/dist/worker.js', '../../host-exec/dist/worker.js', '../../host-exec/dist/wpm-files.json'].every((p) => existsSync(new URL(p, import.meta.url)));

test('host-only pod: the builtins as programs, wpm and tools', async ({ page, browserName }) => {
  test.skip(!built, 'packages/fs-worker, net-worker and host-exec are not built');
  test.setTimeout(180_000);
  await page.goto(`/host-tools/index.html?pod=host-tools-${browserName}-${Date.now()}`);
  const r = await page.evaluate(() => (window as unknown as { __hostTools: Promise<Record<string, any>> }).__hostTools);
  expect(r.error, JSON.stringify(r.logs ?? [])).toBeUndefined();
  expect(r.builtin).toBe('0 c');
  expect(r.which).toBe('/usr/local/bin/wpm\n/usr/bin/cat\nsh-there\n');
  expect(r.env0).toEqual({ code: 0, probe: true, nul: true });
  expect(r.pageBuiltin).toBe('0 c');
  expect(r.bwrap).toBe('ENOENT null');
  expect(r.needsguest).toEqual([]);
  expect(r.sync).toBe('1\n');
  expect(r.installed).toEqual(['wprobe@0.1.0 probe']);
  expect(r.probe).toEqual({ code: 0, stdout: 'x|y z\n' });
  expect(r.probeFromShell).toBe('from-sh\n');
  expect(r.defaults).toEqual({ lazy: true, ls: true, low: true });
  expect(r.lsLauncher).toBe('/root/.webpod/bin-low/ls');
  expect(r.lazyDefaults).toEqual(['@webpodjs/tool-busybox', '@webpodjs/tool-coreutils', '@webpodjs/tool-jq', '@webpodjs/tool-ripgrep']);
  expect(r.launchers).toBe(['grep', 'sed', 'awk', 'find', 'xargs', 'tar'].map((c) => '/root/.webpod/bin-low/' + c + '\n').join('') + '/root/.webpod/bin/rg\n/root/.webpod/bin/jq\n');
  expect(r.sysinfo).toBe('Linux\n0\nnproc\n2\n/workspace/s.txt: ASCII text\ntimeout\nuname\n');
  expect(r.unameNode).toBe('x86_64');
});
