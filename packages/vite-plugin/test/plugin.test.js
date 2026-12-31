// The plugin against a real Vite dev server and build (node --test, after npm run build).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createHash, createHmac } from "node:crypto";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { build, createServer, preview } from "vite";
import webpod, { HOST_EXEC_CSP, executionHeaders, namespaceKeyOf, parseRange, refererKey } from "../dist/index.js";
import { request as httpRequest } from "node:http";

// The assets are under the SDK's version (webpodexec.top's layout): the app's under webpod/v<version>/, the execution
// origin's at its root's webpod/v<version>/.
const V = JSON.parse(readFileSync(new URL("../../sdk/package.json", import.meta.url), "utf8")).version;
const A = `webpod/v${V}/`;
const E = `/webpod/v${V}/`;

// Inside the repo, so the app resolves @webpodjs/sdk from the workspace.
const dir = fileURLToPath(new URL(`./.fixture-${process.pid}/`, import.meta.url));
const image = Buffer.alloc(65536);
for (let i = 0; i < image.length; i++) image[i] = (i * 31) & 0xff;

function fixture() {
  mkdirSync(join(dir, "app"), { recursive: true });
  writeFileSync(join(dir, "app/index.html"), '<!doctype html><script type="module" src="/main.js"></script>');
  writeFileSync(join(dir, "app/main.js"), 'import { bootPod, devRelay, urls } from "virtual:webpod";\nwindow.boot = bootPod;\nconsole.log(urls, devRelay);\n');
  mkdirSync(join(dir, "app/public"), { recursive: true });
  writeFileSync(join(dir, "app/public/w.js"), "// a Worker the app loads from public/");
  for (const [d, files] of Object.entries({
    engine: { "engine-manifest.json": '{"js":"q.js"}', "q.wasm": "\0asm" },
    fsw: { "worker.js": "// fs" },
    netw: { "worker.js": "// net" },
    hostx: { "worker.js": "// host", "node-lib.json": "{}", "abi/index.js": "// abi" },
    tree: { "npm.bin": "TREE" },
    "img/base": { "root.erofs": image, "root.erofs.wpim": "WPIM" },
    "img/node": { "root.erofs": image, "root.erofs.wpim": "WPIM", "build.json": '{"shares":["webpod-home","webpod-tmp"],"guestPath":{"/usr/local/bin":["node","npm"],"/usr/bin":["awk"],"relative":["x"]}}', "boot/boot.json": '{"kind":"boot"}', "boot/ram.img": "R", "boot/ram.img.wpz": "Z", "boot/devstate.bin": "D", "boot-384m/boot.json": '{"kind":"boot","ram":"384"}', "boot-384m/ram.img": "R", "boot-384m/ram.img.wpz": "Z" },
  })) {
    for (const [f, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, d, f)), { recursive: true });
      writeFileSync(join(dir, d, f), c);
    }
  }
}

const plugin = (extra = {}) =>
  webpod({ engine: join(dir, "engine"), fsWorker: join(dir, "fsw"), netWorker: join(dir, "netw"), images: { base: join(dir, "img/base"), node: join(dir, "img/node") }, ...extra });

