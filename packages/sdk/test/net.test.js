import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import { Pod, WebPodError } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";

// A simulated net Worker speaking the InboundBridge port protocol, with a few guest services.
function mockNet() {
  const seen = [];
  const acks = [];
  const sink = {
    openPort(port) {
      let req = null;
      let body = [];
      let tcp = null;
      const reply = (m, t) => {
        port.postMessage(m, t ?? []);
        if (["end", "error", "reset", "closed"].includes(m.t)) setTimeout(() => port.close(), 50);
      };
      const data = (s) => {
        const b = new TextEncoder().encode(s);
        reply({ t: "data", chunk: b.buffer }, [b.buffer]);
      };
      port.onmessage = ({ data: m }) => {
        if (m.t === "http") {
          req = m;
          body = [];
        } else if (m.t === "body") body.push(new Uint8Array(m.chunk));
        else if (m.t === "end" && req) {
          seen.push({ ...req, body: Buffer.concat(body).toString() });
          if (req.port === 1) return reply({ t: "error", message: "connection refused or reset (is the guest listening on this port?)" });
          if (req.target === "/missing") {
            reply({ t: "head", status: 404, statusText: "Not Found", headers: [["content-type", "text/plain"]] });
            data("nope");
            return reply({ t: "end" });
          }
          if (req.target.startsWith("/echo")) {
            reply({ t: "head", status: 201, statusText: "Created", headers: [["content-type", "application/json"], ["x-a", "1"], ["set-cookie", "s=1"], ["connection", "close"]] });
            data(JSON.stringify({ method: req.method, target: req.target, body: Buffer.concat(body).toString() }));
            return reply({ t: "end" });
          }
          if (req.target === "/redirect") {
            reply({ t: "head", status: 302, statusText: "Found", headers: [["location", "http://localhost:8000/next?a=1"]] });
            return reply({ t: "end" });
          }
          if (req.target === "/doc") {
            reply({ t: "head", status: 200, statusText: "OK", headers: [["content-type", "text/html; charset=utf-8"], ["content-length", "57"]] });
            data("<!doctype html><html><HEAD lang=x><title>t</title></head><body>b</body>");
            return reply({ t: "end" });
          }
          reply({ t: "head", status: 200, statusText: "OK", headers: [["content-type", "text/html"]] });
          data("<h1>hello</h1>");
          setTimeout(() => {
            data("<p>later</p>");
            reply({ t: "end" });
          }, 20);
        } else if (m.t === "connect") {
          if (m.port === 9) return reply({ t: "reset" });
          tcp = m.port;
          reply({ t: "connected" });
        } else if (m.t === "data" && tcp) {
          const s = new TextDecoder().decode(m.chunk);
          data(s.toUpperCase());
        } else if (m.t === "close" && tcp) {
          reply({ t: "closed" });
        } else if (m.t === "ack") {
          acks.push(m.bytes);
        }
      };
      port.start();
    },
  };
  return { sink, seen, acks };
}

const boot = (net) => Pod.boot({ backend: createMemoryBackend({ net }) });

test("pod.fetch reaches guest services: methods, bodies, statuses, streaming (NET-501)", async () => {
  const { sink, seen } = mockNet();
  const pod = await boot(sink);
  const r = await pod.fetch("http://localhost:8000/echo?x=1", { method: "POST", body: JSON.stringify({ a: 1 }), headers: { "content-type": "application/json" } });
  assert.equal(r.status, 201);
  assert.equal(r.headers.get("x-a"), "1");
  assert.equal(r.headers.get("set-cookie"), null);
  assert.deepEqual(await r.json(), { method: "POST", target: "/echo?x=1", body: '{"a":1}' });
  assert.equal(seen[0].port, 8000);
  assert.equal(seen[0].bodyLength, 7);
  assert.ok(seen[0].headers.some(([n, v]) => n === "content-type" && v === "application/json"));

  const missing = await pod.fetch("http://127.0.0.1:8000/missing");
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), "nope");

  const streamed = await pod.fetch("http://localhost:8000/");
  assert.equal(streamed.status, 200);
  assert.equal(await streamed.text(), "<h1>hello</h1><p>later</p>");

  await assert.rejects(pod.fetch("http://localhost:1/"), (e) => e instanceof WebPodError && e.code === "ECONNREFUSED");
  await assert.rejects(pod.fetch("https://example.com/"), (e) => e.code === "EINVAL");

  // https://localhost:PORT: the same plaintext request (a host process's TLS server takes it); 443 by default.
  const tls = await pod.fetch("https://localhost:8000/echo?tls=1");
  assert.equal(tls.status, 201);
  assert.deepEqual(await tls.json(), { method: "GET", target: "/echo?tls=1", body: "" });
  assert.equal(seen.at(-1).port, 8000);
  await (await pod.fetch("https://localhost/echo")).text();
  assert.equal(seen.at(-1).port, 443);
});

