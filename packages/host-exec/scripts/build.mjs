// Builds dist/ (README.md "Build"):
// worker.js the host node Worker (protocol 1), with its modules: p9-vfs.js, pipe.js, spawn-route.js (host-sh.js),
//                         ro-tree.js (guest-files.js), proc-lock.js and a copy of @webpodjs/abi (abi/)
// wasi-worker.js a wasm program's host process: WASI preview1 on the same modules, with
//                         wasi-preview1.js and wasi-vfs.js, and wasix-lite.js, wasix-proc.js, wasix-sock.js and
// wasix-net.js for a WASIX program; no node lib
//   host-node.js          classic script: boot + bindings (self.HostNode)
//   node-lib.json         Node's own lib (and the deps node embeds), id -> source, as node's js2c sees them
//   node-ref.js           self.NodeRef = node-ref/bindings.json
//   LICENSE.node, THIRD_PARTY_NOTICES.md
// Node's lib must be the image's node: node-version.json pins the version, the image and the source tarball;
// the build fails when src/guest-abi.js, src/guest-files.js, the source tree or node-ref/bindings.json say otherwise.
// The images (webpodjs/webpod-images' node/source and node-fast/source) are checked against it there (check-sources.mjs).
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { cacheDir, nodeSource, nodeVersion, SourceUnavailable } from "./node-source.mjs";
import { wasmCodecs } from "./wasm-codecs.mjs";
import { ACF_HINT, acfEdits, applyEdits } from "../src/acf-rewrite.js";
import { rewriteFingerprints } from "./rewrite-fingerprint.mjs";

const here = new URL("..", import.meta.url).pathname;
const dist = join(here, "dist");
const pin = nodeVersion();

// 1. The pins agree: the node images' (node and node-fast, host mode's image, are the same node) is node-version.json's.
{
  const image = pin.image;
  // What a prebuilt addon links against in the guest (src/guest-abi.js) is that image's.
  const abiImage = /^export const GUEST_IMAGE = "([^"]*)";$/m.exec(readFileSync(join(here, "src/guest-abi.js"), "utf8"))?.[1];
  if (abiImage !== image) throw new Error("src/guest-abi.js is of " + abiImage + ", node-version.json pins " + image + ": node scripts/guest-abi.mjs " + image + " <its root>");
  // The read-only tree's platform files are that image's (src/guest-files.js).
  const filesImage = /^export const GUEST_FILES_IMAGE = "([^"]*)";$/m.exec(readFileSync(join(here, "src/guest-files.js"), "utf8"))?.[1];
  if (filesImage !== image) throw new Error("src/guest-files.js is of " + filesImage + ", node-version.json pins " + image + ": node scripts/guest-files.mjs " + image + " <its root>");
}
const ref = JSON.parse(readFileSync(join(here, "node-ref/bindings.json"), "utf8"));
if (ref.process.versions.node !== pin.version) throw new Error("node-ref/bindings.json is node " + ref.process.versions.node + ", node-version.json pins " + pin.version + " (npm run gen-ref on that node)");
// Without the source (offline), the repository's build goes on without this package: a warning, no dist/. CI and
// WEBPOD_HOST_EXEC_STRICT=1 fail instead.
let src;
try {
  src = await nodeSource();
} catch (e) {
  if (!(e instanceof SourceUnavailable)) throw e;
  const how = [
    "@webpodjs/host-exec: " + e.message + ".",
    "  Put it in place by hand: download " + pin.source.url + " (sha256 " + pin.source.sha256 + "),",
    "  unpack it and build with NODE_SRC=/path/to/node-v" + pin.version + ", or retry online (it is cached in " + join(cacheDir(), "node-src") + ").",
  ].join("\n");
  if (process.env.CI || process.env.WEBPOD_HOST_EXEC_STRICT === "1") { console.error(how); process.exit(1); }
  console.warn("warning: " + how + "\n  Skipped: dist/ not (re)built; the other packages are not affected.");
  process.exit(0);
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "abi"), { recursive: true });

