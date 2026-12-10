import { test, expect } from './fixtures';
import { PREVIEW } from './env';

// Full Pod.boot: QEMU-Wasm engine + FS Worker (lazy EROFS base image, persistent ext4 data disk)
// + guest agent in the overlay root. Stage assets with scripts/stage-pod.sh and serve them with
// WEBPOD_E2E_ROOTS=<staged dir> (needs engines/qemu-wasm and packages/fs-worker builds).
const enabled = !!process.env.WEBPOD_E2E_POD;

// One pod at a time: two TCG guests booting in parallel on a small machine (CI runners, the agent
// sandboxes) slow each other enough that a guest's TLS ClientHello can miss the net stack's sniff
// timeout (seen in WebKit: wget https reset when both tests ran in parallel, passes serially).
test.describe.configure({ mode: 'serial' });

// Every test runs twice: the pod in the page, and in the fixture's execution origin
// (BootOptions.executionOrigin, another site: EXEC), where the page talks to it over the frame's
// control port. The engine's JIT settings are read through engine.createWorker, top level only.
const MODES = [
  { exec: false, title: '', query: '' },
  { exec: true, title: ' [execution origin]', query: 'exec=1&' },
];

// An iPad asking for desktop pages has a Mac's user agent, in its Workers too: the SDK tells the engine
// (boot.constrained), which keeps the iPhone's 1000 JIT modules in WebKit. The page's navigator
// is an iPad's here; the engine Worker's stays Linux WebKit's. Top level only (the JIT settings are
// read through engine.createWorker).
test('Pod.boot on an iPad asking for desktop pages: the engine keeps 1000 JIT modules', async ({ page, browserName }) => {
  test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(browserName !== 'webkit', 'the limit is WebKit\'s');
  test.setTimeout(300_000);
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'userAgent', { get: () => 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15' });
    Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => 5 });
  });
  await page.goto(`/pod-boot/index.html?pod=e2e-ipad-${Date.now()}&phase=1`);
  const r = await page.evaluate(() => (window as unknown as { __podBoot: Promise<Record<string, any>> }).__podBoot);
  expect(r.error, r.console).toBeUndefined();
  expect(r.jit).toEqual({ threshold: 4000, jitMaxModules: 1000, regionMax: 16 });
});