test("pod.net.connect: duplex stream, refused port (NET-504)", async () => {
  const { sink } = mockNet();
  const pod = await boot(sink);
  const sock = await pod.net.connect(7);
  const w = sock.writable.getWriter();
  await w.write(new TextEncoder().encode("ping"));
  const r = sock.readable.getReader();
  const { value } = await r.read();
  assert.equal(new TextDecoder().decode(value), "PING");
  await w.close();
  assert.equal((await r.read()).done, true);
  await assert.rejects(pod.net.connect(9), (e) => e.code === "ECONNREFUSED");
});

test("no net backend: UNSUPPORTED", async () => {
  const pod = await Pod.boot({ backend: createMemoryBackend() });
  await assert.rejects(pod.fetch("http://localhost:1/"), (e) => e.code === "UNSUPPORTED");
});

// ---- preview service worker, run in a fake ServiceWorkerGlobalScope ----

async function loadWorker({ owners = [], others = [], href = "https://app.test/preview-serviceworker.js?coep=credentialless", scope = "https://app.test/" } = {}) {
  const listeners = {};
  const clients = new Map([...owners, ...others].map((c) => [c.id, c]));
  const fetched = [];
  const self = {
    location: { href, origin: new URL(href).origin },
    registration: { scope },
    clients: { get: async (id) => clients.get(id), matchAll: async () => [...clients.values()], claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener: (type, fn) => (listeners[type] = fn),
  };
  // The network, for requests the worker passes on (fetch(request)).
  const fetch = async (request) => (fetched.push(request.url), new Response("from the network", { status: 299 }));
  const ctx = vm.createContext({ self, URL, Response, Headers, Request, ReadableStream, TransformStream, MessageChannel, setTimeout, clearTimeout, TextEncoder, Promise, Map, Set, Uint8Array, fetch });
  vm.runInContext(await readFile(new URL("../dist/preview-serviceworker.js", import.meta.url), "utf8"), ctx);
  const fetchEvent = (url, init = {}, extra = {}) => {
    let result;
    let request = new Request(url, init);
    // node's Request cannot be a navigation; pretend documents are (accept: text/html).
    if ((init.headers?.accept ?? "").includes("text/html")) request = new Proxy(request, { get: (r, k) => (k === "mode" ? "navigate" : k === "destination" ? "iframe" : typeof r[k] === "function" ? r[k].bind(r) : r[k]) });
    const ev = { clientId: "", resultingClientId: "", respondWith: (p) => (result = Promise.resolve(p)), ...extra, request };
    listeners.fetch(ev);
    return result;
  };
  return { listeners, fetchEvent, self, fetched };
}

function ownerClient(id, sink, podId) {
  return {
    id,
    postMessage(msg, ports) {
      if (msg.type === "webpod-open-port" && msg.podId === podId) sink.openPort(ports[0]);
      if (msg.type === "webpod-ping") ports[0].postMessage({ owner: msg.podId === podId });
    },
  };
}

test("preview worker serves guest ports with rewrites and COEP (NET-500/502)", async () => {
  const { sink, seen } = mockNet();
  const owner = ownerClient("c1", sink, "pod1");
  const { listeners, fetchEvent } = await loadWorker({ owners: [owner] });
  listeners.message({ data: { type: "webpod-register", podId: "pod1" }, source: owner });

  const r = await fetchEvent("https://app.test/__webpod/pod1/8000/?q=1", { headers: { accept: "text/html" } }, { resultingClientId: "doc1" });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("cross-origin-embedder-policy"), "credentialless");
  assert.match(await r.text(), /^<script src="\/__webpod\/__shim\.js"[^>]*><\/script><h1>hello<\/h1><p>later<\/p>$/);
  const req = seen.at(-1);
  assert.equal(req.target, "/?q=1");
  assert.ok(req.headers.some(([n, v]) => n === "accept-encoding" && v === "identity"));

  // Absolute-path subresource from the preview document: routed by client id.
  const sub = await fetchEvent("https://app.test/echo/app.js", {}, { clientId: "doc1" });
  assert.equal(sub.status, 201);
  assert.equal(seen.at(-1).target, "/echo/app.js");
  // ... or by Referer when the worker forgot the client.
  const byRef = await fetchEvent("https://app.test/echo/x.css", { referrer: "https://app.test/__webpod/pod1/8000/page" }, { clientId: "unknown" });
  assert.equal(byRef.status, 201);

  // Location pointing at the guest is rewritten under the prefix.
  const red = await fetchEvent("https://app.test/__webpod/pod1/8000/redirect");
  assert.equal(red.status, 302);
  assert.equal(red.headers.get("location"), "/__webpod/pod1/8000/next?a=1");

  // Unrelated requests are left to the network.
  assert.equal(fetchEvent("https://app.test/index.html"), undefined);
  assert.equal(fetchEvent("https://cdn.test/lib.js"), undefined);
});