// 2. Node's lib, as node's js2c names it: lib/fs.js -> "fs", deps/acorn/acorn/dist/acorn.js ->
// "internal/deps/acorn/acorn/dist/acorn". The deps are node.gyp's deps_files and shareable builtins.
const lib = {};
const walk = (dir, f) => { for (const n of readdirSync(dir)) { const p = join(dir, n); statSync(p).isDirectory() ? walk(p, f) : f(p); } };
walk(join(src, "lib"), (p) => { if (p.endsWith(".js")) lib[relative(join(src, "lib"), p).slice(0, -3)] = readFileSync(p, "utf8"); });
for (const d of ["acorn/acorn/dist/acorn.js", "acorn/acorn-walk/dist/walk.js", "minimatch/index.js", "undici/undici.js", "amaro/dist/index.js"]) {
  lib["internal/deps/" + d.slice(0, -3)] = readFileSync(join(src, "deps", d), "utf8");
}
// Node's CommonJS lexer is C++ (deps/merve, internalBinding('cjs_lexer')): the cjs_lexer binding here
// (src/impl-esm.js) is cjs-module-lexer's JS build, which merve ports, in its place among the deps.
lib["internal/deps/cjs-module-lexer/lexer"] = readFileSync(createRequire(import.meta.url).resolve("cjs-module-lexer"), "utf8");
// SpiderMonkey keeps an error's stack on Error.prototype (an accessor, src/stack-trace.js), not on the error. node takes an
// unhandled rejection's reason for an error by its own stack: on Firefox every rejected Error printed as
// "UnhandledPromiseRejection: This error originated ..." without its stack and code, and a HostUnsupported one did not
// fall back. A native error is one too.
{
  const id = "internal/process/promises", from = "ObjectPrototypeHasOwnProperty(obj, 'stack');";
  if (!lib[id].includes(from)) throw new Error(id + ": isErrorLike is not what scripts/build.mjs edits");
  lib[id] = lib[id].replace(from, "(ObjectPrototypeHasOwnProperty(obj, 'stack') || require('internal/util/types').isNativeError(obj));");
}
// Between two timers, two lists of timers and two immediates node runs the tick queue and the microtasks
// (runNextTicks); its runMicrotasks() cannot run the realm's microtasks here, the realm runs them when the loop is
// back in its event loop. So processTimers and processImmediate return there when the timers binding's yieldTurn()
// says the loop goes on with them in a turn of its own (src/impl-loop.js): the list at the top of the queue,
// the outstanding immediates and the one that ran last (whose _idleNext is the next one's, after a clearImmediate
// too) are where they were.
{
  const id = "internal/timers";
  const edits = [
    ["  const outstandingQueue = new ImmediateList();\n", "  const outstandingQueue = new ImmediateList();\n  let yieldedAfter, timersYielded = false;\n"],
    ["    let prevImmediate;\n    let ranAtLeastOneImmediate = false;\n    while (immediate !== null) {\n      if (ranAtLeastOneImmediate)\n        runNextTicks();\n",
      "    let prevImmediate = yieldedAfter;\n    yieldedAfter = undefined;\n    let ranAtLeastOneImmediate = false;\n    while (immediate !== null) {\n      if (ranAtLeastOneImmediate) {\n        if (binding.yieldTurn()) { yieldedAfter = prevImmediate; return; }\n        runNextTicks();\n      }\n"],
    ["      if (ranAtLeastOneList)\n        runNextTicks();\n      else\n        ranAtLeastOneList = true;\n      listOnTimeout(list, now);\n",
      "      if (ranAtLeastOneList) {\n        if (binding.yieldTurn()) return 0;\n        runNextTicks();\n      } else\n        ranAtLeastOneList = true;\n      listOnTimeout(list, now);\n      if (timersYielded) { timersYielded = false; return 0; }\n"],
    ["      if (ranAtLeastOneTimer)\n        runNextTicks();\n", "      if (ranAtLeastOneTimer) {\n        if (binding.yieldTurn()) { timersYielded = true; return; }\n        runNextTicks();\n      }\n"],
  ];
  for (const [from, to] of edits) {
    if (lib[id].split(from).length !== 2) throw new Error(id + ": the timers' loops are not what scripts/build.mjs edits");
    lib[id] = lib[id].replace(from, to);
  }
}
// A data: URL's bytes as a string (isomorphicDecode, a data: URL module's source): String.fromCharCode.apply of up to
// 65535 of them at once overflowed a Worker's stack, smaller than node's (Chromium's: VS Code's API facade module, 35 KB
// and more): 8192 at once.
{
  const id = "internal/data_url", from = ["  if ((2 << 15) - 1 > length) {", "  let addition = (2 << 15) - 1;"];
  if (from.some((f) => lib[id].split(f).length !== 2)) throw new Error(id + ": isomorphicDecode is not what scripts/build.mjs edits");
  lib[id] = lib[id].replace(from[0], "  if (8192 > length) {").replace(from[1], "  let addition = 8192;");
}
// module.syncBuiltinESMExports(): a builtin's ES module is src/impl-esm.js's facade, not the ModuleWrap node's
// syncExports updates; the facades take the exports objects' values again too.
{
  const id = "internal/modules/cjs/loader", from = "      mod.syncExports();\n    }\n  }\n};";
  if (!lib[id].includes(from)) throw new Error(id + ": syncBuiltinESMExports is not what scripts/build.mjs edits");
  lib[id] = lib[id].replace(from, "      mod.syncExports();\n    }\n  }\n  globalThis[Symbol.for('webpod.esm.syncBuiltins')]?.();\n};");
}
// Node's own async functions (fs/promises, streams, undici's fetch, ...) rewritten for AsyncLocalStorage across await
// (src/impl-acf.js), here rather than in each process.
{
  const acorn = await import(join(src, "deps/acorn/acorn/dist/acorn.mjs"));
  const parse = (code) => acorn.parse(code, { ecmaVersion: "latest", sourceType: "script", allowHashBang: true, allowReturnOutsideFunction: true });
  let n = 0;
  for (const [id, code] of Object.entries(lib)) {
    if (!ACF_HINT.test(code)) continue;
    try { const e = acfEdits(code, parse(code), parse); if (e.length) { lib[id] = applyEdits(code, e); n++; } } catch (e) { console.warn("warning: " + id + " not rewritten for async context frames: " + e.message); }
  }
  console.log("async context frames: " + n + " of node's lib modules rewritten");
}
// Node's lib in parts: node-lib.json, which every node Worker has before it boots, and chunks of what few processes
// compile (LIB_CHUNKS), each a file node-lib-<name>.json that a process loads when it first compiles one of its modules.
// In node-lib.json such a module is { "chunk": "node-lib-<name>.json" } in its place, so the ids keep Node's order
// (builtinIds: require("module").builtinModules). What a first node -e 0, npm --version and npm install, and a vite dev
// server (a React app, its first transforms) compiled is all in node-lib.json (on node 22's lib: 3.8 of its 4.2 MB).
const LIB_CHUNKS = [
  // TypeScript's type stripping (amaro: swc as wasm), 3.4 MB: a .ts file
  ["typescript", (id) => id.startsWith("internal/deps/amaro/")],
  // the REPL's, and the message of a failed assert(value) (internal/errors/error_source)
  ["acorn", (id) => id.startsWith("internal/deps/acorn/")],
  // the REPL, and node inspect's debugger
  ["repl", (id) => id === "repl" || id === "internal/repl" || id.startsWith("internal/repl/") || id === "internal/main/repl" || id.startsWith("internal/debugger/") || id === "internal/main/inspect"],
  // node --test, node:test
  ["test", (id) => id === "test" || id.startsWith("test/") || id.startsWith("internal/test_runner/") || id === "internal/main/test_runner"],
  // node:quic (--experimental-quic)
  ["quic", (id) => id === "quic" || id.startsWith("internal/quic/")],
  // node 24's iterable streams (stream/iter, zlib/iter, --experimental-stream-iter; a Readable's or a FileHandle's on use)
  ["stream-iter", (id) => id === "stream/iter" || id === "zlib/iter" || id.startsWith("internal/streams/iter/")],
];
const coreLib = {}, libChunks = {};
for (const [id, text] of Object.entries(lib)) {
  const name = LIB_CHUNKS.find(([, test]) => test(id))?.[0];
  if (!name) { coreLib[id] = text; continue; }
  const file = "node-lib-" + name + ".json";
  (libChunks[file] ??= {})[id] = text;
  coreLib[id] = { chunk: file };
}
for (const [name] of LIB_CHUNKS) if (!libChunks["node-lib-" + name + ".json"]) console.warn("warning: LIB_CHUNKS' " + name + " has no module of node v" + pin.version + "'s lib");
writeFileSync(join(dist, "node-lib.json"), JSON.stringify(coreLib));
for (const [file, part] of Object.entries(libChunks)) writeFileSync(join(dist, file), JSON.stringify(part));

