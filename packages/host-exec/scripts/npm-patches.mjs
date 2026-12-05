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
// in the origin's storage quota: nuxt's install wrote 576 MB of packuments. They are kept gzipped (78 MB), under cache
// keys of their own (an npm without the change, the guest's, does not read them: it fetches and keeps its own), the
// entries such an npm kept still read; revalidation, --offline and the rest of npm's cache are as they were. On WebKit
// only (Safari, iOS, WebKit on Linux: the host's globalThis[Symbol.for("webpod.host")].webkit), whose quota is the
// tight one: host processes' gzip was pako, JavaScript (24 MB/s at level 6, 48 at level 1), and nuxt's 576 MB made its
// install 12.5 s slower on Chromium; zlib's own deflate as wasm is 2.3 times that, still 5 s
// of nuxt's install in Chromium at level 1. At level 1 nuxt's take 91 MB instead of 78 (natively; its cache 156 MB
// instead of 143).
// WEBPOD_NPM_PACKUMENT_GZIP=1 keeps them gzipped in any browser, =0 as npm does.
const GZ = "request.headers.get('pacote-req-type') === 'packument' && (process.env.WEBPOD_NPM_PACKUMENT_GZIP ? process.env.WEBPOD_NPM_PACKUMENT_GZIP !== '0' : !!globalThis[Symbol.for('webpod.host')]?.webkit)";
const MFH = "node_modules/make-fetch-happen/lib/cache/";
export const PATCHES = [
  {
    name: "packuments' cache keys",
    files: [MFH + "key.js"],
    edits: [
      {
        find: "  return `make-fetch-happen:request-cache:${format(parsed, formatOptions)}`\n",
        replace:
          "  // webpod: packuments kept gzipped (entry.js), under keys an npm without the change does not read\n" +
          "  const gz = " + GZ + "\n" +
          "  return `make-fetch-happen:request-cache:${format(parsed, formatOptions)}${gz ? ' webpod-gzip' : ''}`\n",
      },
    ],
  },
  {
    name: "packuments kept gzipped",
    files: [MFH + "entry.js"],
    edits: [
      { find: "const cacache = require('cacache')\n", replace: "const cacache = require('cacache')\nconst zlib = require('zlib')\n" },
      {
        // find: a packument's gzipped entry, else the one an npm without the change kept (read as it is)
        find: "  static async find (request, options) {\n",
        replace:
          "  static async find (request, options) {\n" +
          "    // webpod: a packument's gzipped entry, else the one an npm without the change kept\n" +
          "    const key = cacheKey(request)\n" +
          "    const plain = key.replace(/ webpod-gzip$/, '')\n" +
          "    const found = await CacheEntry.findKey(request, options, key)\n" +
          "    return found || (plain !== key ? CacheEntry.findKey(request, options, plain) : undefined)\n" +
          "  }\n\n" +
          "  static async findKey (request, options, key) {\n",
      },
      {
        find: "      var matches = await cacache.index.compact(options.cachePath, cacheKey(request), (A, B) => {\n",
        replace: "      var matches = await cacache.index.compact(options.cachePath, key, (A, B) => {\n",
      },
      {
        // store: the body gzipped into cacache (its size is no longer the response's), the response's own size kept
        find: "      integrityEmitter: this.response.body.hasIntegrityEmitter && this.response.body,\n    }\n",
        replace:
          "      integrityEmitter: this.response.body.hasIntegrityEmitter && this.response.body,\n    }\n" +
          "    // webpod: a packument kept gzipped\n" +
          "    const request = this.request\n" +
          "    const gzip = this.response.status === 200 && " + GZ + "\n" +
          "    if (gzip) {\n" +
          "      cacheOpts.metadata.webpodGzip = true\n" +
          "      if (size) {\n" +
          "        cacheOpts.metadata.webpodSize = Number(size)\n" +
          "      }\n" +
          "      delete cacheOpts.size\n" +
          "      delete cacheOpts.integrityEmitter\n" +
          "    }\n",
      },
      { find: "        tee.pipe(cacheStream)\n", replace: "        ;(gzip ? tee.pipe(zlib.createGzip({ level: 1 })) : tee).pipe(cacheStream)\n" },
      {
        // respond: gunzipped, at its own size
        find: "      const headers = { ...this.policy.responseHeaders() }\n",
        replace:
          "      const headers = { ...this.policy.responseHeaders() }\n" +
          "      const gzip = this.entry.metadata.webpodGzip\n" +
          "      if (gzip) {\n" +
          "        delete headers['content-length']\n" +
          "        if (this.entry.metadata.webpodSize) {\n" +
          "          headers['content-length'] = String(this.entry.metadata.webpodSize)\n" +
          "        }\n" +
          "      }\n",
      },
      {
        find: "        cacheStream.pipe(body)\n",
        replace:
          "        if (gzip) {\n" +
          "          const gunzip = zlib.createGunzip()\n" +
          "          gunzip.on('error', (err) => body.emit('error', err))\n" +
          "          cacheStream.pipe(gunzip).pipe(body)\n" +
          "        } else {\n" +
          "          cacheStream.pipe(body)\n" +
          "        }\n",
      },
      {
        // revalidated (304): the new index entry still says so
        find: "      const metadata = getMetadata(request, response, options)\n",
        replace:
          "      const metadata = getMetadata(request, response, options)\n" +
          "      if (this.entry.metadata.webpodGzip) {\n" +
          "        metadata.webpodGzip = true\n" +
          "        metadata.webpodSize = this.entry.metadata.webpodSize\n" +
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
