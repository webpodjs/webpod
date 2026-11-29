// Self-test of the echo-server / tls-origin fixtures, from an isolated page
// (COEP require-corp) in each browser, so later NET-* cases can rely on them.
import { ECHO, ECHO_WS, TLS } from './env';
import { expect, test } from './fixtures';

test.beforeEach(async ({ page }) => {
  await page.goto('/probe.html');
});

test('status codes keep their body', async ({ page }) => {
  const out = await page.evaluate(async (echo) => {
    const r = await fetch(echo + '/status/404');
    return { status: r.status, body: await r.text() };
  }, ECHO);
  expect(out).toEqual({ status: 404, body: '{"code":404}' });
});

test('set-headers is readable cross-origin, repeated keys merged', async ({ page }) => {
  const h = await page.evaluate(async (echo) => {
    const r = await fetch(echo + '/set-headers?X-Custom=1&ETag=%22abc%22&Vary=Accept&Vary=Origin');
    return { custom: r.headers.get('x-custom'), etag: r.headers.get('etag'), vary: r.headers.get('vary') };
  }, ECHO);
  expect(h).toEqual({ custom: '1', etag: '"abc"', vary: 'Accept, Origin' });
});

test('stream delivers chunks incrementally', async ({ page, browserName }) => {
  const times = await page.evaluate(async (echo) => {
    const t0 = performance.now();
    const r = await fetch(echo + '/stream?chunks=3&interval=400');
    const out = [performance.now() - t0];
    const reader = r.body!.getReader();
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
      out.push(performance.now() - t0);
    }
    return out;
  }, ECHO);
  // Playwright's Firefox resolves fetch() only once the first body byte arrives
  // (any Content-Type, same- or cross-origin); still to be checked on stock Firefox.
  if (browserName === 'firefox') test.info().annotations.push({ type: 'issue', description: 'fetch resolves at first body byte' });
  else expect(times[0]).toBeLessThan(300);
  expect(times.length).toBeGreaterThanOrEqual(4);
  expect(times[1]).toBeLessThan(1000);
  expect(times.at(-1)! - times[1]).toBeGreaterThan(500);
});

test('sse events arrive one by one', async ({ page }) => {
  const ids = await page.evaluate(
    (echo) =>
      new Promise<string[]>((resolve, reject) => {
        const got: string[] = [];
        const es = new EventSource(echo + '/sse?n=3&interval=200');
        es.addEventListener('tick', (e) => {
          got.push((e as MessageEvent).lastEventId);
          if (got.length === 3) {
            es.close();
            resolve(got);
          }
        });
        es.onerror = () => got.length < 3 && reject(new Error('sse error'));
      }),
    ECHO,
  );
  expect(ids).toEqual(['0', '1', '2']);
});

test('bytes match X-Sha256 and support ranges', async ({ page }) => {
  const out = await page.evaluate(async (echo) => {
    const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
    const r = await fetch(echo + '/bytes/1048576');
    const body = await r.arrayBuffer();
    const part = await fetch(echo + '/bytes/1048576', { headers: { Range: 'bytes=1000-1099' } });
    const slice = new Uint8Array(await part.arrayBuffer());
    return {
      ok: hex(await crypto.subtle.digest('SHA-256', body)) === r.headers.get('x-sha256'),
      status: part.status,
      contentRange: part.headers.get('content-range'),
      rangeMatches: slice.length === 100 && slice.every((v, i) => v === new Uint8Array(body)[1000 + i]),
    };
  }, ECHO);
  expect(out).toEqual({ ok: true, status: 206, contentRange: 'bytes 1000-1099/1048576', rangeMatches: true });
});

test('gzip is decoded to the advertised length', async ({ page }) => {
  const len = await page.evaluate(async (echo) => (await (await fetch(echo + '/gzip/100000')).arrayBuffer()).byteLength, ECHO);
  expect(len).toBe(100000);
});

test('upload echoes length and sha256', async ({ page }) => {
  const out = await page.evaluate(async (echo) => {
    const data = new Uint8Array(4 << 20).map((_, i) => i & 0xff);
    const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
    const r = await (await fetch(echo + '/upload', { method: 'POST', body: data })).json();
    return { length: r.length, ok: r.sha256 === hex(await crypto.subtle.digest('SHA-256', data)) };
  }, ECHO);
  expect(out).toEqual({ length: 4 << 20, ok: true });
});

test('redirect and nocors behave like a real origin', async ({ page }) => {
  const out = await page.evaluate(async (echo) => {
    const r = await fetch(echo + '/redirect/302?to=/status/200');
    const nocors = await fetch(echo + '/nocors/status/200').then(
      () => 'ok',
      (e) => (e as Error).name,
    );
    return { redirected: r.redirected, status: r.status, nocors };
  }, ECHO);
  expect(out).toEqual({ redirected: true, status: 200, nocors: 'TypeError' });
});

test('websocket echo, subprotocol and close code', async ({ page }) => {
  const out = await page.evaluate(
    (ws) =>
      new Promise((resolve, reject) => {
        const s = new WebSocket(ws + '/ws', ['echo.v1']);
        s.binaryType = 'arraybuffer';
        const got: unknown[] = [];
        s.onopen = () => {
          s.send('hello');
          s.send(new Uint8Array([1, 2, 3]));
        };
        s.onmessage = (e) => {
          got.push(typeof e.data === 'string' ? e.data : [...new Uint8Array(e.data)]);
          if (got.length === 2) s.send('close:4001:bye');
        };
        s.onclose = (e) => resolve({ protocol: s.protocol, got, code: e.code, reason: e.reason });
        s.onerror = () => reject(new Error('ws error'));
      }),
    ECHO_WS,
  );
  expect(out).toEqual({ protocol: 'echo.v1', got: ['hello', [1, 2, 3]], code: 4001, reason: 'bye' });
});

test('tls-origin serves the same endpoints over https', async ({ request }) => {
  const res = await request.get(TLS + '/status/201', { ignoreHTTPSErrors: true });
  expect(res.status()).toBe(201);
  expect(await res.json()).toEqual({ code: 201 });
  const ca = await request.get(ECHO + '/ca.pem');
  expect(await ca.text()).toContain('BEGIN CERTIFICATE');
});
