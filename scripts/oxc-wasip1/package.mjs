// The package.json and README of @webpodjs/<app>-binding-wasm32-wasi (build.sh), and its loader's WASI environment:
//   node package.mjs <oxlint|oxfmt> <dir> <version> <tag> <commit> <rustc> <dependencies JSON> <webpod commit>
import { readFileSync, writeFileSync } from "node:fs";
const [app, dir, version, tag, commit, rustc, deps, webpod] = process.argv.slice(2);
const name = "@webpodjs/" + app + "-binding-wasm32-wasi";
const script = "https://github.com/mirrorange/webpod/blob/" + webpod + "/scripts/oxc-wasip1/";
// The loader gives the wasm the process's working directory as PWD (a WASI process starts in "/"; the patched
// binding changes to it).
const loader = dir + "/" + app + ".wasi.cjs";
const env = "const __wasi = new __nodeWASI({\n  version: 'preview1',\n  env: process.env,";
let src = readFileSync(loader, "utf8");
if (!src.includes(env)) throw new Error(loader + ": no WASI constructor as expected");
writeFileSync(loader, src.replace(env, "const __wasi = new __nodeWASI({\n  version: 'preview1',\n  env: { ...process.env, PWD: process.cwd() },"));
const pj = {
  name,
  version,
  description: app + " " + version + "'s napi binding built for wasm32-wasip1-threads from oxc's " + tag + ", with webpod's WASI patches",
  license: "MIT",
  repository: { type: "git", url: "git+https://github.com/mirrorange/webpod.git", directory: "scripts/oxc-wasip1" },
  main: app + ".wasi.cjs",
  browser: app + ".wasi-browser.js",
  files: [app + ".wasi.cjs", app + ".wasi-browser.js", app + ".wasm32-wasi.wasm", "wasi-worker.mjs", "wasi-worker-browser.mjs", "LICENSE", "THIRD-PARTY-LICENSE"],
  dependencies: JSON.parse(deps),
  oxc: { repository: "https://github.com/oxc-project/oxc", tag, commit, rustc, target: "wasm32-wasip1-threads" },
  webpod: { commit: webpod, script: script + "build.sh", patches: [script + "oxc.patch", script + "ignore.patch"] },
  publishConfig: { access: "public" },
};
writeFileSync(dir + "/package.json", JSON.stringify(pj, null, 2) + "\n");
writeFileSync(dir + "/README.md", [
  "# " + name,
  "",
  app + " " + version + "'s napi binding (`@" + app + "/binding`) built for wasm32-wasip1-threads: oxc publishes native",
  "bindings only. webpod's host mode loads it in place of `@" + app + "/binding-<platform>`.",
  "",
  "- Source: oxc's tag `" + tag + "` (https://github.com/oxc-project/oxc, commit " + commit + "), with webpod's patches",
  "  (" + script + "): the library only, the working directory from `PWD`, no symbolic links followed on WASI, and the",
  "  ignore crate's directory entries on WASI.",
  "- Build: " + script + "build.sh, " + rustc + ", napi-rs's CLI and emnapi of oxc's catalog, `--cfg tokio_unstable`.",
  "- License: MIT. oxc is Copyright (c) VoidZero Inc. & Contributors and Boshen (LICENSE: oxc's own;",
  "  THIRD-PARTY-LICENSE: oxc's, the licenses of the code it took from other projects, which this build has too).",
  "",
  "Unlike oxc's native builds: no JS plugins (oxc supports them on 64-bit platforms only), and a directory's symbolic",
  "links are not followed.",
  "",
].join("\n"));
