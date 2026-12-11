// The host inspector on native node (a test harness): the program's code instrumented (src/inspector/instrument.js),
// its debugger the agent (src/inspector/agent.js) in its thread and the endpoint (src/inspector/io.js) on a
// worker_threads thread with node's net, as host mode has them on its Workers, so that the protocol scenarios
// (test/inspector-cases.mjs) run against the same code natively:
//   WEBPOD_INSPECT=<mode>[:<port>] node --import packages/host-exec/test/inspector-host.mjs app.js
// mode: run (--inspect), wait (--inspect-wait), brk (--inspect-brk). It prints "Debugger listening on ws://..." as
// node does.
import { createRequire, registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { types } from "node:util";
import { instrument } from "../src/inspector/instrument.js";
import { createRuntime } from "../src/inspector/runtime.js";
import { createAgent } from "../src/inspector/agent.js";
import * as mailboxModule from "../src/inspector/mailbox.js";
import { coverage } from "../src/coverage.js";

const require = createRequire(import.meta.url);
const { version } = require("../node-version.json");
const nodeSrc = process.env.NODE_SRC || join(process.env.WEBPOD_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "webpod"), "node-src", "v" + version);
const acorn = await import(join(nodeSrc, "deps/acorn/acorn/dist/acorn.mjs"));
const [mode, portText] = (process.env.WEBPOD_INSPECT ?? "run").split(":");
const port = Number(portText ?? 9229);

const rt = createRuntime();
const mailbox = mailboxModule.createMailbox();
const uuid = crypto.randomUUID();
const script = process.argv[1] ?? "";
// The io: a thread of its own, with node's net.
const io = new Worker(new URL("./inspector-host-io.mjs", import.meta.url), { execArgv: [], env: {}, workerData: { mailbox, port, uuid, title: basename(script), url: script ? pathToFileURL(script).href : "", version: process.version } });
let onPoke = () => {};
const listening = await new Promise((resolve, reject) => { io.once("message", (m) => (m.t === "listening" ? resolve(m) : reject(new Error(m.error)))); io.once("error", reject); });
io.on("message", (m) => { if (m.t === "poke") onPoke(); });
io.unref();
process.debugPort = listening.port;
process.stderr.write("Debugger listening on ws://127.0.0.1:" + listening.port + "/" + uuid + "\nFor help, see: https://nodejs.org/en/docs/inspector\n");

const maps = new Map(); // url -> (line, column) of the instrumented code -> the source's
const callSites = () => {
  const prep = Error.prepareStackTrace, limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 200;
  Error.prepareStackTrace = (_, cs) => cs;
  const o = {};
  Error.captureStackTrace(o);
  const cs = o.stack;
  Error.prepareStackTrace = prep;
  Error.stackTraceLimit = limit;
  return cs.map((c) => {
    let url = c.getFileName() ?? "";
    if (url.startsWith("/")) url = pathToFileURL(url).href;
    let line = c.getLineNumber(), column = c.getColumnNumber();
    const m = maps.get(url);
    if (m) [line, column] = m(line, column);
    return { url, line, column, functionName: c.getFunctionName() ?? "" };
  });
};
const agent = createAgent({
  runtime: rt, mailbox, post: (m) => io.postMessage(m), onPoke: (f) => { onPoke = f; },
  callSites, parse: acorn.parse, types, pid: process.pid, stderr: (t) => process.stderr.write(t), require,
  trace: process.env.WEBPOD_INSPECT_TRACE ? (t) => process.stderr.write("inspector " + t + "\n") : null,
});
let sid = 0;
const CJS_PARAMS = ["exports", "require", "module", "__filename", "__dirname"];
registerHooks({
  load(url, context, nextLoad) {
    const r = nextLoad(url, context);
    if (!url.startsWith("file:") || !(r.format === "commonjs" || r.format === "module" || (r.format == null && /\.c?js$/.test(url)))) return r;
    if (r.source == null) r.source = readFileSync(new URL(url));
    const src = typeof r.source === "string" ? r.source : Buffer.from(r.source).toString("utf8");
    const kind = r.format === "module" ? "module" : "function";
    const id = ++sid;
    let out;
    try { out = instrument(src, { parse: acorn.parse, sid: id, kind, params: kind === "function" ? CJS_PARAMS : [], frames: !url.includes("/node_modules/") }); } catch { return r; }
    maps.set(url, coverage.positionMap(src, out.edits));
    const s = rt.register(id, { url, source: src, kind, fns: out.fns, locs: out.locs, blocks: out.blocks, tries: out.tries, frames: !url.includes("/node_modules/") });
    agent.added(s);
    return { ...r, source: out.code };
  },
});
for (const m of ["log", "info", "debug", "warn", "error", "dir", "trace"]) {
  const f = console[m];
  console[m] = function (...args) { agent.console(m, args); return f.apply(this, args); };
}
process.on("exit", () => { agent.atExit(); io.postMessage({ t: "bye" }); });
if (mode === "wait" || mode === "brk") agent.waitForDebugger();
if (mode === "brk") agent.breakOnStart(pathToFileURL(script).href);