// 3. Third-party code the bindings use: pako's port of zlib (internalBinding('zlib'): the chunk "pako", below) and
// llhttp as wasm, the build undici ships inside Node (internalBinding('http_parser')).
const pako = join(createRequire(import.meta.url).resolve("pako/package.json"), "..");
let pakoChunk = "const defs = {\n";
for (const n of ["adler32", "crc32", "constants", "messages", "zstream", "gzheader", "inffast", "inftrees", "inflate", "trees", "deflate"]) {
  pakoChunk += JSON.stringify("./" + n) + ": function (module, exports, require) {\n" + readFileSync(join(pako, "lib/zlib", n + ".js"), "utf8") + "\n},\n";
}
pakoChunk += "};\nconst cache = {};\nconst req = (id) => { if (!cache[id]) { const m = { exports: {} }; cache[id] = m; defs[id](m, m.exports, req); } return cache[id].exports; };\n";
pakoChunk += "return { inflate: req('./inflate'), deflate: req('./deflate'), ZStream: req('./zstream'), crc32: req('./crc32'), messages: req('./messages') };\n";
let vendor = "const llhttpWasmBase64 = " + JSON.stringify(readFileSync(join(src, "deps/undici/src/lib/llhttp/llhttp.wasm")).toString("base64")) + ";\n";
// zlib (inflate and deflate) and SHA-512 as wasm (scripts/wasm-codecs.mjs): without them impl-zlib.js / impl-crypto.js
// use pako and the JS SHA-512, about 0.5 s more of an npm install. WEBPOD_HOST_EXEC_STRICT=1 fails without them.
const codecs = await wasmCodecs();
if (codecs.reason) {
  if (process.env.WEBPOD_HOST_EXEC_STRICT === "1") { console.error("@webpodjs/host-exec: the wasm codecs: " + codecs.reason); process.exit(1); }
  console.warn("warning: @webpodjs/host-exec without the wasm codecs (" + codecs.reason + "): zlib and SHA-512 in JS");
}
const b64 = (x) => (x ? JSON.stringify(x.toString("base64")) : "undefined");
vendor += "const zlibWasm = " + b64(codecs.zlib) + ";\nconst sha512Wasm = " + b64(codecs.sha512) + ";\n";


