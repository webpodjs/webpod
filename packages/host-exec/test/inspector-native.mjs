// The host inspector's instrumentation (src/inspector/instrument.js) on native node, to check that instrumented
// sources behave as the originals:   node --import packages/host-exec/test/inspector-native.mjs app.js
// Every CommonJS and ES module from a file is instrumented and runs on src/inspector/runtime.js (no debugger: nothing
// pauses). INSPECT_ONLY / INSPECT_NOT=<regex>: the URLs instrumented (or not), to bisect; INSPECT_NATIVE_STATS=1: how
// many at exit, and the ones that failed to instrument.
import { createRequire, registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { instrument } from "../src/inspector/instrument.js";
import { createRuntime } from "../src/inspector/runtime.js";

const { version } = createRequire(import.meta.url)("../node-version.json");
const nodeSrc = process.env.NODE_SRC || join(process.env.WEBPOD_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "webpod"), "node-src", "v" + version);
const acorn = await import(join(nodeSrc, "deps/acorn/acorn/dist/acorn.mjs"));
const rt = createRuntime();
globalThis.__wp_inspector_native = rt;
let n = 0, sid = 0;
const failed = [];
const CJS_PARAMS = ["exports", "require", "module", "__filename", "__dirname"];
registerHooks({
  load(url, context, nextLoad) {
    const r = nextLoad(url, context);
    if (!url.startsWith("file:") || !(r.format === "commonjs" || r.format === "module" || (r.format == null && /\.c?js$/.test(url)))) return r;
    if (r.source == null) r.source = readFileSync(new URL(url));
    if (process.env.INSPECT_ONLY && !new RegExp(process.env.INSPECT_ONLY).test(url)) return r;
    if (process.env.INSPECT_NOT && new RegExp(process.env.INSPECT_NOT).test(url)) return r;
    const src = typeof r.source === "string" ? r.source : Buffer.from(r.source).toString("utf8");
    const kind = r.format === "module" ? "module" : "function";
    let out;
    try {
      const id = ++sid;
      out = instrument(src, { parse: acorn.parse, sid: id, kind, params: kind === "function" ? CJS_PARAMS : [], frames: process.env.INSPECT_FRAMES === "all" || (process.env.INSPECT_FRAMES !== "none" && !url.includes("/node_modules/")) });
      rt.register(id, { url, source: src, kind, fns: out.fns, locs: out.locs, blocks: out.blocks });
    } catch (e) { failed.push(url + ": " + e.message); return r; }
    n++;
    if (process.env.INSPECT_DUMP && new RegExp(process.env.INSPECT_DUMP).test(url)) process.stderr.write(out.code + "\n");
    return { ...r, source: out.code };
  },
});
process.on("exit", () => { if (process.env.INSPECT_NATIVE_STATS) process.stderr.write("inspector-native: " + n + " instrumented, " + failed.length + " failed\n" + failed.join("\n") + (failed.length ? "\n" : "")); });
