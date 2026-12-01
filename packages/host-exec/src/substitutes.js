// Host substitutes for native code: the same version's wasm build of a package, fetched
// from the npm registry like the package itself (dist.integrity checked) into the workspace's cache, so a host
// process loads or runs it instead of the x86-64 Linux binary:
//   EXEC  executables a child process would run (spawn-route.js): esbuild's binary -> esbuild-wasm's bin/esbuild,
//         a node script with the same CLI and service protocol, run as a host node child
//   NAPI  .node addons process.dlopen would load (impl-napi.js): napi-rs / wasm-bindgen builds of the same version
// The user's node_modules and lockfile stay untouched (regular node still loads the native binary). Nothing here
// is known to the SDK: the table ships with host-exec.

/** Where the substitutes are unpacked, one directory per <name>@<version> (a 9P share host processes and the guest see). */
export const CACHE = "/workspace/.webpod/cache/npm-wasm";

// The executable's version comes from the package that ships it (esbuild/bin/esbuild is a hard link to the
// platform package's binary after esbuild's postinstall, so both carry the version).
export const EXEC = [
  { test: /(?:^|\/)(?:@esbuild\/linux-x64|esbuild)\/bin\/esbuild$/, pkg: (p) => p.replace(/\/bin\/esbuild$/, "/package.json"), use: "esbuild-wasm", bin: "bin/esbuild" },
  // pnpm 12's native executable (@pnpm/exe.<target>, or linked over the pnpm wrapper's bins by its install script):
  // @pnpm/wasm's entries of the same version (SCRIPT below; none for an older pnpm: it runs in the guest). Only with
  // WEBPOD_HOST_PNPM_WASM=1 (optIn): @pnpm/wasm's wasm threads are worker_threads threads, 40 to 60 at once for an
  // install, more than hostExec.maxThreads (16 by default) allows, each a host Worker of its own (about 55 MB), so
  // pnpm 12 runs in the guest by default.
  { test: /(?:^|\/)(?:@pnpm\/exe\.[^/]+|pnpm)\/(?:pnpm|pn)$/, pkg: (p) => p.replace(/\/[^/]+$/, "/package.json"), use: "@pnpm/wasm", bin: "dist/pnpm.mjs", optIn: "WEBPOD_HOST_PNPM_WASM" },
  { test: /(?:^|\/)(?:@pnpm\/exe\.[^/]+|pnpm)\/(?:pnpx|pnx)$/, pkg: (p) => p.replace(/\/[^/]+$/, "/package.json"), use: "@pnpm/wasm", bin: "dist/pnpx.mjs", optIn: "WEBPOD_HOST_PNPM_WASM" },
  // TypeScript 7's tsc (Go): TypeScript's own wasip1 build of the same version, @typescript/typescript-wasip1-wasm
  // (a lib/tsc.wasm, no runner: TSGO is). It exists for the 7.1 nightlies only: 7.0.x runs in the guest. Single
  // threaded, no file watcher, stdin at EOF: --watch, --lsp and --api run in the guest.
  { test: /(?:^|\/)@typescript\/typescript-linux-x64(?:-musl)?\/lib\/tsc$/, pkg: (p) => p.replace(/\/lib\/tsc$/, "/package.json"), use: "@typescript/typescript-wasip1-wasm", runner: "TSGO", guest: /^(?:--watch|-w|--lsp|--api)$/, versionText: (v) => "Version " + v },
];

// Runners of an EXEC substitute that has no bin of its own: node -e <runner> <package dir> <args...>, a host node
// child as a bin would be.
function tsgo() {
  const [dir, ...args] = process.argv.slice(1);
  const fs = require("fs");
  const emit = process.emitWarning;
  process.emitWarning = () => {};
  const { WASI } = require("wasi");
  process.emitWarning = emit;
  // Go's wasm has one thread (GOMAXPROCS > 1: "newosproc" at start); its GC is about a quarter of the run time
  // (I12-tsgo-wasm.md); its cwd is $PWD.
  const env = { ...process.env, PWD: process.cwd() };
  delete env.GOMAXPROCS;
  env.GOGC ??= "300";
  const wasi = new WASI({ version: "preview1", args: ["tsc", ...args], env, preopens: { "/": "/" }, returnOnExit: true });
  const file = dir + "/lib/tsc.wasm";
  // The Module the page's processes share (impl-wasi.js), else compiled here.
  const module = globalThis[Symbol.for("webpod.wasm.module")]?.(file) ?? new WebAssembly.Module(fs.readFileSync(file));
  process.exitCode = wasi.start(new WebAssembly.Instance(module, wasi.getImportObject()));
}
export const RUNNERS = { TSGO: "(" + tsgo.toString() + ")()" };

