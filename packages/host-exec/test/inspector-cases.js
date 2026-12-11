// The host inspector's protocol scenarios (docs/design/host-inspector.md, section 9): each case's main.js is a CDP
// client (cdp.js: node's http, net and its own WebSocket framing) that starts a node with an inspector option as its
// child and debugs it, printing what it sees; the same transcript natively (run.mjs --native --net: node's own
// inspector) and in host mode (the debuggee a host process, its inspector the host inspector). What differs between
// V8's break locations and the host inspector's (V8 also breaks inside expressions: a loop's update, a call's
// arguments) is not printed: lines, not columns, and steps between statements.

// (INSPECT_HARNESS=<path of test/inspector-host.mjs>: the debuggee on native node with the host inspector's code, for
// working on it.)
// A CDP client: cdp.start(args, env?) spawns node with args (its inspector's URL from its stderr), cdp.json(path),
// cdp.connect() its WebSocket; send(method, params) -> result (an error's message as { error }), next(method) -> the
// next such event's params, the child's stdout and stderr as they come (out(), err()), exit() its code.
const CDP = String.raw`const { spawn } = require("child_process");
const net = require("net"), http = require("http"), crypto = require("crypto");
exports.start = (args, env = {}) => new Promise((resolve, reject) => {
  // INSPECT_HARNESS=<test/inspector-host.mjs>: the host inspector's code on native node instead of node's inspector
  const h = process.env.INSPECT_HARNESS && /^--inspect(-brk|-wait)?(?:=(.*))?$/.exec(args[0]);
  if (h) { env = { ...env, WEBPOD_INSPECT: (h[1] === "-brk" ? "brk" : h[1] === "-wait" ? "wait" : "run") + ":" + (h[2] ?? 9229) }; args = ["--import", process.env.INSPECT_HARNESS, ...args.slice(1)]; }
  const child = spawn(process.execPath, args, { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let err = "", out = "", done = false;
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => {
    err += d;
    const m = /ws:\/\/([\d.]+):(\d+)(\/[\w-]+)/.exec(err);
    if (m && !done) { done = true; resolve({ host: m[1], port: Number(m[2]), path: m[3], out: () => out, err: () => err, exit: () => exited, kill: () => child.kill() }); }
  });
  child.on("exit", (code) => { if (!done) reject(new Error("exited " + code + ": " + err)); });
});
exports.json = (port, path) => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port, path }, (r) => { let s = ""; r.on("data", (d) => (s += d)); r.on("end", () => { try { resolve(JSON.parse(s)); } catch (e) { reject(e); } }); }).on("error", reject));
exports.connect = (t) => new Promise((resolve, reject) => {
  const sock = net.connect(t.port, "127.0.0.1", () => sock.write("GET " + t.path + " HTTP/1.1\r\nHost: 127.0.0.1:" + t.port + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + crypto.randomBytes(16).toString("base64") + "\r\nSec-WebSocket-Version: 13\r\n\r\n"));
  sock.on("error", reject);
  let buf = Buffer.alloc(0), open = false, id = 0;
  const pending = new Map(), events = [], waiters = [];
  const frame = (o) => {
    const p = Buffer.from(JSON.stringify(o)), mask = crypto.randomBytes(4), m = Buffer.alloc(p.length);
    for (let i = 0; i < p.length; i++) m[i] = p[i] ^ mask[i & 3];
    const head = p.length < 126 ? Buffer.from([0x81, 0x80 | p.length]) : Buffer.from([0x81, 0xfe, p.length >> 8, p.length & 255]);
    sock.write(Buffer.concat([head, mask, m]));
  };
  const c = {
    send: (method, params = {}) => new Promise((r) => { const i = ++id; pending.set(i, r); frame({ id: i, method, params }); }),
    next: async (method) => { for (;;) { const i = events.findIndex((e) => e.method === method); if (i >= 0) return events.splice(i, 1)[0].params; await new Promise((r) => waiters.push(r)); } },
    events,
    close: () => new Promise((r) => { sock.on("close", r); sock.end(); }),
  };
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    if (!open) { const i = buf.indexOf("\r\n\r\n"); if (i < 0) return; open = true; buf = buf.subarray(i + 4); resolve(c); }
    for (;;) {
      if (buf.length < 2) return;
      let n = buf[1] & 127, at = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; } else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
      if (buf.length < at + n) return;
      const op = buf[0] & 15, p = buf.subarray(at, at + n);
      buf = buf.subarray(at + n);
      if (op !== 1) continue;
      const m = JSON.parse(p.toString());
      if (m.id) { const r = pending.get(m.id); pending.delete(m.id); r?.(m.error ? { error: m.error.message } : m.result); }
      else { events.push(m); for (const w of waiters.splice(0)) w(); }
    }
  });
});
// "<reason> <file>:<line> <function>" of a pause
exports.where = (p, scripts) => { const f = p.callFrames[0]; return p.reason + " " + (scripts.get(f.location.scriptId) ?? "?").split("/").pop() + ":" + f.location.lineNumber + " " + (f.functionName || "(top)"); };
exports.track = (c) => { const scripts = new Map(); const on = () => { for (const e of c.events) if (e.method === "Debugger.scriptParsed") scripts.set(e.params.scriptId, e.params.url); }; return { scripts, on }; };
`;