describe("dev server", () => {
  let server;
  let url;
  before(async () => {
    fixture();
    server = await createServer({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin()], server: { host: "127.0.0.1", port: 0 } });
    await server.listen();
    url = server.resolvedUrls.local[0];
  });
  after(async () => {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("pages are cross-origin isolated", async () => {
    const r = await fetch(url);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.equal(r.headers.get("cross-origin-embedder-policy"), "require-corp");
  });

  // Vite answers a revalidation with a 304 that has no server.headers, and WebKit takes a Worker script's headers from
  // the 304 in a page a service worker controls (it refuses it under require-corp): the plugin sets them on every
  // response (packages/e2e/tests/vite-plugin.spec.ts runs it in the browsers).
  test("revalidated files (304) keep the isolation headers", async () => {
    await revalidated(url, ["w.js", "main.js"]);
  });

  test("assets: types and isolation headers", async () => {
    const m = await fetch(url + A + "engine/engine-manifest.json");
    assert.equal(m.status, 200);
    assert.equal(m.headers.get("content-type"), "application/json");
    assert.equal(m.headers.get("cross-origin-embedder-policy"), "require-corp");
    assert.equal(m.headers.get("cross-origin-resource-policy"), "same-origin");
    assert.deepEqual(await m.json(), { js: "q.js" });
    assert.equal((await fetch(url + A + "engine/q.wasm")).headers.get("content-type"), "application/wasm");
    assert.equal(await (await fetch(url + A + "fs-worker/worker.js")).text(), "// fs");
    assert.equal(await (await fetch(url + A + "net-worker/worker.js")).text(), "// net");
    // (not where they were before 0.5)
    assert.equal((await fetch(url + "webpod/fs-worker/worker.js")).status, 404);
    const sw = await fetch(url + "webpod-sw.js");
    assert.equal(sw.headers.get("content-type"), "text/javascript");
    assert.match(await sw.text(), /webpod/);
  });

  test("assets: revalidated by their ETag or Last-Modified, a 304 with the isolation headers; a changed file whole", async () => {
    const f = url + A + "fs-worker/worker.js";
    const first = await fetch(f);
    const etag = first.headers.get("etag"), modified = first.headers.get("last-modified");
    assert.equal(first.headers.get("cache-control"), "no-cache");
    assert.match(etag, /^W\/"[0-9a-f]+-[0-9a-f]+"$/);
    assert.ok(modified);
    for (const h of [{ "if-none-match": etag }, { "if-none-match": '"other", ' + etag.slice(2) }, { "if-modified-since": modified }]) {
      const r = await fetch(f, { headers: h });
      assert.equal(r.status, 304, JSON.stringify(h));
      assert.equal(r.headers.get("etag"), etag);
      assert.equal(r.headers.get("cross-origin-embedder-policy"), "require-corp");
      assert.equal(r.headers.get("cross-origin-resource-policy"), "same-origin");
    }
    assert.equal((await fetch(f, { headers: { "if-none-match": '"other"' } })).status, 200);
    assert.equal((await fetch(f, { headers: { "if-modified-since": new Date(Date.parse(modified) - 60000).toUTCString() } })).status, 200);
    writeFileSync(join(dir, "fsw/worker.js"), "// fs, changed");
    const changed = await fetch(f, { headers: { "if-none-match": etag } });
    assert.equal(changed.status, 200);
    assert.equal(await changed.text(), "// fs, changed");
    writeFileSync(join(dir, "fsw/worker.js"), "// fs");
  });

  test("images: Range requests", async () => {
    const f = url + A + "images/base/root.erofs";
    let r = await fetch(f, { headers: { range: "bytes=100-199" } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get("content-range"), "bytes 100-199/65536");
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), image.subarray(100, 200));
    r = await fetch(f, { headers: { range: "bytes=-16" } });
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), image.subarray(65520));
    r = await fetch(f, { headers: { range: "bytes=70000-" } });
    assert.equal(r.status, 416);
    r = await fetch(f, { method: "HEAD" });
    assert.equal(r.headers.get("content-length"), "65536");
    assert.equal(r.headers.get("accept-ranges"), "bytes");
    r = await fetch(f);
    assert.deepEqual(Buffer.from(await r.arrayBuffer()), image);
  });

  test("nothing outside the mounts", async () => {
    assert.equal((await fetch(url + A + "engine/%2e%2e%2f%2e%2e%2fapp%2fmain.js")).status, 404);
    assert.equal((await fetch(url + A + "images/other/root.erofs")).status, 404);
    assert.equal((await fetch(url + A + "engine/missing.js")).status, 404);
    assert.equal((await fetch(url + "webpod/v0.0.1/engine/engine-manifest.json")).status, V === "0.0.1" ? 200 : 404);
  });

  test("virtual:webpod", async () => {
    const r = await fetch(url + "@id/__x00__virtual:webpod");
    assert.equal(r.status, 200);
    const js = await r.text();
    assert.match(js, /export async function bootPod/);
    assert.ok(js.includes(`export const base = "/${A}";`), "base: the version's");
    assert.match(js, /images\/base\/root\.erofs\.wpim/);
    assert.match(js, /net-worker\/worker\.js/);
    assert.match(js, /"\/webpod-sw\.js\?coep=require-corp"/);
    assert.match(js, /scope: "\/"/);
    // Without previewOrigin the SDK's default relay decides (no relay key; the worker only when it is false).
    assert.match(js, /export const preview = \{ serviceWorker: urls\.serviceWorker, scope: "\/" \};/);
    assert.match(js, /\|\| \(preview\.relay \?\? Pod\.defaultPreviewRelay\)\) return null/);
    // Boot snapshots (webpod-build snapshot) are found next to the image.
    const images = JSON.parse(js.match(/export const images = (\{.*\});/)[1]);
    assert.equal(images.node.boot, `/${A}images/node/boot/`);
    assert.equal(images.base.boot, undefined);
    // Its variants of other guest RAMs, which bootPod passes with it.
    assert.deepEqual(images.node.bootVariants, [`/${A}images/node/boot-384m/`]);
    assert.equal(images.base.bootVariants, undefined);
    assert.match(js, /\[image\.boot, \.\.\.image\.bootVariants\]\.map\(at\)/);
    // So are the host shares the image declares (build.json, webpod-build build --share), for its FS Worker.
    assert.deepEqual(images.node.shares, ["webpod-home", "webpod-tmp"]);
    assert.equal(images.base.shares, undefined);
    assert.match(js, /image\.shares \? \{ shares: image\.shares \}/);
    // And what its PATH holds (build.json guestPath), for hostExec's routes before the guest is up.
    assert.deepEqual(images.node.guestPath, { "/usr/local/bin": ["node", "npm"], "/usr/bin": ["awk"] });
    assert.equal(images.base.guestPath, undefined);
    assert.match(js, /image\?\.guestPath \? \{ guestPath: image\.guestPath \}/);
    // guest "on-demand": the image's FS Worker init opens its volumes at the attach, the boots say so
    assert.match(js, /onDemand \? \{ volumes: "later" \} : \{\}/);
    assert.equal((js.match(/\.\.\.\(onDemand \? \{ guest: "on-demand" \} : \{\}\)/g) ?? []).length, 2);
    assert.deepEqual(await (await fetch(url + A + "images/node/boot/boot.json")).json(), { kind: "boot" });
  });
});

describe("preview server", () => {
  let server;
  before(async () => {
    fixture();
    const outDir = join(dir, "out-preview-server");
    await build({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ copy: false })], build: { outDir, emptyOutDir: true } });
    server = await preview({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ copy: false })], build: { outDir }, preview: { host: "127.0.0.1", port: 0 } });
  });
  after(async () => {
    await new Promise((r) => server?.httpServer.close(r));
    rmSync(dir, { recursive: true, force: true });
  });

  test("revalidated files (304) keep the isolation headers", async () => {
    await revalidated(server.resolvedUrls.local[0], ["w.js", ""]);
  });
});

/** Each path's 304 (If-None-Match with its ETag) has COOP and COEP. */
async function revalidated(base, paths) {
  for (const path of paths) {
    const etag = (await fetch(base + path)).headers.get("etag");
    assert.ok(etag, `${path || "/"}: an ETag`);
    const again = await fetch(base + path, { headers: { "if-none-match": etag } });
    assert.equal(again.status, 304, path || "/");
    assert.equal(again.headers.get("cross-origin-embedder-policy"), "require-corp", path || "/");
    assert.equal(again.headers.get("cross-origin-opener-policy"), "same-origin", path || "/");
  }
}