for (const m of MODES) {
  test('full Pod.boot: image root, data disk persistence, agent in the pod root' + m.title, async ({ page, browserName }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(300_000);
    const pod = `e2e-${browserName}-${Date.now()}`;
    await page.goto(`/pod-boot/index.html?${m.query}pod=${pod}&phase=1`);
    const first = await page.evaluate(() => (window as unknown as { __podBoot: Promise<Record<string, any>> }).__podBoot);
    console.log(browserName, 'phase 1', JSON.stringify(first.timings));
    console.log(browserName, 'boot timeline', JSON.stringify(first.timeline));
    expect(first.error, first.console).toBeUndefined();
    expect(first.devices).toEqual(['console:console0', 'agent:org.webpod.agent', 'qmp:qmp0', 'blk:webpod-root', 'blk:webpod-data']);
    // The FS Worker's indirect capability reaches the engine's device spec (docs/design/blk-indirect.md).
    expect(first.blkIndirect).toEqual(['webpod-root:true', 'webpod-data:true']);
    // engine-worker.js's JIT settings reach the engine although the SDK prepared its runtime before
    // the boot message: threshold 4000, at most 5000 modules in Firefox and 3000 in WebKit
    //, 16 TBs per region.
    if (!m.exec) expect(first.jit).toEqual({ threshold: 4000, jitMaxModules: browserName === 'firefox' ? 5000 : browserName === 'webkit' ? 3000 : 15000, regionMax: 16 });
    expect(first.osRelease).toContain('Alpine Linux');
    expect(first.df).toMatch(/^overlay\s/m);
    expect(first.wrote).toBe('survives reboot');
    // What the agent starts takes SIGINT and SIGQUIT (^C in a terminal, kill("SIGINT")).
    console.log(browserName, 'signals', JSON.stringify(first.signals));
    expect(first.signals.sigIgn).toBe('SigIgn:\t0000000000000000');
    expect(first.signals.ctrlC.exit).toEqual({ code: null, signal: 'SIGINT' });
    expect(first.signals.killInt.exit).toEqual({ code: null, signal: 'SIGINT' });
    await page.goto(`/pod-boot/index.html?${m.query}pod=${pod}&phase=2`);
    const second = await page.evaluate(() => (window as unknown as { __podBoot: Promise<Record<string, any>> }).__podBoot);
    console.log(browserName, 'phase 2', JSON.stringify(second.timings));
    expect(second.error, second.console).toBeUndefined();
    expect(second.persisted).toBe('survives reboot');
  });

  // /workspace: the guest's init does not mount the 9p share any more; the SDK has the agent mount
  // it once it answers (older engines whose init still mounts it answer EBUSY, also fine).
  test('Pod.boot with /workspace: the share is mounted in the guest, page writes are visible' + m.title, async ({ page, browserName }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(300_000);
    await page.goto(`/pod-boot/index.html?${m.query}pod=e2e-ws-${browserName}-${Date.now()}&phase=1&ws=1`);
    const r = await page.evaluate(() => (window as unknown as { __podBoot: Promise<Record<string, any>> }).__podBoot);
    expect(r.error, r.log).toBeUndefined();
    expect(r.devices).toContain('9p:webpod-ws');
    expect(r.ws.mounts).toMatch(/^webpod-ws \/workspace 9p /m);
    expect(r.ws.cat).toBe('page side');
    expect(r.timeline.some((e: { event: string }) => e.event.startsWith('mounted /workspace'))).toBe(true);
  });

  // Page changes to /workspace replayed in the guest (docs/design/workspace-fs.md §3, §5): local
  // paths on the data disk, sequential page writes into a new tree (no ENOENT), a guest inotify
  // watcher seeing every page create, no lost rewrite, and pod.fs.watch without replay echoes.
  test('Pod.boot with /workspace: page changes are replayed in the guest' + m.title, async ({ page, browserName }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(300_000);
    await page.goto(`/pod-boot/index.html?${m.query}pod=e2e-replay-${browserName}-${Date.now()}&phase=1&ws=1&replay=1`);
    const r = await page.evaluate(() => (window as unknown as { __podBoot: Promise<Record<string, any>> }).__podBoot);
    expect(r.error, r.log).toBeUndefined();
    const x = r.replay;
    console.log(browserName, 'replay', JSON.stringify(x));
    expect(x.localMount).toBe('ext4');
    expect(x.rootListing).not.toContain('node_modules');
    expect(x.localCat).toBe('nm');
    expect(x.unwatched.count).toBe('300');
    expect(x.unwatched.tmp).toBe('0');
    test.skip(x.inotifyd === 'none', 'no inotifyd in the image');
    expect(x.watched.count).toBe('20');
    expect(x.watched.g0).toBe('again4');
    expect(x.watched.pageEvents).toEqual({ creates: 20, deletes: 0, tmp: 0 });
    // Needs a guest kernel whose 9p inotify works (fix/guest-9p-inotify).
    if (x.guestInotify) expect(x.watched.guestSaw).toBe(20);
    else console.log(browserName, 'replay: guest inotify on /workspace sees nothing (guest kernel without the 9p inode fix)');
  });

  // First visit from the image's published boot snapshot (engine.bootSnapshot): needs <image>/boot/,
  // e.g. webpod-build snapshot <staged images/base> --engine <engine dist> --data 256 (the fixture's
  // data disk; its NIC and /workspace share are the default device table's). The first boot of the
  // pod resumes from it on the snapshot's machine (1 GiB from boot.json); the second resumes it too on the
  // pod's own disk (a snapshot taken before the data disk, boot.json point "pre-root"), or boots cold (older).
  test('Pod.boot with a published boot snapshot: warm first boot, later boots warm (pre-root) or cold' + m.title, async ({ page, browserName, request }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    const snap = await request.get('/images/base/boot/boot.json');
    test.skip(!snap.ok(), 'no boot snapshot staged under images/base/boot/');
    const preRoot = (await snap.json()).point === 'pre-root';
    test.fixme(browserName === 'webkit', 'guest does not run under Playwright WebKit yet');
    test.setTimeout(300_000);
    const pod = `e2e-boot-${browserName}-${Date.now()}`;
    const boot = async (phase: number) => {
      await page.goto(`/pod-boot/index.html?${m.query}pod=${pod}&phase=${phase}&boot=1&ws=1&net=1`);
      const r = await page.evaluate(() => (window as unknown as { __podBoot: Promise<Record<string, any>> }).__podBoot);
      console.log(browserName, `boot snapshot phase ${phase}`, r.bootedFrom, JSON.stringify(r.timings));
      expect(r.error, r.log).toBeUndefined();
      expect(r.memory).toBe('1024M');
      expect(r.ws.mounts).toMatch(/^webpod-ws \/workspace 9p /m);
      expect(r.ws.cat).toBe('page side');
      return r;
    };
    const first = await boot(1);
    expect(first.bootedFrom).toBe('snapshot');
    expect(first.wrote).toBe('survives reboot');
    const second = await boot(2);
    expect(second.bootedFrom).toBe(preRoot ? 'snapshot' : 'cold');
    expect(second.persisted).toBe('survives reboot');
  });

  // The same with the net Worker (/net-worker/, staged by scripts/stage-pod.sh): DHCP and DNS from the
  // gateway, HTTP and HTTPS (TLS interception, the pod CA in the guest's trust stores, no -k) through
  // the browser's fetch() to the fixture echo servers, pod.fetch and a preview of a guest service,
  // also on a preview origin of its own (another site, the SDK's relay). The CA is keyed by the pod
  // name, so the second boot must present the same one.
  test('Pod.boot with the net Worker: DHCP, DNS, HTTP(S) egress, pod.fetch, preview, stable CA' + m.title, async ({ page, browserName }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(300_000);
    const pod = `e2e-net-${browserName}-${Date.now()}`;
    // Phase 2 registers the preview worker at the root scope, which also covers the pod's
    // Workers (Firefox never finished activating it while they were blocked in Atomics.wait), and
    // shows the preview on the preview origin too. Not in phase 1: Playwright's Firefox does not
    // finish navigating away from an isolated page that embeds a cross-site frame (any frame, an
    // empty one too), so the relay's frame comes last.
    const boot = async (phase: number) => {
      // {id} in the query: the preview's own relay frame (an origin per preview needs wildcard DNS).
      const sw = phase === 2 ? `&sw=/preview-serviceworker.js&relay=${encodeURIComponent(PREVIEW + '/preview-relay.html?p={id}')}` : '';
      await page.goto(`/pod-boot/index.html?${m.query}pod=${pod}&phase=${phase}&net=1${sw}`);
      const r = await page.evaluate(() => (window as unknown as { __podBoot: Promise<Record<string, any>> }).__podBoot);
      console.log(browserName, `net phase ${phase}`, JSON.stringify(r.timings), `CA ${r.net?.caFingerprint?.slice(0, 16)}`);
      if (r.netLog) console.log(browserName, 'net Worker log:', r.netLog.join(' | '));
      expect(r.error, r.log).toBeUndefined();
      expect(r.devices).toContain('net:net0');
      const n = r.net;
      expect(n.dhcp.out).toMatch(/inet 192\.168\.127\.2\/24/);
      expect(n.dhcp.out).toMatch(/default via 192\.168\.127\.1/);
      expect(n.dns.out).toMatch(/Address:\s+198\.1[89]\.\d+\.\d+/); // NET-210 fake IP
      expect(n.http.code, n.http.out).toBe(0); // NET-200 transparent HTTP
      expect(n.http.out).toContain('"host":"echo.webpod.test:');
      if (n.hasCurl) {
        expect(n.curlHttps.code, n.curlHttps.out).toBe(0); // NET-220
        expect(n.curlHttps.out).toContain('echo.webpod.test:');
      }
      expect(n.wgetHttps.code, n.wgetHttps.out).toBe(0); // NET-223
      expect(n.gzipNoExpose.out.trim().split(/\s+/), n.gzipNoExpose.out).toEqual(['100000', '100000']); // NET-053
      expect(n.caKeyInGuest.out).toBe('0'); // NET-228
      expect(n.fetch).toEqual({ status: 200, body: '<h1 id="t">served by the guest</h1>' }); // NET-501
      expect(n.preview.title, JSON.stringify(n.preview)).toBe('served by the guest'); // NET-500
      if (phase === 2) {
        // NET-507: the guest's page runs on the preview origin, the page is out of its reach (and it
        // out of the page's).
        const r = n.previewRelay;
        expect(r?.error, JSON.stringify(r)).toBeUndefined();
        expect(r.url.startsWith(`${PREVIEW}/__webpod/`), r.url).toBe(true);
        expect(r).toMatchObject({ probe: 'served by the guest', origin: PREVIEW, from: PREVIEW, hostAccess: false, pageAccess: false });
        expect(r.frames).toHaveLength(1);
        expect(r.frames[0]).toMatch(/\/preview-relay\.html\?p=[0-9a-f]{32}$/);
        expect(r.framesAfterDispose).toBe(0);
      }
      return n;
    };
    const first = await boot(1);
    const second = await boot(2);
    expect(second.caFingerprint).toBe(first.caFingerprint); // NET-227
  });
}
