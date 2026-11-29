// Runs the Worker in Miniflare (workerd) against local TCP and HTTP servers.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { createServer as tcpServer } from "node:net";
import { after, before, test } from "node:test";
import { gzipSync } from "node:zlib";
import { Miniflare } from "miniflare";
import { Code, T, decode, encode } from "../src/frames.js";
import { locationHint, regionOf } from "../src/placement.js";
import { isNonPublic } from "../src/policy.js";

const SECRET = "0123456789abcdef0123456789abcdef";
const b64 = (b) => Buffer.from(b).toString("base64url");
function token(claims, secret = SECRET) {
  const now = Math.floor(Date.now() / 1000);
  const h = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const p = b64(JSON.stringify({ sub: "tenant", exp: now + 300, ...claims }));
  return `${h}.${p}.${createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url")}`;
}

let mf, echoPort, httpPort, echo, http;
before(async () => {
  echo = tcpServer((s) => s.pipe(s)).listen(0, "127.0.0.1");
  await new Promise((r) => echo.once("listening", r));
  echoPort = echo.address().port;
  http = createServer((req, res) => {
    if (req.url === "/headers") return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(req.headers));
    if (req.url === "/cookies") return res.writeHead(404, [["set-cookie", "a=1"], ["set-cookie", "b=2"], ["content-length", "4"]]).end("nope");
    if (req.url === "/redirect") return res.writeHead(302, { location: "/headers" }).end();
    if (req.url === "/gzip") {
      const z = gzipSync(Buffer.alloc(1000, "a"));
      return res.writeHead(200, { "content-encoding": "gzip", "content-length": z.length }).end(z);
    }
    res.writeHead(500).end();
  }).listen(0, "127.0.0.1");
  await new Promise((r) => http.once("listening", r));
  httpPort = http.address().port;
  const worker = {
    name: "edge",
    modules: true,
    scriptPath: new URL("../src/index.js", import.meta.url).pathname,
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    compatibilityDate: "2026-08-01",
    durableObjects: { RELAY: "RelaySession" },
    bindings: { RELAY_SECRET: SECRET, CORS_SECRET: SECRET, ALLOW_PRIVATE: "1", MAX_TOKEN_LIFETIME: "3600", DENIED_PORTS: "25", ALLOWED_ORIGINS: "*" },
  };
  // Miniflare 5 takes a list of workers; earlier versions take the options directly.
  try {
    mf = new Miniflare({ workers: [worker] });
  } catch {
    mf = new Miniflare(worker);
  }
});
after(async () => {
  await mf?.dispose();
  echo?.close();
  http?.close();
});

