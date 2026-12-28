// Host sockets through the net Worker. ORIGIN is the test HTTP server (run.mjs): a name the browser
// resolves to loopback (Chromium's resolver rules, WebKit's proxy) but host mode does not, as a real host would be.
// INTERNET cases reach registry.npmjs.org (skipped with --no-internet).
import { sockprobe } from "./fixtures/sockprobe/sockprobe.js";
import { wxprobe } from "./fixtures/wxprobe/wxprobe.js";
import { wxprobeThreads } from "./fixtures/wxprobe/wxprobe-threads.js";
import { inspectorCases } from "./inspector-cases.js";

export const NETWORK = { routes: [{ host: "denied.test", via: "deny" }] };
const lines = (...l) => l.join("\n") + "\n";
// A WASIX program's sockets (wasix-lite's step 3): test/fixtures/sockprobe's subcommands, each one's output and end;
// the native build's output (cc sockprobe.c) but where a case says otherwise.
const sockprobeRun = "const { spawnSync } = require('child_process'), fs = require('fs');\nfs.chmodSync('sockprobe.wasm', 0o755);\nconst run = (...a) => { const r = spawnSync('./sockprobe.wasm', a, { encoding: 'utf8' }); process.stdout.write('=== ' + a.join(' ') + '\\n' + r.stdout + (r.stderr ? 'stderr: ' + r.stderr : '') + '[exit ' + (r.status ?? r.signal) + ']\\n'); };\n";
const sock = (name, calls, stdout, extra = {}) => ({ name, hostOnly: true, files: { "sockprobe.wasm": sockprobe, "main.js": sockprobeRun + calls.map((a) => "run(" + a.map((x) => JSON.stringify(x)).join(", ") + ");\n").join("") }, args: ["main.js"], stdout, ...extra });

