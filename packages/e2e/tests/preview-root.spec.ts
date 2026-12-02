import { test, expect } from './fixtures';
import { ports } from './env';

// Previews through a relay, of a pod whose guest the page simulates (memory backend, no engine):
// on an origin per preview ({id} in the relay's host name: *.localhost, loopback and a secure context in the three
// browsers) the preview is the origin's root, so a client-side router sees the paths the guest serves; on an
// origin that previews share ({id} only in the query) it stays under __webpod/<podId>/<port>/. Both: the relay's own
// files stay its own, a WebSocket (vite's HMR) reaches the guest port, a reload after pushState (relative to the
// page, as a router with the right basename does under the prefix) comes back to the same path.
type Load = { path: string; search: string; worker: string | null };
type Result = { error?: string; url: string; url2?: string; ownPath: string; seen: string[]; loads: Load[]; own: { contentType: string }; ws: Record<string, unknown>; cookie: Record<string, string> };

const cases = [
  { title: 'an origin per preview: at its root', relay: `http://{id}.localhost:${ports.preview}/preview-relay.html`, root: true },
  // As webpodsandbox.top: the relay in a directory, its worker allowed at the root.
  { title: 'an origin per preview, the relay in a directory: at its root', relay: `http://{id}.localhost:${ports.preview}/swa/preview-relay.html`, root: true },
  // Without Service-Worker-Allowed the worker stays in the relay's directory: the prefix, under it.
  { title: 'an origin per preview, its worker not allowed at the root: under the prefix', relay: `http://{id}.localhost:${ports.preview}/plain/preview-relay.html`, root: false },
  { title: 'a preview origin of all previews: under the prefix', relay: `http://127.0.0.1:${ports.preview}/preview-relay.html?p={id}`, root: false },
];

for (const c of cases) {
  test('preview through a relay, ' + c.title + '', async ({ page, browserName }) => {
    await page.goto('/preview-root/index.html?relay=' + encodeURIComponent(c.relay));
    const r = await page.evaluate(() => (window as unknown as { __previewRoot: Promise<Result> }).__previewRoot);
    console.log(browserName, c.relay, '->', r.url, 'cookies', JSON.stringify(r.cookie));
    expect(r.error, JSON.stringify(r)).toBeUndefined();
    const prefix = c.root ? '' : new URL(r.url).pathname.replace(/\/$/, '');
    if (c.root) expect(r.url).toMatch(new RegExp(`^http://[0-9a-f]{32}\\.localhost:${ports.preview}/$`));
    else expect(prefix).toMatch(/^(\/plain)?\/__webpod\/[^/]+\/8000$/);
    // What the page sees, and what the guest was asked.
    expect(r.loads[0]).toMatchObject({ path: prefix + '/', search: '' });
    expect(r.seen[0]).toBe('/');
    // The relay's script: with a root its own; under the prefix an absolute path of the guest's page is the guest's.
    if (c.root) {
      expect(r.own.contentType).toMatch(/^text\/javascript/);
      expect(r.seen).not.toContain(r.ownPath);
    } else {
      expect(r.own.contentType).toMatch(/^text\/html/);
      expect(r.seen).toContain(r.ownPath);
    }
    expect(r.ws).toEqual({ type: 'ws', data: 'pong /?token=t1', protocol: 'vite-hmr' });
    expect(r.seen).toContain('ws /?token=t1');
    expect(r.loads[1]).toMatchObject({ path: prefix + '/about', search: '?x=1' });
    expect(r.seen.at(-1)).toBe('/about?x=1');
    // Cookies are the browser's: previews are cross-site frames (Chromium keeps only partitioned ones, WebKit none,
    // Firefox partitions all), and a service worker's responses set none (the guest's Set-Cookie is dropped).
    expect(r.cookie.server).toBe('(none)');
  });
}

// An SDK upgrade: the same preview (the same {id}, kept in the app's localStorage) through another version's relay
// directory. The first relay's worker serves the origin's root, so it must let the second relay load (the relay's files
// in any directory are not the guest's); the second registers its own worker for "/", which takes over.
test('preview through a relay, an origin per preview: the relay of another directory takes over its root (an upgrade)', async ({ page }) => {
  const relay = `http://{id}.localhost:${ports.preview}/swa/preview-relay.html`;
  const relay2 = `http://{id}.localhost:${ports.preview}/swa2/preview-relay.html`;
  await page.goto('/preview-root/index.html?relay=' + encodeURIComponent(relay) + '&relay2=' + encodeURIComponent(relay2));
  const r = await page.evaluate(() => (window as unknown as { __previewRoot: Promise<Result> }).__previewRoot);
  expect(r.error, JSON.stringify(r)).toBeUndefined();
  expect(r.url2).toBe(r.url);
  expect(r.loads[0]).toMatchObject({ path: '/', worker: '/swa/preview-serviceworker.js' });
  expect(r.loads[2]).toMatchObject({ path: '/again', worker: '/swa2/preview-serviceworker.js' });
  expect(r.seen.at(-1)).toBe('/again');
});
