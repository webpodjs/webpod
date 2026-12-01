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
  { name: "net-fetch-registry", internet: true, args: ["-e", "fetch('https://registry.npmjs.org/is-number/7.0.0').then((r) => r.json()).then((j) => console.log(j.name, j.version, j.dist.integrity.slice(0, 7)))"], stdout: "is-number 7.0.0 sha512-\n" },
];

// The body of /big: 5e6 bytes of (i * 31) & 255.
export function bigSum() {
  let sum = 0;
  for (let i = 0; i < 5e6; i++) sum = (sum + ((i * 31) & 255)) % 65521;
  return sum;
}