// wxprobe's socket subcommands again in its threads build: its sockets the process side's (wasix-sock.js there too,
// every call a round trip from the thread that makes it)
const threadsToo = (list) => list.flatMap((c) => (c.name !== "wasix-wxprobe-sock" ? [c] : [c, { ...c, name: "wasix-threads-sock", files: { "wxprobe-threads.wasm": wxprobeThreads, "main.js": c.files["main.js"].replaceAll("wxprobe.wasm", "wxprobe-threads.wasm") } }]));
export const netCases = (origin) => threadsToo([
  // Names (resolve: the net Worker's lookup, as dns.lookup's: the guest's fake IPs), a client's connection to the test
  // server (blocking, and non-blocking with poll and SO_ERROR), one refused (both ways)
  sock("wasix-sock-client", [["resolve", "localhost"], ["resolve", "example.com"], ["client", new URL(origin).hostname, new URL(origin).port, "/hello?x=1"], ["client", new URL(origin).hostname, new URL(origin).port, "/hello", "nb"], ["refused", "9"], ["refused", "9", "nb"], ["big", new URL(origin).hostname, new URL(origin).port, "/big"], ["upload", new URL(origin).hostname, new URL(origin).port, "1500000"]], lines(
    "=== resolve localhost", "resolve 1 loopback", "[exit 0]",
    "=== resolve example.com", "resolve 1 fake", "[exit 0]",
    "=== client hx.test " + new URL(origin).port + " /hello?x=1", "connect 0", "peer port 1", "sent 1", "status HTTP/1.1 200 OK", "body hello GET /hello?x=1", "[exit 0]",
    "=== client hx.test " + new URL(origin).port + " /hello nb", "connect EINPROGRESS", "poll writable 1, error 0", "SO_ERROR 0", "peer port 1", "sent 1", "status HTTP/1.1 200 OK", "body hello GET /hello", "[exit 0]",
    "=== refused 9", "connect ECONNREFUSED", "[exit 0]",
    "=== refused 9 nb", "connect EINPROGRESS", "poll ready 1, error 1", "SO_ERROR ECONNREFUSED", "SO_ERROR again 0", "[exit 0]",
    // (5 MB through a 256 KB ring, 1.5 MB through a 64 KB one while nothing is read back)
    "=== big hx.test " + new URL(origin).port + " /big", "got 5000000 " + bigSum(), "[exit 0]",
    "=== upload hx.test " + new URL(origin).port + " 1500000", "sent 1500000 " + uploadSum(1500000), "echoed 1500000 " + uploadSum(1500000) + " same 1", "[exit 0]")),
  // test program's socket subcommands (test/fixtures/wxprobe: libwebpod-wasix's socket, bind,
  // listen, accept4, connect, send, recv, sendto, recvfrom, shutdown, getsockname, getpeername, the options, poll and
  // select, getaddrinfo, getnameinfo on wasix-lite): every one prints what its native build prints and ends as it does
  // (sock-sigpipe by SIGPIPE: 128 + 13); sock-child and sock-bulk talk to a child of its own (4 MiB each way, through
  // the rings' backpressure).
  // A thread waits in a recv of a connected socket while another shuts it down (SHUT_RDWR): the recv returns 0 at once,
  // as natively (each thread had its own idea of the socket's shutdown: the recv waited on).
  { name: "wasix-threads-sock-shutdown", hostOnly: true, files: { "wxprobe-threads.wasm": wxprobeThreads, "main.js": "const { spawnSync } = require('child_process'), fs = require('fs'), os = require('os');\nfs.chmodSync('wxprobe-threads.wasm', 0o755);\nconst r = spawnSync('./wxprobe-threads.wasm', ['thread-sock-shutdown'], { encoding: 'utf8', timeout: 20000 });\nprocess.stdout.write(r.stdout + r.stderr + '[status ' + (r.status ?? 128 + os.constants.signals[r.signal]) + ']\\n');\n" }, args: ["main.js"], stdout: lines(
    "shutdown SHUT_RDWR: 0 ",
    "the other thread's recv: 0, after 100 ms or more 1, before 1 s 1",
    "[status 0]",
  ) },
  { name: "wasix-wxprobe-sock", hostOnly: true, files: { "wxprobe.wasm": wxprobe, "main.js": "const { spawnSync } = require('child_process'), fs = require('fs'), os = require('os'), path = require('path');\nfs.chmodSync('wxprobe.wasm', 0o755);\nfor (const s of ['sock-tcp','sock-nonblock','sock-refused','sock-udp','sock-resolve','sock-opts','sock-errors','sock-child','sock-bulk','sock-unix','sock-sigpipe','sock-stdio']) {\n  const r = spawnSync('./wxprobe.wasm', [s], { encoding: 'utf8', env: { ...process.env, WXPROBE_SELF: path.resolve('wxprobe.wasm') } });\n  process.stdout.write('=== ' + s + '\\n' + r.stdout + r.stderr + '[status ' + (r.status ?? 128 + os.constants.signals[r.signal]) + ']\\n');\n}\n" }, args: ["main.js"], stdout: lines(
    "=== sock-tcp",
    "listening: AF_INET 127.0.0.1, a port: 1",
    "connect: 0 ",
    "accepted: 1, the peer AF_INET 127.0.0.1, length 16",
    "the peer's port is the client's: 1; the client's peer is the listener: 1",
    "send: 5 ",
    "recv: hello",
    "write: 6 ",
    "read: world!",
    "shutdown SHUT_WR: 0 ",
    "recv at the peer's EOF: 0 ",
    "send after it: 1 ",
    "and its recv: x",
    "recv after the peer's close: 0 ",
    "[status 0]",
    "=== sock-nonblock",
    "listener O_NONBLOCK: 1",
    "accept with none pending: -1 EAGAIN",
    "poll of the listener, none pending: 0",
    "connect: started",
    "poll POLLOUT: POLLOUT",
    "SO_ERROR: 0",
    "poll of the listener: POLLIN",
    "accept4: 1, FD_CLOEXEC 1, O_NONBLOCK 1",
    "recv with nothing there: -1 EAGAIN",
    "poll POLLIN with nothing there: 0",
    "send: 4 ",
    "poll POLLIN: POLLIN",
    "select: 1, readable 1",
    "recv: ping",
    "connect (blocking): 0 ",
    "poll of the listener: POLLIN",
    "accept: 1, O_NONBLOCK 0 (not the listener's)",
    "recv MSG_DONTWAIT: -1 EAGAIN",
    "poll POLLIN after the peer's close: POLLIN",
    "recv: 0 ",
    "[status 0]",
    "=== sock-refused",
    "connect: -1 ECONNREFUSED",
    "connect (non-blocking): started",
    "poll POLLOUT: POLLOUT POLLERR POLLHUP",
    "SO_ERROR: ECONNREFUSED, then 0",
    "[status 0]",
    "=== sock-udp",
    "sendto: 3 ",
    "recvfrom: one, from the sender: 1, length 16",
    "getpeername, not connected: -1 ENOTCONN",
    "connect: 0 ",
    "getpeername: the receiver 1",
    "send: 3 ",
    "recv: two",
    "send 10 bytes: 10 ",
    "send: 4 ",
    "recv into 4 bytes: 4 0123",
    "then: next (the rest of the first is gone)",
    "recv MSG_DONTWAIT with nothing there: -1 EAGAIN",
    "poll with nothing there: 0",
    "poll POLLOUT: POLLOUT",
    "poll after a datagram: POLLIN",
    "recvfrom: three",
    "[status 0]",
    "=== sock-resolve",
    "127.0.0.1 80: AF_INET STREAM TCP 127.0.0.1 80",
    "127.0.0.1 53 dgram: AF_INET DGRAM UDP 127.0.0.1 53",
    "passive 8080: AF_INET STREAM TCP 0.0.0.0 8080",
    "passive 8080 v6: AF_INET6 STREAM TCP :: 8080",
    "null host v6: AF_INET6 STREAM TCP ::1 8080",
    "::1 443: AF_INET6 STREAM TCP ::1 443",
    "localhost 22: AF_INET STREAM TCP 127.0.0.1 22",
    "v4-mapped: AF_INET6 STREAM TCP ::ffff:127.0.0.1 1",
    "canonname: AF_INET STREAM TCP 127.0.0.1 0 canon 127.0.0.1",
    "numerichost of a name: EAI_NONAME",
    "numericserv of a name: EAI_NONAME",
    "neither: EAI_NONAME",
    "a bad family: EAI_FAMILY",
    "bad flags: EAI_BADFLAGS",
    "getnameinfo numeric: 127.0.0.1 8080",
    "getnameinfo: localhost 8080",
    "getnameinfo, a short buffer: EAI_OVERFLOW",
    "getnameinfo, a short length: EAI_FAMILY",
    "getnameinfo v6: 2001:db8::1 443",
    "getnameinfo v6 scope: 2001:db8::1%3 443",
    "inet_pton 10.1.2.3: 1 10.1.2.3",
    "inet_pton 1.2.3: 0",
    "[status 0]",
    "=== sock-opts",
    "SO_TYPE: SOCK_STREAM SOCK_DGRAM, length 4",
    "SO_DOMAIN: AF_INET",
    "SO_REUSEADDR: set 0 0, on 1, off 0",
    "SO_KEEPALIVE: set 0 0, on 1, off 0",
    "TCP_NODELAY: set 0 0, on 1, off 0",
    "SO_ERROR: 0",
    "SO_ACCEPTCONN of a listener: 1, of another: 0",
    "SO_RCVBUF: 0 ",
    "SO_SNDBUF: 0 ",
    "SO_LINGER: 0 ",
    "SO_LINGER: 1 2",
    "SO_RCVTIMEO: 0 ",
    "SO_RCVTIMEO: 0.200000",
    "recv with a timeout: -1 EAGAIN",
    "after it: 1",
    "an unknown option: -1 ENOPROTOOPT",
    "get an unknown option: -1 ENOPROTOOPT",
    "an unknown TCP option: -1 ENOPROTOOPT",
    "a short value: -1 EINVAL",
    "getsockopt of a file: -1 ENOTSOCK",
    "getsockopt of a pipe: -1 ENOTSOCK",
    "[status 0]",
    "=== sock-errors",
    "socket of an unknown family: -1 EAFNOSUPPORT",
    "socket of an unknown type: -1 EINVAL",
    "getpeername, not connected: -1 ENOTCONN",
    "recv, not connected: -1 ENOTCONN",
    "shutdown, not connected: -1 ENOTCONN",
    "shutdown 99: -1 EINVAL",
    "bind: 0 ",
    "bind again: -1 EINVAL",
    "accept, not listening: -1 EINVAL",
    "listen: 0 ",
    "bind to a port in use: -1 EADDRINUSE",
    "connect, a short length: -1 EINVAL",
    "listen of UDP: -1 EOPNOTSUPP",
    "getsockname of a file: -1 ENOTSOCK",
    "connect of a file: -1 ENOTSOCK",
    "send of a closed fd: -1 EBADF",
    "[status 0]",
    "=== sock-child",
    "parent: accepted 1",
    "parent got: from-child",
    "child got: from-parent",
    "child: exit 0",
    "[status 0]",
    "=== sock-bulk",
    "sent 4194304, got back 4194304, wrong 0, shut 1",
    "echo: exit 0",
    "[status 0]",
    "=== sock-unix",
    "bind: 0 ",
    "listen: 0 ",
    "a socket file: 1",
    "getsockname: AF_UNIX wx-sock, length 10",
    "connect: 0 ",
    "accepted: 1, the peer AF_UNIX, length 2",
    "getpeername: wx-sock",
    "send: 9 ",
    "recv: over-unix",
    "connect to no socket: -1 ENOENT",
    "unlink: 0 ",
    "[status 0]",
    "=== sock-sigpipe",
    "MSG_NOSIGNAL: EPIPE",
    "[status 141]",
    // (a connected socket as a child's stdin and stdout)
    "=== sock-stdio",
    "connected 0 accepted 1",
    "child: exit 0",
    "back: through a socket",
    "[status 0]",
  ) },
  // A listener and a connection to it in one process (the pod's localhost: the net Worker's): accept, poll, the bytes both
  // ways, MSG_PEEK, MSG_WAITALL, half-close, a recv timeout, the peer's close
  sock("wasix-sock-self", [["self"]], lines("=== self", "bind 0", "bound 127.0.0.1 port>0 1", "listen 0", "poll listener empty 0", "accept nonblock empty EAGAIN", "connect in progress or done", "poll listener 1", "accepted 1 from 127.0.0.1", "poll client writable 1", "SO_ERROR 0", "client local 127.0.0.1 port>0 1", "client peer 127.0.0.1 1", "recv nonblock empty EAGAIN", "send 12", "poll server readable 1", "peek 5 hello", "recv 12 hello server", "send back 9", "client got 9 hi client", "shutdown wr 0", "send after shutdown EPIPE sigpipes 0", "write after shutdown EPIPE sigpipes 1", "server sees EOF: readable 1", "server recv 0", "server sends after it 3", "client got 3 bye then EOF", "recv timeout EAGAIN after about 300 ms 1", "recv after the peer's close 0", "[exit 0]")),
  // A server the page's connections reach (as pod.fetch and previews): its port held for the process, each request served
  sock("wasix-sock-serve", [["serve", "3021", "2"]], lines("=== serve 3021 2", "listening 3021", "SO_ACCEPTCONN 1", "served GET /a from loopback", "served GET /b?x from loopback", "closed", "[exit 0]"), { page: [{ http: { port: 3021, target: "/a" } }, { http: { port: 3021, target: "/b?x" } }], pageOut: "200 hello from wasm GET /a|200 hello from wasm GET /b?x" }),
  // UDP on the pod's loopback (udp-socket.js: between host processes), unix sockets (unix-socket.js), and what is not a
  // socket or not that kind of one
  sock("wasix-sock-udp-unix", [["udp"], ["unix", "/tmp/sockprobe.sock"], ["errors"], ["eintr"]], lines(
    "=== udp", "bind A 0, B 0", "ports 1 1 different 1", "peer of A ENOTCONN", "B sendto A 4", "A got 4 ping from 127.0.0.1 port is B's 1", "A sendto B 4", "B got 4 pong from A 1", "short read 4 0123 truncated 1", "then EAGAIN", "connect B to A 0", "send 11", "A got 11 via connect", "poll A empty 0, writable 1", "peek 4 peek, then 4 peek", "listen EOPNOTSUPP", "[exit 0]",
    "=== unix /tmp/sockprobe.sock", "bind 0", "bind again EADDRINUSE", "listen 0", "connect 0", "accepted 1", "send 9", "got 9 over unix", "send back 8", "got 8 and back", "then EOF 0", "connect to nothing ENOENT", "[exit 0]",
    "=== errors", "recv on a pipe ENOTSOCK", "send on a pipe ENOTSOCK", "listen on a pipe ENOTSOCK", "type 1", "accept unlistened EINVAL", "peer unconnected ENOTCONN", "recv unconnected ENOTCONN", "send unconnected EPIPE", "shutdown unconnected ENOTCONN", "local unbound 0.0.0.0 0", "nodelay 0 -> 0 -> 1", "keepalive 0 -> 0 -> 1", "reuseaddr 0 -> 0 -> 1", "udp type 2", "udp send without an address EDESTADDRREQ", "[exit 0]",
    // a signal its handler takes (without SA_RESTART) in a blocking accept, a blocking recv
    "=== eintr", "accept EINTR alarms 1", "recv EINTR alarms 2", "then 2", "[exit 0]")),
  { name: "net-lookup", args: ["-e", "const dns = require('dns'); dns.lookup('example.com', (e, a, f) => { dns.lookup('localhost', (e2, b) => console.log(/^198\\.18\\./.test(a), f, b)) })"], stdout: "true 4 127.0.0.1\n" },
  // The guest's network interfaces: loopback and its NIC, as the guest's node reports them (yarn 1 took loopback alone
  // for no internet connection)
  { name: "net-interfaces", args: ["-p", "JSON.stringify(require('os').networkInterfaces())"], stdout: "{\"lo\":[{\"address\":\"127.0.0.1\",\"netmask\":\"255.0.0.0\",\"family\":\"IPv4\",\"mac\":\"00:00:00:00:00:00\",\"internal\":true,\"cidr\":\"127.0.0.1/8\"}],\"eth0\":[{\"address\":\"192.168.127.2\",\"netmask\":\"255.255.255.0\",\"family\":\"IPv4\",\"mac\":\"52:54:00:12:34:56\",\"internal\":false,\"cidr\":\"192.168.127.2/24\"}]}\n" },
  { name: "net-http-get", args: ["-e", "require('http').get('" + origin + "/hello?x=1', (r) => { let s = ''; r.setEncoding('utf8'); r.on('data', (d) => (s += d)).on('end', () => console.log(r.statusCode, r.headers['content-type'], s)) })"], stdout: "200 text/plain hello GET /hello?x=1\n" },
  { name: "net-http-post", args: ["-e", "const r = require('http').request('" + origin + "/echo', { method: 'POST', headers: { 'content-type': 'text/plain' } }, (res) => { let s = ''; res.on('data', (d) => (s += d)).on('end', () => console.log(res.statusCode, s)) }); r.end('posted body')"], stdout: "200 posted body\n" },
  { name: "net-fetch", args: ["-e", "fetch('" + origin + "/json').then((r) => r.json()).then((j) => console.log(j.ok, j.n))"], stdout: "true 42\n" },
  //: a body the browser decoded is passed on whole (chunked), not cut at the coded length it was sent with, whether
  // the page sees its Content-Encoding (exposed: it is said in X-Webpod-Content-Encoding) or not; a body without coding
  // too, which the page cannot tell from one (host mode's http client gets the decoded body: what native node's fetch has).
  { name: "net-decoded-length", args: ["-e", "const get = (p) => new Promise((res) => require('http').get('" + origin + "' + p, (r) => { let n = 0; r.on('data', (d) => (n += d.length)).on('end', () => res([n, r.headers['content-length'], r.headers['content-encoding'], r.headers['x-webpod-content-encoding']].join(' '))) })); (async () => { for (const p of ['/gzip-length', '/gzip-length-exposed', '/plain-length']) console.log(p, (await (await fetch('" + origin + "' + p)).text()).length, await get(p)) })()"], stdout: lines("/gzip-length 38889 38889   ", "/gzip-length-exposed 38889 38889   gzip", "/plain-length 38889 38889   ") },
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
  // A listen is visible: a write to the read-only tree after it is EROFS, not a rerun in the guest.
  { name: "net-listen-then-ro-write", args: ["-e", "const s = require('net').createServer().listen(3011, () => { let r; try { require('fs').writeFileSync('/usr/local/x', ''); r = 'written'; } catch (e) { r = e.code; } console.log(r); s.close(); })"], stdout: "EROFS\n" },
  { name: "net-listen-http", args: ["-e", script(listenHttp)], stdout: "listening 3000\nclosed\n", page: [{ http: { port: 3000, target: "/a" } }, { http: { port: 3000, target: "/b?x" } }], pageOut: "200 hi GET /a|200 hi GET /b?x" },
  { name: "net-listen-big", args: ["-e", script(listenBig)], stdout: "", page: [{ http: { port: 3006, target: "/", size: true } }], pageOut: "200 3000000 " + bigSum(3e6) },
  { name: "net-listen-localhost", args: ["-e", script(listenLocalhost)], stdout: "127.0.0.1 3004\n", page: [{ http: { port: 3004, target: "/" } }], pageOut: "200 local" },
  { name: "net-listen-websocket", args: ["-e", script(listenWebSocket)], stdout: "ws up\nws closed\n", page: [{ ws: { port: 3002, target: "/hmr", send: "ping" } }], pageOut: "open hello echo:ping" },
  { name: "net-listen-reopen", args: ["-e", script(listenReopen)], stdout: "again\n", page: [{ http: { port: 3003, target: "/" } }], pageOut: "200 second" },
  { name: "net-listen-eaddrinuse", args: ["-e", script(listenInUse)], stdout: "EADDRINUSE listen\n" },
  { name: "net-listen-after-kill", args: ["-e", script(listenAfterKill)], stdout: "first listening\nfirst killed SIGTERM\nsecond listening\nsecond exited 0\n" },
  // A socket sent over IPC (send's sendHandle): a connection of the pod's localhost the parent accepted (paused), to a
  // forked child, with what its client sent first; cluster's round-robin over TCP (each connection a handle to a
  // worker in turn); a page's connection (pod.fetch's, a preview's) the parent hands to a child's HTTP server.
  { name: "net-ipc-send-socket", files: ipcSendFiles, args: ["parent.js"], stdout: "sent null false\nclient got pong:ping 127.0.0.1 3021 true\nchild exit 0\n" },
  { name: "net-ipc-cluster-http", files: { "cl.js": script(clusterHttp) }, args: ["cl.js"], stdout: "responses 6 workers 2 true\nworker exit SIGTERM\nworker exit SIGTERM\n" },
  { name: "net-ipc-page-socket", files: ipcPageFiles, args: ["parent.js"], stdout: "listening 3023\nchild exit 0\n", page: [{ http: { port: 3023, target: "/a" } }], pageOut: "200 child GET /a" },
  { name: "net-loopback-host", args: ["-e", script(loopbackHost)], stdout: "200 from the pod's localhost\n" },
  // A kept-alive socket reused by the next request: node's agent guards a free socket's onread (freeSocketOnReadGuard)
  // and takes the guard off by identity when it hands the socket out.
  { name: "net-keepalive-reuse", args: ["-e", script(keepAliveReuse)], stdout: "a:200 b:200 c:200 d:200 e:200 sockets 1\n" },
  // AsyncLocalStorage across a socket's callbacks: the client's response in the frame of the request, the server's
  // request handler in the root frame (impl-acf.js: a handle calls back in the frame it was made in).
  { name: "net-als-http", args: ["-e", script(alsHttp)], stdout: "server: - client: R1,R2 data: R1,R2\n" },
  // TLS servers (M3): host mode does not do TLS (the page's connections are plaintext, the page's channel is
  // what protects them): an https, tls or http2 (allowHTTP1) server takes them as TLS sockets with the handshake done
  // (encrypted, ALPN http/1.1 when the server offers it).
  { name: "net-listen-https", args: ["-e", tlsScript(listenHttps)], stdout: "listening 3011\n", page: [{ http: { port: 3011, target: "/s" } }], pageOut: "200 true http/1.1 GET /s" },
  { name: "net-listen-http2-http1", args: ["-e", tlsScript(listenHttp2)], stdout: "listening 3012\n", page: [{ http: { port: 3012, target: "/h" } }], pageOut: "200 1.1 http/1.1 /h" },
  { name: "net-listen-tls", args: ["-e", tlsScript(listenTls)], stdout: "secure true false\n", page: [{ http: { port: 3013, target: "/" } }], pageOut: "200 tls" },
  // ... and a host TLS client of the pod's localhost: plaintext at both ends (the net Worker lets its TLS through).
  { name: "net-loopback-https", args: ["-e", tlsScript(loopbackHttps)], stdout: "200 true from https\n" },
  // A client that does TLS itself (the guest's: curl, a guest node) gets a failed handshake, and the server says why.
  { name: "net-listen-tls-client-hello", args: ["-e", tlsScript(tlsClientHello)], stdout: "tlsClientError ERR_WEBPOD_HOST_UNSUPPORTED\nclient closed\n", stderr: /^webpod: a TLS client \(the guest's\?\) connected to a host mode TLS server/ },
  //: the plaintext goes to a host process's TLS server only. Any other server of the pod's localhost (a proxy, a
  // tunnel) would pass it on as it is: TLS to it is refused, and it never sees the plaintext.
  { name: "net-loopback-tls-plain-server", args: ["-e", script(tlsToPlainServer)], stdout: "client ERR_WEBPOD_HOST_UNSUPPORTED\nserver saw the plaintext: false\n", stderr: /^webpod: unsupported: TLS to a server on the pod's localhost that is not a host process's TLS server/ },
  // ... whose certificate its client checks as node does (the outputs are native node's): the chain against ca, the
  // name; the server asked for a client certificate, which no client has.
  { name: "net-loopback-https-verify", args: ["-e", tlsScript(loopbackVerify)], stdout: lines("noca error DEPTH_ZERO_SELF_SIGNED_CERT self-signed certificate", "ca 200 true null | false UNABLE_TO_GET_ISSUER_CERT", "mismatch error ERR_TLS_CERT_ALTNAME_INVALID Hostname/IP does not match certificate's altnames: Host: other.test. is not in the cert's altnames: DNS:localhost, IP Address:127.0.0.1", "insecure 200 false DEPTH_ZERO_SELF_SIGNED_CERT | false UNABLE_TO_GET_ISSUER_CERT", "ip 200 true null | false UNABLE_TO_GET_ISSUER_CERT") },
  { name: "net-loopback-peer-certificate", args: ["-e", tlsScript(loopbackPeerCertificate)], stdout: lines('{"subject":{"CN":"localhost"},"issuer":{"CN":"localhost"},"subjectaltname":"DNS:localhost, IP Address:127.0.0.1","ca":true,"bits":256,"asn1Curve":"prime256v1","nistCurve":"P-256","valid_from":"Dec  1 22:31:56 2026 GMT","valid_to":"Nov  7 22:31:56 2126 GMT","fingerprint":"F9:64:92:DE:56:56:23:B4:21:96:68:BE:8D:C6:17:92:88:A9:2F:FC","fingerprint256":"C6:A4:B0:0C:C0:93:39:9B:8B:A2:5B:36:99:CA:CB:6D:45:71:A1:0D:F8:A9:36:0E:B5:DE:42:3A:7F:D5:40:65","fingerprint512":"EA:6E:A0:2B:82:02:82:B3:19:70:72:EF:8A:13:DD:C1:DC:61:2E:23:1E:1B:26:10:2B:39:EA:3D:BC:84:68:E8:D5:FC:F2:06:2F:73:2A:AF:1A:4A:12:9A:3D:FE:5A:61:90:84:82:66:BA:44:06:C7:EC:62:6E:5E:B4:E2:22:C3","serialNumber":"1C45CA6E075A397EA792A5503873547DF9CBEA2A"}', "415 65 true true") },
  // A server that requires a client certificate (requestCert, rejectUnauthorized) fails every handshake.
  { name: "net-loopback-client-cert-required", args: ["-e", tlsScript(clientCertRequired)], stdout: "server tlsClientError ERR_SSL_PEER_DID_NOT_RETURN_A_CERTIFICATE\nclient error\n" },
  { name: "net-listen-any-port", args: ["-e", script(listenAnyPort)], stdout: "true\n" },
  // /proc/net/tcp and tcp6 (src/proc-vfs.js): the host processes' listening sockets, as VS Code's port finder reads them
  { name: "net-proc-tcp", args: ["-e", "const fs = require('fs'), net = require('net');\nconst hex = (n) => n.toString(16).toUpperCase().padStart(4, '0');\nconst rows = (f) => fs.readFileSync(f, 'utf8').trim().split('\\n').slice(1).map((l) => l.trim().split(/\\s+/));\nconst a = net.createServer().listen(0, '127.0.0.1', () => {\n  const b = net.createServer().listen(0, '::', () => {\n    const pa = a.address().port, pb = b.address().port;\n    const v4 = rows('/proc/net/tcp').find((r) => r[1] === '0100007F:' + hex(pa)), v6 = rows('/proc/net/tcp6').find((r) => r[1] === '0'.repeat(32) + ':' + hex(pb));\n    console.log('v4', v4?.[3], 'v6', v6?.[3], 'inodes', !!v4 && !!v6 && v4[9] !== v6[9] && Number(v4[9]) > 0);\n    a.close();\n    b.close(() => console.log('closed', !rows('/proc/net/tcp').some((r) => r[1] === '0100007F:' + hex(pa)), !rows('/proc/net/tcp6').some((r) => r[1].endsWith(':' + hex(pb)))));\n  });\n});"], stdout: "v4 0A v6 0A inodes true\nclosed true true\n" },
  // Data the net Worker held while the socket was stopped (its buffer full, nobody reading) comes after the read() that
  // started the socket again (as uv_read_start, which reads nothing before it returns): node runs no nextTick in the
  // middle of that read, which it would corrupt (yarn's TypeError at howMuchToRead: state.length below what the buffer
  // holds), from a timer's callback or from a promise's (outside any callback;: undici's parser re-entered).
  { name: "net-held-data-ticks", args: ["-e", "const port = " + new URL(origin).port + "; const s = require('net').connect(port, 'hx.test', () => s.write('GET /big HTTP/1.1\\r\\nhost: hx.test:' + port + '\\r\\nconnection: close\\r\\n\\r\\n')); setTimeout(() => { let inRead = true; process.nextTick(() => console.log('nextTick', inRead ? 'ran inside read()' : 'ran after it')); const got = s.read(); inRead = false; console.log('read', got !== null); s.destroy(); }, 300)"], stdout: "read true\nnextTick ran after it\n" },
  { name: "net-held-data-microtask", args: ["-e", "const port = " + new URL(origin).port + "; const s = require('net').connect(port, 'hx.test', () => s.write('GET /big HTTP/1.1\\r\\nhost: hx.test:' + port + '\\r\\nconnection: close\\r\\n\\r\\n')); setTimeout(() => Promise.resolve().then(() => { let inRead = true; process.nextTick(() => console.log('nextTick', inRead ? 'ran inside read()' : 'ran after it')); const got = s.read(); inRead = false; console.log('read', got !== null); s.destroy(); }), 300)"], stdout: "read true\nnextTick ran after it\n" },
  // Fetches whose bodies are read one after another, the others' data held meanwhile: all of every one (undici's
  // parser re-entered in a nextTick run inside read(), "terminated" with an AssertionError).
  // A response the process stops reading, then drops (a git killed mid-clone): the net Worker cancels its fetch, the
  // body's cancel handled (run.mjs fails a --net run on an AbortError the page did not handle).
  { name: "net-abort-body", args: ["-e", "require('http').get('" + origin + "/big', (r) => { r.pause(); setTimeout(() => { r.destroy(); setTimeout(() => console.log('dropped'), 1000) }, 1000) })"], stdout: "dropped\n" },
  { name: "net-fetch-held-bodies", args: ["-e", "(async () => { const rs = await Promise.all(Array.from({ length: 8 }, () => fetch('" + origin + "/chunks'))); const out = []; for (const r of rs) { let n = 0; try { for await (const c of r.body) n += c.byteLength; out.push(n); } catch (e) { out.push(e.message + ' ' + (e.cause?.code ?? e.cause?.message ?? '')); } } console.log([...new Set(out)].join(', '), out.length) })()"], stdout: "2097152 8\n" },
  // DNS records other than A and AAAA: `network` "relay" is a pod whose relay (run.mjs: webpod-relay on loopback)
  // reaches the mock DNS server (packages/e2e/lib/dns.mjs) as its upstream resolver. `native`: the output is node's with
  // its resolvers on that server (run.mjs --native --net).
  { name: "net-dns-records", network: "relay", native: true, args: ["-e", script(dnsRecords)], stdout: lines(
    'srv [{"name":"sip1.t200.test","port":5060,"priority":10,"weight":60,"type":"SRV"},{"name":"sip2.t200.test","port":5061,"priority":20,"weight":40,"type":"SRV"}]',
    'srv-cname [{"name":"sip1.t200.test","port":5060,"priority":10,"weight":60,"type":"SRV"},{"name":"sip2.t200.test","port":5061,"priority":20,"weight":40,"type":"SRV"}]',
    'txt [["v=spf1 -all"],["chunk one","chunk two"]]',
    'mx [{"exchange":"mx1.t200.test","priority":10,"type":"MX"},{"exchange":"mx2.t200.test","priority":20,"type":"MX"}]',
    'ns ["ns1.t200.test","ns2.t200.test"]',
    'cname ["t200.test"]',
    'caa [{"critical":0,"type":"CAA","issue":"letsencrypt.org"},{"critical":128,"type":"CAA","iodef":"mailto:security@t200.test"}]',
    'naptr [{"flags":"S","service":"SIP+D2U","regexp":"","replacement":"_sip._udp.t200.test","order":100,"preference":10}]',
    'soa {"nsname":"ns1.t200.test","hostmaster":"hostmaster.t200.test","serial":2026120201,"refresh":7200,"retry":900,"expire":1209600,"minttl":30}',
    'tlsa [{"certUsage":3,"selector":1,"match":1,"data":"abababab"}]',
    'ptr ["t200.test"]',
    'any [{"exchange":"mx1.t200.test","priority":5,"type":"MX"},{"entries":["any"],"type":"TXT"},{"name":"sip1.t200.test","port":3,"priority":1,"weight":2,"type":"SRV"},{"critical":0,"type":"CAA","issue":"ca.test"}]',
    "any-rfc8482 []",
    'reverse ["t200.test"]',
    "nxdomain ENOTFOUND queryTxt nxdomain.t200.test",
    "nodata ENODATA querySrv t200.test",
    "servfail ESERVFAIL queryTxt servfail.t200.test",
    'resolve [{"exchange":"mx1.t200.test","priority":10,"type":"MX"},{"exchange":"mx2.t200.test","priority":20,"type":"MX"}]',
    "callback null 12 record 11",
    "Resolver null sip1.t200.test:5060,sip2.t200.test:5061") },
  // A mongodb+srv:// client's lookups: the SRV targets resolve to the pod's fake IPs (connections go by name, through
  // the routes), and the SRV comes from the cache the second time (run.mjs checks the mock's count).
  { name: "net-dns-srv-then-connect", network: "relay", args: ["-e", "const dns = require('dns'); dns.resolveSrv('_sip._tcp.t200.test', (e, srv) => dns.lookup(srv[0].name, (e2, a) => dns.promises.resolveSrv('_sip._tcp.t200.test').then((again) => console.log(srv[0].name, /^198\\.18\\./.test(a), again.length))))"], stdout: "sip1.t200.test true 2\n" },
  // Without a resolver: no relay, or network.dns false. WEBPOD_NODE_TRACE says why.
  { name: "net-dns-no-relay", env: { WEBPOD_NODE_TRACE: "1" }, args: ["-e", "require('dns').resolveSrv('_sip._tcp.t200.test', (e) => require('dns').reverse('192.0.2.10', (e2) => console.log(e.code, e2.code)))"], stdout: "ENODATA ENOTFOUND\n", stderr: /^webpod: querySrv _sip\._tcp\.t200\.test: ENODATA, the pod has no DNS resolver for records other than A and AAAA \(it needs a relay: network\.relay, and network\.dns not false\)\nwebpod: getHostByAddr 192\.0\.2\.10: ENOTFOUND, the pod has no DNS resolver/ },
  { name: "net-dns-off", network: "relay-dns-off", env: { WEBPOD_NODE_TRACE: "1" }, args: ["-e", "require('dns').resolveTxt('t200.test', (e) => console.log(e.code))"], stdout: "ENODATA\n", stderr: /^webpod: queryTxt t200\.test: ENODATA, the pod has no DNS resolver/ },
  // The routes deny the upstream: no forwarding, as without a relay (nothing reaches it: run.mjs checks).
  { name: "net-dns-routes-deny", network: "relay-routes-deny", env: { WEBPOD_NODE_TRACE: "1" }, args: ["-e", "require('dns').resolveTxt('denied.t200.test', (e) => console.log(e.code))"], stdout: "ENODATA\n", stderr: /^webpod: queryTxt denied\.t200\.test: ENODATA, the routes deny 127\.0\.0\.1:\d+\n$/ },
  // The relay refuses the upstream (its token's allow list): ESERVFAIL at once, and why.
  { name: "net-dns-refused", network: "relay-refused", env: { WEBPOD_NODE_TRACE: "1" }, args: ["-e", "const t0 = Date.now(); require('dns').resolveTxt('t200.test', (e) => require('dns').resolveMx('t200.test', (e2) => console.log(e.code, e2.code, Date.now() - t0 < 4000)))"], stdout: "ESERVFAIL ESERVFAIL true\n", stderr: /^webpod: queryTxt t200\.test: ESERVFAIL, the relay refused 127\.0\.0\.1:\d+: relay: denied/ },
  // The host inspector (test/inspector-cases.js)
  ...inspectorCases,
]);

const script = (f) => "(" + f.toString() + ")()";

function dnsRecords() {
  const dns = require("dns"), p = dns.promises;
  const show = (what, v) => console.log(what, JSON.stringify(v, (k, x) => (x instanceof ArrayBuffer ? Buffer.from(x).toString("hex").slice(0, 8) : x)));
  const queries = [["srv", "resolveSrv", "_sip._tcp.t200.test"], ["srv-cname", "resolveSrv", "_sip._tcp.alias.t200.test"], ["txt", "resolveTxt", "t200.test"], ["mx", "resolveMx", "t200.test"], ["ns", "resolveNs", "t200.test"], ["cname", "resolveCname", "alias.t200.test"], ["caa", "resolveCaa", "t200.test"], ["naptr", "resolveNaptr", "t200.test"], ["soa", "resolveSoa", "t200.test"], ["tlsa", "resolveTlsa", "_443._tcp.t200.test"], ["ptr", "resolvePtr", "10.2.0.192.in-addr.arpa"], ["any", "resolveAny", "any.t200.test"], ["any-rfc8482", "resolveAny", "rfc8482.t200.test"], ["reverse", "reverse", "192.0.2.10"], ["nxdomain", "resolveTxt", "nxdomain.t200.test"], ["nodata", "resolveSrv", "t200.test"], ["servfail", "resolveTxt", "servfail.t200.test"]];
  (async () => {
    for (const [what, f, name] of queries) {
      try { show(what, await p[f](name)); } catch (e) { console.log(what, e.code, e.syscall, e.hostname); }
    }
    show("resolve", await p.resolve("t200.test", "MX"));
    // Larger than a UDP answer: whole all the same.
    dns.resolveTxt("big.t200.test", (e, r) => {
      console.log("callback", e, r.length, r[11][0].slice(0, 9));
      new dns.Resolver().resolveSrv("_sip._tcp.t200.test", (e2, s) => console.log("Resolver", e2, s.map((x) => x.name + ":" + x.port).join()));
    });
  })();
}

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

function alsHttp() {
  const http = require("http"), { AsyncLocalStorage } = require("async_hooks");
  const als = new AsyncLocalStorage(), seen = { server: [], client: [], data: [] };
  const s = http.createServer((q, r) => { seen.server.push(als.getStore() ?? "-"); setTimeout(() => r.end("ok"), 5); }).listen(0, "127.0.0.1", async () => {
    const port = s.address().port;
    const get = (id) => als.run(id, () => new Promise((res) => http.get({ host: "127.0.0.1", port, path: "/", agent: false }, (r) => {
      seen.client.push(als.getStore());
      r.on("data", () => seen.data.push(als.getStore())).on("end", res);
    })));
    await Promise.all([get("R1"), get("R2")]);
    console.log("server:", [...new Set(seen.server)].join(","), "client:", seen.client.sort().join(","), "data:", seen.data.sort().join(","));
    s.close();
  });
}
function keepAliveReuse() {
  const http = require("http");
  let sockets = 0;
  const s = http.createServer((q, r) => r.end("ok")).on("connection", () => sockets++).listen(0, "127.0.0.1", async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 }), port = s.address().port, out = [];
    const get = (id) => new Promise((res, rej) => http.get({ host: "127.0.0.1", port, path: "/", agent }, (r) => { r.resume(); r.on("end", () => res(id + ":" + r.statusCode)); }).on("error", rej));
    out.push(await get("a"));
    await new Promise((r) => setTimeout(r, 20));
    out.push(...(await Promise.all(["b", "c", "d", "e"].map(get))));
    console.log(out.join(" "), "sockets", sockets);
    agent.destroy(); s.close();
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
// A connection the parent accepted, sent to a forked child (net-ipc-send-socket).
const ipcSendFiles = {
  "parent.js": "const net = require('net'), cp = require('child_process');\nconst child = cp.fork('child.js');\nconst srv = net.createServer({ pauseOnConnect: true }, (c) => setTimeout(() => child.send('sock', c, (e) => console.log('sent', e ?? null, c.destroyed)), 200));\nsrv.listen(3021, '127.0.0.1', () => {\n  const c = net.connect(3021, '127.0.0.1', () => c.write('ping'));\n  let got = '';\n  c.on('data', (d) => (got += d)).on('end', () => { console.log('client got', got); srv.close(); });\n});\nchild.on('exit', (code) => console.log('child exit', code));\n",
  "child.js": "const net = require('net');\nprocess.on('message', (m, sock) => {\n  let s = '';\n  sock.on('data', (d) => { s += d; if (s === 'ping') sock.end('pong:' + s + ' ' + sock.remoteAddress + ' ' + sock.localPort + ' ' + (sock instanceof net.Socket)); });\n  sock.on('close', () => process.disconnect());\n});\n",
};

// cluster's workers on one port: the primary accepts, the workers serve (net-ipc-cluster-http).
function clusterHttp() {
  const cluster = require("cluster"), http = require("http");
  if (!cluster.isPrimary) return http.createServer((q, r) => r.end("w" + cluster.worker.id)).listen(3022);
  cluster.schedulingPolicy = cluster.SCHED_RR;
  const ws = [cluster.fork(), cluster.fork()];
  let up = 0;
  cluster.on("exit", (w, code, sig) => console.log("worker exit", sig));
  cluster.on("listening", () => {
    if (++up < 2) return;
    const seen = [];
    const one = () => http.get("http://127.0.0.1:3022/", { agent: false }, (r) => {
      let s = "";
      r.on("data", (d) => (s += d)).on("end", () => {
        seen.push(s);
        if (seen.length < 6) return one();
        console.log("responses", seen.length, "workers", new Set(seen).size, seen[0] !== seen[1]);
        for (const w of ws) w.kill();
      });
    });
    one();
  });
}

// The page's connection to the parent's server, served by a child's HTTP server (net-ipc-page-socket): as an IDE's
// server hands its client's connection to its extension host.
const ipcPageFiles = {
  "parent.js": "const net = require('net'), cp = require('child_process');\nconst child = cp.fork('child.js');\nconst srv = net.createServer({ pauseOnConnect: true }, (c) => child.send('sock', c));\nsrv.listen(3023, () => console.log('listening', srv.address().port));\nchild.on('exit', (code) => { console.log('child exit', code); srv.close(); });\n",
  "child.js": "const http = require('http');\nconst srv = http.createServer((q, r) => { r.setHeader('connection', 'close'); r.end('child ' + q.method + ' ' + q.url); process.disconnect(); });\nprocess.on('message', (m, sock) => { srv.emit('connection', sock); sock.resume(); });\n",
};

function loopbackHost() {
  const http = require("http");
  const s = http.createServer((q, r) => r.end("from the pod's localhost")).listen(3010, () => {
    http.get("http://localhost:3010/", (r) => { let b = ""; r.on("data", (d) => (b += d)).on("end", () => { console.log(r.statusCode, b); s.close(); }); });
  });
}

// A self-signed certificate for localhost (EC P-256): what @vitejs/plugin-basic-ssl or mkcert would give a server.
const KEY = "-----BEGIN PRIVATE KEY-----\nMIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgRn7B9zVL5OplrL/L\nMQBADdAlF5i1TcgNX2m8hFExeP2hRANCAAS3Wz/QA7ySExFRTMUqshiwN7Sie3W7\nwRaGsi2hUIo3Y8EnH802DqugTxuxzJHTjAb2RYMsLmYL3OtCCq7T3RQZ\n-----END PRIVATE KEY-----";
const CERT = "-----BEGIN CERTIFICATE-----\nMIIBmzCCAUGgAwIBAgIUHEXKbgdaOX6nkqVQOHNUffnL6iowCgYIKoZIzj0EAwIw\nFDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIwMTIyMzE1NloYDzIxMjYxMTA3\nMjIzMTU2WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO\nPQMBBwNCAAS3Wz/QA7ySExFRTMUqshiwN7Sie3W7wRaGsi2hUIo3Y8EnH802Dqug\nTxuxzJHTjAb2RYMsLmYL3OtCCq7T3RQZo28wbTAdBgNVHQ4EFgQULKIKYQShggTm\nk3aLgGAv0ktRklUwHwYDVR0jBBgwFoAULKIKYQShggTmk3aLgGAv0ktRklUwDwYD\nVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwCgYIKoZI\nzj0EAwIDSAAwRQIgVK3q5udIRlT5YIEbvN5/WBcIt4zzUHFI6X+AnV+LKI8CIQDd\nb93xe/gnZ5nrW7B3TT5BzWV/Zh5glwj4zAZ0dkRYJw==\n-----END CERTIFICATE-----";
const tlsScript = (f) => "(" + f.toString() + ")(" + JSON.stringify(KEY) + ", " + JSON.stringify(CERT) + ")";

function listenHttps(key, cert) {
  const s = require("https").createServer({ key, cert }, (q, r) => { r.end(q.socket.encrypted + " " + q.socket.alpnProtocol + " " + q.method + " " + q.url); s.close(); });
  s.listen(3011, () => console.log("listening", s.address().port));
}

// vite's https server: http2's secure server with allowHTTP1, the page's HTTP/1.1 through its compatibility layer.
function listenHttp2(key, cert) {
  const s = require("http2").createSecureServer({ key, cert, allowHTTP1: true }, (q, r) => { r.end(q.httpVersion + " " + q.socket.alpnProtocol + " " + q.url); s.close(); });
  s.listen(3012, () => console.log("listening", s.address().port));
}

function listenTls(key, cert) {
  const s = require("tls").createServer({ key, cert }, (sock) => {
    console.log("secure", sock.encrypted, sock.authorized);
    sock.once("data", () => { sock.end("HTTP/1.1 200 OK\r\ncontent-length: 3\r\nconnection: close\r\n\r\ntls"); s.close(); });
  });
  s.listen(3013);
}

// An https server and a client of it in the pod (wait-on, a proxy, the app's own fetch of itself).
function loopbackHttps(key, cert) {
  const https = require("https");
  const s = https.createServer({ key, cert }, (q, r) => r.end("from https")).listen(3014, () => {
    https.get("https://localhost:3014/", { ca: cert }, (r) => { const ok = r.socket.authorized; let b = ""; r.on("data", (d) => (b += d)).on("end", () => { console.log(r.statusCode, ok, b); s.close(); }); });
  });
}

function tlsClientHello(key, cert) {
  const s = require("https").createServer({ key, cert }, () => {});
  s.on("tlsClientError", (e) => { console.log("tlsClientError", e.code); s.close(); });
  s.listen(3015, () => {
    const c = require("net").connect(3015, "localhost", () => c.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 1, 0, 0, 1, 0])));
    c.on("error", () => {}).on("close", () => console.log("client closed"));
  });
}

