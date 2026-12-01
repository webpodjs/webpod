import { test, expect } from './fixtures';

// The engine boots under a CSP without 'unsafe-eval' (only 'wasm-unsafe-eval' for the JIT's wasm
// modules): engine-worker.js imports the guest package loader as an ES module instead of eval'ing
// it. Same staged assets as pod-boot.spec.ts (scripts/stage-pod.sh), served under /csp/.
const enabled = !!process.env.WEBPOD_E2E_POD;

test('Pod.boot under a CSP without unsafe-eval: the engine starts, the guest runs echo', async ({ page }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  await page.goto(`/csp/pod-csp/index.html?pod=e2e-csp-${Date.now()}`);
  const r = await page.evaluate(() => (window as unknown as { __podCsp: Promise<Record<string, any>> }).__podCsp);
  expect(r.evalBlocked).toBe(true);
  expect(r.error, r.log).toBeUndefined();
  expect(r.echo).toEqual({ code: 0, signal: null, stdout: 'hi\n', stderr: '' });
  expect(r.violations).toEqual([]);
});
