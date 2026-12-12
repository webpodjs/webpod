// Execution origin (BootOptions.executionOrigin): the control channel's wire layer, the boot
// options that may cross, and the same-site check. The frame itself runs in the e2e suite
// (packages/e2e/tests/exec-origin.spec.ts and the [execution origin] tests).
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_EXECUTION_ORIGIN, Pod, VERSION, WebPodError } from "../dist/index.js";
import { Rpc, WithTransfer, portToWritable, readableFromPort, readableToPort, writableToPort } from "../dist/exec/wire.js";
import { engineFromSpecs, frameHostExec, splitBootOptions } from "../dist/exec/options.js";
import { checkSite, execSiteCheck, isWebKitAgent, itpWarning, sameSiteExecution } from "../dist/exec/client.js";

const bytes = (n, v = 1) => new Uint8Array(n).fill(v);
async function drain(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(c);
  return chunks;
}

test("a byte stream crosses a port in order, pulled by the consumer", async () => {
  const { port1, port2 } = new MessageChannel();
  let reads = 0;
  const source = new ReadableStream({
    pull(c) {
      if (++reads > 100) return c.close();
      c.enqueue(bytes(1000, reads));
    },
  }, { highWaterMark: 0 });
  readableToPort(source, port1);
  const out = readableFromPort(port2);
  // Nothing is read beyond the consumer's window before it reads.
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(reads <= 17, `read ${reads} chunks ahead`);
  const chunks = await drain(out);
  assert.equal(chunks.length, 100);
  assert.deepEqual(chunks.map((c) => c[0]), Array.from({ length: 100 }, (_, i) => (i + 1) & 255));
});

test("a producer's error reaches the consumer as the same WebPodError", async () => {
  const { port1, port2 } = new MessageChannel();
  readableToPort(new ReadableStream({ start: (c) => (c.enqueue(bytes(3)), c.error(new WebPodError("ENOSPC", "full"))) }), port1);
  await assert.rejects(drain(readableFromPort(port2)), (e) => e instanceof WebPodError && e.code === "ENOSPC" && e.message === "ENOSPC: full");
});

test("cancelling the consumer cancels the producer", async () => {
  const { port1, port2 } = new MessageChannel();
  let cancelled;
  readableToPort(new ReadableStream({ pull: (c) => c.enqueue(bytes(10)), cancel: (r) => void (cancelled = r ?? "yes") }), port1);
  const reader = readableFromPort(port2).getReader();
  await reader.read();
  await reader.cancel("enough");
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(cancelled, "enough");
});

test("a writable crosses a port: chunks in order, close waits for the far end, errors come back", async () => {
  const { port1, port2 } = new MessageChannel();
  const got = [];
  let closed = false;
  portToWritable(port2, new WritableStream({ write: async (c) => (await new Promise((r) => setTimeout(r, 1)), got.push(c[0])), close: () => void (closed = true) }));
  const w = writableToPort(port1).getWriter();
  for (let i = 0; i < 40; i++) await w.write(bytes(10, i));
  await w.close();
  assert.equal(closed, true);
  assert.deepEqual(got, Array.from({ length: 40 }, (_, i) => i));

  const ch = new MessageChannel();
  portToWritable(ch.port2, new WritableStream({ write: () => { throw new WebPodError("EIO", "broken"); } }));
  const w2 = writableToPort(ch.port1).getWriter();
  await w2.write(bytes(1)).catch(() => {});
  await assert.rejects(w2.close(), (e) => e.code === "EIO");
});

test("a channel that ends fails its streams (lifetime)", async () => {
  const { port1, port2 } = new MessageChannel();
  const lifetime = new Set();
  readableToPort(new ReadableStream({ pull: () => new Promise(() => {}) }), port1);
  const pending = drain(readableFromPort(port2, lifetime));
  const w = writableToPort(new MessageChannel().port1, lifetime);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(lifetime.size, 2);
  for (const fail of [...lifetime]) fail(new WebPodError("ENGINE_UNAVAILABLE", "gone"));
  await assert.rejects(pending, (e) => e.code === "ENGINE_UNAVAILABLE");
  await assert.rejects(w.getWriter().write(bytes(1)), (e) => e.code === "ENGINE_UNAVAILABLE");
  assert.equal(lifetime.size, 0);
});

