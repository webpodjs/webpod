// A DAP client of js-debug's dapDebugServer.js (test/js-debug.mjs): a launch of app.js as VS Code's F5 makes it (js-debug's
// default: its bootloader in NODE_OPTIONS opens the inspector, its watchdog, a detached child, bridges the inspector
// port and js-debug's Unix socket). Each target js-debug finds is a session of its own (startDebugging): the program,
// and the child it starts (child.js), with breakpoints in both. At each stop: the stack, the scopes and variables, an
// evaluation; then continue, and the end. DAP_DEBUG=1: the DAP messages on stderr; DAP_TIMINGS=1: the times to the
// stops on stderr.
const { spawn } = require("child_process");
const net = require("net");
const path = require("path");
const t0 = Date.now();
const timings = [];
const BREAKPOINTS = { "app.js": [3], "child.js": [2] };
const server = spawn(process.execPath, [path.join(__dirname, "js-debug/src/dapDebugServer.js"), "0", "127.0.0.1"], { stdio: ["ignore", "pipe", "pipe"] });
let serr = "";
server.stderr.on("data", (d) => (serr += d));
const stops = [], stopWaiters = [];
// A DAP connection: send(command, args) -> response, next(event) -> body; reverse requests answered (startDebugging
// opens a session of its own).
const connect = (port, name) => {
  const sock = net.connect(port, "127.0.0.1");
  let seq = 0, buf = Buffer.alloc(0);
  const pending = new Map(), events = [], waiters = [];
  const write = (o) => { const b = Buffer.from(JSON.stringify(o)); sock.write("Content-Length: " + b.length + "\r\n\r\n"); sock.write(b); };
  const c = {
    name,
    send: (command, args = {}) => new Promise((r) => { const s = ++seq; pending.set(s, r); write({ seq: s, type: "request", command, arguments: args }); }),
    next: async (event) => { for (;;) { const i = events.findIndex((e) => e.event === event); if (i >= 0) return events.splice(i, 1)[0].body; await new Promise((r) => waiters.push(r)); } },
    events,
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
      if (process.env.DAP_DEBUG) console.error(name, "<", JSON.stringify(m).slice(0, 300));
      if (m.type === "response") { pending.get(m.request_seq)?.(m); pending.delete(m.request_seq); }
      else if (m.type === "event") {
        if (m.event === "stopped") { timings.push(Date.now() - t0); stops.push({ c, body: m.body }); for (const w of stopWaiters.splice(0)) w(); }
        events.push(m); for (const w of waiters.splice(0)) w();
      } else if (m.type === "request") {
        if (m.command === "startDebugging") session(port, m.arguments.configuration);
        write({ seq: ++seq, type: "response", request_seq: m.seq, command: m.command, success: true, body: {} });
      }
    }
  });
  return c;
};
const INIT = { clientID: "webpod-test", adapterID: "pwa-node", linesStartAt1: true, columnsStartAt1: true, pathFormat: "path", supportsStartDebuggingRequest: true, supportsVariableType: true };
let sessions = 0;
const session = async (port, configuration) => {
  const c = connect(port, "session" + ++sessions);
  await c.send("initialize", INIT);
  const attached = c.send("attach", configuration);
  await c.next("initialized");
  for (const [file, lines] of Object.entries(BREAKPOINTS)) await c.send("setBreakpoints", { source: { path: path.join(__dirname, file) }, breakpoints: lines.map((line) => ({ line })) });
  await c.send("configurationDone");
  await attached;
};
const nextStop = async () => { for (;;) { if (stops.length) return stops.shift(); await new Promise((r) => stopWaiters.push(r)); } };
server.stdout.once("data", async (d) => {
  const port = Number(/(\d+)\s*$/.exec(String(d).trim())[1]);
  const root = connect(port, "root");
  await root.send("initialize", INIT);
  root.next("initialized").then(() => root.send("configurationDone"));
  await root.send("launch", { type: "pwa-node", request: "launch", name: "app", program: path.join(__dirname, "app.js"), cwd: __dirname, runtimeExecutable: process.execPath, console: "internalConsole", skipFiles: ["<node_internals>/**"], __workspaceFolder: __dirname });
  for (let i = 0; i < 2; i++) {
    const { c, body } = await nextStop();
    const st = await c.send("stackTrace", { threadId: body.threadId });
    const top = st.body.stackFrames[0];
    console.log("stopped", body.reason, st.body.stackFrames.slice(0, 2).map((f) => f.name + "@" + path.basename(f.source?.path ?? "?") + ":" + f.line).join(" < "));
    const sc = await c.send("scopes", { frameId: top.id });
    const vars = await c.send("variables", { variablesReference: sc.body.scopes[0].variablesReference });
    console.log("scope", sc.body.scopes[0].name, vars.body.variables.filter((v) => v.name !== "this").map((v) => v.name + "=" + v.value).join(" "));
    const ev = await c.send("evaluate", { expression: path.basename(top.source.path) === "app.js" ? "a + b + 100" : "n * 3", frameId: top.id, context: "repl" });
    console.log("evaluate", ev.body?.result);
    for (const file of Object.keys(BREAKPOINTS)) await c.send("setBreakpoints", { source: { path: path.join(__dirname, file) }, breakpoints: [] });
    await c.send("continue", { threadId: body.threadId });
  }
  await root.next("terminated");
  console.log("sessions", sessions);
  if (process.env.DAP_TIMINGS) console.error("timings: the stops at", timings.join(", "), "ms");
  server.kill();
  process.exit(0);
});
setTimeout(() => { console.log("timeout; server stderr:", serr.slice(-2000)); process.exit(1); }, Number(process.env.DAP_TIMEOUT ?? 60000));
