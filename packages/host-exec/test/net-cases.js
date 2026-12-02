// Host sockets through the net Worker. ORIGIN is the test HTTP server (run.mjs): a name the browser
// resolves to loopback (Chromium's resolver rules, WebKit's proxy) but host mode does not, as a real host would be.
// INTERNET cases reach registry.npmjs.org (skipped with --no-internet).
export const NETWORK = { routes: [{ host: "denied.test", via: "deny" }] };

export const netCases = (origin) => [
  { name: "net-lookup", args: ["-e", "const dns = require('dns'); dns.lookup('example.com', (e, a, f) => { dns.lookup('localhost', (e2, b) => console.log(/^198\\.18\\./.test(a), f, b)) })"], stdout: "true 4 127.0.0.1\n" },
  { name: "net-http-get", args: ["-e", "require('http').get('" + origin + "/hello?x=1', (r) => { let s = ''; r.setEncoding('utf8'); r.on('data', (d) => (s += d)).on('end', () => console.log(r.statusCode, r.headers['content-type'], s)) })"], stdout: "200 text/plain hello GET /hello?x=1\n" },
  { name: "net-http-post", args: ["-e", "const r = require('http').request('" + origin + "/echo', { method: 'POST', headers: { 'content-type': 'text/plain' } }, (res) => { let s = ''; res.on('data', (d) => (s += d)).on('end', () => console.log(res.statusCode, s)) }); r.end('posted body')"], stdout: "200 posted body\n" },
  { name: "net-fetch", args: ["-e", "fetch('" + origin + "/json').then((r) => r.json()).then((j) => console.log(j.ok, j.n))"], stdout: "true 42\n" },
  { name: "net-big", args: ["-e", "require('http').get('" + origin + "/big', (r) => { let n = 0, sum = 0; r.on('data', (d) => { n += d.length; for (const b of d) sum = (sum + b) % 65521 }).on('end', () => console.log(n, sum)) })"], stdout: "5000000 " + bigSum() + "\n" },
  { name: "net-deny-http", args: ["-e", "require('http').get('http://denied.test/', (r) => { r.resume(); console.log(r.statusCode, r.headers['x-webpod-error']) })"], stdout: "502 denied\n" },
  { name: "net-deny-https", args: ["-e", "require('https').get('https://denied.test/', () => console.log('no')).on('error', (e) => console.log(e.code))"], stdout: "ECONNRESET\n" },
  { name: "net-loopback", args: ["-e", "require('http').get('http://127.0.0.1:9/', () => console.log('no')).on('error', (e) => console.log(e.code))"], stdout: "ECONNREFUSED\n" },
  { name: "net-raw-tcp", args: ["-e", "require('net').connect(5432, 'db.test').on('connect', function () { this.write('x') }).on('error', (e) => console.log(e.code))"], stdout: "ECONNRESET\n" },
  { name: "net-https-registry", internet: true, args: ["-e", "require('https').get('https://registry.npmjs.org/is-number', { headers: { accept: 'application/vnd.npm.install-v1+json' } }, (r) => { let s = ''; r.on('data', (d) => (s += d)).on('end', () => console.log(r.statusCode, JSON.parse(s).name)) }).on('error', (e) => console.log('error', e.code, e.message))"], stdout: "200 is-number\n" },
  // fetch's body to its end, every way to read it (node's fetch is undici's: a web stream that ends releases its reader).
  { name: "net-fetch-body", args: ["-e", "(async () => { const f = (p) => fetch('" + origin + "' + p); let n = 0; for await (const c of (await f('/big')).body) n += c.byteLength; console.log('for await', n); console.log('text', await (await f('/hello')).text()); console.log('json', JSON.stringify(await (await f('/json')).json())); console.log('arrayBuffer', (await (await f('/big')).arrayBuffer()).byteLength); const rd = (await f('/big')).body.getReader(); let m = 0; for (;;) { const { done, value } = await rd.read(); if (done) break; m += value.length } rd.releaseLock(); console.log('reader', m) })()"], stdout: "for await 5000000\ntext hello GET /hello\njson {\"ok\":true,\"n\":42}\narrayBuffer 5000000\nreader 5000000\n" },
  // A thread's sockets are its own: the process's go on working once it has one (harness: one host socket per Worker).
  { name: "net-thread-sockets", args: ["-e", "const { Worker } = require('worker_threads'); const get = (p) => new Promise((res) => require('http').get('" + origin + "' + p, { agent: false }, (r) => { r.resume(); r.on('end', () => res(r.statusCode)) }).on('error', (e) => res(e.code))); get('/hello').then((a) => { console.log('main', a); new Worker(\"require('http').get('" + origin + "/json', { agent: false }, (r) => { r.resume(); r.on('end', () => require('worker_threads').parentPort.postMessage(r.statusCode)) })\", { eval: true }).on('message', (m) => { console.log('thread', m); get('/hello').then((b) => console.log('main again', b)) }) })"], stdout: "main 200\nthread 200\nmain again 200\n" },
  { name: "net-fetch-registry", internet: true, args: ["-e", "fetch('https://registry.npmjs.org/is-number/7.0.0').then((r) => r.json()).then((j) => console.log(j.name, j.version, j.dist.integrity.slice(0, 7)))"], stdout: "is-number 7.0.0 sha512-\n" },
  // Servers: the page's connections (as pod.fetch and previews) reach a listening host process. `page`
  // is what the page does meanwhile, each step retried until the server answers; `pageOut` what it got.
  { name: "net-listen-http", args: ["-e", script(listenHttp)], stdout: "listening 3000\nclosed\n", page: [{ http: { port: 3000, target: "/a" } }, { http: { port: 3000, target: "/b?x" } }], pageOut: "200 hi GET /a|200 hi GET /b?x" },
  { name: "net-listen-big", args: ["-e", script(listenBig)], stdout: "", page: [{ http: { port: 3006, target: "/", size: true } }], pageOut: "200 3000000 " + bigSum(3e6) },
  { name: "net-listen-localhost", args: ["-e", script(listenLocalhost)], stdout: "127.0.0.1 3004\n", page: [{ http: { port: 3004, target: "/" } }], pageOut: "200 local" },
  { name: "net-listen-websocket", args: ["-e", script(listenWebSocket)], stdout: "ws up\nws closed\n", page: [{ ws: { port: 3002, target: "/hmr", send: "ping" } }], pageOut: "open hello echo:ping" },
  { name: "net-listen-reopen", args: ["-e", script(listenReopen)], stdout: "again\n", page: [{ http: { port: 3003, target: "/" } }], pageOut: "200 second" },
  { name: "net-listen-eaddrinuse", args: ["-e", script(listenInUse)], stdout: "EADDRINUSE listen\n" },
  { name: "net-listen-after-kill", args: ["-e", script(listenAfterKill)], stdout: "first listening\nfirst killed SIGTERM\nsecond listening\nsecond exited 0\n" },
  { name: "net-loopback-host", args: ["-e", script(loopbackHost)], stdout: "200 from the pod's localhost\n" },
  { name: "net-listen-any-port", args: ["-e", script(listenAnyPort)], stdout: "true\n" },
  // Data the net Worker held while the socket was stopped (its buffer full, nobody reading) comes after the read() that
  // started the socket again (as uv_read_start, which reads nothing before it returns): node runs no nextTick in the
  // middle of that read, which it would corrupt (yarn's TypeError at howMuchToRead: state.length below what the buffer
  // holds), from a timer's callback or from a promise's (outside any callback;: undici's parser re-entered).
  { name: "net-held-data-ticks", args: ["-e", "const port = " + new URL(origin).port + "; const s = require('net').connect(port, 'hx.test', () => s.write('GET /big HTTP/1.1\\r\\nhost: hx.test:' + port + '\\r\\nconnection: close\\r\\n\\r\\n')); setTimeout(() => { let inRead = true; process.nextTick(() => console.log('nextTick', inRead ? 'ran inside read()' : 'ran after it')); const got = s.read(); inRead = false; console.log('read', got !== null); s.destroy(); }, 300)"], stdout: "read true\nnextTick ran after it\n" },
  { name: "net-held-data-microtask", args: ["-e", "const port = " + new URL(origin).port + "; const s = require('net').connect(port, 'hx.test', () => s.write('GET /big HTTP/1.1\\r\\nhost: hx.test:' + port + '\\r\\nconnection: close\\r\\n\\r\\n')); setTimeout(() => Promise.resolve().then(() => { let inRead = true; process.nextTick(() => console.log('nextTick', inRead ? 'ran inside read()' : 'ran after it')); const got = s.read(); inRead = false; console.log('read', got !== null); s.destroy(); }), 300)"], stdout: "read true\nnextTick ran after it\n" },
  // Fetches whose bodies are read one after another, the others' data held meanwhile: all of every one (undici's
  // parser re-entered in a nextTick run inside read(), "terminated" with an AssertionError).
  { name: "net-fetch-held-bodies", args: ["-e", "(async () => { const rs = await Promise.all(Array.from({ length: 8 }, () => fetch('" + origin + "/chunks'))); const out = []; for (const r of rs) { let n = 0; try { for await (const c of r.body) n += c.byteLength; out.push(n); } catch (e) { out.push(e.message + ' ' + (e.cause?.code ?? e.cause?.message ?? '')); } } console.log([...new Set(out)].join(', '), out.length) })()"], stdout: "2097152 8\n" },
];

