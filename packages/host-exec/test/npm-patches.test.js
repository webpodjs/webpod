// scripts/npm-patches.mjs: npm's changes for host processes, appended to its tree by build-assets.sh.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MOUNT, PATCHES, patchNpm, treeBytes } from "../scripts/npm-patches.mjs";

/** A directory with `files` (path -> text). */
function npmDir(files) {
  const dir = mkdtempSync(join(tmpdir(), "npm-patches-"));
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text, { mode: 0o644 });
  }
  return dir;
}
// Files that have each edit's text once, as npm's do
const fakes = () => Object.fromEntries(PATCHES.map((p) => [p.files[0], p.edits.map((e) => "// before\n" + e.find).join("// between\n")]));

test("each patch's edits are made in its file, under npm's mount, its mode kept", () => {
  const dir = npmDir(fakes());
  try {
    const out = patchNpm(dir);
    assert.deepEqual(out.map((f) => f.path), PATCHES.map((p) => MOUNT + "/" + p.files[0]));
    for (const [i, f] of out.entries()) {
      assert.equal(f.mode & 0o777, 0o644);
      for (const e of PATCHES[i].edits) assert.ok(f.data.toString().includes(e.replace), e.replace.slice(0, 60));
    }
    // The tree format: [u32 path length][path][u32 mode][u32 data length][data]
    const b = treeBytes(out), pl = b.readUInt32LE(0);
    assert.equal(b.toString("utf8", 4, 4 + pl), out[0].path);
    assert.equal(b.readUInt32LE(8 + pl), out[0].data.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an edit whose text is not in npm, or is there twice, fails", () => {
  for (const change of [(t) => t.replace(PATCHES[1].edits[2].find, ""), (t) => t + PATCHES[1].edits[2].find]) {
    const files = fakes();
    files[PATCHES[1].files[0]] = change(files[PATCHES[1].files[0]]);
    const dir = npmDir(files);
    try {
      assert.throws(() => patchNpm(dir), /has an edit's text .* times, not once each/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

/** This node's npm's make-fetch-happen, and a copy of it with the patches, `{ plain, patched, cacache, done }`; null without npm. */
async function makeFetchHappen() {
  const dir = join(dirname(process.execPath), "../lib/node_modules/npm");
  if (!existsSync(join(dir, PATCHES[0].files[0]))) return null;
  const { cpSync, symlinkSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  // the copy in a directory whose node_modules is npm's (its requires resolve there)
  const copy = mkdtempSync(join(tmpdir(), "npm-patched-"));
  symlinkSync(join(dir, "node_modules"), join(copy, "node_modules"));
  cpSync(join(dir, "node_modules/make-fetch-happen"), join(copy, "lib/make-fetch-happen"), { recursive: true });
  for (const f of patchNpm(dir)) writeFileSync(join(copy, "lib", f.path.slice(MOUNT.length + "/node_modules/".length)), f.data);
  const req = createRequire(join(dir, "node_modules", "x.js"));
  return { plain: req("make-fetch-happen"), patched: createRequire(join(copy, "lib", "x.js"))("./make-fetch-happen"), cacache: req("cacache"), done: () => rmSync(copy, { recursive: true, force: true }) };
}

test("a packument goes into npm's cache gzipped and comes out as it was; 304s keep it so; an old plain entry still reads", async (t) => {
  let mfh;
  try {
    mfh = await makeFetchHappen();
  } catch (e) {
    return t.skip("cannot copy this node's npm: " + e.message);
  }
  if (!mfh) return t.skip("no npm next to this node");
  const { createServer } = await import("node:http");
  const { gunzipSync } = await import("node:zlib");
  const doc = (name) => JSON.stringify({ name, versions: { "1.0.0": { name, version: "1.0.0", license: "MIT" } }, pad: "x".repeat(50000) });
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.url + (req.headers["if-none-match"] ? " revalidate" : ""));
    const body = doc(req.url.slice(1)), etag = '"' + body.length + '"';
    if (req.headers["if-none-match"] === etag) return res.writeHead(304, { etag }).end();
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body), etag, "cache-control": "public, max-age=300" }).end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  const cachePath = mkdtempSync(join(tmpdir(), "npm-patches-cache-"));
  const packument = { "pacote-req-type": "packument" };
  const get = async (fetch, path, o = {}) => (await fetch(base + path, { cachePath, retry: { retries: 0 }, ...o })).text();
  // (this node is no WebKit host process: on as WEBPOD_NPM_PACKUMENT_GZIP=1 turns it on anywhere)
  const was = process.env.WEBPOD_NPM_PACKUMENT_GZIP;
  process.env.WEBPOD_NPM_PACKUMENT_GZIP = "1";
  try {
    // stored gzipped, under its key with " webpod-gzip"
    assert.equal(await get(mfh.patched, "/a", { headers: packument }), doc("a"));
    const [entry] = await mfh.cacache.index.compact(cachePath, "make-fetch-happen:request-cache:" + base + "/a webpod-gzip", () => false);
    assert.ok(entry?.metadata.webpodGzip, JSON.stringify(entry));
    const stored = await mfh.cacache.get.byDigest(cachePath, entry.integrity);
    assert.deepEqual([stored[0], stored[1]], [0x1f, 0x8b]);
    assert.equal(gunzipSync(stored).toString(), doc("a"));
    assert.ok(stored.length < doc("a").length / 10);
    // out of the cache, byte for byte, without the network
    assert.equal(await get(mfh.patched, "/a", { headers: packument, cache: "only-if-cached" }), doc("a"));
    // revalidated (304): still gzipped, still read
    assert.equal(await get(mfh.patched, "/a", { headers: packument, cache: "no-cache" }), doc("a"));
    const [again] = await mfh.cacache.index.compact(cachePath, entry.key, () => false);
    assert.ok(again.metadata.webpodGzip && again.integrity === entry.integrity, JSON.stringify(again));
    assert.equal(await get(mfh.patched, "/a", { headers: packument, cache: "only-if-cached" }), doc("a"));
    // an entry npm kept as it is (without the change) reads, from the cache
    assert.equal(await get(mfh.plain, "/b", { headers: packument }), doc("b"));
    assert.equal(await get(mfh.patched, "/b", { headers: packument, cache: "only-if-cached" }), doc("b"));
    // and the unchanged npm does not read the gzipped one
    await assert.rejects(get(mfh.plain, "/a", { headers: packument, cache: "only-if-cached" }), /only-if-cached/);
    // other requests (a tarball's) as npm keeps them
    assert.equal(await get(mfh.patched, "/c.tgz"), doc("c.tgz"));
    const [tgz] = await mfh.cacache.index.compact(cachePath, "make-fetch-happen:request-cache:" + base + "/c.tgz", () => false);
    assert.ok(tgz && !tgz.metadata.webpodGzip);
    assert.deepEqual(hits, ["/a", "/a revalidate", "/b", "/c.tgz"]);
  } finally {
    if (was === undefined) delete process.env.WEBPOD_NPM_PACKUMENT_GZIP;
    else process.env.WEBPOD_NPM_PACKUMENT_GZIP = was;
    server.close();
    mfh.done();
    rmSync(cachePath, { recursive: true, force: true });
  }
});

test("this node's npm takes the patches, and the patched files load", async (t) => {
  const dir = join(dirname(process.execPath), "../lib/node_modules/npm");
  if (!existsSync(join(dir, PATCHES[0].files[0]))) return t.skip("no npm next to this node");
  const out = patchNpm(dir);
  assert.equal(out.length, PATCHES.length);
  // the patched files in a copy of their directory, where their requires resolve as in npm
  const { cpSync } = await import("node:fs");
  const copy = mkdtempSync(join(tmpdir(), "npm-patched-"));
  try {
    cpSync(join(dir, "node_modules/make-fetch-happen"), join(copy, "node_modules/make-fetch-happen"), { recursive: true });
    for (const f of out) writeFileSync(join(copy, f.path.slice(MOUNT.length + 1)), f.data);
    const { createRequire } = await import("node:module");
    const req = createRequire(join(dir, "package.json"));
    const key = req(join(copy, "node_modules/make-fetch-happen/lib/cache/key.js"));
    const headers = (h) => ({ url: "https://registry.npmjs.org/nuxt", headers: new Map(Object.entries(h)) });
    const plain = "make-fetch-happen:request-cache:https://registry.npmjs.org/nuxt", gz = plain + " webpod-gzip";
    const packument = () => key(headers({ "pacote-req-type": "packument" }));
    const host = Symbol.for("webpod.host"), was = process.env.WEBPOD_NPM_PACKUMENT_GZIP;
    try {
      // by default on WebKit's host processes only
      delete process.env.WEBPOD_NPM_PACKUMENT_GZIP;
      assert.equal(packument(), plain);
      for (const [webkit, want] of [[true, gz], [false, plain]]) {
        Object.defineProperty(globalThis, host, { value: { webkit }, configurable: true });
        assert.equal(packument(), want, "webkit " + webkit);
      }
      // =1 in any browser, =0 in none
      process.env.WEBPOD_NPM_PACKUMENT_GZIP = "1";
      assert.equal(packument(), gz);
      Object.defineProperty(globalThis, host, { value: { webkit: true }, configurable: true });
      process.env.WEBPOD_NPM_PACKUMENT_GZIP = "0";
      assert.equal(packument(), plain);
      assert.equal(key(headers({})), plain);
    } finally {
      delete globalThis[host];
      if (was === undefined) delete process.env.WEBPOD_NPM_PACKUMENT_GZIP;
      else process.env.WEBPOD_NPM_PACKUMENT_GZIP = was;
    }
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
});