// 4. host-node.js: the binding sources in one classic script (their imports are the shared scope).
const strip = (s) => s.replace(/^export /gm, "").replace(/^import .*$/gm, "");
const mainFiles = new Set();
const part = (f, block) => (mainFiles.add(f), (block ? "{\n" : "") + strip(readFileSync(join(here, "src", f), "utf8")) + (block ? "\n}" : ""));
const impls = ["buffer", "fs", "misc", "vm", "types", "url", "os", "esm", "encoding", "crypto", "net", "http", "zlib", "proc", "messaging", "serdes", "worker", "signal", "tty", "fsevent", "napi", "wasi", "sqlite", "inspector", "acf", "udp"];
// 's WASI preview1 runner (node:wasi, impl-wasi.js) on the process's VFS (wasi-vfs.js); the substitutes' table.
const wasi = "const WasiPreview1 = (() => {\n" + part("wasi-preview1.js") + "\nreturn { createWasi, WasiExit };\n})();\n" + part("wasi-vfs.js") + "\n";
// The await rewrite's scan (acf-scan.js) and the ES module one on its tokens, their state their own.
const acfScan = "const { acfScan, esmScan, esmSyncScan } = (() => {\n" + part("acf-scan.js") + "\nreturn { acfScan, esmScan, esmSyncScan };\n})();\n";
// The file locks of host processes (host-lock.js: SQLite's and lmdb's; their owner's name, which WASI programs get:
// impl-wasi.js); SQLite's wasm instance of a process (sqlite-wasm.js: node:sqlite's, impl-sqlite.js, and the chunks
// better-sqlite3's and node-sqlite3's), their names their own.
const sqliteParts = "const { hostLocks, lockOwner } = (() => {\n" + part("host-lock.js") + "\nreturn { hostLocks, lockOwner };\n})();\n"
  + "const sqliteWasm = (() => {\n" + part("sqlite-wasm.js") + "\nreturn sqliteWasm;\n})();\n";