test("rpc: only listed ops are served; errors, transfers and close", async () => {
  const { port1, port2 } = new MessageChannel();
  const server = new Rpc(port2, {
    add: ([a, b]) => a + b,
    fail: () => {
      throw new WebPodError("ENOENT", "no such file");
    },
    buf: () => {
      const b = bytes(8, 5);
      return new WithTransfer(b, [b.buffer]);
    },
  });
  const events = [];
  const client = new Rpc(port1, {}, (e) => events.push(e));
  assert.equal(await client.call("add", [2, 3]), 5);
  await assert.rejects(client.call("fail"), (e) => e instanceof WebPodError && e.code === "ENOENT");
  await assert.rejects(client.call("constructor"), (e) => e.code === "PROTOCOL");
  await assert.rejects(client.call("toString"), (e) => e.code === "PROTOCOL");
  assert.deepEqual([...(await client.call("buf"))], [5, 5, 5, 5, 5, 5, 5, 5]);
  server.emit("log", { text: "hi" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, [{ ev: "log", text: "hi" }]);
  const hanging = client.call("add", [1, 1]);
  client.close(new WebPodError("DISPOSED", "closed"));
  await assert.rejects(hanging, (e) => e.code === "DISPOSED");
  await assert.rejects(client.call("add", [1, 1]), (e) => e.code === "DISPOSED");
  server.close(new Error("done"));
});

test("boot options: data crosses, the listed callbacks stay here, other functions are refused with a hint", () => {
  const onLog = () => {};
  const getToken = () => "t";
  const { spec, callbacks } = splitBootOptions(
    {
      executionOrigin: "https://exec.example/exec-frame.html",
      memory: "1GiB",
      network: { relay: { url: "wss://relay.example", getToken }, routes: [{ host: "*", via: "fetch" }] },
      engine: { manifestUrl: "/engine/engine-manifest.json", onLog, fs: { url: "/fs-worker/worker.js", init: { podId: "a", dataSize: 1 }, options: { onLog } }, net: { url: "/net-worker/worker.js" } },
    },
    "https://exec.example",
  );
  assert.deepEqual(spec, {
    memory: "1GiB",
    network: { relay: { url: "wss://relay.example" }, routes: [{ host: "*", via: "fetch" }] },
    engine: { manifestUrl: "/engine/engine-manifest.json", fs: { url: "/fs-worker/worker.js", init: { podId: "a", dataSize: 1 }, options: {} }, net: { url: "/net-worker/worker.js" } },
  });
  assert.deepEqual(Object.keys(callbacks).sort(), ["engine.fs.options.onLog", "engine.onLog", "network.relay.getToken"]);
  structuredClone(spec);
  const refused = (engine, re) => assert.throws(() => splitBootOptions({ engine: { manifestUrl: "/m", ...engine } }, "https://exec.example"), (e) => e.code === "UNSUPPORTED" && re.test(e.message));
  refused({ fs: async () => ({}) }, /engine\.fs is a Worker or a function .*\{ url, init, options \}/);
  refused({ fs: { worker: {}, blocks: [] } }, /engine\.fs is a Worker/);
  refused({ net: { attach() {}, mac: "x" } }, /engine\.net is a Worker or a function .*\{ url, options \}/);
  refused({ createWorker: () => ({}) }, /engine\.createWorker is a function in execution-origin mode \(the pod runs in https:\/\/exec\.example/);
  refused({ prepared: {} }, /engine\.prepared/);
  assert.throws(() => splitBootOptions({ backend: {} }, "https://exec.example"), (e) => e.code === "UNSUPPORTED" && /boot without executionOrigin/.test(e.message));
});

test("boot options: an object given twice is no cycle; a cycle is refused", () => {
  const onLog = () => {};
  const log = { onLog };
  const { spec, callbacks } = splitBootOptions({ engine: { manifestUrl: "/m", fs: { url: "/fs.js", init: {}, options: log }, net: { url: "/net.js", options: log } } }, "https://exec.example");
  assert.deepEqual(spec.engine, { manifestUrl: "/m", fs: { url: "/fs.js", init: {}, options: {} }, net: { url: "/net.js", options: {} } });
  assert.deepEqual(Object.keys(callbacks).sort(), ["engine.fs.options.onLog", "engine.net.options.onLog"]);
  const init = { podId: "a" };
  init.self = init;
  assert.throws(() => splitBootOptions({ engine: { manifestUrl: "/m", fs: { url: "/fs.js", init } } }, "https://exec.example"), (e) => e.code === "EINVAL" && /engine\.fs\.init\.self: circular/.test(e.message));
});

test("boot options: hostExec crosses as data, its onLog stays here, what cannot cross is refused with a hint", () => {
  const onLog = () => {};
  const tree = new ArrayBuffer(8);
  const { spec, callbacks } = splitBootOptions({ engine: { manifestUrl: "/m" }, hostExec: { node: true, workerUrl: "../host-exec/worker.js", tree, pool: 2, onLog } }, "https://exec.example");
  assert.deepEqual(spec.hostExec, { node: true, workerUrl: "../host-exec/worker.js", tree, pool: 2 });
  assert.deepEqual(Object.keys(callbacks), ["hostExec.onLog"]);
  assert.equal(splitBootOptions({ hostExec: { node: true, tree: "../host-exec/npm-tree.bin" } }, "https://exec.example").spec.hostExec.tree, "../host-exec/npm-tree.bin");
  const refused = (hostExec, re) => assert.throws(() => splitBootOptions({ hostExec: { node: true, ...hostExec } }, "https://exec.example"), (e) => e.code === "UNSUPPORTED" && re.test(e.message));
  refused({ createWorker: () => ({}) }, /hostExec\.createWorker is a function .*created in the execution origin/);
  refused({ preflight: async () => null }, /hostExec\.preflight is a function .*checks itself/);
  refused({ tree: new SharedArrayBuffer(8) }, /hostExec\.tree .*a SharedArrayBuffer cannot cross origins/);
  refused({ sources: false }, /hostExec\.sources: false .*connect-src 'none'/);
});

test("docs/host-exec.md: the SDK example's options cross into the execution origin as data, the Worker defaults there", () => {
  const onLog = () => {};
  const { spec, callbacks } = splitBootOptions(
    {
      engine: {
        manifestUrl: "../engine/engine-manifest.json",
        fs: {
          url: "../fs-worker/worker.js",
          init: {
            podId: "app",
            imageUrl: "../images/node-fast/root.erofs",
            manifestUrl: "../images/node-fast/root.erofs.wpim",
            dataSize: 2 ** 31,
            workspace: { localPaths: [] },
            shares: ["webpod-home", "webpod-tmp"],
          },
        },
        net: { url: "../net-worker/worker.js" },
        bootSnapshot: "../images/node-fast/boot/",
      },
      hostExec: { node: true, onLog },
    },
    DEFAULT_EXECUTION_ORIGIN,
  );
  assert.deepEqual(spec.hostExec, { node: true });
  assert.deepEqual(spec.engine.fs.init.shares, ["webpod-home", "webpod-tmp"]);
  assert.equal(spec.engine.bootSnapshot, "../images/node-fast/boot/");
  assert.deepEqual(Object.keys(callbacks), ["hostExec.onLog"]);
  const base = DEFAULT_EXECUTION_ORIGIN.replace(/sdk\/exec-frame\.html$/, "");
  assert.deepEqual(frameHostExec(spec.hostExec, DEFAULT_EXECUTION_ORIGIN), { node: true, workerUrl: base + "host-exec/worker.js", sources: base + "host-exec/node-lib.json" });
});

test("hostExec.node runs the pod in the default execution origin unless executionOrigin says otherwise", async (t) => {
  assert.equal(DEFAULT_EXECUTION_ORIGIN, `https://webpodexec.top/webpod/v${VERSION}/sdk/exec-frame.html`);
  assert.equal(Pod.defaultExecutionOrigin, DEFAULT_EXECUTION_ORIGIN);
  // A page without a document: the frame cannot be made, so the boot tells where it went. A
  // function crosses no origin: loadManifest is refused there and runs here.
  globalThis.location = { href: "https://app.example/", origin: "https://app.example" };
  t.after(() => {
    delete globalThis.location;
    Pod.defaultExecutionOrigin = DEFAULT_EXECUTION_ORIGIN;
  });
  const here = new Error("booted in this page");
  const engine = { manifestUrl: "../engine/engine-manifest.json" };
  const local = { manifestUrl: "/engine/engine-manifest.json", loadManifest: async () => { throw here; } };
  const hostExec = { node: true, workerUrl: "../host-exec/worker.js" };
  await assert.rejects(Pod.boot({ engine, hostExec }), (e) => e.code === "UNSUPPORTED" && /needs a page/.test(e.message) && e.message.includes(`Pod.defaultExecutionOrigin, ${DEFAULT_EXECUTION_ORIGIN}`) && /executionOrigin: false runs it in this page/.test(e.message));
  await assert.rejects(Pod.boot({ engine: local, hostExec }), (e) => e.code === "UNSUPPORTED" && /engine\.loadManifest is a function in execution-origin mode \(the pod runs in https:\/\/webpodexec\.top/.test(e.message));
  // An execution origin the app names: no hint about the default.
  await assert.rejects(Pod.boot({ engine, hostExec, executionOrigin: "https://exec.example/sdk/exec-frame.html" }), (e) => e.code === "UNSUPPORTED" && !/defaultExecutionOrigin/.test(e.message));
  // In this page: executionOrigin false, no host node, or no default.
  await assert.rejects(Pod.boot({ engine: local, hostExec, executionOrigin: false }), (e) => e === here);
  await assert.rejects(Pod.boot({ engine: local, hostExec: { node: false } }), (e) => e === here);
  await assert.rejects(Pod.boot({ engine: local }), (e) => e === here);
  Pod.defaultExecutionOrigin = false;
  await assert.rejects(Pod.boot({ engine: local, hostExec }), (e) => e === here);
  // In execution-origin mode hostExec.workerUrl defaults to the execution origin's own (frameHostExec).
  Pod.defaultExecutionOrigin = DEFAULT_EXECUTION_ORIGIN;
  await assert.rejects(Pod.boot({ engine, hostExec: { node: true } }), (e) => e.code === "UNSUPPORTED" && /needs a page/.test(e.message));
});

test("hostExec in the frame: the Worker is the execution origin's host-exec/ unless given; node-lib.json from the page", () => {
  const page = "https://webpodexec.top/webpod/v1.2.3/sdk/exec-frame.html";
  assert.deepEqual(frameHostExec({ node: true }, page), {
    node: true,
    workerUrl: "https://webpodexec.top/webpod/v1.2.3/host-exec/worker.js",
    sources: "https://webpodexec.top/webpod/v1.2.3/host-exec/node-lib.json",
  });
  assert.deepEqual(frameHostExec({ node: true, workerUrl: "/hx/worker.js", tree: "/t.bin" }, page), {
    node: true,
    workerUrl: "/hx/worker.js",
    tree: "/t.bin",
    sources: "https://webpodexec.top/hx/node-lib.json",
  });
  assert.equal(frameHostExec({ node: true, sources: "/lib.json" }, page).sources, "/lib.json");
  assert.deepEqual(frameHostExec({ node: false }, page), { node: false });
});

test("fs and net specs become what createEngineBackend takes; attachments pass through", () => {
  const e = engineFromSpecs({ manifestUrl: "/m", fs: { url: "/fs-worker/worker.js", init: {} } });
  assert.equal(typeof e.fs, "function");
  const attachment = { worker: {}, blocks: [] };
  assert.equal(engineFromSpecs({ manifestUrl: "/m", fs: attachment }).fs, attachment);
});

test("same site: refused for the same host or a subdomain, unsure for short second-level labels", () => {
  assert.equal(checkSite("https://app.example.com", "https://exec.example.com"), "same");
  assert.equal(checkSite("https://example.com", "https://exec.example.com"), "same");
  assert.equal(checkSite("http://localhost:5173", "http://localhost:5174"), "same");
  assert.equal(checkSite("http://127.0.0.1:4173", "http://127.0.0.1:4178"), "same");
  assert.equal(checkSite("http://localhost:4173", "http://127.0.0.1:4178"), "other");
  assert.equal(checkSite("https://app.example.com", "https://webpod-exec.net"), "other");
  assert.equal(checkSite("https://a.example.co.uk", "https://b.example.co.uk"), "unsure");
  assert.equal(checkSite("https://a.example.co.uk", "https://b.other.co.uk"), "other");
});

test("WebKit: a cross-site execution origin's storage is warned of", () => {
  const safari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15";
  const iosChrome = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1";
  const chrome = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
  const edge = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0";
  const firefox = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0";
  assert.equal(isWebKitAgent(safari), true);
  assert.equal(isWebKitAgent(iosChrome), true);
  assert.equal(isWebKitAgent(chrome), false);
  assert.equal(isWebKitAgent(edge), false);
  assert.equal(isWebKitAgent(firefox), false);
  assert.match(itpWarning("https://app.example.com", "https://webpodexec.top", safari), /another site than this app.*tracking prevention.*Pod\.allowSameSiteExecutionOrigin.*executionOrigin: false/);
  assert.match(itpWarning("https://a.example.co.uk", "https://b.example.co.uk", iosChrome), /tracking prevention/);
  assert.equal(itpWarning("https://app.example.com", "https://exec.example.com", safari), undefined);
  assert.equal(itpWarning("https://app.example.com", "https://webpodexec.top", chrome), undefined);
  assert.equal(itpWarning("https://app.example.com", "https://webpodexec.top", firefox), undefined);
});

test("same site: refused unless Pod.allowSameSiteExecutionOrigin, then warned of", () => {
  assert.match(execSiteCheck("https://webpod.top", "https://exec.webpod.top", false).error, /same site as this app.*Pod\.allowSameSiteExecutionOrigin/);
  const allowed = execSiteCheck("https://webpod.top", "https://exec.webpod.top", true);
  assert.equal(allowed.error, undefined);
  assert.match(allowed.warn, /same site as this app.*SameSite cookies/);
  assert.deepEqual(execSiteCheck("https://webpod.top", "https://webpodexec.top", false), {});
  assert.match(execSiteCheck("https://a.example.co.uk", "https://b.example.co.uk", false).warn, /may be the same site/);
  // The switch, as the frame's check reads it; refused again by default.
  assert.equal(Pod.allowSameSiteExecutionOrigin, false);
  Pod.allowSameSiteExecutionOrigin = true;
  assert.equal(sameSiteExecution.allowed, true);
  Pod.allowSameSiteExecutionOrigin = "yes";
  assert.equal(Pod.allowSameSiteExecutionOrigin, false, "only true allows it");
});