function tlsToPlainServer() {
  const s = require("net").createServer((c) => {
    let got = "";
    c.on("data", (d) => (got += d)).on("error", () => {}).on("close", () => { console.log("server saw the plaintext:", got.includes("secret")); s.close(); });
  }).listen(3016, () => {
    const t = require("tls").connect({ host: "localhost", port: 3016, rejectUnauthorized: false }, () => t.end("secret"));
    t.on("error", (e) => console.log("client", e.code));
  });
}

function loopbackVerify(key, cert) {
  const https = require("https");
  const s = https.createServer({ key, cert, requestCert: true, rejectUnauthorized: false }, (q, r) => r.end(q.socket.authorized + " " + q.socket.authorizationError)).listen(3017, async () => {
    const get = (o) => new Promise((res) => https.get({ host: "localhost", port: 3017, agent: false, ...o }, (r) => { let b = ""; r.on("data", (d) => (b += d)).on("end", () => res(r.statusCode + " " + r.socket.authorized + " " + r.socket.authorizationError + " | " + b)); }).on("error", (e) => res("error " + e.code + " " + e.message)));
    console.log("noca", await get({}));
    console.log("ca", await get({ ca: cert }));
    console.log("mismatch", await get({ ca: cert, servername: "other.test" }));
    console.log("insecure", await get({ rejectUnauthorized: false }));
    console.log("ip", await get({ host: "127.0.0.1", ca: cert }));
    s.close();
  });
}

function loopbackPeerCertificate(key, cert) {
  const tls = require("tls");
  const s = tls.createServer({ key, cert }, (c) => c.end()).listen(3018, () => {
    const t = tls.connect({ host: "localhost", port: 3018, ca: cert }, () => {
      const c = t.getPeerCertificate(true);
      const { raw, pubkey, issuerCertificate, ...rest } = c;
      console.log(JSON.stringify(rest));
      console.log(raw.length, pubkey.length, issuerCertificate === c, t.authorized);
      t.destroy();
      s.close();
    });
  });
}

function clientCertRequired(key, cert) {
  const https = require("https");
  const s = https.createServer({ key, cert, requestCert: true }, (q, r) => r.end("in"));
  s.on("tlsClientError", (e) => console.log("server tlsClientError", e.code));
  s.listen(3019, () => https.get({ host: "localhost", port: 3019, ca: cert, agent: false }, () => console.log("got in")).on("error", () => { console.log("client error"); s.close(); }));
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

// sockprobe upload's bytes (i * 7 % 251) summed as bigSum's.
function uploadSum(size) { let s = 0; for (let i = 0; i < size; i++) s = (s + ((i * 7) % 251)) % 65521; return s; }
