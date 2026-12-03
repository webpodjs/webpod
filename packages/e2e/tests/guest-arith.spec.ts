import { readFileSync } from 'node:fs';
import { test, expect } from './fixtures';

//: hot code in the guest computes what a real CPU computes. V8's optimized code (JS and wasm) divides by a
// constant with a multiply-high, x86's one-operand MUL / IMUL r32, which the engine's wasm JIT got wrong (its
// TB modules multiplied whole registers: patches/0009-mul2-i32.patch); cold code (TCI) had it right. Needs node in
// the guest image (node-fast, node).
const enabled = !!process.env.WEBPOD_E2E_POD;
const divk = readFileSync(new URL('../fixtures/guest-arith/divk.js', import.meta.url), 'utf8');

test("the guest's hot code divides by constants as a real CPU does", async ({ page }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  await page.goto(`/pod-live/index.html?pod=e2e-arith-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  const r = await page.evaluate(async (src) => {
    const w = window as any;
    if (!(await w.__sh('command -v node'))) return { skip: 'no node in the guest image' };
    await w.__pod.fs.writeFile('/workspace/divk.js', src);
    const out: Record<string, string> = {};
    // TurboFan's code (tier-up, and TurboFan only) and Liftoff's (wasm) with V8's own optimized JS.
    for (const flags of ['', '--no-liftoff', '--liftoff --no-wasm-tier-up']) out[flags || 'default'] = await w.__sh(`node ${flags} /workspace/divk.js`);
    return out;
  }, divk);
  test.skip(!!r.skip, r.skip);
  expect(r).toEqual({ default: 'divisions by constants ok', '--no-liftoff': 'divisions by constants ok', '--liftoff --no-wasm-tier-up': 'divisions by constants ok' });
});