// [addon path, wasm package, entry inside it, loader]: the addon's own package.json gives the version.
export const NAPI = [
  // rollup 4: @rollup/wasm-node's native.js has the binding's exports (parse, parseAsync, xxhash*).
  [/\/@rollup\/rollup-[^/]+\/rollup\.[^/]+\.node$/, "@rollup/wasm-node", "dist/native.js"],
  // lightningcss: lightningcss-wasm's node entry instantiates synchronously; its exports are the wrapped API
  // (transform, bundle, ...), which lightningcss/node/index.js wraps once more (a no-op the second time).
  [/\/lightningcss-[^/]+\/lightningcss\.[^/]+\.node$/, "lightningcss-wasm", "wasm-node.cjs", "lightningcss"],
  // rolldown (napi-rs, wasm32-wasip1-threads): its generated node loader, with node:wasi ours and the wasi threads
  // as Web Workers running the package's browser thread script.
  [/\/@rolldown\/binding-[^/]+\/rolldown-binding\.[^/]+\.node$/, "@rolldown/binding-wasm32-wasi", "rolldown-binding.wasi.cjs", "napi-rs"],
];

// Node programs run as another package's script (worker.js, when a host process starts): pnpm 12 is a native
// executable (Rust) its npm package only wraps, and @pnpm/wasm, pnpm's own build for WebContainers, is the same
// version as a node program (a wasm32-wasi pnpm on worker_threads). The wrapper's entry (bin/pnpm.mjs, which its
// placeholder bins and corepack run) runs @pnpm/wasm's; its install script, which links the native executable over
// the placeholder bins, does nothing, as with --ignore-scripts (so a shell's `pnpm` stays the placeholder, which a
// node runs on the host), once @pnpm/wasm of that version is there. min: the first version @pnpm/wasm has.
export const SCRIPT = [
  { test: /\/pnpm\/bin\/(pnpm|pnpx)\.mjs$/, name: "pnpm", min: [12, 9, 1], use: "@pnpm/wasm", bin: (m) => "dist/" + m[1] + ".mjs", optIn: "WEBPOD_HOST_PNPM_WASM" },
  { test: /\/pnpm\/install\.js$/, name: "pnpm", min: [12, 9, 1], use: "@pnpm/wasm", bin: () => null, optIn: "WEBPOD_HOST_PNPM_WASM" },
];

/**
 * The script substitute for a node process's argv (its script, `node script ...`, resolved against cwd; env its
 * environment): null when the table has none, else { pkg, version, bin, index } (bin null: nothing to run), index the
 * script's in argv. An entry with optIn applies only when that variable is "1" in env.
 */
export function scriptSubstitute(argv, cwd, fs, env = {}) {
  const index = 1, script = argv[index];
  if (typeof script !== "string" || script.startsWith("-")) return null;
  const path = script.startsWith("/") ? script : (cwd === "/" ? "" : cwd) + "/" + script;
  const real = fs.realpath(path) ?? path;
  for (const t of SCRIPT) {
    if (t.optIn && env[t.optIn] !== "1") continue;
    const m = t.test.exec(real) ?? t.test.exec(path);
    if (!m) continue;
    const dir = m.input.slice(0, m.index) + m[0].slice(0, m[0].indexOf("/" + t.name + "/") + t.name.length + 1);
    let pj = null;
    try { pj = JSON.parse(fs.text(dir + "/package.json") ?? "null"); } catch {}
    const v = /^(\d+)\.(\d+)\.(\d+)/.exec(pj?.version ?? "")?.slice(1).map(Number);
    if (pj?.name !== t.name || !v || v[0] !== t.min[0] || v[1] < t.min[1] || (v[1] === t.min[1] && v[2] < t.min[2])) return null;
    return { pkg: t.use, version: pj.version, bin: t.bin(m), index };
  }
  return null;
}

/**
 * The executable substitute for `path` (its realpath `real`, run with `args` in `env`): null when the table has
 * none, else the package to run ({ pkg, version, bin | runner, versionText: what --version prints }) or why not
 * ({ reason }). An entry with optIn applies only when that variable is "1" in env.
 */
