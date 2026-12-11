import { test, expect, type Page } from './fixtures';

// The guest's own listeners on pod.net.on("listen" | "close") (docs/design/listen-events.md): a guest server's
// listen and close, and one that comes and goes in 200 ms, each reported, a few ms after it happened where the guest
// kernel has its listen events (/proc/net/webpod_listen); polled (every second, every 250 ms for 5 s after a spawn)
// with an older engine, which may not see the short one. Staged like pod-boot (scripts/stage-pod.sh).
const enabled = !!process.env.WEBPOD_E2E_POD;

type Seen = { kind: string; port: number; runner: string; at: number };

async function open(page: Page, pod: string) {
  await page.goto(`/pod-live/index.html?pod=${pod}`);
  const r = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(r.error, r.log).toBeUndefined();
}

test("the guest's listeners are reported as they start and end, a short one too", async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.setTimeout(300_000);
  await open(page, `e2e-listen-guest-${browserName}-${Date.now()}`);
  const r = await page.evaluate(async () => {
    const pod = (window as any).__pod;
    const seen: Seen[] = [];
    const off = [pod.net.on('listen', (e: any) => seen.push({ kind: 'listen', port: e.port, runner: e.runner, at: performance.now() })),
      pod.net.on('close', (e: any) => seen.push({ kind: 'close', port: e.port, runner: e.runner, at: performance.now() }))];
    // A process that has run for a while (past the agent's fast polling after a spawn), then prints "go" right
    // before it listens: the time from that line to the listen event.
    const run = async (script: string) => {
      const p = await pod.spawn('sh', ['-c', script]);
      const reader = p.stdout.getReader(), dec = new TextDecoder();
      let s = '', go = 0;
      for (;;) {
        const { value, done } = await reader.read();
        if (value) s += dec.decode(value, { stream: true });
        if (!go && s.includes('go')) go = performance.now();
        if (done) break;
      }
      await p.exit;
      return go;
    };
    const until = (f: () => boolean, ms: number) => new Promise<void>((ok) => { const t0 = performance.now(); const tick = () => (f() || performance.now() - t0 > ms ? ok() : setTimeout(tick, 20)); tick(); });
    const out: Record<string, unknown> = {};
    // a server for 2 s
    let go = await run('sleep 6; echo go; nc -l -p 8123 >/dev/null 2>&1 </dev/null & p=$!; sleep 2; kill $p; wait $p 2>/dev/null; echo done');
    await until(() => seen.some((e) => e.port === 8123 && e.kind === 'close'), 5000);
    const l = seen.find((e) => e.port === 8123 && e.kind === 'listen'), c = seen.find((e) => e.port === 8123 && e.kind === 'close');
    out.server = { listen: l ? Math.round(l.at - go) : null, close: c ? Math.round(c.at - go) : null, runner: l?.runner };
    // a server for 200 ms
    go = await run('sleep 6; echo go; nc -l -p 8124 >/dev/null 2>&1 </dev/null & p=$!; sleep 0.2; kill $p; wait $p 2>/dev/null; echo done');
    await until(() => seen.some((e) => e.port === 8124 && e.kind === 'close'), 3000);
    out.short = seen.filter((e) => e.port === 8124).map((e) => e.kind + ' ' + Math.round(e.at - go));
    off.forEach((f: () => void) => f());
    return out;
  });
  console.log('pod-listen', JSON.stringify(r));
  const s = r.server as { listen: number | null; close: number | null; runner: string };
  expect(s.runner).toBe('guest');
  expect(s.listen).not.toBeNull();
  expect(s.close).not.toBeNull();
  if (process.env.WEBPOD_E2E_LISTEN_EVENTS !== '0') {
    // the kernel's events: as they happen (the go line's own way to the page is most of it)
    expect(s.listen!).toBeLessThan(500);
    expect((r.short as string[]).map((x) => x.split(' ')[0])).toEqual(['listen', 'close']);
  }
});
