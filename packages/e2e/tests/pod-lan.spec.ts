import { test, expect } from './fixtures';

// NET-506: two full pods (staged like pod-boot by scripts/stage-pod.sh, net Worker included) on
// one page LAN reach each other by host name; the allow list of the client pod refuses what it
// does not list. Also both in the execution origin (BootOptions.executionOrigin), where the LAN
// lives in its frame; a pod in the other place may not join it.
const enabled = !!process.env.WEBPOD_E2E_POD;

for (const m of [{ title: '', query: '' }, { title: ' [execution origin]', query: 'exec=1&' }]) {
  test('two pods on a page LAN: curl http://pod-b:8000 by name, allow list (NET-506)' + m.title, async ({ page, browserName }) => {
    test.skip(!enabled, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
    test.setTimeout(400_000);
    await page.goto(`/pod-lan/index.html?${m.query}run=${browserName}-${Date.now()}`);
    const r = await page.evaluate(() => (window as unknown as { __podLan: Promise<Record<string, any>> }).__podLan);
    console.log(browserName, 'pod LAN', JSON.stringify(r.timings));
    expect(r.error, r.log).toBeUndefined();
    expect(r.leaseA.out).toMatch(/inet 198\.19\.\d+\.\d+\/26/);
    expect(r.leaseB.out).toMatch(/inet 198\.19\.\d+\.\d+\/26/);
    expect(r.dns.out).toMatch(/Address:\s+198\.19\.\d+\.\d+/);
    expect(r.http.code, r.http.out).toBe(0);
    expect(r.http.out).toBe('served by pod-b');
    expect(r.local.out).toBe('hi');
    expect(r.blocked.out, 'pod-b:7000 is not in pod-a\'s allow list').not.toBe('hi');
    expect(r.mixed, 'a pod in another place cannot join the LAN').toBe('EINVAL');
  });
}
