// A page without cross-origin isolation (docs/deploy.md, "Without cross-origin isolation"): Pod.boot says why with
// NOT_ISOLATED before it fetches anything, and what would isolate the page in this browser; openIsolated opens the app
// in a window of its own.
import { test, expect } from './fixtures';
import { EXEC } from './env';

type Result = { status: { isolated: boolean; engine: string; embedded: boolean; frameIsolation: boolean; reason: string | null }; boot: { code?: string; message?: string } | string };

test('not isolated: NOT_ISOLATED and what would isolate the page, top-level and in a frame', async ({ page, browserName }) => {
  const engine = { chromium: 'chromium', firefox: 'firefox', webkit: 'webkit' }[browserName];
  const fetched: string[] = [];
  page.on('request', (r) => fetched.push(new URL(r.url()).pathname));

  await page.goto('/noiso/isolation/index.html');
  const top = await page.evaluate(() => (window as unknown as { __isolation: Promise<Result> }).__isolation);
  expect(top.status).toMatchObject({ isolated: false, engine, embedded: false });
  expect(top.boot).toMatchObject({ code: 'NOT_ISOLATED' });
  expect((top.boot as { message: string }).message).toMatch(/^NOT_ISOLATED: this page is not cross-origin isolated: .*Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp, or call ensureCrossOriginIsolation\(\)/);

  await page.goto('/noiso/isolation/frame.html');
  const frame = page.frame({ url: /isolation\/index\.html/ })!;
  const inFrame = await frame.evaluate(() => (window as unknown as { __isolation: Promise<Result> }).__isolation);
  expect(inFrame.status).toMatchObject({ isolated: false, engine, embedded: true, frameIsolation: browserName === 'chromium' });
  expect((inFrame.boot as { message: string }).message).toMatch(
    browserName === 'chromium' ? /Document-Isolation-Policy: isolate-and-require-corp, or open the app in a window of its own \(openIsolated\(\)\)/ : /in a frame of a page that is not isolated, and (Firefox|Safari \(WebKit\)) isolates a frame only under a cross-origin isolated top-level page\. Open the app in a window of its own/,
  );
  expect(fetched.filter((p) => p.includes('no-engine-here') || p.includes('fs-worker'))).toEqual([]);

  // From the frame, on a click: a top-level window of the app.
  const popup = page.waitForEvent('popup');
  await frame.click('#open');
  const w = await popup;
  expect(new URL(w.url()).pathname + new URL(w.url()).search).toBe('/noiso/isolation/index.html?opened=1');
  expect(await w.evaluate(() => [window.opener, window.top === window.self])).toEqual([null, true]);
  expect(await frame.evaluate(() => (window as unknown as { __opened: boolean }).__opened)).toBe(true);
  await w.close();
});

// Chromium isolates the execution origin's frame by its own Document-Isolation-Policy (exec-origin.spec.ts); Firefox and
// WebKit only under an isolated page, so a pod there fails at once, saying so.
test('not isolated: an execution origin under a page that is not isolated (Firefox, WebKit)', async ({ page, browserName }) => {
  test.skip(browserName === 'chromium', "Chromium's Document-Isolation-Policy isolates the frame (exec-origin.spec.ts)");
  await page.goto(`/noiso/exec-dip/index.html?exec=${encodeURIComponent(EXEC)}`);
  const r = await page.evaluate(() => (window as unknown as { __execDip: Promise<{ error?: string }> }).__execDip);
  expect(r.error).toMatch(/^WebPodError: NOT_ISOLATED: the execution origin .* is not cross-origin isolated: .*\. (Firefox|Safari \(WebKit\)) isolates the execution origin's frame only when this page is cross-origin isolated: serve this page with/);
});