// Whether the guest's node loads a prebuilt addon (guest-elf.js, its table guest-abi.js: process.dlopen asks).
const guestAbi = "const guestLoads = (() => {\n" + part("guest-abi.js") + part("guest-elf.js") + "\nreturn guestLoads;\n})();\n";
// The rewrites' cache versions (scripts/rewrite-fingerprint.mjs): what makes their output, node's acorn as it comes.
const fingerprints = rewriteFingerprints((f) => readFileSync(join(here, "src", f), "utf8"), { acorn: readFileSync(join(src, "deps/acorn/acorn/dist/acorn.js"), "utf8"), acornWalk: readFileSync(join(src, "deps/acorn/acorn-walk/dist/walk.js"), "utf8") });
const fingerprinted = (text) => {
  for (const [placeholder, value] of [['"__ACF_FINGERPRINT__"', fingerprints.acf], ['"__ESM_FINGERPRINT__"', fingerprints.esm]]) {
    if (text.split(placeholder).length !== 2) throw new Error("host-node.js: " + placeholder + " is not there once (src/acf-rewrite.js, src/impl-esm.js)");
    text = text.replace(placeholder, JSON.stringify(value));
  }
  return text;
};

// 4b. The chunks (src/lazy.js): parts of host-node.js a process loads when it first needs one, a third of what a
// Worker would otherwise parse at its start. dist/host-node-<name>.js is a function of what its source imports (from
// host-node.js's scope), which returns what it exports; evaluated in the global scope, it sees nothing else of
// host-node.js. host-node.js calls lazy(name) for their exports: nothing there imports a chunk's file.
const acornMod = await import(join(src, "deps/acorn/acorn/dist/acorn.mjs"));
// A chunk of several files (the inspector's: src/inspector/): their texts one after the other, their imports of each
// other dropped (their names are the chunk's own), the others host-node.js's.
const moduleOf = (file) => {
  if (Array.isArray(file)) {
    const own = new Set(file), parts = file.map((f) => moduleOf1(f, own));
    return { text: parts.map((p) => p.text).join("\n"), imports: [...new Set(parts.flatMap((p) => p.imports))], exports: parts.flatMap((p) => p.exports) };
  }
  return moduleOf1(file, new Set([file]));
};
const moduleOf1 = (file, own) => {
  const text = readFileSync(join(here, "src", file), "utf8"), imports = [], exports = [];
  for (const n of acornMod.parse(text, { ecmaVersion: "latest", sourceType: "module" }).body) {
    if (n.type === "ImportDeclaration") {
      const from = join(file, "..", n.source.value).replace(/^\.\//, "");
      if (own.has(from)) continue;
      if (CHUNK_FILES.has(from)) throw new Error("src/" + file + " imports " + n.source.value + ", another chunk: not done (lazy() it in host-node.js)");
      for (const s of n.specifiers) {
        if (s.type !== "ImportSpecifier" || s.imported.name !== s.local.name) throw new Error("src/" + file + ": a chunk's imports are { name } only");
        imports.push(s.local.name);
      }
    } else if (n.type === "ExportNamedDeclaration" && n.declaration) {
      const d = n.declaration;
      for (const x of d.type === "VariableDeclaration" ? d.declarations.map((v) => v.id) : [d.id]) exports.push(x.name);
    } else if (n.type.startsWith("Export")) throw new Error("src/" + file + ": a chunk exports its declarations only");
  }
  return { text: strip(text), imports, exports };
};
const CHUNKS = [
  ["better-sqlite3", "impl-better-sqlite3.js"], ["node-sqlite3", "impl-node-sqlite3.js"], ["lmdb", "impl-lmdb.js"],
  ["parcel", "impl-parcel.js"], ["sharp", "impl-sharp.js"], ["password-hash", "impl-password-hash.js"],
  ["extract-zip", "impl-extract-zip.js"], ["node-pty", "impl-node-pty.js"], ["node-addon-system", "impl-flock.js"], ["prisma-engine", "prisma-engine.js"], ["coverage", "coverage.js"],
  // the host inspector (docs/design/host-inspector.md): loaded when a process opens it
  ["inspector", ["inspector/instrument.js", "inspector/runtime.js", "inspector/mailbox.js", "inspector/agent.js", "inspector/process.js"]],
];
const CHUNK_FILES = new Set(CHUNKS.flatMap(([, f]) => f));
const chunks = [["pako", { text: pakoChunk, imports: [], exports: null }], ...CHUNKS.map(([name, f]) => [name, moduleOf(f)])];
const chunkText = ({ text, imports, exports }) => "(function (imports) {\n'use strict';\n" + (imports.length ? "const { " + imports.join(", ") + " } = imports;\n" : "") + text + (exports ? "\nreturn { " + exports.join(", ") + " };\n" : "") + "})\n";
const chunkImports = "{ " + chunks.map(([name, c]) => JSON.stringify(name) + ": () => ({ " + c.imports.join(", ") + " })").join(", ") + " }";
const hostNode = fingerprinted("self.HostNode = (() => {\n'use strict';\n" + vendor + wasi + sqliteParts + guestAbi + part("substitutes.js") + part("esm-link.js") + part("acorn-scopes.js") + part("stack-trace.js") + part("native-text.js") + part("lazy.js") + part("compat.js") + part("acf-rewrite.js") + acfScan + part("acf-frame.js") + part("boot.js") + part("bindings.js") + part("impls.js") + part("impl-loop.js")
  + impls.map((n) => part("impl-" + n + ".js", true)).join("\n") + "\nreturn { bootNode, makeBindingsFactory, impls, Loop, stackSources, setChunkHost };\n})();\n").replace('"__CHUNK_IMPORTS__"', chunkImports);
// The boundary, checked: what a chunk names of host-node.js's scope it imports (else it would be a ReferenceError, or
// a global of that name, once the chunk is a file of its own), what it imports is there, and host-node.js imports no
// chunk's file (it has none of their names).
{
  const { freeNames, functionScopeNames } = await import("./chunk-scope.mjs");
  const parse = (code) => acornMod.parse(code, { ecmaVersion: "latest", sourceType: "script" });
  const main = functionScopeNames(parse(hostNode).body[0].expression.right.callee);
  for (const f of mainFiles) {
    for (const [, from] of readFileSync(join(here, "src", f), "utf8").matchAll(/^import .* from "\.\/([^"]+)";$/gm)) {
      if (CHUNK_FILES.has(from)) throw new Error("src/" + f + " imports ./" + from + ", a chunk: lazy(\"<name>\") it instead (src/lazy.js)");
    }
  }
  for (const [name, c] of chunks) {
    const used = [...freeNames(parse(chunkText(c)))].filter((n) => main.has(n));
    if (used.length) throw new Error("chunk " + name + " uses " + used.join(", ") + " of host-node.js without importing it");
    const missing = c.imports.filter((n) => !main.has(n));
    if (missing.length) throw new Error("chunk " + name + " imports " + missing.join(", ") + ", which host-node.js has not got");
  }
}
writeFileSync(join(dist, "host-node.js"), hostNode);
for (const [name, c] of chunks) writeFileSync(join(dist, "host-node-" + name + ".js"), chunkText(c));
// dist/host-node-chunks.json: [{ file, imports, exports }] (exports null: the chunk's own return), for the SDK's
// HOST_CHUNKS (its test), the chunks' own test (test/chunks.test.js) and the release's check (scripts/release).
writeFileSync(join(dist, "host-node-chunks.json"), JSON.stringify(chunks.map(([name, c]) => ({ file: "host-node-" + name + ".js", imports: c.imports, exports: c.exports }))) + "\n");
console.log("rewrite cache versions: acf " + fingerprints.acf + ", esm " + fingerprints.esm);
// The image's libc (process.report's header): npm installs the native optional dependencies of that one.
writeFileSync(join(dist, "node-ref.js"), "self.NodeRef = " + JSON.stringify({ ...ref, libc: pin.libc }) + ";\n");

