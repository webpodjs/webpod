import { test, expect } from './fixtures';
import { ports } from './env';

// A preview's first navigations while its server starts: the preview worker retries a
// navigation's 502, 503 or 504 within startRetry seconds (20 by default) of its port's first answer, the preview showing
// that the server is starting meanwhile, then gives the server's own response. Not a POST, not pod.fetch, not with
// startRetry false. Guests simulated by the page (memory backend); port 8005 through a relay (an origin per preview).
type Load = { port: number; page: string; status: number; ms: number };
type Result = { error?: string; seen: [number, string, string, number][]; loads: Record<string, Load>; starting: Record<string, number>; fetch: { status: number; body: string; ms: number }; first: Record<string, number> };

test('a preview retries its first navigations while the server starts', async ({ page, browserName }) => {
  test.setTimeout(90_000);
  const relay = `http://{id}.localhost:${ports.preview}/preview-relay.html`;
  await page.goto('/preview-start/index.html?relay=' + encodeURIComponent(relay));
  const r = await page.evaluate(() => (window as unknown as { __previewStart: Promise<Result> }).__previewStart);
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  const asked = (port: number, method = 'GET') => r.seen.filter(([p, m]) => p === port && m === method);
  console.log(browserName, JSON.stringify(Object.fromEntries([8000, 8001, 8002, 8003, 8004, 8005].map((p) => [p, { asked: r.seen.filter(([q]) => q === p).map(([, m, , t]) => m[0] + (t - r.first[p])), load: r.loads[p] && r.loads[p].ms - r.first[p], starting: r.starting[p] }]))));
  // 503 for its first 3 s: retried (0.5, 1, 2 s ...) until its 200, the starting page shown meanwhile.
  expect(r.loads[8000]).toMatchObject({ page: 'ready', status: 200 });
  expect(asked(8000).length).toBeGreaterThanOrEqual(3);
  expect(asked(8000).at(-1)![3] - r.first[8000]).toBeGreaterThanOrEqual(3000);
  expect(r.starting[8000]).toBeGreaterThan(0);
  // Always 503: its own page once the 20 s are up.
  expect(r.loads[8001]).toMatchObject({ page: 'always-503', status: 503 });
  expect(r.loads[8001].ms - r.first[8001]).toBeGreaterThanOrEqual(19_000);
  expect(asked(8001).length).toBeGreaterThanOrEqual(5);
  // A POST navigation: the server's 503 at once, asked once.
  expect(r.loads[8002]).toMatchObject({ page: 'post-503', status: 503 });
  expect(asked(8002, 'POST').length).toBe(1);
  // pod.fetch: the server's 503, asked once.
  expect(r.fetch).toMatchObject({ status: 503, body: 'fetch 503' });
  expect(asked(8003).length).toBe(1);
  // startRetry false: the server's 503 at once.
  expect(r.loads[8004]).toMatchObject({ page: 'starting-503', status: 503 });
  expect(asked(8004).length).toBe(1);
  // Through a relay, startRetry 2: its own 503 after about 2 s.
  expect(r.loads[8005]).toMatchObject({ page: 'relay-503', status: 503 });
  expect(r.loads[8005].ms - r.first[8005]).toBeGreaterThanOrEqual(1500);
  expect(r.loads[8005].ms - r.first[8005]).toBeLessThan(8000);
  expect(asked(8005).length).toBeGreaterThanOrEqual(2);
});