describe("dev relay", () => {
  let server;
  let url;
  const secret = "dev-relay-secret-0123456789abcdef0123456789";
  before(async () => {
    fixture();
    delete process.env.WEBPOD_TEST_RELAY_SECRET;
    const devRelay = { url: "ws://relay.test/v1/connect", secretEnv: "WEBPOD_TEST_RELAY_SECRET", allow: ["github.com:22"] };
    server = await createServer({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ devRelay })], server: { host: "127.0.0.1", port: 0 } });
    await server.listen();
    url = server.resolvedUrls.local[0];
  });
  after(async () => {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("tokens for a local relay, signed with the secret from the environment", async () => {
    let r = await fetch(url + "webpod/relay-token");
    assert.equal(r.status, 500);
    assert.match(await r.text(), /set WEBPOD_TEST_RELAY_SECRET/);
    process.env.WEBPOD_TEST_RELAY_SECRET = secret;
    r = await fetch(url + "webpod/relay-token");
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const [h, p, sig] = (await r.text()).split(".");
    assert.equal(sig, createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url"));
    const claims = JSON.parse(Buffer.from(p, "base64url").toString());
    assert.equal(claims.aud, "webpod-relay");
    assert.equal(claims.sub, "dev");
    assert.deepEqual(claims.allow, ["github.com:22"]);
    assert.equal(claims.exp - claims.iat, 600);
  });

  test("virtual:webpod exports devRelay", async () => {
    const js = await (await fetch(url + "@id/__x00__virtual:webpod")).text();
    assert.match(js, /export const devRelay = \{ url: "ws:\/\/relay\.test\/v1\/connect", getToken/);
    assert.match(js, /relay-token/);
  });
});

describe("preview origin", () => {
  let server;
  let app;
  let origin;
  before(async () => {
    fixture();
    server = await createServer({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ previewOrigin: true })], server: { host: "127.0.0.1", port: 0 } });
    await server.listen();
    app = new URL(server.resolvedUrls.local[0]);
    origin = `http://127.0.0.1:${Number(app.port) + 1}`;
    // It listens once the dev server does.
    for (let i = 0; i < 50; i++) {
      if (await fetch(origin + "/webpod-preview.json").then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  });
  after(async () => {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("serves the relay and the preview worker on the next port, for the app only", async () => {
    const relay = await fetch(origin + "/preview-relay.html");
    assert.equal(relay.status, 200);
    assert.equal(relay.headers.get("content-type"), "text/html");
    assert.equal(relay.headers.get("cross-origin-embedder-policy"), "require-corp");
    assert.equal(relay.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal(relay.headers.get("content-security-policy"), `frame-ancestors ${app.origin}`);
    assert.match(await relay.text(), /preview-relay\.js/);
    assert.match(await (await fetch(origin + "/preview-relay.js")).text(), /webpod-bridge/);
    assert.match(await (await fetch(origin + "/preview-serviceworker.js")).text(), /webpod/);
    assert.deepEqual(await (await fetch(origin + "/webpod-preview.json")).json(), { hosts: [app.origin] });
    assert.equal((await fetch(origin + "/__webpod/x/8000/")).status, 404);
    assert.equal((await fetch(origin + E + "engine/engine-manifest.json")).status, 404);
  });

  test("virtual:webpod points previews at it", async () => {
    const js = await (await fetch(app.href + "@id/__x00__virtual:webpod")).text();
    assert.match(js, /export const preview = \{ relay: location\.protocol \+ "\/\/" \+ location\.hostname/);
    assert.match(js, /\|\| \(preview\.relay \?\? Pod\.defaultPreviewRelay\)\) return null/);
  });

  test("a build writes it apart, for the configured app origins", async () => {
    const outDir = join(dir, "out-preview");
    const previewDir = join(dir, "preview-out");
    const previewOrigin = { url: "https://{id}.preview.example-usercontent.test/", hosts: ["https://app.example.test"], outDir: previewDir };
    await build({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ previewOrigin, copy: false })], build: { outDir, emptyOutDir: true } });
    for (const f of ["preview-relay.html", "preview-relay.js", "preview-serviceworker.js"]) assert.ok(existsSync(join(previewDir, f)), f);
    assert.deepEqual(JSON.parse(readFileSync(join(previewDir, "webpod-preview.json"), "utf8")), { hosts: ["https://app.example.test"] });
    const headers = readFileSync(join(previewDir, "_headers"), "utf8");
    assert.match(headers, /^\/\*\n/);
    assert.match(headers, /Cross-Origin-Resource-Policy: cross-origin/);
    assert.match(headers, /Content-Security-Policy: frame-ancestors https:\/\/app\.example\.test/);
    const assets = join(outDir, "assets");
    const bundle = readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("");
    assert.ok(bundle.includes("https://{id}.preview.example-usercontent.test/preview-relay.html"), "relay URL in the build");
  });
});

describe("execution origin", () => {
  let server;
  let app;
  let origin;
  before(async () => {
    fixture();
    server = await createServer({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ executionOrigin: true })], server: { host: "127.0.0.1", port: 0 } });
    await server.listen();
    app = new URL(server.resolvedUrls.local[0]);
    origin = `http://127.0.0.1:${Number(app.port) + 2}`;
    for (let i = 0; i < 50; i++) {
      if (await fetch(origin + E + "sdk/webpod-exec.json").then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  });
  after(async () => {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("serves the SDK's frame and the assets on port + 2, for the app only", async () => {
    const frame = await fetch(origin + E + "sdk/exec-frame.html");
    assert.equal(frame.status, 200);
    assert.equal(frame.headers.get("cross-origin-embedder-policy"), "require-corp");
    assert.equal(frame.headers.get("cross-origin-resource-policy"), "cross-origin");
    const hosts = [`http://localhost:${app.port}`, `http://127.0.0.1:${app.port}`];
    assert.equal(frame.headers.get("content-security-policy"), `frame-ancestors ${hosts.join(" ")}; default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'`);
    assert.match(await frame.text(), /exec\/frame\.js/);
    assert.equal((await fetch(origin + E + "sdk/exec/frame.js")).status, 200);
    assert.deepEqual(await (await fetch(origin + E + "sdk/webpod-exec.json")).json(), { hosts });
    const engine = await fetch(origin + E + "engine/engine-manifest.json");
    assert.equal(engine.status, 200);
    assert.equal(engine.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.equal((await fetch(origin + E + "fs-worker/worker.js")).headers.get("content-security-policy"), "script-src 'self' 'wasm-unsafe-eval'");
    const range = await fetch(origin + E + "images/base/root.erofs", { headers: { Range: "bytes=0-15" } });
    assert.equal(range.status, 206);
    for (const p of ["/webpod/engine/engine-manifest.json", "/sdk/exec-frame.html", "/engine/engine-manifest.json"]) assert.equal((await fetch(origin + p)).status, 404, p);
  });

  test("virtual:webpod boots there", async () => {
    const js = await (await fetch(app.href + "@id/__x00__virtual:webpod")).text();
    assert.match(js, /export const executionOrigin = location\.protocol \+ "\/\/" \+ \(location\.hostname === "127\.0\.0\.1" \? "localhost" : "127\.0\.0\.1"\)/);
    assert.match(js, /fs: \{ url: at\(urls\.fsWorker\), init, options: log \}/);
  });

  test("bootPod({ executionOrigin }): the plugin's, another deploy's URL given at run time, or false", async () => {
    // The module with a Pod.boot that answers its options, run where location is the app's.
    let js = await (await fetch(app.href + "@id/__x00__virtual:webpod")).text();
    js = js.replace(/^import \{ Pod, fsWorker, netWorker, resolveExecutionOrigin \} from .*$/m, "const Pod = { boot: async (o) => o, defaultPreviewRelay: 'relay' }; const fsWorker = () => 'fs'; const netWorker = () => 'net'; const resolveExecutionOrigin = async (u) => u.replace('{key}', 'k'.repeat(32));");
    globalThis.location = new URL(app.href);
    try {
      const { bootPod, urls } = await import("data:text/javascript;base64," + Buffer.from(js).toString("base64"));
      // (the app on 127.0.0.1: its execution origin on localhost)
      const own = await bootPod({ image: "base" });
      const mine = `http://localhost:${Number(app.port) + 2}`;
      assert.equal(own.executionOrigin, mine + E + "sdk/exec-frame.html");
      assert.equal(own.engine.fs.url, mine + E + "fs-worker/worker.js");
      const other = await bootPod({ image: "base", executionOrigin: "https://exec.example.test/webpod/v1/sdk/exec-frame.html" });
      assert.equal(other.executionOrigin, "https://exec.example.test/webpod/v1/sdk/exec-frame.html");
      assert.equal(other.engine.manifestUrl, "https://exec.example.test/webpod/v1/engine/engine-manifest.json");
      assert.equal(other.engine.fs.url, "https://exec.example.test/webpod/v1/fs-worker/worker.js");
      assert.equal(other.engine.fs.init.imageUrl, "https://exec.example.test/webpod/v1/images/base/root.erofs");
      // An execution origin per embedder: this page's, the assets' URLs its.
      const keyed = await bootPod({ image: "base", executionOrigin: "https://{key}.exec.example.test/webpod/v1/sdk/exec-frame.html" });
      assert.equal(keyed.executionOrigin, `https://${"k".repeat(32)}.exec.example.test/webpod/v1/sdk/exec-frame.html`);
      assert.equal(keyed.engine.fs.url, `https://${"k".repeat(32)}.exec.example.test/webpod/v1/fs-worker/worker.js`);
      const page = await bootPod({ image: "base", executionOrigin: false });
      assert.equal(page.executionOrigin, false);
      assert.equal(page.engine.manifestUrl, urls.engineManifest);
    } finally {
      delete globalThis.location;
    }
  });

  test("a build writes it apart, for the configured app origins", async () => {
    const outDir = join(dir, "out-exec");
    const execDir = join(dir, "exec-out");
    const executionOrigin = { url: "https://exec.example-sandbox.test/", hosts: ["https://app.example.test"], outDir: execDir };
    await build({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ executionOrigin, copy: false })], build: { outDir, emptyOutDir: true } });
    for (const f of ["sdk/exec-frame.html", "sdk/exec/frame.js", "sdk/pod.js", "engine/engine-manifest.json", "fs-worker/worker.js", "images/base/root.erofs"]) assert.ok(existsSync(join(execDir, E, f)), f);
    assert.ok(!existsSync(join(execDir, E, "images/node/boot/ram.img")), "sparse boot image left out");
    assert.deepEqual(JSON.parse(readFileSync(join(execDir, E, "sdk/webpod-exec.json"), "utf8")), { hosts: ["https://app.example.test"] });
    const headers = readFileSync(join(execDir, "_headers"), "utf8");
    assert.match(headers, /^\/\*\n  Cross-Origin-Embedder-Policy: require-corp\n  Cross-Origin-Resource-Policy: cross-origin\n  Document-Isolation-Policy: isolate-and-require-corp\n/);
    assert.ok(headers.includes(`\n${E}sdk/exec-frame.html\n  Content-Security-Policy: frame-ancestors https://app.example.test; default-src 'self'`), headers);
    assert.ok(headers.includes(`\n${E}engine/*\n  Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'\n`), headers);
    assert.ok(headers.includes(`\n${E}fs-worker/*\n  Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'\n`), headers);
    assert.equal(headers.match(/Content-Security-Policy/g).length, 4);
    const assets = join(outDir, "assets");
    const bundle = readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("");
    assert.ok(bundle.includes(`https://exec.example-sandbox.test${E}sdk/exec-frame.html`), "frame URL in the build");
  });
});