test("preview worker: a restarted worker finds preview documents by their client", async () => {
  const { sink, seen } = mockNet();
  const owner = ownerClient("c1", sink, "pod1");
  // A worker that never saw the navigation (stopped and started again since): no previewClients.
  const doc = { id: "doc9", url: "https://app.test/__webpod/pod1/8000/" };
  const app = { id: "app1", url: "https://app.test/ide/" };
  const { listeners, fetchEvent, fetched } = await loadWorker({ owners: [owner], others: [doc, app] });
  listeners.message({ data: { type: "webpod-keepalive" }, source: owner });
  listeners.message({ data: { type: "webpod-register", podId: "pod1" }, source: owner });

  // A module imported by a module: its Referer is that module, not the document.
  const nested = await fetchEvent("https://app.test/echo/env.mjs", { referrer: "https://app.test/@vite/client" }, { clientId: "doc9" });
  assert.equal(nested.status, 201);
  assert.equal(seen.at(-1).target, "/echo/env.mjs");
  // Remembered: the next one is routed without asking the client.
  const again = await fetchEvent("https://app.test/echo/react.js?v=1", { referrer: "https://app.test/src/main.jsx" }, { clientId: "doc9" });
  assert.equal(again.status, 201);
  assert.equal(seen.at(-1).target, "/echo/react.js?v=1");

  // The owner page's own requests stay with the network, synchronously.
  assert.equal(fetchEvent("https://app.test/assets/index.js", {}, { clientId: "c1" }), undefined);
  // Another client is looked up once: its first request is fetched, the next ones are left alone.
  const first = await fetchEvent("https://app.test/ide/main.js", {}, { clientId: "app1" });
  assert.equal(first.status, 299);
  assert.deepEqual(fetched, ["https://app.test/ide/main.js"]);
  assert.equal(fetchEvent("https://app.test/ide/other.js", {}, { clientId: "app1" }), undefined);
  // A client that is gone, or none: the network.
  assert.equal((await fetchEvent("https://app.test/x.js", {}, { clientId: "gone" })).status, 299);
  assert.equal(fetchEvent("https://app.test/y.js"), undefined);
});

test("preview worker: pod not running gives 503, guest errors 502 (NET-507)", async () => {
  const { fetchEvent } = await loadWorker();
  const r = await fetchEvent("https://app.test/__webpod/gone/8000/");
  assert.equal(r.status, 503);
  assert.equal(r.headers.get("x-webpod-error"), "pod-not-running");
  assert.match(await r.text(), /not running/i);

  const { sink } = mockNet();
  const owner = ownerClient("c2", sink, "pod2");
  const w = await loadWorker({ owners: [owner] });
  // Not registered: found by ping after a worker restart.
  const bad = await w.fetchEvent("https://app.test/__webpod/pod2/1/");
  assert.equal(bad.status, 502);
  assert.match(await bad.text(), /listening/);
});

test("preview worker injects the WebSocket shim into documents and relays shim ports (NET-503)", async () => {
  const { sink } = mockNet();
  const opened = [];
  const owner = {
    id: "c3",
    postMessage(msg, ports) {
      if (msg.type === "webpod-open-port") opened.push({ msg, port: ports[0] });
      if (msg.type === "webpod-ping") ports[0].postMessage({ owner: msg.podId === "pod3" });
      if (msg.type === "webpod-open-port" && msg.podId === "pod3" && opened.length === 1) sink.openPort(ports[0]);
    },
  };
  const { listeners, fetchEvent } = await loadWorker({ owners: [owner] });
  listeners.message({ data: { type: "webpod-register", podId: "pod3" }, source: owner });
  const doc = await fetchEvent("https://app.test/__webpod/pod3/8000/doc", { headers: { accept: "text/html" } }, { request: Object.assign(new Request("https://app.test/__webpod/pod3/8000/doc"), {}) });
  const html = await doc.text();
  assert.equal(doc.headers.get("content-length"), null);
  assert.match(html, /^<!doctype html><html><HEAD lang=x><script src="\/__webpod\/__shim\.js" data-pod="pod3" data-port="8000" data-base="\/__webpod\/pod3\/8000" data-prefix="\/__webpod\/"><\/script><title>/);

  const shim = await fetchEvent("https://app.test/__webpod/__shim.js");
  assert.equal(shim.headers.get("content-type"), "text/javascript");
  assert.match(await shim.text(), /PodWebSocket/);

  // A shim port is handed to the owner page.
  const ch = new MessageChannel();
  let waited;
  listeners.message({ data: { type: "webpod-ws", podId: "pod3" }, source: { id: "iframe" }, ports: [ch.port2], waitUntil: (p) => (waited = p) });
  await waited;
  assert.equal(opened.at(-1).msg.podId, "pod3");
  ch.port1.close();
});

