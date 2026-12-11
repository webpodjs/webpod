// Host terminals (docs/design/host-terminal.md): the line discipline, and pod.spawn's pty in a host-only pod on the mock
// FS and net Workers and the mock host node.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { Pod, fsWorker, netWorker } from "../dist/index.js";
import { EOF, LineDiscipline } from "../dist/host-exec/terminal.js";
import { PipeReader, PipeWriter, createPipe } from "../dist/host-exec/pipe.js";

const te = new TextEncoder(), td = new TextDecoder();
const bytes = (s) => te.encode(s);
const text = (b) => td.decode(b);

function discipline() {
  const log = { echo: "", signals: [], readable: 0 };
  const ld = new LineDiscipline({ echo: (b) => (log.echo += text(b)), signal: (s) => log.signals.push(s), readable: () => log.readable++ });
  const takeAll = () => {
    const got = [];
    for (let x; (x = ld.take(1 << 16)) !== null; ) got.push(x === EOF ? "<EOF>" : text(x));
    return got;
  };
  return { ld, log, takeAll };
}

test("line discipline: a cooked line is edited, echoed, and handed over at its end", () => {
  const { ld, log, takeAll } = discipline();
  ld.keys(bytes("ab\x7fc"));
  assert.deepEqual(takeAll(), [], "nothing before the line ends");
  ld.keys(bytes("\r"));
  assert.equal(log.echo, "ab\b \bc\r\n");
  assert.deepEqual(takeAll(), ["ac\n"]);
  // ^U kills the line, ^W a word (and the blanks before it), a UTF-8 character is one to erase
  ld.keys(bytes("one two  \x17x\x15é\x7fz\n"));
  assert.deepEqual(takeAll(), ["z\n"]);
  // ^V: the next character as it is
  ld.keys(bytes("\x16\x03\n"));
  assert.deepEqual(takeAll(), ["\x03\n"]);
  assert.deepEqual(log.signals, []);
});

test("line discipline: ^C, ^\\ and ^Z are signals; ^D ends a line or is one end of file", () => {
  const { ld, log, takeAll } = discipline();
  ld.keys(bytes("abc\x03"));
  assert.deepEqual(log.signals, [2]);
  assert.ok(log.echo.endsWith("^C"));
  assert.deepEqual(takeAll(), [], "the line is gone");
  ld.keys(bytes("\x1c\x1a"));
  assert.deepEqual(log.signals, [2, 3, 20]);
  ld.keys(bytes("x\x04\x04"));
  assert.deepEqual(takeAll(), ["x", "<EOF>"]);
  ld.keys(bytes("rest\n"));
  ld.end();
  assert.deepEqual(takeAll(), ["rest\n", "<EOF>"]);
});

test("line discipline: raw mode passes bytes through; output gets \\r\\n", () => {
  const { ld, log, takeAll } = discipline();
  ld.setRaw(true);
  ld.keys(bytes("\x03q\r"));
  assert.deepEqual(log.signals, []);
  assert.equal(log.echo, "");
  assert.deepEqual(takeAll(), ["\x03q\r"]);
  // what a reader takes in parts
  ld.keys(bytes("abcdef"));
  assert.equal(text(ld.take(4)), "abcd");
  assert.equal(text(ld.take(4)), "ef");
  assert.equal(text(ld.output(bytes("a\nb\n"))), "a\r\nb\r\n");
  ld.setRaw(false);
  ld.keys(bytes("y\r"));
  assert.deepEqual(takeAll(), ["y\n"]);
});

test("pipe: one end of file, taken once, then reads go on", async () => {
  const sab = createPipe(64), w = new PipeWriter(sab), r = new PipeReader(sab), buf = new Uint8Array(16);
  await w.write(bytes("a"));
  assert.equal(w.eof(), true);
  assert.equal(w.eof(), false, "one at a time");
  assert.equal(r.read(buf), 1, "what was written before it first");
  assert.equal(w.eofPending(), true);
  assert.equal(r.read(buf), 0);
  assert.equal(w.eofPending(), false);
  await w.write(bytes("bc"));
  assert.equal(r.read(buf), 2);
  w.close();
  assert.equal(r.read(buf), 0);
});

const adapt = (w) => {
  const adapter = { onmessage: null, onerror: null, postMessage: (m, t) => w.postMessage(m, t), terminate: () => void w.terminate() };
  w.on("message", (data) => adapter.onmessage?.({ data }));
  w.on("error", (e) => adapter.onerror?.({ message: e.message }));
  return adapter;
};
const deviceWorker = (file) => () => adapt(new Worker(new URL(`./fixtures/${file}`, import.meta.url)));
const hostNode = () => adapt(new Worker(new URL("./fixtures/mock-host-node.mjs", import.meta.url)));
const js = (...actions) => ["-e", JSON.stringify(actions)];

