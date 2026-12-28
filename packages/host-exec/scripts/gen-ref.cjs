// Regenerates node-ref/bindings.json: the data (not the functions) of node's internal bindings and the names of
// their functions, as dumped by the real node of node-version.json; our bindings follow it (src/bindings.js).
// Run on exactly that node: npm run gen-ref (node --expose-internals scripts/gen-ref.cjs).
const { readFileSync, writeFileSync, mkdirSync } = require("fs");
const { join } = require("path");
const pin = JSON.parse(readFileSync(join(__dirname, "../node-version.json"), "utf8"));
if (process.version !== "v" + pin.version) {
  console.error("gen-ref: this is node " + process.version + ", node-version.json pins v" + pin.version + " (the image's node)");
  process.exit(1);
}
const { internalBinding } = require("internal/test/binding");
const names = "async_context_frame async_wrap blob block_list buffer builtins cares_wrap cjs_lexer config constants contextify credentials crypto diagnostics_channel encoding_binding errors fs fs_dir fs_event_wrap heap_utils http2 http_parser icu inspector internal_only_v8 ipc_serdes js_stream locks messaging mksnapshot module_wrap modules options os performance permission pipe_wrap process_methods process_wrap profiler report serdes signal_wrap spawn_sync stream_pipe stream_wrap string_decoder symbols task_queue tcp_wrap timers tls_wrap trace_events tty_wrap types udp_wrap url url_pattern util uv v8 wasm_web_api worker zlib".split(" ");
const plain = (v, depth = 0) => {
  if (v === null || ["number", "string", "boolean"].includes(typeof v)) return true;
  if (typeof v === "bigint" || typeof v === "function" || typeof v === "symbol" || depth > 4) return false;
  if (ArrayBuffer.isView(v)) return false;
  if (Array.isArray(v)) return v.every((x) => plain(x, depth + 1));
  const p = Object.getPrototypeOf(v);
  return (p === Object.prototype || p === null) && Object.values(v).every((x) => plain(x, depth + 1));
};
const out = {};
for (const n of names) {
  let b;
  try { b = internalBinding(n); } catch (e) { out[n] = { error: String(e) }; continue; }
  const data = {}, fns = [], other = {};
  for (const k of Object.getOwnPropertyNames(b)) {
    let v; try { v = b[k]; } catch { continue; }
    if (typeof v === "function") fns.push(k);
    else if (plain(v)) data[k] = v;
    else if (ArrayBuffer.isView(v)) other[k] = { typed: v.constructor.name, length: v.length };
    else other[k] = { kind: Object.prototype.toString.call(v), keys: v && typeof v === "object" ? Object.getOwnPropertyNames(v).slice(0, 50) : [] };
  }
  if (n === "builtins") { delete data.natives; delete data.builtinIds; } // ours come from the lib bundle
  out[n] = { data, fns, other };
}
out.uv.errmap = [...internalBinding("uv").getErrorMap()];
const o = internalBinding("options");
out.options.cli = Object.fromEntries([...o.getCLIOptionsValues ? Object.entries(o.getCLIOptionsValues()) : []]);
// (this script runs with --expose-internals: node's default is without)
Object.assign(out.options.cli, { "--expose-internals": false, "--no-expose-internals": true });
try { const info = o.getCLIOptionsInfo(); out.options.info = { options: [...info.options].map(([k, v]) => [k, v]), aliases: [...info.aliases] }; } catch (e) { out.options.infoError = String(e); }
out.options.embedder = o.getEmbedderOptions?.();
out.process = { versions: process.versions, release: process.release, features: process.features, config: process.config, arch: process.arch, platform: process.platform };
mkdirSync(join(__dirname, "../node-ref"), { recursive: true });
writeFileSync(join(__dirname, "../node-ref/bindings.json"), JSON.stringify(out, null, 1) + "\n");
console.log("wrote node-ref/bindings.json (node " + process.version + ")");