// An origin per preview: the relay registers the worker at "/" with root=<podId>:<port>.
const ROOTED = { href: "https://p1.preview.test/v0.3.0/preview-serviceworker.js?coep=require-corp&corp=cross-origin&root=pod1%3A8000", scope: "https://p1.preview.test/" };

test("preview worker with a root: the origin's root is the guest port, paths as they are", async () => {
  const { sink, seen } = mockNet();
  const owner = ownerClient("relay1", sink, "pod1");
  const { listeners, fetchEvent } = await loadWorker({ owners: [owner], ...ROOTED });
  listeners.message({ data: { type: "webpod-register", podId: "pod1" }, source: owner });

  const doc = await fetchEvent("https://p1.preview.test/", { headers: { accept: "text/html" } }, { resultingClientId: "doc1" });
  assert.equal(doc.status, 200);
  assert.equal(doc.headers.get("cross-origin-resource-policy"), "cross-origin");
  assert.match(await doc.text(), /^<script src="\/__webpod\/__shim\.js" data-pod="pod1" data-port="8000" data-base="" data-prefix="\/__webpod\/"><\/script><h1>hello<\/h1><p>later<\/p>$/);
  assert.deepEqual([seen.at(-1).port, seen.at(-1).target], [8000, "/"]);
  // A navigation to another path is the guest's too: not redirected under a prefix.
  const about = await fetchEvent("https://p1.preview.test/about?x=1", { headers: { accept: "text/html" } }, { clientId: "doc1" });
  assert.equal(about.status, 200);
  assert.equal(seen.at(-1).target, "/about?x=1");
  // Subresources, whatever their client or Referer.
  const sub = await fetchEvent("https://p1.preview.test/echo/app.js", {}, { clientId: "unknown" });
  assert.equal(sub.status, 201);
  assert.equal(seen.at(-1).target, "/echo/app.js");
  // Location at the guest: the origin's own path.
  const red = await fetchEvent("https://p1.preview.test/redirect");
  assert.equal(red.headers.get("location"), "/next?a=1");
  // Another port of the pod, under the prefix.
  await (await fetchEvent("https://p1.preview.test/__webpod/pod1/3000/echo/x")).text();
  assert.deepEqual([seen.at(-1).port, seen.at(-1).target], [3000, "/echo/x"]);
  // The relay's own files stay with the network, in any directory: another version's relay loads too.
  const n = seen.length;
  for (const f of ["preview-relay.html", "preview-relay.js", "preview-serviceworker.js", "webpod-preview.json"]) {
    for (const dir of ["/v0.3.0/", "/v0.4.0/", "/"]) assert.equal(fetchEvent("https://p1.preview.test" + dir + f + "?root=pod1%3A8000", { headers: { accept: "text/html" } }), undefined, dir + f);
  }
  assert.equal(seen.length, n);
  // Names like them are the guest's.
  await (await fetchEvent("https://p1.preview.test/preview-relay.html.bak")).text();
  assert.equal(seen.at(-1).target, "/preview-relay.html.bak");
  // Another origin: the network.
  assert.equal(fetchEvent("https://cdn.test/lib.js"), undefined);
});

test("preview worker with a root: a restarted worker still serves it, its owner found by ping", async () => {
  const { sink, seen } = mockNet();
  const owner = ownerClient("relay1", sink, "pod1");
  // Never told by a register message: the root is in its URL, the owner answers the ping.
  const { fetchEvent } = await loadWorker({ owners: [owner], ...ROOTED });
  const r = await fetchEvent("https://p1.preview.test/deep/link", { headers: { accept: "text/html" } });
  assert.equal(r.status, 200);
  assert.deepEqual([seen.at(-1).port, seen.at(-1).target], [8000, "/deep/link"]);
});