// 5. The Worker and its modules.
// SQLite's wasm build with better-sqlite3's features (@webpodjs/sqlite-wasm, webpod-tools' scripts/sqlite-wasm: ext/wasm's
// sqlite3.wasm with FTS3, FTS4, GEOPOLY, STAT4, soundex() and UPDATE / DELETE ... LIMIT; node:sqlite and better-sqlite3,
// 1 MB): a file of its own, which the controller fetches for a process when it first opens a database (an asset:
// worker.js host.codecWasm). sqlite-wasm.js implements this build's imports (emscripten's syscalls), so another one is a
// deliberate change of SQLITE_WASM.
const SQLITE_WASM = { file: "@webpodjs/sqlite-wasm/sqlite3.wasm", sha256: "4fe961c75e1a7b1e2937dad1bc9f8180f0f5f7383f811d9cb59eb51255da651b" };
const sqlite = readFileSync(createRequire(import.meta.url).resolve(SQLITE_WASM.file));
const sqliteSum = createHash("sha256").update(sqlite).digest("hex");
if (sqliteSum !== SQLITE_WASM.sha256) throw new Error(SQLITE_WASM.file + ": sha256 " + sqliteSum + ", expected " + SQLITE_WASM.sha256);
writeFileSync(join(dist, "sqlite3.wasm"), sqlite);
// brotli and zstd (about 0.8 and 0.5 MB): files of their own too, which the controller fetches for a process when it
// first uses one (assets).
for (const n of ["brotli", "zstd"]) if (codecs[n]) writeFileSync(join(dist, n + ".wasm"), codecs[n]);
for (const f of ["worker.js", "wasi-worker.js", "wasi-preview1.js", "wasi-vfs.js", "wasix-lite.js", "wasix-proc.js", "wasix-sock.js", "wasix-net.js", "p9-vfs.js", "pipe.js", "pipe.d.ts", "spawn-route.js", "host-sh.js", "wsh.js", "substitutes.js", "ro-tree.js", "guest-files.js", "net-client.js", "unix-socket.js", "udp-socket.js", "wasm-gc.js", "wasm-stop.js", "dev-vfs.js", "proc-vfs.js", "mem-report.js", "proc-lock.js", "wasi-cwd.js", "fifo.js", "landlock.js"]) copyFileSync(join(here, "src", f), join(dist, f));
// The inspector's io Worker (src/inspector-worker.js): a classic script of it and what it imports.
{
  const files = ["net-client.js", "inspector/mailbox.js", "inspector/io.js", "inspector-worker.js"];
  const body = files.map((f) => "// src/" + f + "\n" + strip(readFileSync(join(here, "src", f), "utf8"))).join("\n");
  writeFileSync(join(dist, "inspector-worker.js"), "\"use strict\";\n(() => {\n" + body + "\n})();\n");
}
// tools/resolve.js as well: spawn-route.js reads a tool launcher's plan with it (resolveTool).
mkdirSync(join(dist, "tools"), { recursive: true });
copyFileSync(join(here, "src", "tools", "resolve.js"), join(dist, "tools", "resolve.js"));
const abi = join(here, "../abi/dist");
if (!existsSync(join(abi, "index.js"))) throw new Error("@webpodjs/abi is not built (npm run build -w @webpodjs/abi)");
for (const f of readdirSync(abi)) if (f.endsWith(".js")) copyFileSync(join(abi, f), join(dist, "abi", f));

