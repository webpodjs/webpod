// A host process's inspector (docs/design/host-inspector.md): node's inspector binding's open, url,
// waitForDebugger and callAndPauseOnStart (src/impl-inspector.js), on the debugger agent (src/inspector/agent.js),
// with the program's code instrumented while it is open (src/lazy.js routes coverage's compile hooks here then). The
// endpoint is an io Worker the controller starts (worker.js host.inspectorOpen, "inspector-open"), which holds the
// port in the pod's port space; this process talks to it through the mailbox and a MessagePort.
import { fastParser } from "../acorn-scopes.js";
import { instrument, strip } from "./instrument.js";
import { createRuntime } from "./runtime.js";
import { createMailbox, mailboxReader } from "./mailbox.js";
import { createAgent } from "./agent.js";

const traceTo = (host) => {
  const t = host.env?.WEBPOD_INSPECT_TRACE;
  if (!t) return null;
  if (t === "1") return (text) => host.write(2, "inspector " + text + "\n");
  const enc = new TextEncoder();
  return (text) => {
    try {
      const fd = host.vfs.open(t, 0o2101, 0o644), b = enc.encode(host.pid + " " + text + "\n");
      try { host.vfs.write(fd, b, 0, b.length, -1); } finally { host.vfs.close(fd); }
    } catch {}
  };
};

export function inspectorProcess(ctx) {
  const host = ctx.host;
  let state = null;
  let nextSid = 1;
  let acorn = null;
  const parse = (code, options) => fastParser(acorn ??= ctx.requireBuiltin("internal/deps/acorn/acorn/dist/acorn")).parse(code, options);
  const toURL = (p) => (typeof p === "string" && p.startsWith("/") ? ctx.requireBuiltin("internal/url").pathToFileURL(p).href : p);
  const uuid = () => {
    const b = new Uint8Array(16);
    for (let i = 0; i < 16; i++) b[i] = (Math.random() * 256) | 0;
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
    return h.slice(0, 8) + "-" + h.slice(8, 12) + "-" + h.slice(12, 16) + "-" + h.slice(16, 20) + "-" + h.slice(20);
  };
  // The engine's stack, its frames' positions the files' (stack-trace.js maps instrumented code's).
  const callSites = () => {
    const E = globalThis.Error, prep = E.prepareStackTrace, limit = E.stackTraceLimit;
    let cs;
    try {
      E.stackTraceLimit = 200;
      E.prepareStackTrace = (_, sites) => sites;
      const o = {};
      E.captureStackTrace(o);
      cs = o.stack;
    } finally {
      E.prepareStackTrace = prep;
      E.stackTraceLimit = limit;
    }
    if (!Array.isArray(cs)) return [];
    const out = [];
    for (const c of cs) {
      try { out.push({ url: toURL(c.getFileName() ?? ""), line: c.getLineNumber(), column: c.getColumnNumber(), functionName: c.getFunctionName() ?? "" }); } catch {}
    }
    return out;
  };
  const self = {
    get active() { return state !== null; },
    get instrumented() { return nextSid > 1; },
    /**
     * Opens the inspector on address:port (node's inspector.open / --inspect): the URL, or null when the port is taken
     * (said on stderr, as node does; the program runs on).
     */
    open({ port = 9229, address = "127.0.0.1" } = {}) {
      if (state) return state.url;
      const mailbox = createMailbox();
      const id = uuid();
      const arg = host.argv?.[1], main = arg && !arg.startsWith("/") && host.cwd ? ctx.requireBuiltin("path").resolve(host.cwd, arg) : arg;
      const r = host.inspectorOpen?.({ address, port, mailbox, uuid: id, target: { title: main ? main.slice(main.lastIndexOf("/") + 1) : "node", url: main ? toURL(main) : "" }, version: "v" + ctx.process.versions.node });
      if (!r || r.error) {
        host.write(2, "Starting inspector on " + address + ":" + port + " failed: " + (r?.error === -98 ? "address already in use" : r?.message ?? "not supported in host mode") + "\n");
        return null;
      }
      const shown = (address === "0.0.0.0" || address === "::" ? "127.0.0.1" : address) + ":" + r.port;
      const url = "ws://" + shown + "/" + id;
      const rt = createRuntime();
      const channel = r.channel;
      const agent = createAgent({
        runtime: rt, mailbox, post: (m) => channel.postMessage(m),
        onPoke: (f) => { channel.onmessage = () => ctx.loop.callback(f); },
        callSites, parse, types: ctx.requireBuiltin("internal/util/types"), pid: host.pid,
        stderr: (t) => host.write(2, t),
        // (the command line API's require: the cwd's, as node's inspector has it)
        require: (id) => ctx.requireBuiltin("module").createRequire((host.cwd ?? "/").replace(/\/?$/, "/")).call(null, id),
        // WEBPOD_INSPECT_TRACE=1: the protocol's messages on stderr; =<file>: appended to that file
        trace: traceTo(host),
      });
      state = { rt, agent, url, port: r.port, req: r.req, address };
      host.inspectorAtExit = () => { agent.atExit(); channel.postMessage({ t: "bye" }); mailboxReader(mailbox).waitClosed(1000); };
      ctx.process.debugPort = ctx.inspectorPort = r.port;
      host.write(2, "Debugger listening on " + url + "\nFor help, see: https://nodejs.org/en/docs/inspector\n");
      return url;
    },
    url: () => state?.url,
    close() {
      if (!state) return;
      host.inspectorClose?.(state.req);
      state = null;
    },
    /** code about to be compiled as kind ("script", "module", "function"), instrumented: { code, edits, id } | null. */
    instrument(code, kind, url, params) {
      if (!state || typeof url !== "string" || !url.startsWith("file:")) return null;
      const sid = nextSid++, frames = !url.includes("/node_modules/");
      let r;
      try { r = instrument(code, { parse, sid, kind, params: params ?? (kind === "function" ? ["exports", "require", "module", "__filename", "__dirname"] : []), frames }); } catch { return null; }
      const s = state.rt.register(sid, { url, source: code, kind, fns: r.fns, locs: r.locs, blocks: r.blocks, tries: r.tries, frames });
      state.agent.added(s);
      return { code: r.code, edits: r.edits, id: sid };
    },
    strip,
    waitForDebugger() { state?.agent.waitForDebugger(); },
    callAndPauseOnStart(fn, thisArg, ...args) { return state ? state.agent.callAndPauseOnStart(fn, thisArg, ...args) : Reflect.apply(fn, thisArg, args); },
    /** --inspect-brk: a pause at the first statement of the main script (main: its path, as given), whichever loader runs it. */
    breakOnStart(main) {
      if (!state || !main) return;
      const p = main.startsWith("/") ? main : ctx.requireBuiltin("path").resolve(host.cwd ?? "/", main);
      state.agent.breakOnStart(toURL(p));
    },
    console(method, args) { state?.agent.console(method, args); },
    exception(e) { state?.agent.exceptionThrown(e); },
    /** An event loop's turn starts (src/impl-loop.js). */
    unwind() { state?.rt.unwind(); },
    /** The program ended: waits for the sessions to go (node's "Waiting for the debugger to disconnect..."). */
    atExit() { return state ? state.agent.atExit() : false; },
    get sessions() { return state?.agent.sessions ?? 0; },
  };
  return self;
}