const script = (f) => "(" + f.toString() + ")()";

function listenHttp() {
  let n = 0;
  const s = require("http").createServer((q, r) => { r.end("hi " + q.method + " " + q.url); if (++n === 2) s.close(); });
  s.on("close", () => console.log("closed"));
  s.listen(3000, () => console.log("listening", s.address().port));
}

// A response far larger than the page's window, then the close at once (Connection: close): all of it arrives.
function listenBig() {
  const body = Buffer.alloc(3e6);
  for (let i = 0; i < body.length; i++) body[i] = (i * 31) & 255;
  const s = require("http").createServer((q, r) => { r.end(body); s.close(); });
  s.listen(3006);
}

function listenLocalhost() {
  const s = require("http").createServer((q, r) => { r.end("local"); s.close(); });
  s.listen(3004, "localhost", () => console.log(s.address().address, s.address().port));
}

// A WebSocket by hand (what vite's HMR server does with ws): handshake, a text frame, an echo, the close.
function listenWebSocket() {
  const s = require("http").createServer();
  const frame = (t) => { const b = Buffer.from(t); return Buffer.concat([Buffer.from([0x81, b.length]), b]); };
  s.on("upgrade", (q, sock) => {
    const key = require("crypto").createHash("sha1").update(q.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + key + "\r\n\r\n");
    sock.write(frame("hello"));
    sock.on("data", (d) => {
      if ((d[0] & 15) === 8) { sock.end(Buffer.from([0x88, 0])); s.close(() => console.log("ws closed")); return; }
      const len = d[1] & 127, mask = d.subarray(2, 6);
      sock.write(frame("echo:" + Buffer.from(d.subarray(6, 6 + len).map((x, i) => x ^ mask[i % 4]))));
    });
  });
  s.listen(3002, () => console.log("ws up"));
}