// 5b. wpm: the tool packages' installer and runner, a package of its own (dist/wpm/, which the npm
// tree and the node images carry at /usr/local/lib/node_modules/@webpodjs/wpm), and dist/wpm-files.json, its files
// for the tests' tree. resolve.cjs is resolve.js as CommonJS, npm.cjs substitutes.js's npmLib (FETCH's).
{
  const tools = join(here, "src", "tools"), wpm = join(dist, "wpm");
  const resolveJs = readFileSync(join(tools, "resolve.js"), "utf8");
  const names = [...resolveJs.matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => m[1]);
  const { npmLib } = await import(new URL("../src/substitutes.js", import.meta.url).href);
  const files = {
    "package.json": JSON.stringify({ name: "@webpodjs/wpm", version: JSON.parse(readFileSync(join(here, "package.json"), "utf8")).version, description: "webpod's tool packages: wpm and the launchers' runner (built from @webpodjs/host-exec's src/tools/)", license: "Apache-2.0", bin: { wpm: "bin/wpm.cjs" } }, null, 2) + "\n",
    "bin/wpm.cjs": readFileSync(join(tools, "wpm.cjs"), "utf8"),
    "lib/run.cjs": readFileSync(join(tools, "run.cjs"), "utf8"),
    "lib/resolve.cjs": "\"use strict\";\n" + resolveJs.replace(/^export /gm, "") + "\nmodule.exports = { " + names.join(", ") + " };\n",
    "lib/npm.cjs": "\"use strict\";\n// @webpodjs/host-exec's src/substitutes.js npmLib, the registry client of its FETCH.\nmodule.exports = " + npmLib.toString() + ";\n",
  };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(wpm, f, ".."), { recursive: true });
    writeFileSync(join(wpm, f), text, { mode: f.startsWith("bin/") ? 0o755 : 0o644 });
  }
  writeFileSync(join(dist, "wpm-files.json"), JSON.stringify(files));
}