describe("execution origin per embedder", () => {
  let server;
  let app;
  let port;
  const key = (origin) => createHash("sha256").update(origin).digest("hex").slice(0, 32);
  // The execution origin's server by its host name (<key>.localhost), as a browser asks for it.
  const get = (path, host, referer) =>
    new Promise((resolve, reject) => {
      const req = httpRequest({ host: "127.0.0.1", port, path, headers: { host, ...(referer ? { referer } : {}) } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end();
    });
  before(async () => {
    fixture();
    server = await createServer({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ executionOrigin: { namespace: true } })], server: { host: "127.0.0.1", port: 0 } });
    await server.listen();
    app = new URL(server.resolvedUrls.local[0]);
    port = Number(app.port) + 2;
    for (let i = 0; i < 50; i++) {
      if (await fetch(`http://127.0.0.1:${port}${E}sdk/webpod-exec.json`).then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  });
  after(async () => {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("virtual:webpod's executionOrigin is <key>.localhost, {key} the page's", async () => {
    const js = await (await fetch(app.href + "@id/__x00__virtual:webpod")).text();
    assert.ok(js.includes(`export const executionOrigin = location.protocol + "//{key}.localhost:" + `), js.match(/export const executionOrigin.*/)?.[0]);
  });

  test("its pages only for the embedder whose key the host has", async () => {
    const embedder = app.origin;
    const host = `${key(embedder)}.localhost:${port}`;
    const frame = `${E}sdk/exec-frame.html`;
    assert.equal(await get(frame, host, embedder + "/"), 200);
    assert.equal(await get(frame, host, embedder + "/some/page?q"), 200);
    assert.equal(await get(frame, host, "http://other.example.test/"), 403);
    assert.equal(await get(frame, host), 403);
    assert.equal(await get(`${E}sdk/preview-relay.html`, host, "http://other.example.test/"), 403);
    // Other files as on any host; a host of no embedder's as before.
    assert.equal(await get(`${E}sdk/exec/frame.js`, host), 200);
    assert.equal(await get(frame, `127.0.0.1:${port}`), 200);
  });

  test("namespaceKeyOf and refererKey", () => {
    const k = key("https://app.example.test");
    assert.equal(namespaceKeyOf(`${k}.webpodexec.top`), k);
    assert.equal(namespaceKeyOf(`${k}.localhost:5175`), k);
    for (const h of ["webpodexec.top", "localhost:5175", "127.0.0.1:5175", k, `a.${k}.localhost`]) assert.equal(namespaceKeyOf(h), null, h);
    assert.equal(refererKey("https://app.example.test/x/y?z"), k);
    assert.equal(refererKey("https://app.example.test:443/"), k);
    for (const r of [undefined, "", "not a url", "data:text/plain,x"]) assert.equal(refererKey(r), null, String(r));
  });

  test("a build keeps {key} in executionOrigin.url", async () => {
    const outDir = join(dir, "out-ns");
    const executionOrigin = { url: "https://{key}.exec.example-sandbox.test/", hosts: ["*"], outDir: join(dir, "exec-ns") };
    await build({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ executionOrigin, copy: false })], build: { outDir, emptyOutDir: true } });
    const assets = join(outDir, "assets");
    const bundle = readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("");
    assert.ok(bundle.includes(`https://{key}.exec.example-sandbox.test${E}sdk/exec-frame.html`), "frame URL in the build");
  });
});

