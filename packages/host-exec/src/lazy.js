// The parts of host-node.js a process loads when it first needs one: dist/host-node-<name>.js (scripts/build.mjs
// CHUNKS: pako, coverage, prisma's engine script and the bindings process.dlopen loads), a third of what a Worker would
// otherwise parse at its start. A chunk is a function of what its source file imports, which returns what it exports;
// evaluated in the global scope, it sees no other name of host-node.js (the build checks that it uses none). The page
// gives a Worker the text (an asset of the controller's: the Worker fetches nothing, connect-src 'none'), the SDK's
// controller fetches it once for the page, next to the Worker as host-node.js, and ahead once the pod is idle.
import { evaluateAs } from "./stack-trace.js";

// (name) -> { text, url }: worker.js's, at boot; it throws, naming the file and its URL, when the page has not got it.
let chunkHost = null;
export function setChunkHost(f) {
  chunkHost = f;
}
// What each chunk imports, from host-node.js's scope: { name: () => ({ ...imports }) } (scripts/build.mjs puts it
// here).
const CHUNK_IMPORTS = "__CHUNK_IMPORTS__";
const loaded = new Map();
/** Chunk name's exports, its file evaluated the first time. */
export function lazy(name) {
  let exports = loaded.get(name);
  if (exports === undefined) {
    if (!chunkHost) throw new Error("host-node.js: no host to load " + name + " from");
    const { text, url } = chunkHost(name);
    exports = evaluateAs(text, url)(CHUNK_IMPORTS[name]());
    loaded.set(name, exports);
  }
  return exports;
}

// src/coverage.js (V8's precise coverage: NODE_V8_COVERAGE, inspector's Profiler) is a chunk, loaded when coverage
// first starts: nothing is instrumented before. So is the inspector (src/inspector/process.js, the chunk "inspector"):
// while it is open, the code compiled is instrumented for its debugger instead, at the same places (coverage's
// instrument(): { code, edits } that only add text), and no code is instrumented for coverage then.
let coverageChunk = null, inspector = null;
const coverageOf = () => (coverageChunk ??= lazy("coverage").coverage);
/** The process's inspector (src/inspector/process.js), once it opened. */
export function setInspector(i) {
  inspector = i;
}
export const coverage = {
  get active() { return (coverageChunk?.active ?? false) || (inspector?.active ?? false); },
  get instrumented() { return (coverageChunk?.instrumented ?? false) || (inspector?.instrumented ?? false); },
  // (params: a function body's, kind "function")
  instrument: (code, kind, url, parse, params) => (inspector?.active ? inspector.instrument(code, kind, url, params) : coverageChunk?.active ? coverageChunk.instrument(code, kind, url, parse) : null),
  positionMap: (...a) => coverageOf().positionMap(...a),
  start: (params) => coverageOf().start(params),
  stop: () => coverageChunk?.stop(),
  take: () => coverageOf().take(),
};
