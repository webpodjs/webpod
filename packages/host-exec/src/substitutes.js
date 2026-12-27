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

// pnpm 12 as @pnpm/wasm (EXEC and SCRIPT below), unless WEBPOD_HOST_PNPM_WASM=0 (optOut) or WEBPOD_LIGHT_THREADS=0
// (light: its 40 to 60 wasm threads for an install are light threads, impl-worker.js; as host Workers of their own
// they do not fit in hostExec.maxThreads). It was opt-in until. Its environment without the pod's CA as
// NODE_EXTRA_CA_CERTS (dropEnv: that variable only with that value, the SDK's controller's POD_CA_FILE, not one of
// the user's): @pnpm/wasm refuses to install with custom TLS trust roots ("Custom TLS trust roots is unavailable in
// WebContainers"), and its requests are host mode's fetch, the browser's TLS.
const PNPM_WASM = { optOut: "WEBPOD_HOST_PNPM_WASM", light: true, dropEnv: { NODE_EXTRA_CA_CERTS: "/etc/webpod/pod-ca.pem" } };
/** Whether a table's entry applies in env (its optOut not "0", its light threads not off). */
const applies = (t, env) => !(t.optOut && (env?.[t.optOut] === "0" || (t.light && env?.WEBPOD_LIGHT_THREADS === "0")));
/** env without what a substitute's dropEnv names, each only with the value it gives (in place when inPlace). */
export function dropEnv(drop, env, inPlace = false) {
  const out = inPlace ? env : { ...env };
  for (const [k, v] of Object.entries(drop ?? {})) if (out?.[k] === v) delete out[k];
  return out;
}

// @webpodjs/tool-ripgrep, @vscode/ripgrep's substitute (EXEC): its version, sha512, and its rg command's wasm and memory
// (its manifest's).
const RIPGREP = {
  version: "16.0.0-wp.1",
  pins: { "@webpodjs/tool-ripgrep": ["16.0.0-wp.1", "sha512-nXmNcGsKyd3EnIWw1p+3LmryadtLv6rGGDrLQPe1T+4DFHLsVqFdFI1wtEzN1CpZ/rbIiWm3h1u/y/c70/kEaw=="] },
  wasm: "bin/rg.wasm",
  memoryMB: 112,
};

