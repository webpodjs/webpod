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

for (const [cmd, c] of Object.entries(tool.webpod.commands)) for (const f of [c.wasm, c.main]) if (f && !existsSync(join(pkg, f))) fail("command " + cmd + ": no " + f);
// A package of upstream's build as it is (toolchain "none": Pyodide's npm release), with webpod's runtime: no wasi-sdk.
const prebuilt = tool.toolchain === "none";
if (!existsSync(join(pkg, "licenses")) || !readdirSync(join(pkg, "licenses")).length) fail("no licenses/");

const git = (...a) => { try { return execFileSync("git", ["-C", toolDir, ...a], { encoding: "utf8" }).trim(); } catch { return null; } };
const commit = process.env.WEBPOD_COMMIT ?? git("rev-parse", "HEAD") ?? "unknown";
const dirty = !process.env.WEBPOD_COMMIT && git("status", "--porcelain", "--", ".") ? "-dirty" : "";
const repo = "https://github.com/mirrorange/webpod";
const script = repo + "/tree/" + commit + "/scripts/tools/" + basename(toolDir);
const toolchain = prebuilt ? {} : { "wasi-sdk": process.env.WASI_SDK_VERSION, ...(tool.rust ? { rust: process.env.RUST_TOOLCHAIN } : {}), ...(tool.wasmtime ? { wasmtime: process.env.WASMTIME_VERSION } : {}) };
const src = tool.source.npm ? "npm's " + tool.source.npm + ", " + tool.source.url + " (sha256 " + tool.source.sha256 + ", the registry's integrity " + tool.source.integrity + "; its source " + tool.source.git + ", tag `" + tool.source.tag + "`)" : tool.source.git ? tool.source.git + ", tag `" + tool.source.tag + "` (commit " + tool.source.commit + ")" : tool.source.url + " (sha256 " + tool.source.sha256 + ")";

// (a build with common/include's declarations links webpod-posix-ext.c too)
const posixExt = readFileSync(join(toolDir, "build.sh"), "utf8").includes("WEBPOD_POSIX_CFLAGS");
const patches = readdirSync(toolDir).filter((f) => f.endsWith(".patch")).sort();
const sourceUrl = tool.source.npm ? tool.source.git.replace(/\.git$/, "") + "/tree/" + tool.source.tag : tool.source.git ? tool.source.git.replace(/\.git$/, "") + "/tree/" + tool.source.tag : tool.source.url;
const pj = {
  name,
  version,
  description: tool.title + " " + tool.version + ", " + tool.summary + (prebuilt ? " (webpod's tool package)" : ", built for wasm32-wasip1 (webpod's tool package)"),
  license: tool.license,
  homepage: tool.homepage,
  repository: { type: "git", url: "git+" + repo + ".git", directory: "scripts/tools/" + basename(toolDir) },
  keywords: prebuilt ? ["webpod", "wasm", tool.name] : ["webpod", "wasi", "wasm", tool.name],
  // (what else the build put in the package's directory, lib/ or share/, after bin/)
  files: ["bin", ...readdirSync(pkg).filter((n) => !["bin", "licenses", "README.md", "SOURCES.md", "package.json"].includes(n)).sort(), "licenses", "README.md", "SOURCES.md"],
  webpod: { ...tool.webpod, source: sourceUrl },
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
  ...(prebuilt ? [tool.title + " " + tool.version + ", " + tool.summary + ": upstream's build, run as a node program, for webpod's host mode (and node 22 or later). Upstream: " + tool.homepage + "."]
    : [tool.title + " " + tool.version + ", " + tool.summary + (tool.webpod.abi === "node"
    ? ": built for wasm32-wasip1 from its upstream source and run as a node program, for webpod's host mode (and node)."
    : ": built for wasm32-wasip1 from its upstream source, for webpod's host mode (and any WASI preview 1 runtime).") + " Upstream: " + tool.homepage + "."]),
  "",
  "Commands: " + cmds.map((c) => "`" + c + "`").join(", ") + ".",
  "",
  prebuilt ? "How it differs from upstream's own:" : "How it differs from upstream's own builds (WASI preview 1 has no processes, signals or sockets):",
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
  ...(tool.bundles ?? []).map((b) => "- " + b.name + " " + b.version + " (" + b.license + "): " + b.source + (b.sha256 ? " (sha256 " + b.sha256 + ")" : "") + "."),
  "- The recipe: " + script + " (`build.sh`" + (patches.length ? ", the patches " + patches.map((f) => "`" + f + "`").join(", ") : "") + (prebuilt ? ", `src/`)." : "), with webpod's"),
  ...(prebuilt ? [] : posixExt ? ["  `scripts/tools/common/` (`crt-cwd.c`: the working directory from `PWD`; `webpod-posix.c`, `webpod-posix-ext.c`",
    "  and `include/`: what wasi-libc lacks)."] : ["  `scripts/tools/common/` (`crt-cwd.c`: the working directory from `PWD`; `webpod-posix.c`: what wasi-libc lacks)."]),
  "  Rebuild: `scripts/tools/build.sh " + basename(toolDir) + " <out>` in webpod at commit " + commit + dirty + ".",
  prebuilt ? "- Toolchain: none (upstream's files as they are, and webpod's runtime: `src/` of the recipe)." : "- Toolchain: wasi-sdk " + toolchain["wasi-sdk"] + " (github.com/WebAssembly/wasi-sdk, the release's linux tarball, sha256 in `common/toolchain.sh`)" + (toolchain.rust ? ", Rust " + toolchain.rust + " (rustup) for wasm32-wasip1" : "") + (toolchain.wasmtime ? ", wasmtime " + toolchain.wasmtime + " (runs the build's wasm while it builds)" : "") + ".",
  ...wasms.map((w) => "- `" + w + "`: " + statSync(join(pkg, w)).size + " bytes, sha256 " + sha(join(pkg, w)) + "."),
  ...(/GPL/.test(tool.license) ? ["- The complete source: `" + name.slice(1).replace("/", "-") + "-" + version + "-source.tar` (the upstream tarballs above",
    "  and the recipe), made by the same build; it comes with every release of this package (scripts/tools/README.md)."] : []),
  "",
].join("\n"));

const tgz = execFileSync("npm", ["pack", "--silent", "--pack-destination", out], { cwd: pkg, encoding: "utf8" }).trim().split("\n").pop();
const sums = join(out, "SHA256SUMS");
const lines = existsSync(sums) ? readFileSync(sums, "utf8").split("\n").filter((l) => l && !l.endsWith("  " + tgz)) : [];
lines.push(sha(join(out, tgz)) + "  " + tgz);
writeFileSync(sums, lines.sort((a, b) => a.slice(66).localeCompare(b.slice(66))).join("\n") + "\n");
console.log(join(out, tgz));
