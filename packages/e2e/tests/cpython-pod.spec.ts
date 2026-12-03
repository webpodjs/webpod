import { existsSync, readFileSync } from 'node:fs';
import { test, expect } from './fixtures';
import { ports } from './env';

//: @webpodjs/tool-cpython (3.15.2-wp.2, CPython on libwebpod-wasix: abi wasix-lite) with
// sockets and processes: python.wasm a host node process's child in a pod with host=1&net=1. ssl over the net
// Worker's connections (their TLS the net Worker's interception, a certificate the pod's CA signs), trusting the pod
// CA as the guest does: the CA's variables a pod.spawn's host process has (SSL_CERT_FILE, ...), and without them
// OpenSSL's defaults at /etc/ssl, which host processes' read-only tree has with the pod's CA; urllib and http.client
// against the fixture's echo servers (http and https), a chain of another CA refused. subprocess's children: node,
// the wasm itself, the guest's programs; os.system and os.popen (the guest's sh). Online (unless
// WEBPOD_E2E_OFFLINE=1): PyPI's JSON by urllib, pip's wheel downloaded and checked by urllib and hashlib, and pip
// download run from that wheel (pip_run.py). The base image (no node in the guest). Staged by
// scripts/stage-pod.sh, and in the same roots by scripts/stage-tool.sh cpython: cpython/tool.tgz.
const hostBuilt = existsSync(new URL('../../host-exec/dist/worker.js', import.meta.url));
const staged = (process.env.WEBPOD_E2E_ROOTS ?? '').split(':').some((r) => r && existsSync(r + '/cpython/tool.tgz'));
const PKG = '/workspace/cpython/package';

type Ran = { runner: string; code: number | null; signal: string | null; out: string; err: string };

const TLS_PY = [
  'import http.client, json, os, ssl, sys, urllib.error, urllib.parse, urllib.request',
  'plain, tls = sys.argv[1], sys.argv[2]',
  'paths = ssl.get_default_verify_paths()',
  'print("defaults", paths.openssl_cafile, paths.openssl_capath)',
  'print("env", os.environ.get("SSL_CERT_FILE"))',
  'print("http", json.loads(urllib.request.urlopen(plain + "/headers?via=urllib", timeout=60).read())["url"])',
  'print("https", json.loads(urllib.request.urlopen(tls + "/headers?via=urllib", timeout=60).read())["url"])',
  'u = urllib.parse.urlsplit(tls)',
  'c = http.client.HTTPSConnection(u.hostname, u.port, timeout=60)',
  'c.request("GET", "/headers?via=http.client")',
  'r = c.getresponse()',
  'print("http.client", r.status, json.loads(r.read())["url"])',
  'try:',
  '    urllib.request.urlopen(tls + "/headers", context=ssl.create_default_context(cafile="/workspace/other-ca.pem"), timeout=60)',
  '    print("untrusted: opened")',
  'except urllib.error.URLError as e:',
  '    print("untrusted", type(e.reason).__name__, getattr(e.reason, "verify_message", None))',
  '',
].join('\n');

const PROCS_PY = [
  'import os, subprocess, sys',
  'r = subprocess.run(["node", "-p", "process.release.name"], capture_output=True, text=True)',
  'print("node", r.returncode, r.stdout.strip())',
  'r = subprocess.run(["node", "-e", "process.stdin.pipe(process.stdout)"], input="through a pipe", capture_output=True, text=True)',
  'print("pipe", r.stdout)',
  'r = subprocess.run([os.environ["PY_WASM"], "-c", "import sys; print(sys.platform, sys.version_info[:2])"], capture_output=True, text=True)',
  'print("wasm", r.returncode, r.stdout.strip() + (" " + r.stderr.strip()[-300:] if r.stderr.strip() else ""))',
  'r = subprocess.run(["uname", "-s"], capture_output=True, text=True)',
  'print("guest", r.returncode, r.stdout.strip())',
  'r = subprocess.run(["sh", "-c", "echo $((6 * 7)); exit 4"], capture_output=True, text=True)',
  'print("sh", r.returncode, r.stdout.strip())',
  'print("system", os.system("exit 3") >> 8)',
  'print("popen", os.popen("echo from-sh").read().strip())',
  '',
].join('\n');