describe("host processes", () => {
  let server;
  let app;
  let origin;
  const hostExec = () => ({ dir: join(dir, "hostx"), tree: join(dir, "tree/npm.bin") });
  before(async () => {
    fixture();
    // No executionOrigin: with hostExec it is on by default.
    server = await createServer({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ hostExec: hostExec() })], server: { host: "127.0.0.1", port: 0 } });
    await server.listen();
    app = new URL(server.resolvedUrls.local[0]);
    origin = `http://127.0.0.1:${Number(app.port) + 2}`;
    for (let i = 0; i < 50; i++) {
      if (await fetch(origin + E + "sdk/webpod-exec.json").then(() => true, () => false)) break;
      await new Promise((r) => setTimeout(r, 50));
    }
  });
  after(async () => {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("the node Worker and the tree, in the app and in the execution origin with its CSP", async () => {
    assert.equal(HOST_EXEC_CSP, "default-src 'self'; script-src 'self' blob: data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'");
    assert.equal(await (await fetch(app.href + A + "host-exec/worker.js")).text(), "// host");
    assert.equal(await (await fetch(app.href + A + "host-exec/tree.bin")).text(), "TREE");
    for (const p of ["worker.js", "node-lib.json", "abi/index.js", "tree.bin"]) {
      const r = await fetch(origin + E + "host-exec/" + p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get("content-security-policy"), HOST_EXEC_CSP, p);
      assert.equal(r.headers.get("cross-origin-resource-policy"), "cross-origin", p);
    }
    // The other Workers keep theirs: the net Worker's fetch() is the guest's way out.
    assert.equal((await fetch(origin + E + "net-worker/worker.js")).headers.get("content-security-policy"), "script-src 'self' 'wasm-unsafe-eval'");
  });

  test("virtual:webpod boots host processes in the execution origin, with the plugin's Worker and tree", async () => {
    const js = await (await fetch(app.href + "@id/__x00__virtual:webpod")).text();
    assert.match(js, /export const executionOrigin = location\.protocol/);
    assert.match(js, /hostExec: base \+ "host-exec\/worker\.js"/);
    // (the tree's URL changes with it: its content hash)
    const hash = createHash("sha256").update("TREE").digest("hex").slice(0, 16);
    assert.ok(js.includes(`hostExecTree: base + "host-exec/tree.bin?${hash}"`), "the tree's URL");
    assert.match(js, /workerUrl: at\(urls\.hostExec\)/);
    // bootPod's onLog is host-exec's too, unless hostExec has one
    assert.match(js, /\.\.\.log,\s*\.\.\.options\.hostExec,/);
    assert.match(js, /if \(hostExec\?\.node && !exec && options\.executionOrigin !== false && !false\)/);
  });

  test("a build writes them to both, with a CSP block of their own", async () => {
    const outDir = join(dir, "out-host");
    const execDir = join(dir, "exec-host");
    const executionOrigin = { url: "https://exec.example-sandbox.test/", hosts: ["https://app.example.test"], outDir: execDir };
    await build({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ executionOrigin, hostExec: hostExec() })], build: { outDir, emptyOutDir: true } });
    for (const f of ["host-exec/worker.js", "host-exec/node-lib.json", "host-exec/abi/index.js", "host-exec/tree.bin", "host-exec/tree.bin.gz"]) {
      assert.ok(existsSync(join(execDir, E, f)), f);
      assert.ok(existsSync(join(outDir, A, f)), f);
    }
    // The tree's gzip copy: gzip, with the tree's size in the header's "WP" subfield.
    for (const d of [join(execDir, E), join(outDir, A)]) {
      const gz = readFileSync(join(d, "host-exec/tree.bin.gz"));
      assert.equal(gunzipSync(gz).toString(), "TREE");
      assert.deepEqual([...gz.subarray(0, 4)], [0x1f, 0x8b, 8, 4]);
      assert.equal(gz.subarray(12, 14).toString(), "WP");
      assert.equal(gz.readBigUInt64LE(16), 4n);
    }
    const headers = readFileSync(join(execDir, "_headers"), "utf8");
    assert.ok(headers.includes(`\n${E}host-exec/*\n  Content-Security-Policy: ${HOST_EXEC_CSP}\n`), headers);
    assert.ok(headers.includes(`\n${E}net-worker/*\n  Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'\n`), headers);
    assert.equal(headers.match(/Content-Security-Policy/g).length, 5);
  });

  test("headers of a shared execution origin (any app): the frame may load the apps' own images", () => {
    assert.equal(executionHeaders("/webpod/v1.2.3/sdk/exec-frame.html", ["*"])["Content-Security-Policy"], "frame-ancestors *; default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self' https:");
    assert.match(executionHeaders("/sdk/exec-frame.html", ["https://app.example.test"])["Content-Security-Policy"], /connect-src 'self'$/);
    assert.equal(executionHeaders("/webpod/v1.2.3/host-exec/worker.js", ["*"])["Content-Security-Policy"], HOST_EXEC_CSP);
    assert.equal(executionHeaders("/webpod/v1.2.3/net-worker/worker.js", ["*"])["Content-Security-Policy"], "script-src 'self' 'wasm-unsafe-eval'");
  });

  test("every file of an execution origin isolates itself with Document-Isolation-Policy too (under a page isolated by DIP)", () => {
    for (const p of ["/sdk/exec-frame.html", "/host-exec/worker.js", "/fs-worker/worker.js", "/images/base/root.erofs"]) {
      assert.deepEqual(Object.entries(executionHeaders(p, ["*"])).filter(([k]) => k !== "Content-Security-Policy"), [["Cross-Origin-Embedder-Policy", "require-corp"], ["Cross-Origin-Resource-Policy", "cross-origin"], ["Document-Isolation-Policy", "isolate-and-require-corp"]], p);
    }
  });

  test("executionOrigin: false runs them in the app's page", async () => {
    const outDir = join(dir, "out-page");
    await build({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ executionOrigin: false, hostExec: hostExec() })], build: { outDir, emptyOutDir: true } });
    assert.ok(existsSync(join(outDir, A, "host-exec/worker.js")));
    assert.ok(!existsSync(join(dir, "dist-exec")));
    const assets = join(outDir, "assets");
    const bundle = readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("");
    // The SDK's own default (Pod.defaultExecutionOrigin, in pod.js) aside.
    const own = bundle.replace(/webpodexec\.top\/webpod\/v[^/]+\/sdk\/exec-frame\.html/g, "");
    assert.ok(!own.includes("exec-frame.html"), "no execution origin in the build");
  });
});

