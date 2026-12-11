// A host-only pod's terminals (docs/design/host-terminal.md): pod.spawn with pty on the real host-exec Workers.
// window.__hostTerminal: what each terminal showed.
import { Pod, fsWorker, netWorker } from "/sdk/index.js";

const params = new URLSearchParams(location.search);
const podId = params.get("pod") ?? "host-terminal-" + Date.now();
const logs = [];
const onLog = (level, text) => logs.push(level + " " + text);
const te = new TextEncoder(), td = new TextDecoder();

/** A terminal: its screen, keys, and a wait for some text on the screen. */
function terminal(pod, command, args, options = {}) {
  const p = pod.spawn(command, args, { pty: { cols: 100, rows: 30 }, ...options });
  const t = { p, text: "", keys: p.stdin.getWriter() };
  const waiters = [];
  void (async () => {
    for (const r = p.stdout.getReader(); ;) {
      const { done, value } = await r.read();
      if (done) break;
      t.text += td.decode(value, { stream: true });
      for (const w of waiters.splice(0)) w();
    }
  })();
  t.type = (s) => t.keys.write(te.encode(s));
  t.until = async (what, ms = 20000) => {
    const end = performance.now() + ms;
    while (!(what instanceof RegExp ? what.test(t.text) : t.text.includes(what))) {
      if (performance.now() > end) throw new Error("no " + what + " on the screen: " + JSON.stringify(t.text.slice(-3000)));
      await new Promise((r) => (waiters.push(r), setTimeout(r, 50)));
    }
  };
  return t;
}

async function run() {
  const pod = await Pod.boot({
    guest: false,
    executionOrigin: false,
    engine: {
      fs: () => fsWorker("/pkg/fs-worker/dist/worker.js", { podId, workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] }, { onLog }),
      net: netWorker("/pkg/net-worker/dist/worker.js", { onLog }),
      onLog,
    },
    hostExec: { node: true, workerUrl: "/host-exec/dist/worker.js", onLog },
  });
  const out = {};
  try {
    // isTTY, the size, and a resize
    await pod.fs.writeFile("/workspace/tty.js", "console.log(['tty', process.stdin.isTTY, process.stdout.isTTY, process.stdout.columns, process.stdout.rows].join(' '));\nprocess.stdout.on('resize', () => { console.log(['resized', process.stdout.columns, process.stdout.rows].join(' ')); process.exit(0); });\nsetTimeout(() => process.exit(3), 15000);");
    const a = terminal(pod, "node", ["tty.js"]);
    await a.until("tty true true 100 30");
    await a.p.resize({ cols: 120, rows: 40 });
    await a.until("resized 120 40");
    out.tty = { exit: await a.p.exit, runner: a.p.runner };

    // node's REPL: a prompt, a line, ^C twice
    const r = terminal(pod, "node", []);
    await r.until("> ");
    await r.type("6*7\r");
    await r.until("42");
    await r.type("\x03");
    await r.until("(To exit, press Ctrl+C again");
    await r.type("\x03");
    out.repl = { exit: await r.p.exit, screen: r.text };

    // a cooked read (readline without a terminal of its own: the line discipline's line)
    await pod.fs.writeFile("/workspace/ask.js", "process.stdout.write('name? ');\nprocess.stdin.once('data', (d) => { console.log('hello <' + String(d).trim() + '>'); process.exit(0); });");
    const q = terminal(pod, "node", ["ask.js"]);
    await q.until("name? ");
    await q.type("ab\x7fc\r");
    await q.until("hello <ac>");
    out.cooked = { exit: await q.p.exit, screen: q.text };

    // ^C ends a process without a handler
    const k = terminal(pod, "node", ["-e", "console.log('waiting'); setInterval(() => {}, 1000)"]);
    await k.until("waiting");
    await k.type("\x03");
    out.interrupt = await k.p.exit;

    // ^D: the end of stdin
    const c = terminal(pod, "node", ["-e", "let n = 0; process.stdin.on('data', (d) => (n += d.length)); process.stdin.on('end', () => { console.log('end after ' + n); process.exit(0); })"]);
    await new Promise((r) => setTimeout(r, 300));
    await c.type("abc\r");
    await c.type("\x04");
    await c.until("end after 4");
    out.eof = await c.p.exit;

    // node-pty on a host terminal: its program a host process (node's own, here)
    await pod.fs.mkdir("/workspace/node_modules/node-pty/build/Release", { recursive: true });
    await pod.fs.writeFile("/workspace/node_modules/node-pty/build/Release/pty.node", "");
    await pod.fs.writeFile("/workspace/pty.js", [
      "const tty = require('tty'), fs = require('fs');",
      "const b = require('node-pty/build/Release/pty.node');",
      "const t = b.fork('node', ['-e', 'console.log([\"child\", process.stdout.isTTY, process.stdout.columns].join(\" \"))'], [], '/workspace', 70, 20, -1, -1, true, '', (code, sig) => { console.log(['exit', code, sig].join(' ')); setTimeout(() => process.exit(0), 100); });",
      "const s = new tty.ReadStream(t.fd);",
      "s.on('data', (d) => process.stdout.write('[' + JSON.stringify(String(d)) + ']'));",
      "s.on('error', () => {});",
    ].join("\n"));
    const np = await pod.exec("node", ["pty.js"], { cwd: "/workspace" });
    out.nodePty = { code: np.code, stdout: np.stdout, stderr: np.stderr };
  } finally {
    await pod.dispose();
  }
  return out;
}

window.__hostTerminal = run().catch((e) => ({ error: String(e) + "\n" + (e?.stack ?? ""), logs: logs.slice(-40) }));
window.__hostTerminal.then((r) => (document.getElementById("out").textContent = JSON.stringify(r, null, 2)));