// The executable's version comes from the package that ships it (esbuild/bin/esbuild is a hard link to the
// platform package's binary after esbuild's postinstall, so both carry the version).
export const EXEC = [
  { test: /(?:^|\/)(?:@esbuild\/linux-x64|esbuild)\/bin\/esbuild$/, pkg: (p) => p.replace(/\/bin\/esbuild$/, "/package.json"), use: "esbuild-wasm", bin: "bin/esbuild" },
  // pnpm 12's native executable (@pnpm/exe.<target>, or linked over the pnpm wrapper's bins by its install script):
  // @pnpm/wasm's entries of the same version (SCRIPT below; none for an older pnpm: it runs in the guest), PNPM_WASM's.
  { test: /(?:^|\/)(?:@pnpm\/exe\.[^/]+|pnpm)\/(?:pnpm|pn)$/, pkg: (p) => p.replace(/\/[^/]+$/, "/package.json"), use: "@pnpm/wasm", bin: "dist/pnpm.mjs", ...PNPM_WASM },
  { test: /(?:^|\/)(?:@pnpm\/exe\.[^/]+|pnpm)\/(?:pnpx|pnx)$/, pkg: (p) => p.replace(/\/[^/]+$/, "/package.json"), use: "@pnpm/wasm", bin: "dist/pnpx.mjs", ...PNPM_WASM },
  // ... and the one the wrapper's bin/pnpm.mjs downloads next to itself when that package is not there (corepack's
  // pnpm/<version>/, an install whose scripts did not run), which it execs through sh -c 'exec "$@"'.
  { test: /\/pnpm(?:\/\d[^/]*)?\/pnpm-native$/, pkg: (p) => p.replace(/\/pnpm-native$/, "/package.json"), use: "@pnpm/wasm", bin: "dist/pnpm.mjs", ...PNPM_WASM },
  // TypeScript 7's tsc (Go): TypeScript's own wasip1 build of the same version, @typescript/typescript-wasip1-wasm
  // (a lib/tsc.wasm, no runner: TSGO is), which it publishes from 7.1 on; for 7.0.x, which has none, ours,
  // @webpodjs/typescript-wasip1 (the upstream tag built unmodified, the same lib/tsc.wasm: webpod-tools' scripts/typescript-wasip1).
  // Single threaded, no file watcher, stdin at EOF: --watch, --lsp and --api run in the guest.
  { test: /(?:^|\/)@typescript\/typescript-linux-x64(?:-musl)?\/lib\/tsc$/, pkg: (p) => p.replace(/\/lib\/tsc$/, "/package.json"), use: ["@typescript/typescript-wasip1-wasm", "@webpodjs/typescript-wasip1"], runner: "TSGO", guest: /^(?:--watch|-w|--lsp|--api)$/, versionText: (v) => "Version " + v },
  // @vscode/ripgrep's rg (VS Code's search, agents' grep tools; ripgrep's x86-64 musl build): ripgrep for wasm32-wasip1,
  // @webpodjs/tool-ripgrep's rg (webpod-tools' build), whatever @vscode/ripgrep's version, as ripgrep's command line is
  // the same: RIPGREP's version, pinned (pins), run as a wasm program (wasm: on the light WASI runner, else node:wasi).
  // From 1.18 the binary is its platform package's bin/rg; before, the one its postinstall downloads into its bin/rg
  // from GitHub's releases (no CORS), which on the host writes a placeholder there instead (spawn-route.js
  // vscodeRipgrepInstall): the placeholder is this substitute on the host, ripgrep from PATH in the guest.
  { test: /(?:^|\/)@vscode\/ripgrep(?:-linux-x64)?\/bin\/rg$/, use: "@webpodjs/tool-ripgrep", version: RIPGREP.version, pins: RIPGREP.pins, wasm: RIPGREP.wasm, memoryMB: RIPGREP.memoryMB, placeholder: true },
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
// node -e <runner> <wasm> <args...>: a wasm32-wasip1 program of a substitute's (wasm), where the light WASI runner is
// not there: on node:wasi, / preopened, its cwd as $PWD (webpod-tools' builds change to it before main), argv[0] the
// file's name without .wasm.
function wasip1() {
  const [file, ...args] = process.argv.slice(1);
  const fs = require("fs");
  const emit = process.emitWarning;
  process.emitWarning = () => {};
  const { WASI } = require("wasi");
  process.emitWarning = emit;
  const argv0 = file.slice(file.lastIndexOf("/") + 1).replace(/\.wasm$/, "");
  const wasi = new WASI({ version: "preview1", args: [argv0, ...args], env: { ...process.env, PWD: process.cwd() }, preopens: { "/": "/" }, returnOnExit: true });
  const module = globalThis[Symbol.for("webpod.wasm.module")]?.(file) ?? new WebAssembly.Module(fs.readFileSync(file));
  process.exitCode = wasi.start(new WebAssembly.Instance(module, wasi.getImportObject()));
}
export const RUNNERS = { TSGO: "(" + tsgo.toString() + ")()", WASIP1: "(" + wasip1.toString() + ")()" };

// [addon path, wasm package, entry inside it, loader]: the addon's own package.json gives the version.
export const NAPI = [
  // rollup 4: @rollup/wasm-node's native.js has the binding's exports (parse, parseAsync, xxhash*).
  [/\/@rollup\/rollup-[^/]+\/rollup\.[^/]+\.node$/, "@rollup/wasm-node", "dist/native.js"],
  // lightningcss: lightningcss-wasm's node entry instantiates synchronously; its exports are the wrapped API
  // (transform, bundle, ...), which lightningcss/node/index.js wraps once more (a no-op the second time).
  [/\/lightningcss-[^/]+\/lightningcss\.[^/]+\.node$/, "lightningcss-wasm", "wasm-node.cjs", "lightningcss"],
  // @swc/core (napi-rs, but no wasm32-wasi build): @swc/wasm of the same version, swc's wasm-bindgen build of the same
  // compiler, behind its binding's interface (impl-napi.js swcBinding).
  [/\/@swc\/core-[^/]+\/swc\.[^/]+\.node$/, "@swc/wasm", "wasm.js", "swc"],
  // @swc/html (the HTML minifier of docusaurus build with @docusaurus/faster; no wasm32-wasi build): @swc/html-wasm of the
  // same version, its wasm-bindgen build (impl-napi.js swcHtmlBinding).
  [/\/@swc\/html-[^/]+\/swc-html\.[^/]+\.node$/, "@swc/html-wasm", "wasm.js", "swc-html"],
  // @parcel/watcher: no wasm build of its binding (@parcel/watcher-wasm is the wrapped API on an fs of its own): the
  // binding on host mode's fs.watch (impl-napi.js parcelWatcherBinding), nothing to fetch.
  // The same binding for a source build of the package (node-gyp at install, without the prebuilt platform package:
  // its index.js then loads build/Release/watcher.node, or build/Debug/; VS Code ships @parcel/watcher that way).
  [/\/@parcel\/watcher-[^/]+\/watcher\.node$/, null, null, "parcel-watcher"],
  [/\/@parcel\/watcher\/build\/(?:Release|Debug)\/watcher\.node$/, null, null, "parcel-watcher"],
  // parcel 2's other addons of gatsby's way (it compiles gatsby-config and gatsby-node with parcel 2.8): @parcel/fs-search
  // and @parcel/hash (XXH3-64) on JS of host mode's, @parcel/source-map on the package's own wasm build
  // (parcel_sourcemap_wasm), all behind their napi bindings' interfaces (impl-parcel.js); nothing to fetch.
  [/\/@parcel\/fs-search\/fs-search\.[^/]+\.node$/, null, null, "parcel-fs-search"],
  [/\/@parcel\/hash\/parcel-hash\.[^/]+\.node$/, null, null, "parcel-hash"],
  [/\/@parcel\/source-map\/parcel_sourcemap_node\/artifacts\/index\.[^/]+\.node$/, null, null, "parcel-source-map"],
  // better-sqlite3 (node-gyp, no wasm build): its binding on SQLite's wasm build, the one node:sqlite has
  // (impl-better-sqlite3.js), below the package's own lib/; 11.x-12.x's build/Release/better_sqlite3.node (prebuild-install
  // or node-gyp at install), 13.x's prebuilds/<target>.node.
  [/\/better-sqlite3\/(?:build\/(?:Release|Debug)\/better_sqlite3|prebuilds\/[^/]+)\.node$/, null, null, "better-sqlite3"],
  // @electron-internal/extract-zip (napi-rs, all its prebuilds in the package, no wasm build): its binding on the
  // process's fs and zlib (impl-extract-zip.js), nothing to fetch. electron's postinstall extracts its download with it.
  [/\/@electron-internal\/extract-zip\/index\.[^/]+\.node$/, null, null, "extract-zip"],
  // node-pty (node-gyp: build/Release/pty.node from its install, or a release's prebuilds/<platform>-<arch>/pty.node;
  // VS Code ships it in its own node_modules, which extensions load; the prebuilt-multiarch forks the same): its binding
  // on a terminal of the guest's (impl-node-pty.js), under the package's own lib/; nothing to fetch.
  [/\/(?:@[^/]+\/)?node-pty(?:-prebuilt-multiarch)?\/(?:build\/(?:Release|Debug)|prebuilds\/[^/]+)\/pty\.node$/, null, null, "node-pty"],
  // @deepseek-ai/node-addon-system (DeepSeek Harness' flock: its lib/flock.js loads the platform package's
  // bin/glibc/system.node or bin/musl/system.node): its tryLock on host-lock.js's locks (impl-flock.js); nothing to
  // fetch.
  [/\/@deepseek-ai\/node-addon-system-linux-[^/]+\/bin\/(?:glibc|musl)\/system\.node$/, null, null, "node-addon-system"],
  // bcrypt (node-gyp: 6.x's prebuilds/<target>/bcrypt[.<libc>].node, 5.x's lib/binding/napi-v3/bcrypt_lib.node, a source
  // build's build/Release/bcrypt_lib.node) and argon2 (0.40 and up: prebuilds/<target>/argon2[.<tags>].node, a source
  // build's build/Release/argon2.node): their bindings on PASSWORD_HASH's packages (impl-password-hash.js).
  [/\/bcrypt\/(?:prebuilds\/[^/]+\/bcrypt(?:\.[a-z0-9]+)*|lib\/binding\/napi-v\d+\/bcrypt_lib|build\/(?:Release|Debug)\/bcrypt_lib)\.node$/, null, null, "bcrypt"],
  [/\/argon2\/(?:prebuilds\/[^/]+\/argon2(?:\.[a-z0-9]+)*|build\/(?:Release|Debug)\/argon2)\.node$/, null, null, "argon2"],
  // sqlite3 (node-sqlite3 5.x and 6.x, node-gyp: 5.1.7's and 6.x's build/Release/node_sqlite3.node from prebuild-install
  // or node-gyp at install, 5.0's to 5.1.6's lib/binding/napi-v<n>-<platform>-<libc>-<arch>/node_sqlite3.node from
  // node-pre-gyp; on the host a placeholder, spawn-route.js sqlite3Install): its binding on SQLite's wasm build too
  // (impl-node-sqlite3.js).
  [/\/sqlite3\/(?:build\/(?:Release|Debug)|lib\/binding\/napi-v\d+-[^/]+)\/node_sqlite3\.node$/, null, null, "sqlite3"],
  // @vscode/sqlite3 (VS Code's fork of 5.1.x, always built from source: build/Release/vscode-sqlite3.node): the same
  // binding with the fork's extended result codes.
  [/\/@vscode\/sqlite3\/build\/(?:Release|Debug)\/vscode-sqlite3\.node$/, null, null, "vscode-sqlite3"],
  // lmdb (node-gyp prebuilds of LMDB and lmdb-js's C++, no wasm build): its binding on a store of host mode's own
  // (impl-lmdb.js), below the package's JS; impl-napi.js also takes a copy of such a prebuild (gatsby's engines) as it.
  [/\/@lmdb\/lmdb-[^/]+\/node\.(?:napi|abi\d+)(?:\.(?:glibc|musl))?\.node$/, null, null, "lmdb"],
  // msgpackr-extract: optional, msgpackr goes on in JS without it; null spares the registry lookup below.
  [/\/@msgpackr-extract\/msgpackr-extract-[^/]+\/node\.(?:napi|abi\d+)(?:\.(?:glibc|musl))?\.node$/, null],
  // sharp 0.32 (gatsby-plugin-sharp's; node-gyp on libvips 8.14, no wasm build): @img/sharp-wasm32 0.33.5's binding,
  // sharp 0.32's options as it reads them (impl-sharp.js), installed or fetched; also a copy of the addon (gatsby's
  // engines' assets/build/Release/).
  [/\/build\/Release\/sharp-[^/]+\.node$/, null, null, "sharp-0.32"],
  // sharp: no substitute here, its own loader goes on to @img/sharp-wasm32 (emnapi; npm installs it on every
  // platform) when the native addon does not load; null spares the registry lookup of the napi-rs rule below.
  [/\/@img\/sharp-[^/]+\/lib\/sharp-[^/]+\.node$/, null],
  // node-addon-require-builtin and node-addon-internal-loader (one Node-API addon each, which reach node's internal
  // require by probing V8's and node's private state; DeepSeek Harness's loader and HMR read node's module loader through
  // the first): node's internal require of host mode's lib, nothing to fetch (impl-napi.js requireBuiltinBinding). Their
  // platform package's prebuild (<prefix>-<target>/prebuilt/<target>-napi-v9.node), its copy in node-addon-native-custom-
  // loader's cache (<tmp>/node-addon-native-custom-loader-<uid>/native-cache/<prefix>-<target>/<version>/<target>/), and
  // a source build in the entry package (build/<backend>/<abi>-<target>/require_builtin.node).
  [/\/node-addon-require-builtin(?:-[^/]+\/prebuilt\/[^/]+|-[^/]+\/[^/]+\/[^/]+\/[^/]+|\/build\/(?:napi|nodeabi)\/[^/]+\/require_builtin)\.node$/, null, null, "require-builtin"],
  [/\/node-addon-internal-loader(?:-[^/]+\/prebuilt\/[^/]+|-[^/]+\/[^/]+\/[^/]+\/[^/]+|\/build\/(?:napi|nodeabi)\/[^/]+\/require_builtin)\.node$/, null, null, "internal-loader"],
  // nx (napi-rs, no @nx/nx-wasm32-wasi): the wasm32-wasi build in nx's own package (dist/src/native/nx.wasi.cjs), which
  // nx's loader falls back to, as on StackBlitz, here with its registrations and std::process::id fixed (impl-napi.js
  // NX_WASI). The platform package's addon, or its copy in nx's native file cache (<version>-<hash>-nx.<target>.node).
  [/\/(?:[^/]*-)?nx\.(?:linux|darwin|win32|freebsd|android)-[^/]+\.node$/, null, null, "nx"],
];

// What the bcrypt and argon2 bindings run on, from node_modules when the project has that version, else fetched into the
// cache (host.wasmPackage): bcryptjs, bcrypt in JS (its CommonJS build); @node-rs/argon2's wasm32-wasi build. Code
// that hashes passwords: every package of the fetch pinned to its version and sha512 (FETCH's pins).
export const PASSWORD_HASH = {
  bcrypt: {
    pkg: "bcryptjs", version: "3.0.3", entry: "umd/index.js",
    pins: { bcryptjs: ["3.0.3", "sha512-GlF5wPWnSa/X5LKM1o0wz0suXIINz1iHRLvTS+sLyi7XPbe5ycmYI3DlZqVGZZtDgl4DmasFg7gOB3JYbphV5g=="] },
  },
  argon2: {
    pkg: "@node-rs/argon2-wasm32-wasi", version: "2.2.2",
    pins: {
      "@node-rs/argon2-wasm32-wasi": ["2.2.2", "sha512-XgOOIJz8cfJgsvlUSLszK4V12ugS5uwBb5MhNKdR+hjhVTXqUF5+479EbNXcZdfmVUgrc3DDr8KSluEI7ZHJQg=="],
      "@emnapi/core": ["2.0.0-alpha.5", "sha512-DbeLFquQJyYGwM3LzPdjvb4IRmAAQuTzEmqUGtIAYxlAO4ArfUZ7WMytLWDSsCAYm6MZJNeojaawQQiFrFVehg=="],
      "@emnapi/runtime": ["2.0.0-alpha.5", "sha512-SS4jUXRklsrPKTEtW92WHdneh9QBrZGmRyeYEac2ktLN3ie1wd/BrkBbk4DqPWKhjSFfrR8NClXwMlfZ73m60A=="],
      "@emnapi/wasi-threads": ["2.1.0", "sha512-DM18NXgQ5coifswrwhFgrqeW/UiFRaLj0aLKU0cp0FoYjEfP/hj/yUeF+Hz754ViG+jQmG2HIeDCUeQsPnRwOA=="],
      "@napi-rs/wasm-runtime": ["1.2.7", "sha512-zJccwplOAbgfZju95IUHazLnx9RAPtPN2YGJXI6UbrgeaR9QfPjGrQL6ERkSAtnVCA4Q+83ApGyaX5zdpCaKkQ=="],
      "@tybys/wasm-util": ["0.10.5", "sha512-dOGOPxlaNV+G046mZzN+9C0dAcQZeSKcXiVaM0TYy/LM4ttTmgSBDxYfovcYI8Em3+eAbiAYpvWLOv8+ZVRJKA=="],
      tslib: ["2.9.1", "sha512-a4Ux9VKuIMHsOS7ENbEq6hK2ZGYIT27Rtl0E4eD9KqwxhKiQeMZE/9xb3IdYwWaSOyIBQLExhQgXDTYoiCxnWA=="],
    },
  },
};

// Any other napi-rs addon: napi-rs publishes a package per platform, <name>-<platform>-<arch>[-<abi>], and
// most projects also publish <name>-wasm32-wasi, the same version built for wasm32-wasip1-threads, whose main is the
// generated node loader (<binary>.wasi.cjs): rolldown, @tailwindcss/oxide, oxc-parser, oxc-resolver, oxc-transform,
// unrs-resolver, @rspack/binding, @astrojs/compiler-binding, ... The rule is the name; whether the build exists is
// the registry's answer (a package without one is remembered for a day: <cache>/<pkg>@<version>.none).
const PLATFORM = /-(?:linux|darwin|win32|freebsd|android|openharmony)-(?:x64|arm64|arm|ia32|riscv64|s390x|ppc64|loong64)(?:-(?:gnu|musl|msvc|gnueabihf|musleabihf|eabi))?$/;
// A napi-rs substitute's wasm threads are Web Workers of the process (impl-napi.js), whose file system calls its main
// thread serves, and which start once it has returned to its event loop (a nested Worker does not start while its
// parent is blocked). An addon whose synchronous calls block on threads that it starts then, or that read files,
// would deadlock: these have their threads as worker_threads threads instead (its own node thread script, each a
// host node thread with its own file system; slower to start). @tailwindcss/oxide: Scanner.scan() (rayon); nx (its own
// build, NAPI above): new WorkspaceContext(), which hashes the workspace's files (rayon).
// @rspack/binding: its threads read every module through their WASI, whose fd_readdir (@tybys/wasm-util's) reads the
// whole directory and stats every entry after the cookie at each call: a directory of N files costs N²/4 stats, each a
// round trip to the main thread from a Web Worker (a context module of 3,000 files: 239 s in Chromium, 14 s so).
// oxlint and oxfmt walk the file system and write their output in their threads.
export const NAPI_THREADS_NODE = ["@tailwindcss/oxide-wasm32-wasi", "nx", "@rspack/binding-wasm32-wasi", "@webpodjs/oxlint-binding-wasm32-wasi", "@webpodjs/oxfmt-binding-wasm32-wasi"];

// napi-rs substitutes whose threads start one after the other, each once the one before has loaded (oxlint's three,
// the first the addon's own; oxfmt's five): that many more threads are loaded with the addon, together, so that a
// thread's start finds one loaded (a host thread's boot and the addon's load in it, 300 ms on Chromium: oxlint took 2 s
// for 6 files, 1 s of it its threads one after the other).
export const NAPI_THREADS_AHEAD = { "@webpodjs/oxlint-binding-wasm32-wasi": 2, "@webpodjs/oxfmt-binding-wasm32-wasi": 4 };

// napi-rs packages whose project publishes no wasm32-wasi build: ours of the same version, built from the upstream tag
// (webpod-tools' scripts/oxc-wasip1: oxlint's and oxfmt's bindings, with patches for WASI).
const NAPI_RS_OURS = { "@oxlint/binding": "@webpodjs/oxlint-binding-wasm32-wasi", "@oxfmt/binding": "@webpodjs/oxfmt-binding-wasm32-wasi" };

/** The napi-rs wasm build of a platform package (by its name), or null. */
export const napiRsWasm = (name) => (PLATFORM.test(name) ? NAPI_RS_OURS[name.replace(PLATFORM, "")] ?? name.replace(PLATFORM, "-wasm32-wasi") : null);

// Packages loaded as another package of the same version (boot.js redirectPackages: a bare specifier's resolution):
// sass-embedded, whose compiler is a native executable (Dart Sass on the Dart VM, spoken to over stdio), as sass, the
// same Dart Sass compiled to JS with the same JS API (its sass.js has no --embedded: no EXEC substitute).
export const REDIRECT = [
  { name: "sass-embedded", use: "sass" },
];

// Node programs run as another package's script (worker.js, when a host process starts): pnpm 12 is a native
// executable (Rust) its npm package only wraps, and @pnpm/wasm, pnpm's own build for WebContainers, is the same
// version as a node program (a wasm32-wasi pnpm on worker_threads). The wrapper's entry (bin/pnpm.mjs, which its
// placeholder bins and corepack run) runs @pnpm/wasm's; its install script, which links the native executable over
// the placeholder bins, does nothing, as with --ignore-scripts (so a shell's `pnpm` stays the placeholder, which a
// node runs on the host), once @pnpm/wasm of that version is there. min: the first version @pnpm/wasm has.
export const SCRIPT = [
  // (corepack's copy is in pnpm/<version>/, whose bin/pnpm.mjs it runs as its own main module: boot.js laterMains)
  { test: /\/pnpm(?:\/\d[^/]*)?\/bin\/(pnpm|pnpx)\.mjs$/, pkg: (p) => p.replace(/\/bin\/[^/]+$/, "/package.json"), name: "pnpm", min: [12, 9, 1], use: "@pnpm/wasm", bin: (m) => "dist/" + m[1] + ".mjs", ...PNPM_WASM },
  { test: /\/pnpm\/install\.js$/, pkg: (p) => p.replace(/\/install\.js$/, "/package.json"), name: "pnpm", min: [12, 9, 1], use: "@pnpm/wasm", bin: () => null, ...PNPM_WASM },
];

// worker_threads scripts that run as light threads (impl-worker.js): a module Web Worker of the process, the script's
// ES module graph linked (impl-napi.js linkModule), node:worker_threads' parentPort, workerData and threadId emulated
// and no node lib (a few MB and milliseconds, a host Worker of its own is about 55 MB and 170 ms). For a script whose
// graph is browser ESM and that takes nothing else of node's: @pnpm/wasm's wasm threads (@emnapi/wasi-threads, 40 to
// 60 of them for an install). The script by its package's name and version (min as SCRIPT's) and its path in it.
export const LIGHT_THREADS = [
  { name: "@pnpm/wasm", script: "dist/worker.mjs", min: [12, 9, 1] },
];

/** The LIGHT_THREADS entry for a thread script (its path; fs as scriptSubstitute's), or null. */
export function lightThread(path, fs) {
  for (const t of LIGHT_THREADS) {
    if (!path.endsWith("/" + t.script)) continue;
    let pj = null;
    try { pj = JSON.parse(fs.text(path.slice(0, -t.script.length) + "package.json") ?? "null"); } catch {}
    const v = /^(\d+)\.(\d+)\.(\d+)/.exec(pj?.version ?? "")?.slice(1).map(Number);
    if (pj?.name !== t.name || !v || v[0] !== t.min[0] || v[1] < t.min[1] || (v[1] === t.min[1] && v[2] < t.min[2])) continue;
    return { name: t.name, version: pj.version };
  }
  return null;
}

// worker_threads scripts that start with more environment (impl-worker.js), unless it is shared (SHARE_ENV) or already
// has it; the thread reads it but does not list it (not in Object.keys(process.env), nor in its children's).
// piscina's worker (3 to 5) with atomics, the default, waits for its tasks in Atomics.wait and takes them with
// receiveMessageOnPort, which here has only the messages that carry no port or SharedArrayBuffer (those are realm
// messages, which a thread gets in an event): a task with ports sent while it waits never arrived (angular's parallel
// TypeScript: its initialize at each rebuild of ng serve). PISCINA_DISABLE_ATOMICS=1: its tasks come in events,
// as angular has them in WebContainers (where receiveMessageOnPort takes no transfers either). tinypool, piscina's fork,
// waits so too (useAtomics, its default) and reads the same variable (its worker as 0.9 to 2 have it, 0.8's, and 0.1's
// to 0.7's: vitest 0.34 has ^0.7).
export const THREAD_ENV = [
  { name: "piscina", scripts: ["dist/worker.js", "dist/src/worker.js"], env: { PISCINA_DISABLE_ATOMICS: "1" } },
  { name: "tinypool", scripts: ["dist/entry/worker.js", "dist/esm/entry/worker.js", "dist/esm/worker.js"], env: { PISCINA_DISABLE_ATOMICS: "1" } },
];

/** The THREAD_ENV variables for a thread script (its path; fs as scriptSubstitute's), or null. */
export function threadEnv(path, fs) {
  for (const t of THREAD_ENV) {
    const script = t.scripts.find((s) => path.endsWith("/" + s));
    if (!script) continue;
    let pj = null;
    try { pj = JSON.parse(fs.text(path.slice(0, -script.length) + "package.json") ?? "null"); } catch {}
    if (pj?.name === t.name) return t.env;
  }
  return null;
}

/**
 * The script substitute for a node process's argv (its script, `node script ...`, resolved against cwd; env its
 * environment): null when the table has none, else { pkg, version, bin, index, dropEnv } (bin null: nothing to run),
 * index the script's in argv, dropEnv what to take out of its environment (dropEnv()). An entry with optOut does not
 * apply when that variable is "0" in env (applies()).
 */
export function scriptSubstitute(argv, cwd, fs, env = {}) {
  const index = 1, script = argv[index];
  if (typeof script !== "string" || script.startsWith("-")) return null;
  const path = script.startsWith("/") ? script : (cwd === "/" ? "" : cwd) + "/" + script;
  const real = fs.realpath(path) ?? path;
  for (const t of SCRIPT) {
    if (!applies(t, env)) continue;
    const m = t.test.exec(real) ?? t.test.exec(path);
    if (!m) continue;
    let pj = null;
    try { pj = JSON.parse(fs.text(t.pkg(m.input)) ?? "null"); } catch {}
    const v = /^(\d+)\.(\d+)\.(\d+)/.exec(pj?.version ?? "")?.slice(1).map(Number);
    if (pj?.name !== t.name || !v || v[0] !== t.min[0] || v[1] < t.min[1] || (v[1] === t.min[1] && v[2] < t.min[2])) return null;
    return { pkg: t.use, version: pj.version, bin: t.bin(m), index, ...(t.dropEnv ? { dropEnv: t.dropEnv } : {}) };
  }
  return null;
}

/**
 * Whether a file's first bytes are a placeholder host mode wrote for an EXEC substitute's executable (an entry with
 * placeholder: true; spawn-route.js vscodeRipgrepInstall): a shell script whose second line is PLACEHOLDER.
 */
export const PLACEHOLDER = "# webpod: placeholder";
export function isPlaceholder(head) {
  if (!head || head[0] !== 0x23 || head[1] !== 0x21) return false;
  const lines = new TextDecoder().decode(head).split("\n");
  return lines.length > 2 && lines[1].startsWith(PLACEHOLDER);
}

/**
 * The executable substitute for `path` (its realpath `real`, run with `args` in `env`): null when the table has
 * none, else the package to run ({ pkg, version, bin | runner, versionText: what --version prints; pkgs: the packages
 * to try in order, an entry's use when it names more than one, pkg the first; dropEnv as scriptSubstitute's; for a wasm
 * program, { pkg, version, pins, wasm: its file in the package, memoryMB, runner: node:wasi's }, no versionText) or why
 * not ({ reason }). An entry with optOut does not apply when that variable is "0" in env (applies()).
 */
export function execSubstitute(path, real, fs, args = [], env = {}) {
  for (const t of EXEC) {
    if (!applies(t, env)) continue;
    const hit = t.test.test(path) ? path : t.test.test(real) ? real : null;
    if (!hit) continue;
    // (an entry's own version: another program's build, whose --version is its own)
    let version = t.version;
    if (!version) try { version = JSON.parse(fs.text(t.pkg(hit)) ?? "null")?.version; } catch {}
    if (!version) return { reason: "no version for " + hit };
    const pkgs = [].concat(t.use);
    const arg = t.guest && args.slice(1).find((a) => t.guest.test(a));
    if (arg) return { reason: arg + " (" + pkgs.join(", ") + ")" };
    if (t.wasm) return { pkg: pkgs[0], pkgs, version, pins: t.pins, wasm: t.wasm, memoryMB: t.memoryMB, runner: RUNNERS.WASIP1 };
    return { pkg: pkgs[0], pkgs, version, bin: t.bin, runner: t.runner && RUNNERS[t.runner], versionText: (t.versionText ?? String)(version), ...(t.dropEnv ? { dropEnv: t.dropEnv } : {}) };
  }
  return null;
}

// Fetches <pkg>@<version> into <cache>/<pkg>@<version>: node -e FETCH <pkg> <version> <cache> <registry> [<skip>]
// [<pins>].
// Runs as a host node child (its sockets go through the net Worker, the guest's egress rules); exits 0 when the
// directory is there, 2 when the registry has no such package or version (then <cache>/<pkg>@<version>.none is
// written), else 1 with the reason on stderr. The package's dependencies (and required peers) not bundled in its
// tarball are installed into its node_modules as npm would lay them out (napi-rs wasm builds need @napi-rs/wasm-runtime
// and emnapi), from the same registry, each tarball's sha512 integrity checked; skip: dependencies left out
// (comma-separated names: what the caller provides itself; a scope's: @scope/*), and always the type declarations
// (@types/*: a substitute runs, it is not compiled; @rollup/wasm-node's @types/estree was two more requests of the
// registry, about 0.45 s of a cold pod's vite start in Safari); pins (JSON, { name: [version, integrity] }): every
// package of the install, the package too, is that version with that sha512 (PASSWORD_HASH's), else the fetch
// fails.
// Unpacked into a temporary directory first, renamed at the end: a process that finds the directory finds all of it.
function fetchPackage(npmLib) {
  const [pkg, version, cache, registry, skip = "", pinned = ""] = process.argv.slice(1);
  const pins = pinned ? JSON.parse(pinned) : null;
  const fs = require("fs"), path = require("path");
  const { NotFound, metadata, unpack, install } = npmLib(require, registry, skip ? skip + ",@types/*" : "@types/*", pins);
  (async () => {
    const dir = path.join(cache, pkg + "@" + version);
    if (fs.existsSync(path.join(dir, "package.json"))) return;
    // The cache is in the user's project: keep it out of git (.webpod/cache/.gitignore, once).
    fs.mkdirSync(cache, { recursive: true });
    try { fs.writeFileSync(path.join(path.dirname(cache), ".gitignore"), "*\n", { flag: "wx" }); } catch {}
    let meta;
    try {
      meta = await metadata(pkg, version);
    } catch (e) {
      if (!(e instanceof NotFound)) throw e;
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      fs.writeFileSync(dir + ".none", e.message + "\n");
      process.stderr.write("webpod: " + e.message + "\n");
      process.exitCode = 2;
      return;
    }
    const tmp = dir + ".tmp-" + process.pid;
    fs.rmSync(tmp, { recursive: true, force: true });
    try {
      await unpack(meta, tmp);
      await install(tmp);
    } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); throw e; }
    try { fs.renameSync(tmp, dir); } catch (e) { fs.rmSync(tmp, { recursive: true, force: true }); if (!fs.existsSync(path.join(dir, "package.json"))) throw e; }
  })().catch((e) => { process.stderr.write("webpod: " + (e && e.message || e) + "\n"); process.exitCode = 1; });
}