// vite 8's probe: listen, close, listen again on the same port; the page reaches the second server.
function listenReopen() {
  const http = require("http");
  const a = http.createServer().listen(3003, () => a.close(() => {
    const b = http.createServer((q, r) => { r.end("second"); b.close(); }).listen(3003, () => console.log("again"));
  }));
}

// Another process holds the port: EADDRINUSE, as vite sees it before it tries the next port.
function listenInUse() {
  const a = require("net").createServer().listen(3005, () => {
    const c = require("child_process").spawn(process.execPath, ["-e", "require('net').createServer().listen(3005).on('error', (e) => { console.log(e.code, e.syscall) })"], { stdio: "inherit" });
    c.on("exit", () => a.close());
  });
}

// A dev server's restart (nest start --watch): the old server killed, a new one started at its exit listens on the same
// port at once (a killed process's listens end with it, as its sockets do in the kernel).
function listenAfterKill() {
  const { spawn } = require("child_process");
  const server = "require('net').createServer().listen(3007, () => console.log('listening')).on('error', (e) => { console.log(e.code); process.exit(1) })";
  const start = (name, then) => {
    const c = spawn(process.execPath, ["-e", server + (name === "second" ? ".on('listening', function () { this.close() })" : "")], { stdio: ["ignore", "pipe", "inherit"] });
    c.stdout.setEncoding("utf8").on("data", (d) => { console.log(name, d.trim()); if (d.includes("listening")) then?.(c); });
    return c;
  };
  start("first", (c) => {
    c.on("exit", (code, signal) => { console.log("first killed", signal); start("second").on("exit", (code) => console.log("second exited", code)); });
    c.kill();
  });
}

// A host process connects to the pod's localhost where a host process listens (here, itself): joined in the net Worker.
function loopbackHost() {
  const http = require("http");
  const s = http.createServer((q, r) => r.end("from the pod's localhost")).listen(3010, () => {
    http.get("http://localhost:3010/", (r) => { let b = ""; r.on("data", (d) => (b += d)).on("end", () => { console.log(r.statusCode, b); s.close(); }); });
  });
}

function listenAnyPort() {
  const s = require("net").createServer().listen(0, () => { const p = s.address().port; console.log(p >= 32768 && p < 61000); s.close(); });
}

// The body of /big: 5e6 bytes of (i * 31) & 255.
export function bigSum(n = 5e6) {
  let sum = 0;
  for (let i = 0; i < n; i++) sum = (sum + ((i * 31) & 255)) % 65521;
  return sum;
}