async function session(tok, query = "") {
  const res = await mf.dispatchFetch(`http://edge/v1/connect${query}`, { headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": "webpod-relay.v1" } });
  assert.equal(res.status, 101);
  const ws = res.webSocket;
  ws.accept();
  const queue = [];
  let wake;
  ws.addEventListener("message", (e) => {
    queue.push(decode(new Uint8Array(e.data)));
    wake?.();
  });
  ws.addEventListener("close", () => {
    queue.push(null);
    wake?.();
  });
  const next = async () => {
    const t0 = Date.now();
    while (queue.length === 0) {
      if (Date.now() - t0 > 10000) throw new Error("timeout waiting for a frame");
      await new Promise((r) => {
        wake = r;
        setTimeout(r, 100);
      });
    }
    return queue.shift();
  };
  const send = (f) => ws.send(encode(f));
  send({ type: T.HELLO, version: 1, token: tok });
  return { ws, next, send };
}

test("relay: auth, TCP echo with half-close, UDP refused, policy", async () => {
  const bad = await session(token({ aud: "webpod-relay" }, "x".repeat(32)));
  const g = await bad.next();
  assert.equal(g.type, T.GOAWAY);
  assert.equal(g.code, Code.AuthFailed);

  const { next, send } = await session(token({ aud: "webpod-relay" }));
  const w = await next();
  assert.equal(w.type, T.WELCOME);
  assert.equal(w.features, 0);
  send({ type: T.OPEN, stream: 1, proto: 1, port: echoPort, host: "127.0.0.1" });
  const o = await next();
  assert.equal(o.type, T.OPENED, JSON.stringify(o));
  send({ type: T.DATA, stream: 1, data: new TextEncoder().encode("hello edge") });
  let got = "";
  let acked = 0;
  while (got.length < 10 || acked < 10) {
    const f = await next();
    if (f.type === T.DATA) got += new TextDecoder().decode(f.data);
    else if (f.type === T.WINDOW) acked += f.increment;
    else assert.fail(JSON.stringify(f));
  }
  assert.equal(got, "hello edge");
  send({ type: T.FIN, stream: 1 });
  assert.equal((await next()).type, T.FIN);

  send({ type: T.OPEN, stream: 3, proto: 2, port: 53, host: "1.1.1.1" });
  const u = await next();
  assert.equal(u.type, T.RST);
  assert.equal(u.code, Code.Unsupported);
  send({ type: T.OPEN, stream: 5, proto: 1, port: 25, host: "1.1.1.1" });
  assert.equal((await next()).code, Code.Denied);
});

test("relay: token allow list", async () => {
  const { next, send } = await session(token({ aud: "webpod-relay", allow: ["example.com:443"] }));
  assert.equal((await next()).type, T.WELCOME);
  send({ type: T.OPEN, stream: 1, proto: 1, port: echoPort, host: "127.0.0.1" });
  const f = await next();
  assert.equal(f.type, T.RST);
  assert.equal(f.code, Code.Denied);
});

async function proxied(path, extra = {}, auth = true) {
  return mf.dispatchFetch("http://edge/v1/fetch", {
    headers: {
      "X-Webpod-Url": `http://127.0.0.1:${httpPort}${path}`,
      "X-Webpod-Request-Headers": JSON.stringify([["cookie", "s=1"], ["user-agent", "pip/24"], ["referer", "https://pypi.org/"]]),
      ...(auth ? { Authorization: `Bearer ${token({ aud: "webpod-cors-proxy" })}` } : {}),
      ...extra,
    },
  });
}

test("cors proxy: envelope, smuggled headers, cookies, redirects, auth", async () => {
  let r = await proxied("/headers");
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-webpod-status"), "200");
  const seen = await r.json();
  assert.equal(seen.cookie, "s=1");
  assert.equal(seen["user-agent"], "pip/24");
  assert.equal(seen.referer, "https://pypi.org/");

  r = await proxied("/cookies");
  assert.equal(r.headers.get("x-webpod-status"), "404");
  const lines = JSON.parse(r.headers.get("x-webpod-response-headers"));
  assert.deepEqual(lines.filter(([n]) => n === "set-cookie").map(([, v]) => v), ["a=1", "b=2"]);
  assert.equal(await r.text(), "nope");

  r = await proxied("/redirect");
  assert.equal(r.headers.get("x-webpod-status"), "302");
  assert.ok(JSON.parse(r.headers.get("x-webpod-response-headers")).some(([n, v]) => n === "location" && v === "/headers"));

  r = await proxied("/gzip");
  const body = new Uint8Array(await r.arrayBuffer());
  const decoded = r.headers.get("x-webpod-body-decoded") === "1";
  console.log(`gzip body decoded by the Workers runtime: ${decoded}`);
  // Either the runtime decoded the body (and says so) or it passed the gzip bytes through.
  if (decoded) assert.equal(body.length, 1000);
  else assert.deepEqual([...body.slice(0, 2)], [0x1f, 0x8b]);

  r = await proxied("/headers", {}, false);
  assert.equal(r.status, 401);
  r = await mf.dispatchFetch("http://edge/v1/fetch", { method: "OPTIONS", headers: { Origin: "https://app.test" } });
  assert.equal(r.status, 204);
});

test("relay: placement by ?region=", async () => {
  const { next } = await session(token({ aud: "webpod-relay" }), "?region=apac");
  assert.equal((await next()).type, T.WELCOME);
  const res = await mf.dispatchFetch("http://edge/v1/connect?region=mars", { headers: { Upgrade: "websocket" } });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /unknown region mars/);
});

test("placement: hints from ?region=, RELAY_REGION, request.cf", () => {
  const u = (q) => new URL(`https://edge/v1/connect${q}`);
  const cn = { continent: "AS", country: "CN", longitude: "121.4" };
  assert.equal(locationHint(u(""), cn, {}), null);
  assert.equal(locationHint(u("?region=auto"), cn, {}), "apac");
  assert.equal(locationHint(u("?region=WEUR"), cn, {}), "weur");
  assert.equal(locationHint(u(""), cn, { RELAY_REGION: "apac" }), "apac");
  assert.equal(locationHint(u("?region=none"), cn, { RELAY_REGION: "apac" }), null);
  assert.throws(() => locationHint(u("?region=mars"), cn, {}), RangeError);
  assert.equal(regionOf({ continent: "NA", longitude: "-122.4" }), "wnam");
  assert.equal(regionOf({ continent: "NA", longitude: "-74.0" }), "enam");
  assert.equal(regionOf({ continent: "EU", longitude: "2.35" }), "weur");
  assert.equal(regionOf({ continent: "EU", longitude: "37.6" }), "eeur");
  assert.equal(regionOf({ continent: "AS", country: "AE", longitude: "55.3" }), "me");
  assert.equal(regionOf({ continent: "OC" }), "oc");
  assert.equal(regionOf({ continent: "SA" }), "sam");
  assert.equal(regionOf({ continent: "AF" }), "afr");
  assert.equal(regionOf(undefined), null);
});

test("policy mirrors the Rust ranges", () => {
  for (const a of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "100.64.0.1", "::1", "fe80::1", "fd00::1", "::ffff:10.0.0.1", "64:ff9b::a9fe:a9fe", "0.0.0.0"]) assert.ok(isNonPublic(a), a);
  for (const a of ["1.1.1.1", "140.82.112.3", "2606:4700::1111", "::ffff:8.8.8.8"]) assert.ok(!isNonPublic(a), a);
});
