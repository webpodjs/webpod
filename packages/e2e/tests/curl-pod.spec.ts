import { existsSync, readFileSync } from 'node:fs';
import { test, expect } from './fixtures';
import { ports } from './env';

// (wasix-lite's sockets) with @webpodjs/tool-curl: curl.wasm, a WASIX program (libwebpod-wasix's sockets
// and resolver, OpenSSL 3.5), as a host process's child in a pod. Its connections are the net Worker's host
// connections; its own TLS is the net Worker's interception (a certificate the pod's CA signs), which it trusts as the
// guest does: the controller puts the guest's CA files into host processes' read-only tree (/etc/webpod/pod-ca.pem, the
// system bundle /etc/ssl/certs/ca-certificates.crt, the agent's /etc/webpod/certs) and the CA's variables
// (SSL_CERT_FILE, CURL_CA_BUNDLE, ...) into a pod.spawn's environment; without them curl's own default (the system
// bundle) is there too. Against the fixture's echo servers (http and https, the latter with a CA of its own the
// browser is told to take) and a real site, registry.npmjs.org (unless WEBPOD_E2E_OFFLINE=1). The base image (no node
// in the guest). Staged by scripts/stage-pod.sh, and in the same roots by scripts/stage-tool.sh curl: curl/tool.tgz.
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));
const curlStaged = (process.env.WEBPOD_E2E_ROOTS ?? '').split(':').some((r) => r && existsSync(r + '/curl/tool.tgz'));
const CURL = '/workspace/curl/package/bin/curl.wasm';

type Ran = { runner: string; code: number | null; signal: string | null; out: string; err: string };

test('curl on the host: its sockets through the net Worker, its TLS trusting the pod CA', async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.skip(!curlStaged, 'stage curl/tool.tgz: sh scripts/stage-tool.sh curl <webpodjs-tool-curl-*.tgz> <roots>');
  test.setTimeout(300_000);
  await page.goto(`/pod-live/index.html?host=1&net=1&pod=e2e-curl-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  // A CA that did not sign what curl gets (the fixture's own, which signed the echo server's certificate).
  const otherCa = readFileSync(new URL('../.certs/ca.pem', import.meta.url), 'utf8');
  const r = await page.evaluate(async ({ http, tls, online, otherCa, curl }) => {
    const w = window as any;
    const pod = w.__pod;
    const sh = (cmd: string): Promise<string> => w.__sh(cmd);
    const { importTar } = await import('/sdk/index.js' as string);
    await importTar(pod.fs, (await fetch('/curl/tool.tgz')).body!.pipeThrough(new DecompressionStream('gzip')), '/workspace/curl');
    await pod.fs.writeFile('/workspace/other-ca.pem', otherCa);
    await sh('chmod 755 ' + curl);
    // The guest's DHCP lease, and its CA installed (the agent's profile names its files).
    await sh("for i in $(seq 1 100); do grep -q '^eth0\\s00000000' /proc/net/route && break; sleep 0.1; done");
    await sh('for i in $(seq 1 300); do [ -f /etc/profile.d/webpod-ca.sh ] && break; sleep 0.1; done');
    // curl as a host node process's child (spawnSync), with that process's environment or the one given.
    const run = async (args: string[], env?: string): Promise<Ran> => {
      const code = "const r = require('child_process').spawnSync(" + JSON.stringify(curl) + ", " + JSON.stringify(args) + ", { encoding: 'utf8'" + (env ? ", env: " + env : '') + " }); console.log(JSON.stringify({ code: r.status, signal: r.signal, out: (r.stdout || '').slice(0, 3000), err: (r.stderr || '').slice(0, 8000) }))";
      const p = pod.spawn('node', ['-e', code], { stdin: '' });
      const [stdout, stderr, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]);
      try { return { runner: p.runner, ...JSON.parse(stdout) }; } catch { return { runner: p.runner, code: st.code, signal: null, out: stdout, err: stderr.slice(0, 600) }; }
    };
    // The host process's CA variables (the pod's, as the guest's processes have them) and the files they name.
    const vars = await (async () => {
      const p = pod.spawn('node', ['-e', "const fs = require('fs'); const f = (p) => { try { return fs.readFileSync(p, 'utf8').includes('BEGIN CERTIFICATE'); } catch (e) { return e.code; } }; console.log(JSON.stringify({ SSL_CERT_FILE: process.env.SSL_CERT_FILE, CURL_CA_BUNDLE: process.env.CURL_CA_BUNDLE, caFile: f('/etc/webpod/pod-ca.pem'), bundle: f('/etc/ssl/certs/ca-certificates.crt') }))"], { stdin: '' });
      return JSON.parse(await new Response(p.stdout).text());
    })();
    const out: Record<string, unknown> = { vars };
    out.http = await run(['-sS', http + '/headers']);
    out.https = await run(['-sS', tls + '/headers']);
    // without the variables: curl's own default, the system bundle (/etc/ssl/certs/ca-certificates.crt), the pod CA in it
    out.httpsNoVars = await run(['-sS', tls + '/headers'], "{ PATH: process.env.PATH, HOME: process.env.HOME }");
    // a CA that is not the pod's: verification fails (curl's 60)
    out.untrusted = await run(['-sS', '--cacert', '/workspace/other-ca.pem', '--capath', '/nonexistent', tls + '/headers']);
    out.verbose = await run(['-sS', '-v', '-o', '/dev/null', tls + '/headers']);
    if (online) out.site = await run(['-sS', '-o', '/dev/null', '-w', '%{http_code} %{ssl_verify_result} %{size_download}', 'https://registry.npmjs.org/is-number']);
    return out;
  }, { http: `http://echo.webpod.test:${ports.echo}`, tls: `https://echo.webpod.test:${ports.tls}`, online: process.env.WEBPOD_E2E_OFFLINE !== '1', otherCa, curl: CURL });
  const ran = (x: unknown) => x as Ran;
  console.log('curl-pod', JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, k === 'vars' ? v : { runner: ran(v).runner, code: ran(v).code }]))));
  expect(r.vars).toMatchObject({ caFile: true, bundle: true });
  expect(String((r.vars as Record<string, unknown>).SSL_CERT_FILE)).toMatch(/^\/etc\//);
  for (const k of ['http', 'https', 'httpsNoVars']) {
    const x = ran(r[k]);
    expect(x.runner, k).toBe('host');
    expect(x.code, k + ': ' + x.err).toBe(0);
    expect(x.out, k).toContain('echo.webpod.test:');
  }
  // curl's CURLE_PEER_FAILED_VERIFICATION
  expect(ran(r.untrusted).code, ran(r.untrusted).err).toBe(60);
  expect(ran(r.untrusted).err).toMatch(/SSL certificate OpenSSL verify result: self-signed certificate in certificate chain/);
  expect(ran(r.verbose).code, ran(r.verbose).err).toBe(0);
  expect(ran(r.verbose).err).toMatch(/SSL certificate verified via OpenSSL/);
  if (r.site) {
    const s = ran(r.site);
    // (its status, verification's 0 and what it read)
    expect(s.code, s.err).toBe(0);
    expect(s.out).toMatch(/^200 0 [1-9]\d*$/);
  }
});
