#!/usr/bin/env node
// Changes to npm for host processes (hostExec.tree, the release's webpod-npm-tree-<version>.bin): the patched files as
// a tree of their own, in npm-tree.mjs's format, which build-assets.sh appends to npm's (a later entry of a path replaces
// an earlier one, src/ro-tree.js). The guest's own npm (the image's) is not changed.
//   node scripts/npm-patches.mjs <npm dir> <out.bin>      (<npm dir>: the image's /usr/local/lib/node_modules/npm)
// Each edit's text must be found once in each of its patch's required files, or this fails: an npm whose code moved
// needs the patch looked at again.
import { lstatSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const MOUNT = "/usr/local/lib/node_modules/npm";

// (docs/design/opfs-quota.md): npm 10's arborist fetches each package's full packument (for the lockfile's
// licenses and the libc of optional dependencies), and npm keeps every one in its cache, the pod's $HOME, which counts
// in the origin's storage quota: nuxt's install wrote 576 MB of packuments. They are kept compressed, under cache keys
// of their own, whose suffix says the format (an npm without the change, the guest's, does not read them: it fetches
// and keeps its own; nor does an older one a format it has not got): " webpod-zstd", zstd at level 1 (nuxt's 600 MB in
// 118 MB), where the process has zstd (host-exec's wasm codec), else " webpod-gzip" (0.3.1's, level 1: 141 MB). A lookup
// takes the process's format, then gzip's, then the entry an npm without the change kept; revalidation, --offline and
// the rest of npm's cache are as they were. zstd costs an install little or nothing (host-exec's harness, nuxt's: 21.3 s
// instead of 23.2 in Chromium, 32.1 instead of 34.4 in WebKit, 39.8 instead of 37.8 in Firefox; again from the cache
// 16.4 s instead of 18.8), where gzip, zlib's own deflate as wasm, cost 5 to 8 s (pako, 0.3.1's on WebKit only: 11 to
// 25). WEBPOD_NPM_PACKUMENT_GZIP=0 keeps them as npm does, =1 compressed outside a host process too (the tests).
const PACKED = "request.headers.get('pacote-req-type') === 'packument' && (process.env.WEBPOD_NPM_PACKUMENT_GZIP ? process.env.WEBPOD_NPM_PACKUMENT_GZIP !== '0' : !!globalThis[Symbol.for('webpod.host')])";
const MFH = "node_modules/make-fetch-happen/lib/cache/";
export const PATCHES = [
  {
    name: "packuments' cache keys",
    files: [MFH + "key.js"],
    edits: [
      {
        find: "// returns a string to be used as the cache key for the Request\n",
        replace:
          "// webpod: how this process keeps packuments compressed: zstd at level 1 where it has zstd (a host process's\n" +
          "// wasm codec, fetched once a page; without it ERR_WEBPOD_HOST_UNSUPPORTED), else gzip\n" +
          "let webpodPacked\n" +
          "const webpodCodec = () => {\n" +
          "  if (webpodPacked === undefined) {\n" +
          "    try {\n" +
          "      require('zlib').createZstdCompress().close()\n" +
          "      webpodPacked = 'zstd'\n" +
          "    } catch {\n" +
          "      webpodPacked = 'gzip'\n" +
          "    }\n" +
          "  }\n" +
          "  return webpodPacked\n" +
          "}\n" +
          "\n" +
          "// returns a string to be used as the cache key for the Request\n",
      },
      {
        find: "  return `make-fetch-happen:request-cache:${format(parsed, formatOptions)}`\n",
        replace:
          "  // webpod: packuments kept compressed (entry.js), under keys an npm without the change does not read\n" +
          "  const packed = " + PACKED + " && webpodCodec()\n" +
          "  return `make-fetch-happen:request-cache:${format(parsed, formatOptions)}${packed ? ' webpod-' + packed : ''}`\n",
      },
    ],
  },
  {
    name: "packuments kept compressed",
    files: [MFH + "entry.js"],
    edits: [
      { find: "const cacache = require('cacache')\n", replace: "const cacache = require('cacache')\nconst zlib = require('zlib')\n" },
      {
        // find: a packument's entry in this process's format, else gzip's (0.3.1's), else the one an npm without the
        // change kept (read as it is)
        find: "  static async find (request, options) {\n",
        replace:
          "  static async find (request, options) {\n" +
          "    // webpod: a packument's compressed entry, else the one an npm without the change kept\n" +
          "    const key = cacheKey(request)\n" +
          "    const plain = key.replace(/ webpod-(zstd|gzip)$/, '')\n" +
          "    const keys = plain === key ? [key] : key.endsWith(' webpod-zstd') ? [key, plain + ' webpod-gzip', plain] : [key, plain]\n" +
          "    for (const k of keys) {\n" +
          "      const found = await CacheEntry.findKey(request, options, k)\n" +
          "      if (found) {\n" +
          "        return found\n" +
          "      }\n" +
          "    }\n" +
          "  }\n\n" +
          "  static async findKey (request, options, key) {\n",
      },
      {
        find: "      var matches = await cacache.index.compact(options.cachePath, cacheKey(request), (A, B) => {\n",
        replace: "      var matches = await cacache.index.compact(options.cachePath, key, (A, B) => {\n",
      },
      {
        // store: the body compressed into cacache (its size is no longer the response's), the response's own size kept;
        // the format the key's (cacheKey: the process's)
        find: "      integrityEmitter: this.response.body.hasIntegrityEmitter && this.response.body,\n    }\n",
        replace:
          "      integrityEmitter: this.response.body.hasIntegrityEmitter && this.response.body,\n    }\n" +
          "    // webpod: a packument kept compressed, in its key's format\n" +
          "    const packed = this.response.status === 200 && (/ webpod-(zstd|gzip)$/.exec(this.key) || [])[1]\n" +
          "    if (packed) {\n" +
          "      cacheOpts.metadata[packed === 'zstd' ? 'webpodZstd' : 'webpodGzip'] = true\n" +
          "      if (size) {\n" +
          "        cacheOpts.metadata.webpodSize = Number(size)\n" +
          "      }\n" +
          "      delete cacheOpts.size\n" +
          "      delete cacheOpts.integrityEmitter\n" +
          "    }\n",
      },
      {
        find: "        tee.pipe(cacheStream)\n",
        replace:
          "        const pack = packed === 'zstd' ? zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } })\n" +
          "          : packed ? zlib.createGzip({ level: 1 }) : null\n" +
          "        if (pack) {\n" +
          "          pack.on('error', (err) => cacheStream.emit('error', err))\n" +
          "        }\n" +
          "        ;(pack ? tee.pipe(pack) : tee).pipe(cacheStream)\n",
      },
      {
        // respond: unpacked as its metadata says, at its own size
        find: "      const headers = { ...this.policy.responseHeaders() }\n",
        replace:
          "      const headers = { ...this.policy.responseHeaders() }\n" +
          "      const packed = this.entry.metadata.webpodZstd ? 'zstd' : this.entry.metadata.webpodGzip ? 'gzip' : null\n" +
          "      if (packed) {\n" +
          "        delete headers['content-length']\n" +
          "        if (this.entry.metadata.webpodSize) {\n" +
          "          headers['content-length'] = String(this.entry.metadata.webpodSize)\n" +
          "        }\n" +
          "      }\n",
      },
      {
        find: "        cacheStream.pipe(body)\n",
        replace:
          "        if (packed) {\n" +
          "          const unpack = packed === 'zstd' ? zlib.createZstdDecompress() : zlib.createGunzip()\n" +
          "          unpack.on('error', (err) => body.emit('error', err))\n" +
          "          cacheStream.pipe(unpack).pipe(body)\n" +
          "        } else {\n" +
          "          cacheStream.pipe(body)\n" +
          "        }\n",
      },
      {
        // invalidate (a PUT's, a cached body's EINTEGRITY or ENOENT): the entries of every format (an entry's request,
        // made again from its metadata, has no pacote-req-type: its key is the plain one)
        find: "      await cacache.rm.entry(options.cachePath, key, { removeFully: true })\n",
        replace:
          "      // webpod: the entries of every format\n" +
          "      const plain = key.replace(/ webpod-(zstd|gzip)$/, '')\n" +
          "      for (const k of [plain, plain + ' webpod-zstd', plain + ' webpod-gzip']) {\n" +
          "        await cacache.rm.entry(options.cachePath, k, { removeFully: true }).catch(() => {})\n" +
          "      }\n",
      },
      {
        // revalidated (304): the new index entry still says so
        find: "      const metadata = getMetadata(request, response, options)\n",
        replace:
          "      const metadata = getMetadata(request, response, options)\n" +
          "      for (const k of ['webpodZstd', 'webpodGzip', 'webpodSize']) {\n" +
          "        if (this.entry.metadata[k]) {\n" +
          "          metadata[k] = this.entry.metadata[k]\n" +
          "        }\n" +
          "      }\n",
      },
    ],
  },
];


/** The patched files of the npm at `dir`: [{ path, mode, data }] (path under MOUNT), or throws. */
export function patchNpm(dir, patches = PATCHES) {
  const out = [];
  for (const p of patches) {
    for (const [file, required] of [...p.files.map((f) => [f, true]), ...(p.optional ?? []).map((f) => [f, false])]) {
      const path = join(dir, file);
      if (!existsSync(path)) {
        if (required) throw new Error(`${p.name}: no ${file} in ${dir}`);
        continue;
      }
      let text = readFileSync(path, "utf8");
      const counts = p.edits.map((e) => text.split(e.find).length - 1);
      if (counts.some((n) => n !== 1)) {
        if (required || counts.some((n) => n > 1)) throw new Error(`${p.name}: ${file} has an edit's text ${counts.join(", ")} times, not once each`);
        continue;
      }
      for (const e of p.edits) text = text.replace(e.find, () => e.replace);
      out.push({ path: MOUNT + "/" + file, mode: lstatSync(path).mode, data: Buffer.from(text) });
    }
  }
  return out;
}

/** npm-tree.mjs's format: [u32 path length][path][u32 mode][u32 data length][data] for each file. */
export function treeBytes(files) {
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  return Buffer.concat(files.flatMap(({ path, mode, data }) => { const pb = Buffer.from(path); return [u32(pb.length), pb, u32(mode), u32(data.length), data]; }));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dir, out] = process.argv.slice(2);
  if (!dir || !out) { console.error("usage: npm-patches.mjs <npm dir> <out.bin>"); process.exit(2); }
  const files = patchNpm(dir);
  writeFileSync(out, treeBytes(files));
  console.log(files.length, "patched files ->", out);
}