const PIP_PY = [
  'import hashlib, json, urllib.request',
  'meta = json.loads(urllib.request.urlopen("https://pypi.org/pypi/pip/json", timeout=120).read())',
  'whl = next(f for f in meta["urls"] if f["packagetype"] == "bdist_wheel")',
  'data = urllib.request.urlopen(whl["url"], timeout=300).read()',
  'open("/workspace/py/pip.whl", "wb").write(data)',
  'print("pip", meta["info"]["version"], len(data) > 100000, hashlib.sha256(data).hexdigest() == whl["digests"]["sha256"])',
  '',
].join('\n');

// pip from its wheel (python pip.whl/pip), what this build has not yet stood in for, each named on stderr: os.getuid
// and the rest (pip's platformdirs), the mmap module (imported by pip's cachecontrol and rich; pip download maps
// nothing).
const PIP_RUN_PY = [
  'import os, runpy, sys, types',
  'for n in ("getuid", "geteuid", "getgid", "getegid"):',
  '    if not hasattr(os, n):',
  '        setattr(os, n, lambda: 0)',
  '        print("stand-in: os." + n, file=sys.stderr)',
  'try:',
  '    import mmap',
  'except ImportError:',
  '    m = sys.modules["mmap"] = types.ModuleType("mmap")',
  '    m.mmap, m.ACCESS_READ, m.ACCESS_WRITE, m.ACCESS_COPY, m.PAGESIZE = type("mmap", (), {}), 1, 2, 3, 65536',
  '    print("stand-in: mmap", file=sys.stderr)',
  'sys.path.insert(0, "pip.whl")',
  'sys.argv = ["pip", *sys.argv[1:]]',
  'runpy.run_module("pip", run_name="__main__", alter_sys=True)',
  '',
].join('\n');

