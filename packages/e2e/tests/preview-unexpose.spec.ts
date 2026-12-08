import { test, expect } from './fixtures';
import { ports } from './env';

// pod.net.unexpose(port): the withdrawn port's preview, open already, is answered as a pod that is not exposed (503,
// x-webpod-error: pod-not-running), its WebSocket fails, the other port's preview stays; exposing it again serves it at the
// same URL; again is nothing more. Through this origin's preview worker, a preview origin that previews share, and an
// origin per preview (whose relay serves only that port's preview). Guests simulated by the page (memory backend).
type Probe = { status?: number; error?: string | null; spa?: boolean; failed?: string };
type Result = {
  error?: string;
  urls: Record<string, string>;
  again: string;
  before: Record<string, Probe>;
  withdrawn: Record<string, Probe> & { ws: Record<string, { data?: string; error?: boolean }> };
  exposedAgain: Record<string, Probe>;
  none: Record<string, Probe>;
  invalid?: string;
  disposed: Probe;
};

const served = { status: 200, error: null, spa: true };
const notExposed = { status: 503, error: 'pod-not-running', spa: false };

const cases = [
  { title: "this origin's preview worker", relay: '' },
  { title: 'a preview origin that previews share', relay: `http://127.0.0.1:${ports.preview}/preview-relay.html?p={id}` },
  { title: 'an origin per preview', relay: `http://{id}.localhost:${ports.preview}/preview-relay.html` },
];

for (const c of cases) {
  test('pod.net.unexpose withdraws one port\'s preview, ' + c.title, async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto('/preview-unexpose/index.html' + (c.relay ? '?relay=' + encodeURIComponent(c.relay) : ''));
    const r = await page.evaluate(() => (window as unknown as { __previewUnexpose: Promise<Result> }).__previewUnexpose);
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    expect(r.before).toEqual({ 8000: served, 8001: served });
    expect(r.withdrawn[8000]).toEqual(notExposed);
    expect(r.withdrawn[8001]).toEqual(served);
    expect(r.withdrawn.ws[8000]).toEqual({ error: true });
    expect(r.withdrawn.ws[8001]).toEqual({ data: 'pong ping' });
    expect(r.again).toBe(r.urls[8000]);
    expect(r.exposedAgain).toEqual({ 8000: served, 8001: served });
    expect(r.none).toEqual({ 8000: notExposed, 8001: notExposed });
    expect(r.invalid).toBe('EINVAL');
    expect(r.disposed).toEqual(notExposed);
  });
}
