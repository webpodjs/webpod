import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';

//: the FS Worker's P9Server writes a fid opened with O_APPEND at the end of the file whatever its offset (as QEMU's
// local backend), and host processes post their appends without asking for the size. The guest's `echo >>` and a host
// process's appendFileSync on one file at the same time: every line of both is there, whole, each side's in its order.
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));

test('O_APPEND: the guest and a host process append to one file at once, nothing is lost', async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(300_000);
  await page.goto(`/pod-live/index.html?host=1&pod=e2e-append-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const r = await page.evaluate(async () => {
    const w = window as any;
    await w.__pod.fs.writeFile('/workspace/both.log', '');
    const host = w.__pod.spawn('node', ['-e', "const fs = require('fs'); for (let i = 0; i < 300; i++) fs.appendFileSync('/workspace/both.log', 'h' + i + '\\n'); fs.appendFile('/workspace/both.log', 'h-async\\n', () => {})"], { stdin: '' });
    const guest = w.__sh('for i in $(seq 0 299); do echo g$i >> /workspace/both.log; done; echo done');
    const [st, g] = await Promise.all([host.exit, guest]);
    return { runner: host.runner as string, code: st.code as number, guest: g as string, text: new TextDecoder().decode(await w.__pod.fs.readFile('/workspace/both.log')) };
  });
  expect(r.runner).toBe('host');
  expect(r.code).toBe(0);
  expect(r.guest).toBe('done');
  const lines = r.text.split('\n').filter(Boolean);
  const h = lines.filter((l) => /^h\d+$/.test(l)), g = lines.filter((l) => /^g\d+$/.test(l));
  expect(lines.length).toBe(601);
  expect(h).toEqual(Array.from({ length: 300 }, (_, i) => 'h' + i));
  expect(g).toEqual(Array.from({ length: 300 }, (_, i) => 'g' + i));
  expect(lines).toContain('h-async');
});
