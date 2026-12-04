// The package of a tool (scripts/tools/build.sh): package.json and README.md from its tool.json, then npm pack.
//   node pack.mjs <tool dir> <package dir> <out dir>
// The package dir has what the tool's build.sh put there (bin/, licenses/); the tarball goes to <out dir>, its sha256
// into <out dir>/SHA256SUMS.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const [toolDir, pkg, out] = process.argv.slice(2);
const tool = JSON.parse(readFileSync(join(toolDir, "tool.json"), "utf8"));
const name = "@webpodjs/tool-" + tool.name;
const version = tool.version + "-wp." + tool.revision;
const fail = (m) => { console.error("pack " + tool.name + ": " + m); process.exit(1); };
// (npm takes semver alone: MAJOR.MINOR.PATCH, a tool.json version of two parts, pandoc's 3.14, is 3.14.0)
if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(\.(0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/.test(version)) fail("version " + version + " is not semver (MAJOR.MINOR.PATCH): npm would not take it");

for (const [cmd, c] of Object.entries(tool.webpod.commands)) for (const f of [c.wasm, c.main]) if (f && !existsSync(join(pkg, f))) fail("command " + cmd + ": no " + f);
// A package of upstream's build as it is (toolchain "none": Pyodide's npm release), with webpod's runtime: no wasi-sdk.
const prebuilt = tool.toolchain === "none";
if (!existsSync(join(pkg, "licenses")) || !readdirSync(join(pkg, "licenses")).length) fail("no licenses/");

const git = (...a) => { try { return execFileSync("git", ["-C", toolDir, ...a], { encoding: "utf8" }).trim(); } catch { return null; } };
const commit = process.env.WEBPOD_COMMIT ?? git("rev-parse", "HEAD") ?? "unknown";
const dirty = !process.env.WEBPOD_COMMIT && git("status", "--porcelain", "--", ".") ? "-dirty" : "";
const repo = "https://github.com/mirrorange/webpod";
const script = repo + "/tree/" + commit + "/scripts/tools/" + basename(toolDir);
// (a Haskell tool, tool.ghc: GHC's WebAssembly backend and cabal-install, common/toolchain.sh's setup_ghc_wasm)
const toolchain = prebuilt ? {} : tool.ghc ? { ghc: process.env.GHC_WASM_VERSION, cabal: process.env.CABAL_VERSION } : { "wasi-sdk": process.env.WASI_SDK_VERSION, ...(tool.rust ? { rust: process.env.RUST_TOOLCHAIN } : {}), ...(tool.wasmtime ? { wasmtime: process.env.WASMTIME_VERSION } : {}) };
const src = tool.source.npm ? "npm's " + tool.source.npm + ", " + tool.source.url + " (sha256 " + tool.source.sha256 + ", the registry's integrity " + tool.source.integrity + "; its source " + tool.source.git + ", tag `" + tool.source.tag + "`)" : tool.source.git ? tool.source.git + ", tag `" + tool.source.tag + "` (commit " + tool.source.commit + ")" : tool.source.url + " (sha256 " + tool.source.sha256 + ")";

// What of webpod's the recipe builds with: wasi-sdk (Rust's builds too), common/'s crt-cwd.c (Rust's link it),
// webpod-posix.c (with common/include's declarations, webpod-posix-ext.c too); and whether the package has a wasm of
// its own build (bin/: not so a package of an upstream's WebAssembly build as it is).
const recipe = readFileSync(join(toolDir, "build.sh"), "utf8");
const wasiSdk = /WASI_|setup_rust/.test(recipe), crtCwd = /CRT_CWD|setup_rust/.test(recipe);
const posix = recipe.includes("WEBPOD_POSIX"), posixExt = recipe.includes("WEBPOD_POSIX_CFLAGS"), wasixLib = recipe.includes("WEBPOD_WASIX");
const wasip1 = existsSync(join(pkg, "bin")) && readdirSync(join(pkg, "bin")).some((f) => f.endsWith(".wasm"));
const common = [crtCwd && "`crt-cwd.c`: the working directory from `PWD`", wasixLib && "`webpod-wasix-*.c` and `wasix-include/`:\n  wasix-lite's pipes, signals and processes", posix && (posixExt ? "`webpod-posix.c`, `webpod-posix-ext.c`\n  and `include/`: what wasi-libc lacks" : "`webpod-posix.c`: what wasi-libc lacks")].filter(Boolean);
const patches = readdirSync(toolDir).filter((f) => f.endsWith(".patch")).sort();
// The package's complete source (common/toolchain.sh's source_tar: the upstream files as fetched, the recipe, this
// SOURCES.md), as the tool sources repository has it (webpod.source).
const sources = "https://github.com/mirrorange/webpod-tool-sources/tree/main/" + tool.name + "/" + version;
const sourceTar = name.slice(1).replace("/", "-") + "-" + version + "-source.tar";
const pj = {
  name,
  version,
  description: tool.title + " " + tool.version + ", " + tool.summary + (wasip1 ? ", built for wasm32-wasip1" : "") + " (webpod's tool package)",
  license: tool.license,
  homepage: tool.homepage,
  repository: { type: "git", url: "git+" + repo + ".git", directory: "scripts/tools/" + basename(toolDir) },
  keywords: prebuilt ? ["webpod", "wasm", tool.name] : ["webpod", "wasi", "wasm", tool.name],
  // (what else the build put in the package's directory, lib/ or share/, after bin/)
  files: ["bin", ...readdirSync(pkg).filter((n) => !["bin", "licenses", "README.md", "SOURCES.md", "package.json"].includes(n)).sort(), "licenses", "README.md", "SOURCES.md"],
  webpod: { ...tool.webpod, source: sources },
  upstream: { name: tool.upstream ?? tool.name, version: tool.version, source: tool.source, ...(tool.bundles ? { bundles: tool.bundles } : {}) },
  build: { webpod: commit + dirty, script, toolchain },
  publishConfig: { access: "public", tag: "latest" },
};
writeFileSync(join(pkg, "package.json"), JSON.stringify(pj, null, 2) + "\n");

const cmds = Object.keys(tool.webpod.commands);
// (the wasm of a node program's package: its files of 1 MB and more)
const big = (d) => readdirSync(join(pkg, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? big(join(d, e.name)) : statSync(join(pkg, d, e.name)).size >= 1 << 20 ? [join(d, e.name)] : []));
const wasms = prebuilt ? big(".").map((f) => f.replace(/^\.\//, "")).sort() : [...new Set(Object.values(tool.webpod.commands).map((c) => c.wasm).filter(Boolean))];
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex");
writeFileSync(join(pkg, "README.md"), [
  "# " + name,
  "",
  tool.title + " " + tool.version + ", " + tool.summary + (tool.webpod.abi === "wasix-lite"
    ? ": built for wasm32-wasip1 with wasix-lite's processes (WASIX's wasix_32v1 subset) from its upstream source, for webpod's host mode."
    : tool.webpod.abi !== "node"
    ? ": built for wasm32-wasip1 from its upstream source, for webpod's host mode (and any WASI preview 1 runtime)."
    : wasip1 ? ": built for wasm32-wasip1 from its upstream source and run as a node program, for webpod's host mode (and node)."
    : ": run as a node program, for webpod's host mode (and node).") + " Upstream: " + tool.homepage + ".",
  "",
  "Commands: " + cmds.map((c) => "`" + c + "`").join(", ") + ".",
  "",
  prebuilt ? "How it differs from upstream's own:" : "How it differs from upstream's own builds" + (tool.webpod.abi === "wasix-lite" ? " (wasix-lite: WASI preview 1 with processes and signals, no sockets yet):" : wasip1 ? " (WASI preview 1 has no processes, signals or sockets):" : ":"),
  "",
  ...tool.notes.map((n) => "- " + n),
  "",
  "License: " + tool.license + " (the texts are in `licenses/`). How it was built: SOURCES.md. The `webpod` field of",
  "package.json is the manifest webpod's runner reads. Versions are `<upstream version>-wp.<n>`: n counts this recipe's",
  "builds of that version.",
  "",
].join("\n"));
writeFileSync(join(pkg, "SOURCES.md"), [
  "# Sources of " + name + "@" + version,
  "",
  "- " + tool.title + " " + tool.version + ": " + src + ".",
  ...(tool.bundles ?? []).map((b) => "- " + b.name + " " + b.version + " (" + b.license + "): " + b.source + (b.sha256 ? " (sha256 " + b.sha256 + ")" : "") + (b.note ? "; " + b.note : "") + "."),
  "- The recipe: " + script + " (`build.sh`" + (patches.length ? ", the patches " + patches.map((f) => "`" + f + "`").join(", ") : "") + ")" + (common.length ? ", with webpod's" : "."),
  ...(common.length ? ["  `scripts/tools/common/` (" + common.join("; ") + ")."] : []),
  "  Rebuild: `scripts/tools/build.sh " + basename(toolDir) + " <out>` in webpod at commit " + commit + dirty + ".",
  tool.ghc
    ? "- Toolchain: GHC " + toolchain.ghc + " for wasm32-wasi with the wasi-sdk, libffi, node and binaryen it is built with\n  (ghc-wasm-meta's bindists, github.com/haskell-wasm/ghc-wasm-bindists), cabal-install " + toolchain.cabal + " (sha256 in\n  `common/toolchain.sh`)."
    : wasiSdk
    ? "- Toolchain: wasi-sdk " + toolchain["wasi-sdk"] + " (github.com/WebAssembly/wasi-sdk, the release's linux tarball, sha256 in `common/toolchain.sh`)" + (toolchain.rust ? ", Rust " + toolchain.rust + " (rustup) for wasm32-wasip1" : "") + (toolchain.wasmtime ? ", wasmtime " + toolchain.wasmtime + " (runs the build's wasm while it builds)" : "") + "."
    : "- Toolchain: none (nothing is compiled: the upstream's WebAssembly is its release's, as it is).",
  ...wasms.map((w) => "- `" + w + "`: " + statSync(join(pkg, w)).size + " bytes, sha256 " + sha(join(pkg, w)) + "."),
  "- " + (/GPL/.test(tool.license) ? "The complete corresponding source" : "The source") + ": " + sources + ": what the recipe",
  "  fetched (the upstream sources above, as fetched; a git tag as its git archive), the recipe with its patches and",
  "  webpod's `scripts/tools/common/`, and this file (the build's `" + sourceTar + "`)" + (/GPL/.test(tool.license) ? ", there for as long as this" : "."),
  ...(/GPL/.test(tool.license) ? ["  version is on npm."] : []),
  "",
].join("\n"));

const tgz = execFileSync("npm", ["pack", "--silent", "--pack-destination", out], { cwd: pkg, encoding: "utf8" }).trim().split("\n").pop();
const sums = join(out, "SHA256SUMS");
const lines = existsSync(sums) ? readFileSync(sums, "utf8").split("\n").filter((l) => l && !l.endsWith("  " + tgz)) : [];
lines.push(sha(join(out, tgz)) + "  " + tgz);
writeFileSync(sums, lines.sort((a, b) => a.slice(66).localeCompare(b.slice(66))).join("\n") + "\n");
console.log(join(out, tgz));