async function bootHostOnly() {
  return Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: () => fsWorker("mock-fs-worker.mjs", { podId: "ht", imageUrl: null, workspace: { localPaths: [] } }, { createWorker: deviceWorker("mock-fs-worker.mjs") }),
      net: netWorker("mock-net-worker.mjs", { createWorker: deviceWorker("mock-net-worker.mjs") }),
    },
    hostExec: { node: true, workerUrl: "mock", createWorker: hostNode, preflight: async () => null, pool: 0 },
  });
}

/** The screen of a terminal process: what came so far, and a wait for some text on it. */
function screen(p) {
  const s = { text: "" };
  const waiters = [];
  void (async () => {
    for (const r = p.stdout.getReader(); ;) {
      const { done, value } = await r.read();
      if (done) break;
      s.text += td.decode(value);
      for (const w of waiters.splice(0)) w();
    }
  })();
  s.until = async (what) => {
    for (let i = 0; i < 200 && !s.text.includes(what); i++) await new Promise((r) => (waiters.push(r), setTimeout(r, 25)));
    assert.ok(s.text.includes(what), JSON.stringify(s.text) + " has no " + JSON.stringify(what));
  };
  return s;
}

test("host-only pty: a host process on a terminal of the page's: its start, echo, a line, the screen's \\r\\n", async () => {
  const pod = await bootHostOnly();
  try {
    const p = pod.spawn("node", js(["start"], ["catd", "once"], ["exit", 0]), { pty: { cols: 100, rows: 30 } });
    assert.equal(p.runner, "host");
    const s = screen(p);
    await s.until("stdinDemand");
    const start = JSON.parse(s.text.slice(0, s.text.indexOf("\r\n")));
    assert.deepEqual(start.tty, [true, true, true]);
    assert.deepEqual(start.size, { cols: 100, rows: 30 });
    assert.equal(start.stdinDemand, true);
    assert.equal(start.env.TERM, "xterm-256color");
    const w = p.stdin.getWriter();
    await w.write(te.encode("hi\r"));
    assert.deepEqual(await p.exit, { code: 0, signal: null });
    assert.ok(s.text.endsWith("hi\r\nhi\r\n"), JSON.stringify(s.text));
    assert.equal(await new Response(p.stderr).text(), "");
  } finally {
    await pod.dispose();
  }
});

test("host-only pty: ^C to a handler, a resize as SIGWINCH; ^C without one ends it", async () => {
  const pod = await bootHostOnly();
  try {
    const p = pod.spawn("node", js(["signals", [2, 28]], ["out", 1, "ready\n"], ["await"], ["await"], ["await"], ["exit", 0]), { pty: true });
    const s = screen(p);
    await s.until("ready");
    const w = p.stdin.getWriter();
    await w.write(te.encode("\x03"));
    await s.until('"signal":2');
    await p.resize({ cols: 90, rows: 20 });
    await s.until('"signal":28');
    assert.ok(s.text.includes('{"type":"resize","cols":90,"rows":20}'), s.text);
    assert.deepEqual(await p.exit, { code: 0, signal: null });
    assert.ok(s.text.includes("^C"), "echoed");

    const q = pod.spawn("node", js(["out", 1, "ready\n"], ["hang"]), { pty: true });
    const t = screen(q);
    await t.until("ready");
    await q.stdin.getWriter().write(te.encode("\x03"));
    assert.deepEqual(await q.exit, { code: null, signal: "SIGINT" });
  } finally {
    await pod.dispose();
  }
});

test("host-only pty: raw mode, an end of file, pod.exec's input", async () => {
  const pod = await bootHostOnly();
  try {
    const p = pod.spawn("node", js(["tty", 0, true], ["out", 1, "raw\n"], ["catd", "once"], ["exit", 0]), { pty: true });
    const s = screen(p);
    await s.until("raw");
    await p.stdin.getWriter().write(te.encode("\x03x"));
    assert.deepEqual(await p.exit, { code: 0, signal: null });
    assert.ok(s.text.endsWith("raw\r\n\x03x"), JSON.stringify(s.text));

    // cat to the end of file (^D on an empty line)
    const c = pod.spawn("node", js(["catd"], ["out", 1, "<end>"], ["exit", 0]), { pty: true });
    const cs = screen(c);
    const w = c.stdin.getWriter();
    await w.write(te.encode("a\r"));
    await cs.until("a\r\na\r\n");
    await w.write(te.encode("\x04"));
    assert.deepEqual(await c.exit, { code: 0, signal: null });
    await cs.until("<end>");

    // pod.exec: its stdin, then the end of file
    const r = await pod.exec("node", js(["catd"], ["out", 1, "<end>"], ["exit", 0]), { pty: true, stdin: "x\n" });
    assert.equal(r.code, 0);
    assert.ok(r.stdout.endsWith("x\r\nx\r\n<end>"), JSON.stringify(r.stdout));
  } finally {
    await pod.dispose();
  }
});
