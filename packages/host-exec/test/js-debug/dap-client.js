// A DAP client of js-debug's dapDebugServer.js (test/js-debug.mjs): a launch of app.js as VS Code's F5 makes it (js-debug's
// default: its bootloader in NODE_OPTIONS opens the inspector, its watchdog, a detached child, bridges the inspector
// port and js-debug's Unix socket), a breakpoint, the stop, the stack, the scopes, the variables, an evaluation,
// continue, the end. DAP_DEBUG=1: the DAP messages on stderr; DAP_TIMINGS=1: the time to the first stop.
const { spawn } = require("child_process");
const net = require("net");
const path = require("path");
const t0 = Date.now();
const ms = () => Date.now() - t0;
const server = spawn(process.execPath, [path.join(__dirname, "js-debug/src/dapDebugServer.js"), process.argv[2] ?? "0", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"] });
let serr = "";
server.stderr.on("data", (d) => (serr += d));
const timings = {};
server.stdout.once("data", async (d) => {
  if (process.env.DAP_DEBUG) console.error("server:", String(d));
  const port = Number(/(\d+)/.exec(String(d).split(":").pop())[1]);
  const sock = net.connect(port, "127.0.0.1");
  let seq = 0, buf = Buffer.alloc(0);
  const pending = new Map(), events = [], waiters = [];
  const send = (command, args = {}) => new Promise((r) => { const s = ++seq; pending.set(s, r); const b = Buffer.from(JSON.stringify({ seq: s, type: "request", command, arguments: args })); sock.write("Content-Length: " + b.length + "\r\n\r\n"); sock.write(b); });
  const next = async (event, pred = () => true) => { for (;;) { const i = events.findIndex((e) => e.event === event && pred(e.body)); if (i >= 0) return events.splice(i, 1)[0].body; await new Promise((r) => waiters.push(r)); } };
  const reverse = (m) => {
    // startDebugging: a child session (js-debug's launch makes the program's target a session of its own), on a connection of its own
    if (m.command === "startDebugging") child(m.arguments.configuration);
    const b = Buffer.from(JSON.stringify({ seq: ++seq, type: "response", request_seq: m.seq, command: m.command, success: true, body: {} }));
    sock.write("Content-Length: " + b.length + "\r\n\r\n"); sock.write(b);
  };
  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const h = buf.indexOf("\r\n\r\n");
      if (h < 0) return;
      const n = Number(/Content-Length: (\d+)/.exec(buf.subarray(0, h).toString())[1]);
      if (buf.length < h + 4 + n) return;
      const m = JSON.parse(buf.subarray(h + 4, h + 4 + n).toString());
      buf = buf.subarray(h + 4 + n);
      if (process.env.DAP_DEBUG) console.error("<", JSON.stringify(m).slice(0, 300));
      if (m.type === "response") { pending.get(m.request_seq)?.(m); pending.delete(m.request_seq); }
      else if (m.type === "event") { events.push(m); for (const w of waiters.splice(0)) w(); }
      else if (m.type === "request") reverse(m);
    }
  });
  let childDone;
  const childSession = new Promise((r) => (childDone = r));
  const child = (configuration) => {
    const c = net.connect(port, "127.0.0.1");
    let cseq = 0, cbuf = Buffer.alloc(0);
    const cp = new Map(), ce = [], cw = [];
    const csend = (command, args = {}) => new Promise((r) => { const s = ++cseq; cp.set(s, r); const b = Buffer.from(JSON.stringify({ seq: s, type: "request", command, arguments: args })); c.write("Content-Length: " + b.length + "\r\n\r\n"); c.write(b); });
    const cnext = async (event) => { for (;;) { const i = ce.findIndex((e) => e.event === event); if (i >= 0) return ce.splice(i, 1)[0].body; await new Promise((r) => cw.push(r)); } };
    c.on("data", (chunk) => {
      cbuf = Buffer.concat([cbuf, chunk]);
      for (;;) {
        const h = cbuf.indexOf("\r\n\r\n");
        if (h < 0) return;
        const n = Number(/Content-Length: (\d+)/.exec(cbuf.subarray(0, h).toString())[1]);
        if (cbuf.length < h + 4 + n) return;
        const m = JSON.parse(cbuf.subarray(h + 4, h + 4 + n).toString());
        cbuf = cbuf.subarray(h + 4 + n);
        if (process.env.DAP_DEBUG) console.error("child <", JSON.stringify(m).slice(0, 300));
        if (m.type === "response") { cp.get(m.request_seq)?.(m); cp.delete(m.request_seq); }
        else if (m.type === "event") { ce.push(m); for (const w of cw.splice(0)) w(); }
      }
    });
    childDone({ csend, cnext, configuration, ce });
  };
  await send("initialize", { clientID: "webpod-test", adapterID: "pwa-node", linesStartAt1: true, columnsStartAt1: true, pathFormat: "path", supportsStartDebuggingRequest: true, supportsVariableType: true });
  next("initialized").then(() => send("configurationDone"));
  const launched = send("launch", { type: "pwa-node", request: "launch", name: "app", program: path.join(__dirname, "app.js"), cwd: __dirname, runtimeExecutable: process.execPath, env: process.env.WEBPOD_INSPECT_TRACE ? { WEBPOD_INSPECT_TRACE: process.env.WEBPOD_INSPECT_TRACE } : {}, console: "internalConsole", skipFiles: ["<node_internals>/**"], __workspaceFolder: __dirname });
  const { csend, cnext, configuration, ce } = await childSession;
  await csend("initialize", { clientID: "webpod-test", adapterID: "pwa-node", linesStartAt1: true, columnsStartAt1: true, pathFormat: "path", supportsVariableType: true });
  const att = csend("attach", configuration);
  await cnext("initialized");
  const bp = await csend("setBreakpoints", { source: { path: path.join(__dirname, "app.js") }, breakpoints: [{ line: 3 }] });
  console.log("breakpoint", bp.body.breakpoints.map((b) => b.verified + ":" + b.line).join(","));
  await csend("configurationDone");
  await att; await launched;
  const stopped = await cnext("stopped");
  timings.firstStop = ms();
  console.log("stopped", stopped.reason);
  const st = await csend("stackTrace", { threadId: stopped.threadId });
  console.log("stack", st.body.stackFrames.slice(0, 2).map((f) => f.name + "@" + path.basename(f.source?.path ?? "?") + ":" + f.line).join(" < "));
  const sc = await csend("scopes", { frameId: st.body.stackFrames[0].id });
  const local = sc.body.scopes[0];
  const vars = await csend("variables", { variablesReference: local.variablesReference });
  console.log("scope", local.name, vars.body.variables.filter((v) => v.name !== "this").map((v) => v.name + "=" + v.value).join(" "));
  const ev = await csend("evaluate", { expression: "a + b + 100", frameId: st.body.stackFrames[0].id, context: "repl" });
  console.log("evaluate", ev.body?.result);
  await csend("setBreakpoints", { source: { path: path.join(__dirname, "app.js") }, breakpoints: [] });
  await csend("continue", { threadId: stopped.threadId });
  await cnext("terminated");
  console.log("output", JSON.stringify(ce.filter((e) => e.event === "output" && e.body.category === "stdout").map((e) => e.body.output).join("")));
  if (process.env.DAP_TIMINGS) console.error("timings", JSON.stringify(timings));
  sock.end();
  server.kill();
  process.exit(0);
});
setTimeout(() => { console.log("timeout; server stderr:", serr.slice(-2000)); process.exit(1); }, Number(process.env.DAP_TIMEOUT ?? 60000));
