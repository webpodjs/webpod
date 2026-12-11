import { test, expect } from './fixtures';

//: Pod.boot({ guest: "on-demand" }) then pod.attachGuest() (docs/design/attach-guest.md) on the staged images/base (any
// image with busybox's wget), engine, FS Worker and net Worker, host-exec built, in this page and in the fixture's
// execution origin.
for (const exec of [false, true]) {
  test('guest "on-demand": a host-only pod, then its guest attached, a host server running on' + (exec ? ' [execution origin]' : ''), async ({ page, browserName }) => {
    test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS (scripts/stage-pod.sh)');
    test.setTimeout(300_000);
    await page.goto(`/attach-guest/index.html?pod=attach-${browserName}-${exec ? 'exec' : 'page'}-${Date.now()}${exec ? '&exec=1' : ''}`);
    const r = await page.evaluate(() => (window as any).__attach);
    console.log(browserName, exec ? 'exec' : 'page', 'boot', r.bootMs, 'ms, attach', r.attachMs, 'ms');
    expect(r.boot, JSON.stringify(r.logs?.slice(-10))).toBeUndefined();
    expect(r.error, JSON.stringify(r.logs?.slice(-10))).toBeUndefined();
    expect(r.atBoot).toEqual({ guestState: 'none', guest: 'on-demand' });
    expect(r.before.uname.code).toBe('UNSUPPORTED');
    expect(r.before.fetch).toBe('from host /a');
    expect(r.before.needs).toEqual(['uname: not a host program']);
    expect(r.states).toEqual(['booting', 'ready']);
    expect(r.after).toEqual({ guestState: 'ready', uname: 'Linux\n', sh: expect.stringMatching(/^3 3\.\n$/), fetch: 'from host /b', guestToHost: 'from host /c', hostChild: 'Linux\n' });
  });
}
