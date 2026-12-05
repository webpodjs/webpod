// An ES module for a Web Worker of this process: its static imports (import ... from, export ... from, import "x")
// resolved as node would for import (relative paths, node_modules packages with their "exports" import / default
// conditions, else module / main) and each linked as a blob: URL (ctx.host.blobModule), once per file. Returns the
// entry's source (entry) or URL. The thread scripts of napi-rs packages import @napi-rs/wasm-runtime (and through it
// emnapi, @tybys/wasm-util and memfs's browser build); rolldown's is one self-contained file. builtins: the URLs of
// the node builtins the graph may import (a light thread's node:worker_threads, impl-worker.js); any other is an error.
import { esmScan } from "./acf-scan.js";
import { esmCompat } from "./compat.js";
const linked = new Map();
export function linkModule(ctx, file, readText, readJson, entry = false, stack = [], builtins = null) {
  if (!entry && linked.has(file)) return linked.get(file);
  if (stack.includes(file)) throw new Error("import cycle through " + file);
  const isFile = (p) => { try { return !ctx.host.vfs.stat(p, true).isDir; } catch { return false; } };
  const dirOf = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
  const norm = (p) => { const out = []; for (const c of p.split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); } return "/" + out.join("/"); };
  const withExt = (p) => [p, p + ".js", p + ".mjs", p + "/index.js", p + "/index.mjs"].find(isFile);
  const conditions = (t) => {
    if (typeof t === "string") return t;
    if (Array.isArray(t)) { for (const x of t) { const r = conditions(x); if (r) return r; } return null; }
    if (t && typeof t === "object") for (const [k, v] of Object.entries(t)) if (k === "import" || k === "default") { const r = conditions(v); if (r) return r; }
    return null;
  };
  const resolve = (spec, from) => {
    if (spec.startsWith("./") || spec.startsWith("../") || spec.startsWith("/")) return withExt(norm(spec.startsWith("/") ? spec : dirOf(from) + "/" + spec));
    const m = /^((?:@[^/]+\/)?[^/]+)(\/.*)?$/.exec(spec);
    if (!m) return null;
    for (let d = dirOf(from); ; d = dirOf(d)) {
      const at = (d === "/" ? "" : d) + "/node_modules/" + m[1], pj = readJson(at + "/package.json");
      if (pj) {
        const sub = "." + (m[2] ?? "");
        if (pj.exports !== undefined) {
          const ex = typeof pj.exports === "string" || Array.isArray(pj.exports) || !Object.keys(pj.exports).some((k) => k.startsWith(".")) ? { ".": pj.exports } : pj.exports;
          const t = conditions(ex[sub]);
          return t ? withExt(norm(at + "/" + t)) : null;
        }
        return withExt(norm(at + "/" + (m[2] ? m[2].slice(1) : pj.module ?? pj.main ?? "index.js")));
      }
      if (d === "/") return null;
    }
  };
  // The import specifiers' positions from the ES module scan (acf-scan.js esmScan), else node's own acorn (a
  // bundle's text can look like an import statement); a file without a line that starts with import or export has none
  // (rolldown's 1 MB script: no 200 ms parse).
  // (with compat.js's ESM_COMPAT edits, as impl-esm.js has a module: @pnpm/wasm's thread script)
  let src = esmCompat(file, readText(file), ctx.host?.env, ctx.trace);
  const scanned = () => esmScan(src)?.sources.map(([start, end, value]) => ({ start, end, value }));
  const sources = !/^[ \t]*(?:import|export)\b/m.test(src) ? [] : scanned() ?? ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn")
    .parse(src, { ecmaVersion: "latest", sourceType: "module" }).body
    .filter((n) => (n.type === "ImportDeclaration" || n.type === "ExportAllDeclaration" || n.type === "ExportNamedDeclaration") && n.source)
    .map((n) => n.source);
  for (const n of sources.reverse()) {
    const builtin = builtins && (n.value.startsWith("node:") || ctx.requireBuiltin("module").isBuiltin(n.value));
    if (builtin && !builtins[n.value.replace(/^node:/, "")]) throw new Error(file + " imports node's " + n.value);
    const to = builtin ? null : resolve(n.value, file);
    if (!builtin && !to) throw new Error("cannot resolve " + n.value + " from " + file);
    src = src.slice(0, n.start) + JSON.stringify(builtin ? builtins[n.value.replace(/^node:/, "")] : linkModule(ctx, to, readText, readJson, false, [...stack, file], builtins)) + src.slice(n.end);
  }
  if (entry) return src;
  const url = ctx.host.blobModule(src);
  linked.set(file, url);
  return url;
}