test('CPython on the host: subprocess, sockets, ssl trusting the pod CA, pip download', async ({ page }) => {
  test.skip(!process.env.WEBPOD_E2E_POD, 'set WEBPOD_E2E_POD=1 and WEBPOD_E2E_ROOTS to a dir staged by scripts/stage-pod.sh');
  test.skip(!hostBuilt, 'packages/host-exec/dist is not built (npm run build -w @webpodjs/host-exec)');
  test.skip(!staged, 'stage cpython/tool.tgz: sh scripts/stage-tool.sh cpython <webpodjs-tool-cpython-*.tgz> <roots>');
  test.setTimeout(900_000);
  await page.goto(`/pod-live/index.html?host=1&net=1&pod=e2e-cpython-${Date.now()}`);
  const ready = await page.evaluate(() => (window as unknown as { __ready: Promise<{ error?: string; log?: string }> }).__ready);
  expect(ready.error, ready.log).toBeUndefined();
  // A CA that did not sign what python gets (the fixture's own, which signed the echo server's certificate).
  const otherCa = readFileSync(new URL('../.certs/ca.pem', import.meta.url), 'utf8');
  const r = await page.evaluate(async ({ http, tls, online, otherCa, pkg, scripts }) => {
    const w = window as any;
    const pod = w.__pod;
    const sh = (cmd: string): Promise<string> => w.__sh(cmd);
    const { importTar } = await import('/sdk/index.js' as string);
    await importTar(pod.fs, (await fetch('/cpython/tool.tgz')).body!.pipeThrough(new DecompressionStream('gzip')), '/workspace/cpython');
    await sh('mkdir -p /workspace/py && chmod 755 ' + pkg + '/bin/python.wasm');
    await pod.fs.writeFile('/workspace/other-ca.pem', otherCa);
    for (const [name, text] of Object.entries(scripts)) await pod.fs.writeFile('/workspace/py/' + name, text as string);
    // The guest's DHCP lease, and its CA installed (the agent's profile names its files).
    await sh("for i in $(seq 1 100); do grep -q '^eth0\\s00000000' /proc/net/route && break; sleep 0.1; done");
    await sh('for i in $(seq 1 300); do [ -f /etc/profile.d/webpod-ca.sh ] && break; sleep 0.1; done');
    // python.wasm as a host node process's child (spawnSync), PYTHONHOME the package's (its manifest's), with that
    // process's environment or only PATH and HOME besides.
    const run = async (args: string[], bare = false): Promise<Ran> => {
      const env = (bare ? '{ PATH: process.env.PATH, HOME: process.env.HOME' : '{ ...process.env') + ', PYTHONHOME: ' + JSON.stringify(pkg) + ', PY_WASM: ' + JSON.stringify(pkg + '/bin/python.wasm') + ' }';
      const code = "const r = require('child_process').spawnSync(" + JSON.stringify(pkg + '/bin/python.wasm') + ', ' + JSON.stringify(args) + ", { cwd: '/workspace/py', encoding: 'utf8', env: " + env + " }); console.log(JSON.stringify({ code: r.status, signal: r.signal, out: (r.stdout || '').slice(0, 4000), err: (r.stderr || '').slice(-4000) }))";
      const p = pod.spawn('node', ['-e', code], { stdin: '' });
      const [stdout, stderr, st] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exit]);
      try { return { runner: p.runner, ...JSON.parse(stdout) }; } catch { return { runner: p.runner, code: st.code, signal: null, out: stdout, err: stderr.slice(-2000) }; }
    };
    const out: Record<string, Ran> = {};
    out.tls = await run(['tls.py', http, tls]);
    // without the CA's variables: OpenSSL's defaults (/etc/ssl/cert.pem, /etc/ssl/certs), the pod CA in them
    out.tlsBare = await run(['tls.py', http, tls], true);
    out.procs = await run(['procs.py']);
    if (online) {
      out.pypi = await run(['pip.py']);
      out.pip = await run(['pip_run.py', 'download', '--no-deps', '--progress-bar', 'off', '--disable-pip-version-check', '--no-cache-dir', '-d', 'dl', 'six==1.17.0']);
      out.wheel = await run(['-c', 'import os, zipfile; f = "dl/six-1.17.0-py2.py3-none-any.whl"; print(os.path.getsize(f) > 1000, "six.py" in zipfile.ZipFile(f).namelist())']);
    }
    return out;
  }, { http: `http://echo.webpod.test:${ports.echo}`, tls: `https://echo.webpod.test:${ports.tls}`, online: process.env.WEBPOD_E2E_OFFLINE !== '1', otherCa, pkg: PKG, scripts: { 'tls.py': TLS_PY, 'procs.py': PROCS_PY, 'pip.py': PIP_PY, 'pip_run.py': PIP_RUN_PY } });
  console.log('cpython-pod', JSON.stringify(Object.fromEntries(Object.entries(r).map(([k, v]) => [k, { runner: v.runner, code: v.code, out: v.out.slice(0, 600), ...(v.code ? { err: v.err.slice(-1500) } : k === 'pip' ? { standIns: v.err.match(/^stand-in: .*$/gm) } : {}) }]))));
  for (const [k, x] of Object.entries(r)) {
    expect(x.runner, k).toBe('host');
    expect(x.code, k + ': ' + x.err).toBe(0);
  }
  const lines = (x: Ran) => x.out.trim().split('\n');
  // OpenSSL's directory /etc/ssl (as Alpine's); the CA's variable a file of /etc
  expect(lines(r.tls!)[0]).toBe('defaults /etc/ssl/cert.pem /etc/ssl/certs');
  expect(lines(r.tls!)[1]).toMatch(/^env \/etc\//);
  expect(lines(r.tlsBare!)[1]).toBe('env None');
  for (const x of [r.tls!, r.tlsBare!]) {
    expect(lines(x).slice(2)).toEqual([
      'http /headers?via=urllib',
      'https /headers?via=urllib',
      'http.client 200 /headers?via=http.client',
      'untrusted SSLCertVerificationError self-signed certificate in certificate chain',
    ]);
  }
  expect(lines(r.procs!)).toEqual([
    'node 0 node',
    'pipe through a pipe',
    'wasm 0 wasi (3, 15)',
    'guest 0 Linux',
    'sh 4 42',
    'system 3',
    'popen from-sh',
  ]);
  if (r.pypi) {
    expect(r.pypi.out).toMatch(/^pip \d+\.\d+(\.\d+)? True True$/m);
    expect(r.pip!.out).toMatch(/Saved \.\/dl\/six-1\.17\.0-py2\.py3-none-any\.whl/);
    expect(r.wheel!.out.trim()).toBe('True True');
  }
});