describe("host-only pods", () => {
  test("no engine: needs hostExec; the build has no engine, bootPod({ guest: false }) boots without one", async () => {
    fixture();
    try {
      assert.throws(() => webpod({ fsWorker: join(dir, "fsw") }).configResolved?.({ root: join(dir, "app"), base: "/", command: "build", logger: { warn() {} } }), /set engine, or hostExec/);
      const outDir = join(dir, "out-ho");
      const execDir = join(dir, "exec-ho");
      const executionOrigin = { url: "https://exec.example-sandbox.test/", hosts: ["https://app.example.test"], outDir: execDir };
      const plugins = [webpod({ fsWorker: join(dir, "fsw"), netWorker: join(dir, "netw"), executionOrigin, hostExec: { dir: join(dir, "hostx"), tree: join(dir, "tree/npm.bin") } })];
      await build({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins, build: { outDir, emptyOutDir: true } });
      assert.ok(!existsSync(join(outDir, A, "engine")) && !existsSync(join(execDir, E, "engine")));
      assert.ok(existsSync(join(execDir, E, "host-exec/worker.js")) && existsSync(join(execDir, E, "fs-worker/worker.js")));
      const bundle = readdirSync(join(outDir, "assets")).map((f) => readFileSync(join(outDir, "assets", f), "utf8")).join("");
      assert.match(bundle, /engineManifest:\s*null/);
      assert.match(bundle, /guest:\s*!1|guest:\s*false/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a release's files: cached for good under vite preview and in the execution origin's _headers", () => {
  // An app with a release's packages installed: the SDK, the FS Worker and host-exec at 9.9.9, the net Worker at another
  // version (not cached for good: not that release's).
  const rel = join(dir, "rel");
  const R = "webpod/v9.9.9/";
  const immutable = "public, max-age=31536000, immutable";
  const plugins = () => [webpod({ engine: join(dir, "engine"), images: { base: join(dir, "img/base") }, hostExec: { tree: join(dir, "tree/npm.bin") } })];
  const hash = createHash("sha256").update("TREE").digest("hex").slice(0, 16);
  let preview_, dev, app, devApp;
  const cache = async (url) => {
    const r = await fetch(url);
    assert.equal(r.status, 200, url);
    return r.headers.get("cache-control");
  };
  const listening = async (origin) => {
    for (let i = 0; i < 50; i++) {
      if (await fetch(origin + "/" + R + "sdk/webpod-exec.json").then(() => true, () => false)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  before(async () => {
    fixture();
    const pkg = (name, json, files) => {
      for (const [f, c] of Object.entries({ "package.json": JSON.stringify(json), ...files })) {
        mkdirSync(dirname(join(rel, "app/node_modules/@webpodjs", name, f)), { recursive: true });
        writeFileSync(join(rel, "app/node_modules/@webpodjs", name, f), c);
      }
    };
    mkdirSync(join(rel, "app"), { recursive: true });
    writeFileSync(join(rel, "app/index.html"), "<!doctype html><title>release</title>");
    const exports = { ".": "./dist/index.js", "./preview-serviceworker.js": "./dist/preview-serviceworker.js", "./exec-frame.html": "./dist/exec-frame.html" };
    pkg("sdk", { name: "@webpodjs/sdk", version: "9.9.9", type: "module", exports }, { "dist/index.js": "export const Pod = {};", "dist/preview-serviceworker.js": "// sw", "dist/exec-frame.html": "<!doctype html>", "dist/exec/frame.js": "// frame" });
    pkg("fs-worker", { name: "@webpodjs/fs-worker", version: "9.9.9" }, { "dist/worker.js": "// fs" });
    pkg("net-worker", { name: "@webpodjs/net-worker", version: "9.9.8" }, { "dist/worker.js": "// net" });
    pkg("host-exec", { name: "@webpodjs/host-exec", version: "9.9.9" }, { "dist/worker.js": "// host" });
    const root = join(rel, "app");
    await build({ configFile: false, root, logLevel: "silent", plugins: plugins(), build: { outDir: join(rel, "out"), emptyOutDir: true } });
    preview_ = await preview({ configFile: false, root, logLevel: "silent", plugins: plugins(), build: { outDir: join(rel, "out") }, preview: { host: "127.0.0.1", port: 0 } });
    app = new URL(preview_.resolvedUrls.local[0]);
    dev = await createServer({ configFile: false, root, logLevel: "silent", plugins: plugins(), server: { host: "127.0.0.1", port: 0 } });
    await dev.listen();
    devApp = new URL(dev.resolvedUrls.local[0]);
    await listening(`http://127.0.0.1:${Number(app.port) + 2}`);
    await listening(`http://127.0.0.1:${Number(devApp.port) + 2}`);
  });
  after(async () => {
    await new Promise((r) => preview_?.httpServer.close(r));
    await dev?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("vite preview: the packages at the SDK's version and the tree by its hash; the app's engine and images revalidated", async () => {
    assert.equal(await cache(app.href + R + "fs-worker/worker.js"), immutable);
    assert.equal(await cache(app.href + R + "host-exec/worker.js"), immutable);
    assert.equal(await cache(app.href + R + `host-exec/tree.bin?${hash}`), immutable);
    for (const p of ["net-worker/worker.js", "engine/engine-manifest.json", "images/base/root.erofs.wpim", "host-exec/tree.bin", "host-exec/tree.bin?0000"]) {
      assert.equal(await cache(app.href + R + p), "no-cache", p);
    }
    const exec = `http://127.0.0.1:${Number(app.port) + 2}/${R}`;
    for (const p of ["sdk/exec-frame.html", "sdk/exec/frame.js", "fs-worker/worker.js", "host-exec/worker.js", `host-exec/tree.bin?${hash}`]) assert.equal(await cache(exec + p), immutable, p);
    for (const p of ["net-worker/worker.js", "engine/engine-manifest.json", "images/base/root.erofs"]) assert.equal(await cache(exec + p), "no-cache", p);
    assert.equal(await cache(exec + "sdk/webpod-exec.json"), "no-store");
  });

  test("vite dev: all revalidated", async () => {
    assert.equal(await cache(devApp.href + R + "fs-worker/worker.js"), "no-cache");
    assert.equal(await cache(devApp.href + R + `host-exec/tree.bin?${hash}`), "no-cache");
    const exec = `http://127.0.0.1:${Number(devApp.port) + 2}/${R}`;
    for (const p of ["sdk/exec-frame.html", "fs-worker/worker.js", "host-exec/worker.js"]) assert.equal(await cache(exec + p), "no-cache", p);
  });

  test("the build: under webpod/v9.9.9/, the execution origin's _headers with those of a release", () => {
    for (const f of ["fs-worker/worker.js", "net-worker/worker.js", "host-exec/worker.js", "host-exec/tree.bin", "engine/engine-manifest.json"]) assert.ok(existsSync(join(rel, "out", R, f)), f);
    const exec = join(rel, "app/dist-exec");
    for (const f of ["sdk/exec-frame.html", "fs-worker/worker.js", "host-exec/tree.bin"]) assert.ok(existsSync(join(exec, R, f)), f);
    const headers = readFileSync(join(exec, "_headers"), "utf8");
    assert.ok(headers.includes(`\n/${R}sdk/*\n  Cache-Control: ${immutable}\n`), headers);
    assert.ok(headers.includes(`\n/${R}fs-worker/*\n  Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'\n  Cache-Control: ${immutable}\n`), headers);
    assert.ok(headers.includes(`\n/${R}host-exec/*\n  Content-Security-Policy: ${HOST_EXEC_CSP}\n  Cache-Control: ${immutable}\n`), headers);
    assert.ok(headers.includes(`\n/${R}net-worker/*\n  Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'\n`) && !headers.includes(`net-worker/*\n  Content-Security-Policy: script-src 'self' 'wasm-unsafe-eval'\n  Cache-Control`), headers);
    assert.equal(headers.match(/Cache-Control/g).length, 3);
  });
});

describe("build", () => {
  before(fixture);
  after(() => rmSync(dir, { recursive: true, force: true }));

  test("previewOrigin: false keeps previews on the app's origin, whatever the SDK's default", async () => {
    const outDir = join(dir, "out-same-origin");
    const bundleOf = async (o) => {
      await build({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ copy: false, ...o })], build: { outDir, emptyOutDir: true, minify: false } });
      const assets = join(outDir, "assets");
      return readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("");
    };
    assert.match(await bundleOf({ previewOrigin: false }), / preview = \{\s*serviceWorker: urls\.serviceWorker,\s*scope: "\/",\s*relay: false\s*\}/);
    assert.match(await bundleOf({}), / preview = \{\s*serviceWorker: urls\.serviceWorker,\s*scope: "\/"\s*\}/);
  });

  test("copies the assets under the base", async () => {
    const outDir = join(dir, "out");
    await build({ configFile: false, root: join(dir, "app"), base: "/app/", logLevel: "silent", plugins: [plugin({ devRelay: {} })], build: { outDir, emptyOutDir: true } });
    for (const f of ["engine/engine-manifest.json", "engine/q.wasm", "fs-worker/worker.js", "net-worker/worker.js", "images/base/root.erofs", "images/base/root.erofs.wpim"]) {
      assert.ok(existsSync(join(outDir, A, f)), f);
    }
    assert.ok(existsSync(join(outDir, "webpod-sw.js")));
    // Boot snapshots without the raw (sparse) RAM when it is packed.
    assert.ok(existsSync(join(outDir, A, "images/node/boot/ram.img.wpz")));
    assert.ok(existsSync(join(outDir, A, "images/node/boot/devstate.bin")));
    assert.ok(!existsSync(join(outDir, A, "images/node/boot/ram.img")));
    assert.ok(existsSync(join(outDir, A, "images/node/boot-384m/ram.img.wpz")) && !existsSync(join(outDir, A, "images/node/boot-384m/ram.img")));
    const js = readFileSync(join(outDir, "index.html"), "utf8");
    assert.match(js, /\/app\/assets\//);
    // No dev relay in a build (main.js logs devRelay, so its URL would be in the bundle).
    const assets = join(outDir, "assets");
    const bundle = readdirSync(assets).map((f) => readFileSync(join(assets, f), "utf8")).join("");
    assert.equal(bundle.includes("127.0.0.1:8790"), false, "dev relay URL in the build");
  });

  test("images can stay out of the build", async () => {
    const outDir = join(dir, "out2");
    await build({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin({ copy: { images: false }, netWorker: false })], build: { outDir, emptyOutDir: true } });
    assert.ok(existsSync(join(outDir, A, "engine/engine-manifest.json")));
    assert.ok(!existsSync(join(outDir, A, "images")));
    assert.ok(!existsSync(join(outDir, A, "net-worker")));
  });
});

// Vite before 8 bundles @webpodjs/sdk into node_modules/.vite/deps/ under vite dev, where its ring pumps' Worker has no
// file: the plugin keeps the SDK out of the dep optimizer there, next to the app's own exclude. Vite 8 keeps that URL.
describe("Vite's dep optimizer", () => {
  before(fixture);
  after(() => rmSync(dir, { recursive: true, force: true }));

  for (const [name, load, excluded] of [["Vite 7", () => import("vite7"), true], ["Vite 8", () => import("vite"), false]]) {
    test(`${name}: the SDK ${excluded ? "left out" : "bundled"}, the app's own exclude kept`, async () => {
      const vite = await load();
      const c = await vite.resolveConfig({ configFile: false, root: join(dir, "app"), logLevel: "silent", plugins: [plugin()], optimizeDeps: { exclude: ["left-pad"] } }, "serve");
      assert.equal(c.optimizeDeps.exclude.includes("@webpodjs/sdk"), excluded, vite.version);
      assert.ok(c.optimizeDeps.exclude.includes("left-pad"), vite.version);
    });
  }
});

test("parseRange", () => {
  assert.deepEqual(parseRange("bytes=0-9", 100), [0, 9]);
  assert.deepEqual(parseRange("bytes=90-", 100), [90, 99]);
  assert.deepEqual(parseRange("bytes=95-200", 100), [95, 99]);
  assert.deepEqual(parseRange("bytes=-10", 100), [90, 99]);
  assert.equal(parseRange(undefined, 100), null);
  for (const bad of ["bytes=100-", "bytes=5-2", "bytes=-0", "bytes=-", "bytes=0-1,4-5", "items=0-1"]) assert.equal(parseRange(bad, 100), "bad", bad);
});