// The registry client both FETCH and wpm (src/tools/) run: one function, so that each carries its source (FETCH
// as node -e, wpm as lib/npm.cjs, scripts/build.mjs). npmLib(require, registry, skip, pins) -> { NotFound, get,
// metadata, unpack, install, satisfies, pick }; its sockets are the process's (on the host: the net Worker's).
export function npmLib(require, registry, skip = "", pins = null) {
  const https = require("https"), http = require("http"), crypto = require("crypto"), zlib = require("zlib"), fs = require("fs"), path = require("path");
  class NotFound extends Error {}
  const get = (url, accept, n = 0) => new Promise((resolve, reject) => {
    (url.startsWith("https:") ? https : http).get(url, { headers: { accept } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && n < 5) { res.resume(); return resolve(get(new URL(res.headers.location, url).href, accept, n + 1)); }
      // (its reason too: the pod's network says there why it could not reach the registry)
      if (res.statusCode !== 200) { res.resume(); return reject(new (res.statusCode === 404 ? NotFound : Error)(url + ": HTTP " + res.statusCode + (res.statusMessage ? " " + res.statusMessage : ""))); }
      const parts = [];
      res.on("data", (d) => parts.push(d)).on("end", () => resolve(Buffer.concat(parts))).on("error", reject);
    }).on("error", reject);
  });
  const octal = (b, o, n) => parseInt(b.toString("latin1", o, o + n).replace(/\0.*$/, "").trim() || "0", 8);
  const str = (b, o, n) => b.toString("utf8", o, o + n).replace(/\0.*$/, "");
  const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
  const sha512 = (b) => "sha512-" + crypto.createHash("sha512").update(b).digest("base64");
  // A version's metadata (<registry>/<name>/<version or dist-tag>).
  const metadata = async (name, spec) => JSON.parse(await get(registry.replace(/\/$/, "") + "/" + name.replace("/", "%2f") + "/" + spec, "application/json"));
  // A version's tarball (opt.tgz, else the registry's), integrity checked (and against opt.integrity when given), unpacked
  // into dir: files and directories, nothing outside dir, at most opt.max bytes of files. Returns the bytes written.
  const unpack = async (meta, dir, opt = {}) => {
    const { tarball, integrity } = meta.dist ?? {};
    if (!tarball || !/^sha512-/.test(integrity ?? "")) throw new Error(meta.name + "@" + meta.version + ": no tarball or sha512 integrity in the registry metadata");
    if (opt.integrity && opt.integrity !== integrity) throw new Error(meta.name + "@" + meta.version + ": the registry's integrity is " + integrity + ", not the expected " + opt.integrity);
    const tgz = opt.tgz ?? await get(tarball, "application/octet-stream");
    if (sha512(tgz) !== integrity) throw new Error(tarball + ": integrity mismatch");
    if (pins && (pins[meta.name]?.[0] !== meta.version || pins[meta.name][1] !== integrity)) throw new Error(meta.name + "@" + meta.version + " (" + integrity + "): not the pinned " + (pins[meta.name]?.join(" ") ?? "package"));
    // At most the limit (2 GiB without one) and its headers: a small gzip can unpack to gigabytes.
    const limit = Math.min(opt.max ?? 2 ** 31, 2 ** 31), about = (meta.version ? meta.name + "@" + meta.version : meta.name);
    let tar;
    try { tar = zlib.gunzipSync(tgz, { maxOutputLength: limit + 2 ** 24 }); } catch (e) {
      if (e && (e.code === "ERR_BUFFER_TOO_LARGE" || e instanceof RangeError)) throw new Error(about + " unpacks to more than " + limit + " bytes");
      throw e;
    }
    let longName = null, total = 0;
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
      if (!rel || rel.startsWith("/") || rel.split("/").includes("..")) continue;
      const to = path.join(dir, rel);
      if (type === "5") { fs.mkdirSync(to, { recursive: true }); continue; }
      if ((total += size) > limit) throw new Error(about + " unpacks to more than " + limit + " bytes");
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, body, { mode: (octal(h, 100, 8) & 0o111) ? 0o755 : 0o644 });
    }
    if (!fs.existsSync(path.join(dir, "package.json"))) throw new Error(tarball + ": no package.json in the tarball");
    return total;
  };
  // semver ranges as npm reads them (||, hyphen ranges, ^ ~ x and comparators); a prerelease only satisfies a set
  // with a comparator on the same major.minor.patch that has one too.
  const parse = (v) => { const m = /^\s*[v=]?\s*(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\s*$/.exec(v); return m && { n: [+m[1], +m[2], +m[3]], pre: m[4] ? m[4].split(".") : [] }; };
  const cmp = (a, b) => {
    for (let i = 0; i < 3; i++) if (a.n[i] !== b.n[i]) return a.n[i] - b.n[i];
    if (!a.pre.length || !b.pre.length) return b.pre.length - a.pre.length;
    for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
      const x = a.pre[i], y = b.pre[i];
      if (x === undefined) return -1;
      if (y === undefined) return 1;
      if (x === y) continue;
      const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
      return nx && ny ? x - y : nx ? -1 : ny ? 1 : x < y ? -1 : 1;
    }
    return 0;
  };
  const V = (M, m, p, pre = []) => ({ n: [M, m, p], pre });
  // A partial version (1, 1.2, 1.x, *): its numbers, and how many are given.
  const partial = (s) => { const m = /^[v=]?(\d+|[xX*])?(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s); if (!m) return null; const p = [m[1], m[2], m[3]]; const k = p.findIndex((x) => x === undefined || /[xX*]/.test(x)); const given = k < 0 ? 3 : k; return { n: p.map((x, i) => (i < given ? +x : 0)), given, pre: m[4] && given === 3 ? m[4].split(".") : [] }; };
  const comparators = (tok) => {
    const m = /^(<=|>=|<|>|=|\^|~>?)?\s*(.*)$/.exec(tok), op = m[1] ?? "", p = partial(m[2]);
    if (!p) throw new Error("unsupported version range " + tok);
    const [M, mi, pa] = p.n, lo = V(M, mi, pa, p.pre), any = [];
    if (p.given === 0) return op === "<" || op === ">" ? [[op, V(0, 0, 0)], ["<", V(0, 0, 0, ["0"])]] : any;
    const next = (k) => (k === 0 ? V(M + 1, 0, 0, ["0"]) : k === 1 ? V(M, mi + 1, 0, ["0"]) : V(M, mi, pa + 1, ["0"]));
    if (op === "^") return [[">=", lo], ["<", next(M > 0 || p.given === 1 ? 0 : mi > 0 || p.given === 2 ? 1 : 2), true]];
    if (op === "~" || op === "~>") return [[">=", lo], ["<", next(p.given === 1 ? 0 : 1), true]];
    if (op === "" || op === "=") return p.given === 3 ? [["=", lo]] : [[">=", lo], ["<", next(p.given - 1), true]];
    if (op === ">") return p.given === 3 ? [[">", lo]] : [[">=", next(p.given - 1)]];
    if (op === "<=") return p.given === 3 ? [["<=", lo]] : [["<", next(p.given - 1), true]];
    return [[op, lo]];
  };
  const sets = (range) => range.split("||").map((r) => {
    r = r.trim().replace(/(<=|>=|<|>|=|\^|~>?)\s+/g, "$1");
    const hy = /^(\S+)\s+-\s+(\S+)$/.exec(r);
    const toks = hy ? [">=" + hy[1], "<=" + hy[2]] : r.split(/\s+/).filter(Boolean);
    return toks.flatMap(comparators);
  });
  const test = { "=": (c) => c === 0, ">": (c) => c > 0, ">=": (c) => c >= 0, "<": (c) => c < 0, "<=": (c) => c <= 0 };
  const satisfies = (version, range) => {
    const v = parse(version);
    if (!v) return false;
    if (range === "" || range === "latest") range = "*";
    return sets(range).some((set) => set.every(([op, c]) => test[op](cmp(v, c))) &&
      (!v.pre.length || set.some(([, c, synthetic]) => !synthetic && c.pre.length && c.n.every((x, i) => x === v.n[i]))));
  };
  const packuments = new Map();
  const packument = (name) => {
    if (!packuments.has(name)) packuments.set(name, get(registry.replace(/\/$/, "") + "/" + name.replace("/", "%2f"), "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8").then((b) => JSON.parse(b)));
    return packuments.get(name);
  };
  // The version npm would pick: the latest tag when it satisfies the range, else the highest that does.
  const pick = async (name, range) => {
    const doc = await packument(name), latest = doc["dist-tags"]?.latest;
    if (pins) {
      const v = pins[name]?.[0];
      if (!v || !doc.versions?.[v] || !satisfies(v, range)) throw new Error(name + "@" + range + ": not pinned" + (v ? " (" + v + ")" : ""));
      return doc.versions[v];
    }
    if (doc.versions?.[range]) return doc.versions[range];
    if (latest && satisfies(latest, range)) return doc.versions[latest];
    const best = Object.keys(doc.versions ?? {}).filter((v) => satisfies(v, range)).sort((a, b) => cmp(parse(b), parse(a)))[0];
    if (!best) throw new Error(name + "@" + range + ": no matching version in the registry");
    return doc.versions[best];
  };
  // node's lookup from dir up to root: the package.json of name, or null.
  const lookup = (dir, name, root) => {
    for (let d = dir; ; d = path.dirname(d)) {
      const pj = readJson(path.join(d, "node_modules", name, "package.json"));
      if (pj) return pj;
      if (d === root || !d.startsWith(root)) return null;
    }
  };
  // (skip's names, and its @scope/* entries)
  const skips = skip.split(",").filter(Boolean);
  const skipped = (name) => skips.some((s) => s === name || (s.endsWith("/*") && name.startsWith(s.slice(0, -1))));
  const install = async (root) => {
    const queue = [root];
    while (queue.length) {
      const at = queue.shift(), pj = readJson(path.join(at, "package.json"));
      const optionalPeer = (n) => pj.peerDependenciesMeta?.[n]?.optional;
      const deps = { ...Object.fromEntries(Object.entries(pj.peerDependencies ?? {}).filter(([n]) => !optionalPeer(n))), ...pj.dependencies };
      for (const [name, range] of Object.entries(deps)) {
        if (pj.optionalDependencies?.[name] || skipped(name)) continue;
        const there = lookup(at, name, root);
        // A peer is whatever the tree has (npm warns and goes on); a dependency must satisfy its range.
        if (there && (!pj.dependencies?.[name] || satisfies(there.version, range))) continue;
        const meta = await pick(name, range);
        const top = path.join(root, "node_modules", name);
        const to = fs.existsSync(top) ? path.join(at, "node_modules", name) : top;
        await unpack(meta, to);
        queue.push(to);
      }
    }
  };
  return { NotFound, get, sha512, metadata, unpack, install, satisfies, pick };
}
export const FETCH = "(" + fetchPackage.toString() + ")(" + npmLib.toString() + ")";
