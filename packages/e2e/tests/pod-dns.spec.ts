import { existsSync } from 'node:fs';
import { test, expect } from './fixtures';
import { startDnsServer } from '../lib/dns.mjs';
import { startRelay } from '../lib/relay.mjs';

//: DNS records other than A and AAAA through the pod's relay (webpod-relay on loopback, lib/relay.mjs) to its
// upstream resolver (a mock, lib/dns.mjs), for the guest (busybox nslookup, its node) and host processes, from one
// cache. What the mock got is checked too: no A or AAAA question, each question once.
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));

type Run = { runner: string; code: number; stdout: string; stderr: string };

test('DNS through the relay: SRV, TXT, CNAME, ... for the guest and host processes', async ({ page, browserName }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.setTimeout(600_000);
  const dns = await startDnsServer();
  const relay = await startRelay();
  try {
    const q = `host=1&pod=e2e-dns-${browserName}-${Date.now()}&relay=${encodeURIComponent(relay.url)}&dns=127.0.0.1:${dns.port}`;
    await page.goto(`/pod-live/index.html?${q}#token=${relay.token()}`);
    const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
    expect(ready.error, ready.log).toBeUndefined();
    const sh = (cmd: string) => page.evaluate((c) => (window as any).__sh(c), cmd) as Promise<string>;
    const node = (args: string[]) =>
      page.evaluate(async (a) => {
        const p = (window as any).__pod.spawn('node', a, { stdin: '' });
        const [stdout, stderr, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]);
        return { runner: p.runner, code: st.code, stdout, stderr } as Run;
      }, args);

    // The pod's init asks for a DHCP lease in the background (udhcpc -b).
    const lease = await sh([
      "lease() { ip -4 addr show eth0 | grep -q 'inet '; }",
      'i=0; while ! lease && [ $i -lt 30 ]; do sleep 1; i=$((i+1)); done',
      'lease || { ip link set eth0 up && timeout 30 udhcpc -i eth0 -n -q -t 5 -T 2; }',
      'ip -4 addr show eth0 | grep inet; cat /etc/resolv.conf',
    ].join('; '));
    expect(lease).toMatch(/nameserver 192\.168\.127\.1/);
    // The guest: busybox nslookup (musl), UDP to the gateway.
    const srv = await sh('nslookup -type=srv _sip._tcp.t200.test');
    expect(srv).toMatch(/_sip\._tcp\.t200\.test\s+service = 10 60 5060 sip1\.t200\.test/);
    expect(srv).toMatch(/service = 20 40 5061 sip2\.t200\.test/);
    expect(await sh('nslookup -type=txt t200.test')).toContain('"v=spf1 -all"');
    // A CNAME answer with its target's A: the CNAME stays, the A goes. The target's A is the gateway's, a fake IP.
    const cname = await sh('nslookup -type=cname alias.t200.test');
    expect(cname).toMatch(/canonical name = t200\.test/);
    expect(cname).not.toMatch(/192\.0\.2\./);
    expect(await sh('nslookup sip1.t200.test')).toMatch(/Address:\s+198\.18\.\d+\.\d+/);
    expect(await sh('nslookup -type=txt nxdomain.t200.test')).toMatch(/NXDOMAIN/);
    // The guest's node (c-ares): the TXT answer larger than 512 bytes comes truncated over UDP, whole over TCP.
    const script = "const d = require('dns').promises; Promise.all([d.resolveSrv('_sip._tcp.t200.test'), d.resolveTxt('big.t200.test'), d.resolveMx('t200.test')]).then(([s, t, m]) => console.log(s.map((x) => x.name).join(), t.length, m[0].exchange))";
    expect(await sh(`WEBPOD_NODE=guest node -e "${script}"`)).toBe('sip1.t200.test,sip2.t200.test 12 mx1.t200.test');
    // A host process.
    const host = await node(['-e', "const d = require('dns').promises; Promise.all([d.resolveSrv('_sip._tcp.t200.test'), d.resolveTxt('big.t200.test'), d.resolveCaa('t200.test'), d.reverse('192.0.2.10')]).then(([s, t, c, r]) => console.log(s.map((x) => x.name + ':' + x.port).join(), t.length, c[0].issue, r[0]))"]);
    expect(host).toEqual({ runner: 'host', code: 0, stdout: 'sip1.t200.test:5060,sip2.t200.test:5061 12 letsencrypt.org t200.test\n', stderr: '' });

    const asked = dns.queries.map((x) => x.type + ' ' + x.name.toLowerCase());
    console.log(browserName, 'upstream questions:', asked.join(', '));
    expect(asked.filter((x) => /^(A|AAAA) /.test(x))).toEqual([]);
    expect(dns.count('_sip._tcp.t200.test', 'SRV')).toBe(1);
    expect(dns.count('big.t200.test', 'TXT')).toBe(1);
    expect(dns.queries.every((x) => x.proto === 'tcp')).toBe(true);
  } finally {
    relay.close();
    dns.close();
  }
});
