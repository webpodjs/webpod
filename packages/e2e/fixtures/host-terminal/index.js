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

    // node-pty's bash as a terminal tool starts it (DSH's bash terminal): the host shell, with bash's options, its
    // PROMPT_COMMAND's command-end marker, and /proc's tpgid of the shell (its own group at a prompt, a job's meanwhile)
    await pod.fs.writeFile("/workspace/bash-pty.js", [
      "const tty = require('tty'), fs = require('fs');",
      "const b = require('node-pty/build/Release/pty.node');",
      "const env = ['HOME=/root', 'TERM=xterm-256color', 'PS1=DSH> ', 'PROMPT_COMMAND=printf \"\\033]133;D;%s\\007\" \"$?\"; PS1=\\'DSH> \\''];",
      "let screen = '';",
      "const r = {};",
      "const t = b.fork('/bin/bash', ['--noprofile', '--norc', '-i'], env, '/workspace', 80, 24, -1, -1, true, '', (code, sig) => { console.log(JSON.stringify({ ...r, exit: [code, sig] })); setTimeout(() => process.exit(0), 100); });",
      "const stat = () => fs.readFileSync('/proc/' + t.pid + '/stat', 'utf8').split(' ');",
      "const marks = () => [...screen.matchAll(/\\x1b\\]133;D;(\\d+)\\x07/g)].map((m) => m[1]);",
      "const until = (f) => new Promise((ok) => { const c = () => (f() ? ok() : setTimeout(c, 50)); c(); });",
      "const prompt = (n) => until(() => marks().length >= n && screen.slice(screen.lastIndexOf('133;D;')).includes('DSH> '));",
      "const s = new tty.ReadStream(t.fd);",
      "s.on('data', (d) => { screen += String(d); });",
      "s.on('error', () => {});",
      "(async () => {",
      "  await prompt(1);",
      "  const st = stat();",
      "  r.atPrompt = { group: st[4] === String(t.pid), session: st[5] === String(t.pid), tty: st[6] !== '0', fg: st[7] === String(t.pid) };",
      "  fs.writeSync(t.fd, '(exit 5)\\r');",
      "  await prompt(2);",
      "  fs.writeSync(t.fd, 'node -e \"console.log(\\'job-\\' + \\'up\\'); setTimeout(() => {}, 1500)\"\\r');",
      "  await until(() => screen.includes('job-up'));",
      "  r.inJob = stat()[7] !== String(t.pid) && stat()[7] !== '-1';",
      "  await prompt(3);",
      "  r.afterJob = stat()[7] === String(t.pid);",
      "  r.marks = marks();",
      "  fs.writeSync(t.fd, 'exit 0\\r');",
      "})();",
    ].join("\n"));
    const bp = await pod.exec("node", ["bash-pty.js"], { cwd: "/workspace" });
    out.bashPty = { code: bp.code, stdout: bp.stdout, stderr: bp.stderr };

    // The host shell: sh -c of a script beyond the old subset, a script file, and an interactive one on a terminal
    const sc = await pod.exec("sh", ["-c", "for i in 1 2 3; do printf %s $i; done; echo; x=$(echo sub | tr a-z A-Z 2>/dev/null || echo SUB); echo \"[$x]\"; echo abc | node -e \"process.stdin.on('data', (d) => process.stdout.write(String(d).toUpperCase()))\"; case $HOME in /root) echo home;; esac; exit 4"]);
    out.shC = { code: sc.code, stdout: sc.stdout, stderr: sc.stderr };
    await pod.fs.writeFile("/workspace/run.sh", "#!/bin/sh\nset -e\necho \"script $# $1\"\nf() { echo \"in f: $*\"; }\nf a b\n", { mode: 0o755 });
    const sf = await pod.exec("node", ["-e", "console.log(require('child_process').execSync('./run.sh one', { cwd: '/workspace' }).toString().trim())"]);
    out.shScript = { code: sf.code, stdout: sf.stdout, stderr: sf.stderr };
    const sh = terminal(pod, "sh", [], { env: { HOME: "/root", PS1: "\\w \\$ " } });
    await sh.until("/workspace # ");
    await sh.type("echo hi $((6*7))\r");
    await sh.until("hi 42");
    await sh.type("cd /tmp && pwd\r");
    await sh.until("/tmp # ");
    await sh.type("node -e \"setInterval(() => {}, 1000); console.log('ready-' + 1)\"\r");
    await sh.until("ready-1");
    await sh.type("\x03");
    await sh.until(/ready-1[\s\S]*\/tmp # $/);
    await sh.type("echo status $?\r");
    await sh.until("status 130");
    await sh.type("node -e \"process.stdin.once('data', (d) => { console.log('read ' + String(d).trim()); process.exit(0); })\"\r");
    await new Promise((r) => setTimeout(r, 1500));
    await sh.type("typed\r");
    await sh.until("read typed");
    // Job control: ^Z stops the foreground job (its ticks stop), jobs lists it, fg continues it, bg runs it on
    const ticks = () => Math.max(0, ...[...sh.text.matchAll(/tick-(\d+)/g)].map((x) => Number(x[1])));
    await sh.type("node -e \"let n = 0; setInterval(() => console.log('tick-' + ++n), 100)\"\r");
    await sh.until("tick-3");
    await sh.type("\x1a");
    await sh.until(/\[1\]\+  Stopped/);
    await new Promise((r) => setTimeout(r, 300));
    const atStop = ticks();
    await new Promise((r) => setTimeout(r, 1000));
    const jobs = { quiet: ticks() === atStop };
    await sh.type("echo stopped $?\r");
    await sh.until("stopped 148");
    await sh.type("jobs\r");
    await sh.until(/\[1\]  Stopped/);
    await sh.type("fg\r");
    await sh.until("tick-" + (atStop + 3));
    jobs.resumed = true;
    await sh.type("\x1a");
    await sh.until(/Stopped[\s\S]*Stopped/);
    await new Promise((r) => setTimeout(r, 300));
    const again = ticks();
    await sh.type("bg\r");
    await sh.until("tick-" + (again + 3));
    jobs.background = true;
    await sh.type("kill %1\r");
    await new Promise((r) => setTimeout(r, 500));
    await sh.type("echo after-kill\r");
    await sh.until("after-kill");
    // node's REPL (raw mode: its readline's ^Z stops it, as process.kill(process.pid, 'SIGTSTP')), then fg
    await sh.type("node\r");
    await sh.until('Type ".help" for more information.');
    await new Promise((r) => setTimeout(r, 300));
    await sh.type("\x1a");
    await sh.until(/\]\+  Stopped  node\r\n/);
    await sh.type("fg\r");
    await new Promise((r) => setTimeout(r, 500));
    await sh.type("6*7\r");
    await sh.until(/fg[\s\S]*42/);
    await sh.type(".exit\r");
    await sh.until(/\.exit\r\r\n[\s\S]*\/tmp # /);
    await sh.type("echo repl $?\r");
    await sh.until("repl 0");
    jobs.repl = true;
    out.jobs = jobs;
    await sh.type("exit 3\r");
    out.shInteractive = { exit: await sh.p.exit, screen: sh.text };
  } finally {
    await pod.dispose();
  }
  return out;
}

window.__hostTerminal = run().catch((e) => ({ error: String(e) + "\n" + (e?.stack ?? ""), logs: logs.slice(-40) }));
window.__hostTerminal.then((r) => (document.getElementById("out").textContent = JSON.stringify(r, null, 2)));