// 5c. dist/boot-files.json: the files a node Worker loads as it starts (worker.js, what it importScripts, the modules it
// imports and theirs), which the SDK fetches ahead at high priority: the browser loads a Worker's scripts at low
// priority, behind the guest's downloads where the pod has one.
{
  const worker = readFileSync(join(dist, "worker.js"), "utf8");
  const scripts = [...(/importScripts\(([^)]*)\)/.exec(worker)?.[1].matchAll(/"\.\/([^"]+)"/g) ?? [])].map((m) => m[1]);
  const modules = [...(/\[("\.\/abi\/index\.js"[^\]]*)\]\.map\(\(p\) => hostImport/.exec(worker)?.[1].matchAll(/"\.\/([^"]+)"/g) ?? [])].map((m) => m[1]);
  if (!scripts.length || !modules.length) throw new Error("boot-files.json: worker.js's importScripts or its module list not found");
  const files = new Set(["worker.js", ...scripts]);
  const visit = (file) => {
    if (files.has(file)) return;
    files.add(file);
    for (const m of readFileSync(join(dist, file), "utf8").matchAll(/^\s*(?:import|export)\b[^"';]*?["'](\.{1,2}\/[^"']+)["']/gm)) {
      visit(join(file, "..", m[1]).replaceAll("\\", "/"));
    }
  };
  for (const m of modules) visit(m);
  writeFileSync(join(dist, "boot-files.json"), JSON.stringify([...files]) + "\n");
}

// 6. Licenses: Node's LICENSE as it is (lib/ and the deps above), and our notices.
copyFileSync(join(src, "LICENSE"), join(dist, "LICENSE.node"));
cpSync(join(here, "THIRD_PARTY_NOTICES.md"), join(dist, "THIRD_PARTY_NOTICES.md"));
const mb = (f) => (statSync(join(dist, f)).size / 1e6).toFixed(1) + " MB";
const chunked = Object.entries(libChunks).map(([file, part]) => file.slice(9, -5) + " " + Object.keys(part).length + " " + mb(file)).join(", ");
console.log("built dist/ for node v" + pin.version + ": node-lib.json " + Object.keys(lib).length + " modules " + mb("node-lib.json") + " (its chunks: " + chunked + "), host-node.js " + mb("host-node.js"));
