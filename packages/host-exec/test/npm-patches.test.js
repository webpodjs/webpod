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

/**
 * This node's npm's make-fetch-happen, and a copy of it with the patches, { plain, patched, cacache, done }; null
 * without npm. noZstd: the copy's process without zstd (its zlib's createZstdCompress throws as a host process's does
 * without the wasm codec).
 */
async function makeFetchHappen({ noZstd = false } = {}) {
  const dir = join(dirname(process.execPath), "../lib/node_modules/npm");
  if (!existsSync(join(dir, PATCHES[0].files[0]))) return null;
  const { cpSync, symlinkSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  // the copy in a directory whose node_modules is npm's (its requires resolve there)
  const copy = mkdtempSync(join(tmpdir(), "npm-patched-"));
  symlinkSync(join(dir, "node_modules"), join(copy, "node_modules"));
  cpSync(join(dir, "node_modules/make-fetch-happen"), join(copy, "lib/make-fetch-happen"), { recursive: true });
  for (const f of patchNpm(dir)) {
    let data = f.data.toString();
    // (its key.js's require('zlib'), the one webpodCodec asks)
    if (noZstd && f.path.endsWith("/key.js")) data = data.replace("require('zlib').createZstdCompress()", "(() => { throw Object.assign(new Error('webpod: zstd is not supported in host mode'), { code: 'ERR_WEBPOD_HOST_UNSUPPORTED' }) })()");
    writeFileSync(join(copy, "lib", f.path.slice(MOUNT.length + "/node_modules/".length)), data);
  }
  const req = createRequire(join(dir, "node_modules", "x.js"));
  return { plain: req("make-fetch-happen"), patched: createRequire(join(copy, "lib", "x.js"))("./make-fetch-happen"), cacache: req("cacache"), done: () => rmSync(copy, { recursive: true, force: true }) };
}

test("a packument goes into npm's cache as zstd, else gzip, and comes out as it was; 304s keep it so; older entries still read", async (t) => {
  let mfh, gz;
  try {
    mfh = await makeFetchHappen();
    gz = await makeFetchHappen({ noZstd: true });
  } catch (e) {
    return t.skip("cannot copy this node's npm: " + e.message);
  }
  if (!mfh) return t.skip("no npm next to this node");
  const { createServer } = await import("node:http");
  const { gunzipSync, zstdDecompressSync } = await import("node:zlib");
  const doc = (name) => JSON.stringify({ name, versions: { "1.0.0": { name, version: "1.0.0", license: "MIT" } }, pad: "x".repeat(50000) });
  const hits = [];
  const server = createServer((req, res) => {
    hits.push(req.method + " " + req.url + (req.headers["if-none-match"] ? " revalidate" : ""));
    const body = doc(req.url.slice(1)), etag = '"' + body.length + '"';
    if (req.headers["if-none-match"] === etag) return res.writeHead(304, { etag }).end();
    res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body), etag, "cache-control": "public, max-age=300" }).end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = "http://127.0.0.1:" + server.address().port;
  const cachePath = mkdtempSync(join(tmpdir(), "npm-patches-cache-"));
  const packument = { "pacote-req-type": "packument" };
  const get = async (fetch, path, o = {}) => (await fetch(base + path, { cachePath, retry: { retries: 0 }, ...o })).text();
  // (a key's entries; none where its bucket was removed)
  const entryOf = async (path, suffix) => (await mfh.cacache.index.compact(cachePath, "make-fetch-happen:request-cache:" + base + path + suffix, () => false).catch((e) => (e.code === "ENOENT" ? [] : Promise.reject(e))))[0];
  // (this node is no host process: on as WEBPOD_NPM_PACKUMENT_GZIP=1 turns it on anywhere)
  const was = process.env.WEBPOD_NPM_PACKUMENT_GZIP;
  process.env.WEBPOD_NPM_PACKUMENT_GZIP = "1";
  try {
    // stored as zstd, under its key with " webpod-zstd"
    assert.equal(await get(mfh.patched, "/a", { headers: packument }), doc("a"));
    const entry = await entryOf("/a", " webpod-zstd");
    assert.ok(entry?.metadata.webpodZstd && !entry.metadata.webpodGzip, JSON.stringify(entry));
    const stored = await mfh.cacache.get.byDigest(cachePath, entry.integrity);
    assert.deepEqual([...stored.subarray(0, 4)], [0x28, 0xb5, 0x2f, 0xfd]);
    assert.equal(zstdDecompressSync(stored).toString(), doc("a"));
    assert.ok(stored.length < doc("a").length / 10);
    // out of the cache, byte for byte, without the network
    assert.equal(await get(mfh.patched, "/a", { headers: packument, cache: "only-if-cached" }), doc("a"));
    // revalidated (304): still zstd, still read
    assert.equal(await get(mfh.patched, "/a", { headers: packument, cache: "no-cache" }), doc("a"));
    const again = (await mfh.cacache.index.compact(cachePath, entry.key, () => false))[0];
    assert.ok(again.metadata.webpodZstd && again.integrity === entry.integrity, JSON.stringify(again));
    assert.equal(await get(mfh.patched, "/a", { headers: packument, cache: "only-if-cached" }), doc("a"));
    // a process without zstd: gzip, under " webpod-gzip" (0.3.1's), which one with zstd reads; it does not look for zstd's
    assert.equal(await get(gz.patched, "/g", { headers: packument }), doc("g"));
    const g = await entryOf("/g", " webpod-gzip");
    assert.ok(g?.metadata.webpodGzip && !g.metadata.webpodZstd, JSON.stringify(g));
    const gstored = await mfh.cacache.get.byDigest(cachePath, g.integrity);
    assert.deepEqual([gstored[0], gstored[1]], [0x1f, 0x8b]);
    assert.equal(gunzipSync(gstored).toString(), doc("g"));
    assert.equal(await get(gz.patched, "/g", { headers: packument, cache: "only-if-cached" }), doc("g"));
    assert.equal(await get(mfh.patched, "/g", { headers: packument, cache: "only-if-cached" }), doc("g"));
    await assert.rejects(get(gz.patched, "/a", { headers: packument, cache: "only-if-cached" }), /only-if-cached/);
    // an entry npm kept as it is (without the change) reads, from the cache, in either
    assert.equal(await get(mfh.plain, "/b", { headers: packument }), doc("b"));
    assert.equal(await get(mfh.patched, "/b", { headers: packument, cache: "only-if-cached" }), doc("b"));
    assert.equal(await get(gz.patched, "/b", { headers: packument, cache: "only-if-cached" }), doc("b"));
    // and the unchanged npm reads neither compressed one
    await assert.rejects(get(mfh.plain, "/a", { headers: packument, cache: "only-if-cached" }), /only-if-cached/);
    await assert.rejects(get(mfh.plain, "/g", { headers: packument, cache: "only-if-cached" }), /only-if-cached/);
    // other requests (a tarball's) as npm keeps them
    assert.equal(await get(mfh.patched, "/c.tgz"), doc("c.tgz"));
    const tgz = await entryOf("/c.tgz", "");
    assert.ok(tgz && !tgz.metadata.webpodZstd && !tgz.metadata.webpodGzip);
    // a PUT invalidates the entries of every format: /a's zstd, its gzip and plain ones
    assert.equal(await get(gz.patched, "/a", { headers: packument }), doc("a"));
    assert.equal(await get(mfh.plain, "/a", { headers: packument }), doc("a"));
    assert.ok((await entryOf("/a", " webpod-gzip")) && (await entryOf("/a", "")));
    await get(mfh.patched, "/a", { method: "PUT", body: "x" });
    for (const suffix of [" webpod-zstd", " webpod-gzip", ""]) assert.equal(await entryOf("/a", suffix), undefined, suffix);
    assert.deepEqual(hits, ["GET /a", "GET /a revalidate", "GET /g", "GET /b", "GET /c.tgz", "GET /a", "GET /a", "PUT /a"]);
  } finally {
    if (was === undefined) delete process.env.WEBPOD_NPM_PACKUMENT_GZIP;
    else process.env.WEBPOD_NPM_PACKUMENT_GZIP = was;
    server.close();
    mfh.done();
    gz.done();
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
    const plain = "make-fetch-happen:request-cache:https://registry.npmjs.org/nuxt", zstd = plain + " webpod-zstd";
    const packument = () => key(headers({ "pacote-req-type": "packument" }));
    const host = Symbol.for("webpod.host"), was = process.env.WEBPOD_NPM_PACKUMENT_GZIP;
    try {
      // by default in a host process (in any browser), not outside one
      delete process.env.WEBPOD_NPM_PACKUMENT_GZIP;
      assert.equal(packument(), plain);
      for (const webkit of [true, false]) {
        Object.defineProperty(globalThis, host, { value: { webkit }, configurable: true });
        assert.equal(packument(), zstd, "webkit " + webkit);
      }
      // =0 in none, =1 outside one too
      process.env.WEBPOD_NPM_PACKUMENT_GZIP = "0";
      assert.equal(packument(), plain);
      delete globalThis[host];
      process.env.WEBPOD_NPM_PACKUMENT_GZIP = "1";
      assert.equal(packument(), zstd);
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