export function execSubstitute(path, real, fs, args = [], env = {}) {
  for (const t of EXEC) {
    if (t.optIn && env?.[t.optIn] !== "1") continue;
    const hit = t.test.test(path) ? path : t.test.test(real) ? real : null;
    if (!hit) continue;
    let version;
    try { version = JSON.parse(fs.text(t.pkg(hit)) ?? "null")?.version; } catch {}
    if (!version) return { reason: "no version for " + hit };
    const arg = t.guest && args.slice(1).find((a) => t.guest.test(a));
    if (arg) return { reason: arg + " (" + t.use + ")" };
    return { pkg: t.use, version, bin: t.bin, runner: t.runner && RUNNERS[t.runner], versionText: (t.versionText ?? String)(version) };
  }
  return null;
}

// Fetches <pkg>@<version> into <cache>/<pkg>@<version>: node -e FETCH <pkg> <version> <cache> <registry>. Runs as a
// host node child (its sockets go through the net Worker, the guest's egress rules); exits 0 when the directory is
// there, else 1 with the reason on stderr. Unpacked into a temporary directory first, renamed at the end: a
// process that finds the directory finds all of it.
function fetchPackage() {
  const [pkg, version, cache, registry] = process.argv.slice(1);
  const https = require("https"), http = require("http"), crypto = require("crypto"), zlib = require("zlib"), fs = require("fs"), path = require("path");
  const get = (url, n = 0) => new Promise((resolve, reject) => {
    (url.startsWith("https:") ? https : http).get(url, { headers: { accept: "application/json, application/octet-stream" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && n < 5) { res.resume(); return resolve(get(new URL(res.headers.location, url).href, n + 1)); }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(url + ": HTTP " + res.statusCode)); }
      const parts = [];
      res.on("data", (d) => parts.push(d)).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
    }).on("error", reject);
  });
  const octal = (b, o, n) => parseInt(b.toString("latin1", o, o + n).replace(/\0.*$/, "").trim() || "0", 8);
  const str = (b, o, n) => b.toString("utf8", o, o + n).replace(/\0.*$/, "");
  (async () => {
    const dir = path.join(cache, pkg + "@" + version);
    if (fs.existsSync(path.join(dir, "package.json"))) return;
    // The cache is in the user's project: keep it out of git (.webpod/cache/.gitignore, once).
    fs.mkdirSync(cache, { recursive: true });
    try { fs.writeFileSync(path.join(path.dirname(cache), ".gitignore"), "*\n", { flag: "wx" }); } catch {}
    const meta = JSON.parse(await get(registry.replace(/\/$/, "") + "/" + pkg.replace("/", "%2f") + "/" + version));
    const { tarball, integrity } = meta.dist ?? {};
    if (!tarball || !/^sha512-/.test(integrity ?? "")) throw new Error(pkg + "@" + version + ": no tarball or sha512 integrity in the registry metadata");
    const tgz = await get(tarball);
    if ("sha512-" + crypto.createHash("sha512").update(tgz).digest("base64") !== integrity) throw new Error(tarball + ": integrity mismatch");
    const tar = zlib.gunzipSync(tgz);
    const tmp = dir + ".tmp-" + process.pid;
    fs.rmSync(tmp, { recursive: true, force: true });
    let longName = null;
    for (let o = 0; o + 512 <= tar.length;) {
      const h = tar.subarray(o, o + 512);
      if (h.every((x) => x === 0)) break;
      const size = octal(h, 124, 12), type = String.fromCharCode(h[156] || 48);
      let name = longName ?? ((h.toString("latin1", 257, 262) === "ustar" && str(h, 345, 155) ? str(h, 345, 155) + "/" : "") + str(h, 0, 100));
      const body = tar.subarray(o + 512, o + 512 + size);
      o += 512 + Math.ceil(size / 512) * 512;
      if (type === "L") { longName = str(body, 0, body.length); continue; }
      if (type === "x") { const m = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8")); longName = m ? m[1] : null; continue; }
      longName = null;
      if (type !== "0" && type !== "5") continue; // links, devices: npm packages have none that matter
      const rel = name.replace(/^[^/]+\//, "");
      if (!rel || rel.split("/").includes("..")) continue;
      const to = path.join(tmp, rel);
      if (type === "5") { fs.mkdirSync(to, { recursive: true }); continue; }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, body, { mode: (octal(h, 100, 8) & 0o111) ? 0o755 : 0o644 });
    }
    if (!fs.existsSync(path.join(tmp, "package.json"))) throw new Error(tarball + ": no package.json in the tarball");
    try { fs.renameSync(tmp, dir); } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); if (!fs.existsSync(path.join(dir, "package.json"))) throw e; }
  })().catch((e) => { process.stderr.write("webpod: " + (e && e.message || e) + "\n"); process.exitCode = 1; });
}
export const FETCH = "(" + fetchPackage.toString() + ")()";
