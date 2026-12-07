//: fetch() egress primitives as webpod-net's browser-fetch backend sees
// them, in a window and in a dedicated worker. Assertions pin down behaviour
// webpod-net relies on or has to work around.
import { CONTEXTS, runEgress } from './egress';
import { expect, test } from './fixtures';

const SAFELISTED = ['cache-control', 'content-language', 'content-length', 'content-type', 'expires', 'last-modified', 'pragma'];

for (const context of CONTEXTS) {
  test.describe(`egress fetch (${context})`, () => {
    test('responses: status bodies, headers, multi-value, Set-Cookie (NET-001/010/012/020/021)', async ({ page }, testInfo) => {
      const c = await runEgress(page, testInfo, context, ['status_body', 'headers_readable', 'headers_noexpose', 'headers_multi']);
      expect(c.status_body.allBodiesIntact).toBe(true);
      expect(c.status_body.status204.bodyLength).toBe(0);
      expect(c.headers_readable.names).toEqual(expect.arrayContaining(['etag', 'x-custom', 'date', 'content-type']));
      expect(c.headers_noexpose.names.every((n: string) => SAFELISTED.includes(n))).toBe(true);
      expect(c.headers_multi).toMatchObject({ xMulti: 'a, b', vary: 'Accept, Origin', setCookie: null, getSetCookie: [] });
    });

    test('requests: merged headers, forbidden headers, no cookies (NET-022/102/401)', async ({ page }, testInfo) => {
      const { request_headers: r } = await runEgress(page, testInfo, context, ['request_headers']);
      expect(r.xA).toBe('1, 2');
      expect(r.serverSaw.Cookie).toBeNull();
      expect(r.serverSaw.Host).not.toBe('guest.invalid');
      expect(r.serverSaw.Origin).not.toBe('http://guest.invalid');
      expect(r.serverSaw.Referer).not.toBe('http://guest.invalid/');
      // User-Agent is recorded, not asserted: Playwright's device UA override wins over a
      // page-set value in some browsers. See egress-matrix.md for stock-browser behaviour.
    });

    test('streaming: chunks and SSE arrive incrementally (NET-030/031/032)', async ({ page, browserName }, testInfo) => {
      const c = await runEgress(page, testInfo, context, ['stream_timing', 'sse_eventsource', 'sse_fetch']);
      const t = c.stream_timing;
      expect(t.chunkMs).toHaveLength(3);
      expect(t.chunkMs[0]).toBeLessThan(1500);
      expect(t.chunkMs[2] - t.chunkMs[0]).toBeGreaterThan(1500);
      // fetch() resolves on headers, except in Playwright's Firefox (first body byte).
      if (browserName === 'firefox') expect(t.headersFirstResolveMs).toBeGreaterThan(2500);
      else expect(t.headersFirstResolveMs).toBeLessThan(500);
      expect(c.sse_fetch.chunkMs.at(-1) - c.sse_fetch.chunkMs[0]).toBeGreaterThan(700);
      if (c.sse_eventsource.supported) expect(c.sse_eventsource.eventMs).toHaveLength(3);
    });

    test('encoding and ranges: gzip decoded but headers kept, 206 (NET-050/051/052)', async ({ page }, testInfo) => {
      const c = await runEgress(page, testInfo, context, ['gzip', 'range']);
      expect(c.gzip).toMatchObject({ bodyLength: 100000, shaMatches: true, contentEncoding: 'gzip' });
      expect(Number(c.gzip.contentLength)).toBeLessThan(100000);
      expect(c.range).toMatchObject({ status: 206, contentRange: 'bytes 0-99/1000', length: 100 });
    });

    test('redirects and failures (NET-090/100/101)', async ({ page }, testInfo) => {
      const c = await runEgress(page, testInfo, context, ['redirect', 'nocors_error', 'dns_error']);
      expect(c.redirect.follow).toEqual({ status: 200, redirected: true, finalPath: '/status/200' });
      expect(c.redirect.manual).toEqual({ type: 'opaqueredirect', status: 0, location: null });
      expect(c.redirect.errorMode.name).toBe('TypeError');
      // CORS refusals and DNS failures are indistinguishable: same TypeError and message.
      expect(c.nocors_error).toMatchObject({ failed: true, name: 'TypeError' });
      expect(c.dns_error).toMatchObject({ failed: true, name: 'TypeError', message: c.nocors_error.message });
    });

    test('concurrency and latency: 6 connections per HTTP/1.1 origin, h2 negotiated (NET-060/061/070)', async ({ page }, testInfo) => {
      const c = await runEgress(page, testInfo, context, ['concurrency', 'latency']);
      expect(c.concurrency.http1.totalMs).toBeGreaterThan(3500);
      expect(c.concurrency.http2.totalMs).toBeLessThan(2500);
      expect(c.concurrency.http2.protocol).toBe('h2');
      expect(c.concurrency.http1.protocol).toBe('http/1.1');
      expect(c.latency.medianMs).toBeLessThan(20);
    });

    test('bulk transfer and streaming uploads (NET-040/041/080)', async ({ page, browserName }, testInfo) => {
      const c = await runEgress(page, testInfo, context, ['download', 'upload', 'upload_stream']);
      expect(c.download.complete).toBe(true);
      expect(c.upload).toMatchObject({ length: 16 << 20, shaMatches: true });
      const u = c.upload_stream;
      const expected = {
        chromium: { http1: 'failed', http2: 'streamed' },
        firefox: { http1: 'stringified', http2: 'stringified' },
        // Playwright's WebKit streams request bodies over h2 on macOS (CFNetwork), not on Linux.
        webkit: { http1: 'failed', http2: process.platform === 'darwin' ? 'streamed' : 'failed' },
      }[browserName];
      expect({ http1: u.http1.outcome, http2: u.http2.outcome }).toEqual(expected);
    });
  });
}