const APP = [
  "const lib = require('./lib.js');",
  "function add(a, b) {",
  "  const sum = a + b;",
  "  return sum;",
  "}",
  "let total = 0;",
  "for (let i = 0; i < 3; i++) {",
  "  total = add(total, i);",
  "}",
  "console.log('total', total, lib.twice(total));",
  "",
].join("\n");
const LIB = "exports.twice = (x) => {\n  const y = x * 2;\n  return y;\n};\n";

const scenario = (name, args, body, stdout, extra = {}) => ({
  name, native: true, args: ["main.js"],
  files: { "cdp.js": CDP, "app.js": APP, "lib.js": LIB, ...(extra.files ?? {}), "main.js": "const cdp = require('./cdp.js');\nconst log = (...a) => console.log(...a);\n(async () => {\n  const t = await cdp.start(" + JSON.stringify(args) + (extra.env ? ", " + JSON.stringify(extra.env) : "") + ");\n" + body + "\n})().catch((e) => { console.log('error', e.message); process.exit(1); });\n" },
  stdout,
});

export const inspectorCases = [
  // --inspect-brk: /json/list and /json/version, break on start, a breakpoint by URL before its script ran and its hit,
  // evaluation in the frame, its local scope, step over, step out, console messages, and the end: the debuggee waits
  // for the debugger to disconnect.
  scenario("inspect-brk-cjs", ["--inspect-brk=0", "app.js"], [
    "  const [list] = await cdp.json(t.port, '/json/list'), version = await cdp.json(t.port, '/json/version');",
    "  log('list', list.type, list.url.endsWith('/app.js'), list.webSocketDebuggerUrl === 'ws://127.0.0.1:' + t.port + t.path, version.Browser.startsWith('node.js/v'));",
    "  const c = await cdp.connect(t), tr = cdp.track(c);",
    "  await c.send('Runtime.enable'); await c.send('Debugger.enable'); await c.send('Runtime.runIfWaitingForDebugger');",
    "  let p = await c.next('Debugger.paused'); tr.on(); log('1', cdp.where(p, tr.scripts));",
    "  const bp = await c.send('Debugger.setBreakpointByUrl', { lineNumber: 2, urlRegex: 'app\\\\.js$' });",
    "  log('bp', bp.locations.map((l) => l.lineNumber).join(','));",
    "  await c.send('Debugger.resume');",
    "  p = await c.next('Debugger.paused'); log('2', cdp.where(p, tr.scripts), p.hitBreakpoints.length);",
    "  const ev = await c.send('Debugger.evaluateOnCallFrame', { callFrameId: p.callFrames[0].callFrameId, expression: 'a + b + 10' });",
    "  log('eval', ev.result.type, ev.result.value);",
    "  const local = p.callFrames[0].scopeChain.find((s) => s.type === 'local');",
    "  const props = await c.send('Runtime.getProperties', { objectId: local.object.objectId, ownProperties: true });",
    "  log('local', props.result.map((x) => x.name + '=' + (x.value ? x.value.description ?? x.value.type : '-')).join(' '));",
    "  await c.send('Debugger.removeBreakpoint', { breakpointId: bp.breakpointId });",
    "  await c.send('Debugger.stepOver'); p = await c.next('Debugger.paused'); log('3', cdp.where(p, tr.scripts));",
    "  await c.send('Debugger.stepOut'); p = await c.next('Debugger.paused'); log('4', cdp.where(p, tr.scripts));",
    "  await c.send('Debugger.resume');",
    "  const msg = await c.next('Runtime.consoleAPICalled');",
    "  log('console', msg.type, msg.args.map((a) => a.value).join(' '));",
    "  while (!t.err().includes('Waiting for the debugger to disconnect')) await new Promise((r) => setTimeout(r, 20));",
    "  log('out', JSON.stringify(t.out()));",
    "  await c.close();",
    "  log('exit', await t.exit());",
  ].join("\n"), [
    "list node true true true",
    "1 Break on start app.js:0 (top)",
    "bp 2",
    "2 other app.js:2 add 1",
    "eval number 10",
    "local a=0 b=0 sum=-",
    "3 step app.js:3 add",
    "4 step app.js:6 (top)",
    "console log total 3 6",
    "out \"total 3 6\\n\"",
    "exit 0",
    "",
  ].join("\n")),
  // An ES module (top-level await, an async function): a breakpoint after an await, step over across another, the call
  // frame's scopes, evaluation with a module binding, a debugger statement, setVariableValue and its effect, a
  // conditional breakpoint.
  scenario("inspect-esm-async", ["--inspect-brk=0", "esm.mjs"], [
    "  const c = await cdp.connect(t), tr = cdp.track(c);",
    "  await c.send('Runtime.enable'); await c.send('Debugger.enable'); await c.send('Runtime.runIfWaitingForDebugger');",
    "  let p = await c.next('Debugger.paused'); tr.on(); log('1', cdp.where(p, tr.scripts));",
    "  const bp = await c.send('Debugger.setBreakpointByUrl', { lineNumber: 4, urlRegex: 'esm\\\\.mjs$' });",
    "  await c.send('Debugger.resume');",
    "  p = await c.next('Debugger.paused'); tr.on(); log('2', cdp.where(p, tr.scripts));",
    "  const top = p.callFrames[0];",
    "  log('scopes', top.scopeChain.map((s) => s.type).join(','));",
    "  const ev = await c.send('Debugger.evaluateOnCallFrame', { callFrameId: top.callFrameId, expression: 'n * 2 + base' });",
    "  log('eval', ev.result.value);",
    "  await c.send('Debugger.removeBreakpoint', { breakpointId: bp.breakpointId });",
    "  await c.send('Debugger.stepOver'); p = await c.next('Debugger.paused'); log('3', cdp.where(p, tr.scripts));",
    "  await c.send('Debugger.stepOver'); p = await c.next('Debugger.paused'); log('4', cdp.where(p, tr.scripts));",
    "  await c.send('Debugger.resume');",
    "  p = await c.next('Debugger.paused'); log('5', cdp.where(p, tr.scripts));",
    "  const local = p.callFrames[0].scopeChain.findIndex((s) => s.type === 'local');",
    "  log('set', JSON.stringify(await c.send('Debugger.setVariableValue', { scopeNumber: local, variableName: 'label', newValue: { value: 'changed' }, callFrameId: p.callFrames[0].callFrameId })));",
    "  const cond = await c.send('Debugger.setBreakpointByUrl', { lineNumber: 15, urlRegex: 'esm\\\\.mjs$', condition: 'i === 2' });",
    "  await c.send('Debugger.resume');",
    "  p = await c.next('Debugger.paused'); log('6', cdp.where(p, tr.scripts));",
    "  const iv = await c.send('Debugger.evaluateOnCallFrame', { callFrameId: p.callFrames[0].callFrameId, expression: 'i' });",
    "  log('i', iv.result.value);",
    "  await c.send('Debugger.removeBreakpoint', { breakpointId: cond.breakpointId });",
    "  await c.send('Debugger.resume');",
    "  while (!t.err().includes('Waiting for the debugger to disconnect')) await new Promise((r) => setTimeout(r, 20));",
    "  log('out', JSON.stringify(t.out()));",
    "  await c.close();",
    "  log('exit', await t.exit());",
  ].join("\n"), [
    "1 Break on start esm.mjs:0 (top)",
    "2 other esm.mjs:4 work",
    "scopes local,module,global",
    "eval 52",
    "3 step esm.mjs:5 work",
    "4 step esm.mjs:6 work",
    "5 other esm.mjs:9 report",
    "set {}",
    "6 other esm.mjs:15 (top)",
    "i 2",
    "out \"changed 52\\nloop 3\\n\"",
    "exit 0",
    "",
  ].join("\n"), { files: { "esm.mjs": [
    "const base = 40;",
    "const tick = () => new Promise((r) => setTimeout(r, 5));",
    "async function work(n) {",
    "  await tick();",
    "  const r = n * 2 + base;",
    "  await tick();",
    "  return r;",
    "}",
    "function report(label, v) {",
    "  debugger;",
    "  console.log(label, v);",
    "}",
    "report('result', await work(6));",
    "let count = 0;",
    "for (let i = 0; i < 3; i++) {",
    "  count++;",
    "}",
    "console.log('loop', count);",
    "",
  ].join("\n") } }),
  // Pause on exceptions (a throw that a caller catches: data's class and description, caught); Debugger.pause of a busy
  // loop, and a write to the program's state there to end it.
  scenario("inspect-exceptions-pause", ["--inspect-brk=0", "exc.js"], [
    "  const c = await cdp.connect(t), tr = cdp.track(c);",
    "  await c.send('Runtime.enable'); await c.send('Debugger.enable'); await c.send('Runtime.runIfWaitingForDebugger');",
    "  let p = await c.next('Debugger.paused'); tr.on();",
    "  await c.send('Debugger.setPauseOnExceptions', { state: 'all' });",
    "  await c.send('Debugger.resume');",
    "  p = await c.next('Debugger.paused'); tr.on(); log('1', cdp.where(p, tr.scripts), p.data.className, JSON.stringify(p.data.description.split('\\n')[0]), p.data.uncaught);",
    "  await c.send('Debugger.setPauseOnExceptions', { state: 'none' });",
    "  await c.send('Debugger.resume');",
    "  while (!t.out().includes('in spin')) await new Promise((r) => setTimeout(r, 20));",
    "  await c.send('Debugger.pause');",
    "  p = await c.next('Debugger.paused'); log('2', p.reason, p.callFrames[0].functionName);",
    "  const stop = await c.send('Debugger.evaluateOnCallFrame', { callFrameId: p.callFrames[0].callFrameId, expression: 'go = false' });",
    "  log('stop', stop.result.value);",
    "  await c.send('Debugger.resume');",
    "  while (!t.err().includes('Waiting for the debugger to disconnect')) await new Promise((r) => setTimeout(r, 20));",
    "  log('out', JSON.stringify(t.out()));",
    "  await c.close();",
    "  log('exit', await t.exit());",
  ].join("\n"), [
    "1 exception exc.js:2 check Error \"Error: bad input 7\" false",
    "2 other spin",
    "stop false",
    "out \"caught bad input 7\\nin spin\\nstopped\\n\"",
    "exit 0",
    "",
  ].join("\n"), { files: { "exc.js": [
    "function check(x) {",
    "  if (x > 5)",
    "    throw new Error('bad input ' + x);",
    "}",
    "try { check(7); } catch (e) { console.log('caught', e.message); }",
    "let go = true;",
    "function spin() {",
    "  let n = 0;",
    "  console.log('in spin');",
    "  while (go) { n++; }",
    "  return n;",
    "}",
    "setTimeout(() => { spin(); console.log('stopped'); }, 50);",
    "",
  ].join("\n") } }),
  // --inspect-wait, the global evaluation (require there), an object's preview and properties, callFunctionOn, an
  // exception's details, and a second inspector on the same port: it says so and runs on.
  scenario("inspect-wait-evaluate", ["--inspect-wait=0", "ev.js"], [
    "  const c = await cdp.connect(t);",
    "  await c.send('Runtime.enable');",
    "  const g = await c.send('Runtime.evaluate', { expression: 'typeof require + \" \" + (1 + 2)', includeCommandLineAPI: true });",
    "  log('global', g.result.value);",
    "  const o = await c.send('Runtime.evaluate', { expression: '({ a: 1, b: \"two\", c: [1, 2, 3], m: new Map([[1, 2]]) })', generatePreview: true });",
    "  log('object', o.result.type, o.result.className, o.result.preview.properties.map((x) => x.name + ':' + x.type + (x.subtype ? '/' + x.subtype : '')).join(' '));",
    "  const props = await c.send('Runtime.getProperties', { objectId: o.result.objectId, ownProperties: true });",
    "  log('props', props.result.map((x) => x.name + '=' + (x.value.description ?? x.value.value)).join(' '));",
    "  const f = await c.send('Runtime.callFunctionOn', { objectId: o.result.objectId, functionDeclaration: 'function (k) { return this[k].length * 10; }', arguments: [{ value: 'c' }], returnByValue: true });",
    "  log('call', f.result.value);",
    "  const bad = await c.send('Runtime.evaluate', { expression: 'missing.x' });",
    "  log('error', bad.exceptionDetails ? bad.result.className : 'none');",
    "  await c.send('Runtime.runIfWaitingForDebugger');",
    "  while (!t.err().includes('Waiting for the debugger to disconnect')) await new Promise((r) => setTimeout(r, 20));",
    "  log('out', JSON.stringify(t.out().replace(String(t.port), 'PORT')));",
    "  await c.close();",
    "  log('exit', await t.exit());",
  ].join("\n"), [
    "global function 3",
    "object object Object a:number b:string c:object/array m:object/map",
    "props a=1 b=two c=Array(3) m=Map(1)",
    "call 30",
    "error ReferenceError",
    "out \"second: Starting inspector on 127.0.0.1:PORT failed: address already in use\\nsecond ran 0\\n\"",
    "exit 0",
    "",
  ].join("\n"), { files: { "ev.js": [
    "const port = process.debugPort;",
    "const r = require('child_process').spawnSync(process.execPath, ['--inspect=' + port, '-e', 'process.exitCode = 0'], { encoding: 'utf8' });",
    "console.log('second: ' + r.stderr.split('\\n')[0]);",
    "console.log('second ran ' + r.status);",
    "",
  ].join("\n") } }),
];
