// Mock host node Worker (@webpodjs/host-exec protocol 1, src/host-exec/protocol.ts) for the
// controller's tests. argv: [execPath, "-e", JSON list of actions] (see run()), npm's cli, or a script with the
// actions in env MOCK_ACTIONS. Control messages (signal, resize, out-closed) after start go to "await" / "spam".
import { parentPort, workerData } from "node:worker_threads";
import { PipeReader, PipeWriter, createPipe } from "../../dist/host-exec/pipe.js";

const te = new TextEncoder();
const td = new TextDecoder();
// node-lib.json indexed (the controller's indexSources): its modules as id=source, a chunk's as id@file.
const indexedLib = (buf) => {
  const u8 = new Uint8Array(buf), dv = new DataView(buf), part = (i) => td.decode(u8.slice(dv.getUint32(8 + i * 8, true), dv.getUint32(8 + i * 8, true) + (dv.getUint32(12 + i * 8, true) & 0x7fffffff)));
  return Array.from({ length: dv.getUint32(4, true) }, (_, i) => part(2 * i) + (dv.getUint32(12 + (2 * i + 1) * 8, true) & 0x80000000 ? "@" : "=") + part(2 * i + 1)).join(",");
};
let boot = null;
const controls = [];
let onControl = null;
// Unix sockets: an accepted connection gets "hello from <pid>" and FIN; the rest waits in unix for run().
let myPid = 0, myArgv = null;
const unix = [];
let onUnix = null;
const unixMessage = (match) => new Promise((resolve) => {
  const look = () => {
    const i = unix.findIndex(match);
    if (i < 0) return false;
    resolve(unix.splice(i, 1)[0]);
    return true;
  };
  if (!look()) onUnix = () => { if (look()) onUnix = null; };
});

// Relayed ports' messages (relay, relay-bounced): a thread echoes a relay back to thread 0; a Worker answers drain with
// drained (a thread relays "drain" to thread 0 first), but a busy one (a "hang-busy" thread); the rest waits in relays.
const relays = [];
let onRelay = null;
let started = null, busy = false;
// UDP: the datagrams the controller hands over, for run()'s udp-recv.
const datagrams = [];
let onDatagram = null;

parentPort.on("message", (m) => {
  if (m.type === "mem") {
    // (host-exec's mem-report.js: a memory of its own, and one it imports, which the sums leave to its maker)
    const shared = { shared: true, initial: 65536, maximum: 1 << 20, bytes: 131072 };
    return parentPort.postMessage({ type: "mem", id: m.id, report: { ...(myPid ? { pid: myPid, argv: myArgv } : { warm: true }), uptimeMs: 1, heap: null, memories: [{ label: "mock", origin: "new", ...shared }, { label: null, origin: "import", ...shared }], webWorkers: 0 } });
  }
  if (m.type === "relay" && boot?.thread) {
    const { port, sab } = m.msg, t = port ? [port] : [];
    parentPort.postMessage({ type: "relay", tid: 0, msg: { echo: m.msg.text, from: boot.thread.tid, relay: started?.relay, shared: sab instanceof SharedArrayBuffer, port }, transfer: t }, t);
  } else if (m.type === "drain") {
    if (busy) return;
    if (boot?.thread) parentPort.postMessage({ type: "relay", tid: 0, msg: { echo: "drain", from: boot.thread.tid }, transfer: [] }, []);
    parentPort.postMessage({ type: "drained" });
  } else if (m.type === "relay" || m.type === "relay-bounced") {
    relays.push(m);
    onRelay?.();
  } else if (m.type === "udp-message") {
    datagrams.push(m);
    onDatagram?.();
  } else if (m.type === "signal" || m.type === "resize" || m.type === "out-closed" || m.type === "child-exit") {
    controls.push(m);
    onControl?.();
  } else if (m.type === "unix-accept") {
    m.port.postMessage({ type: "data", data: te.encode("hello from " + myPid) });
    m.port.postMessage({ type: "end" });
  } else if (m.type === "unix-connected" || m.type === "unix-gone") {
    unix.push(m);
    onUnix?.();
  } else if (m.type === "boot") {
    if (workerData?.failBoot) return parentPort.postMessage({ type: "error", message: "boot failed (mock)" });
    boot = m;
    // bootMs: a boot that takes a while, as a real one's 200 ms.
    // (its version: the SDK's, as a Worker of the same release says, else workerData's)
    const booted = () => parentPort.postMessage({ type: "booted", version: workerData?.version === undefined ? m.sdk : workerData.version ?? undefined, protocol: workerData?.protocol ?? m.protocol, mounts: m.mounts.map((x) => x.prefix), tree: !!m.tree });
    if (workerData?.bootMs) setTimeout(booted, workerData.bootMs);
    else booted();
  } else if (m.type === "start") {
    void run(m).catch((e) => parentPort.postMessage({ type: "error", message: String(e?.stack ?? e) }));
  }
});

async function run(m) {
  myPid = m.pid;
  started = m;
  myArgv = m.argv;
  const report = (x, t) => {
    if (m.port) m.port.postMessage(x, t);
    else parentPort.postMessage(x, t);
    // A detached child's end goes to the controller too (host-exec's worker.js).
    if (m.port && m.detached && (x.type === "exit" || x.type === "fallback")) parentPort.postMessage({ type: "detached-exit" });
  };
  // A WASIX program's wasm thread: says on its port what it was booted and started with.
  if (m.wasixThread) {
    m.port.postMessage({ pid: m.pid, ppid: m.ppid, uid: m.uid, argv: m.argv, mounts: boot.mounts.map((b) => b.prefix), wasi: boot.wasi ?? null, net: !!boot.net, sources: !!boot.sources, ...(m.rootFiles ? { rootFiles: m.rootFiles.map((f) => f.path) } : {}) });
    return;
  }
  // A worker_threads thread (boot.thread): answers the first message on its environment port with what it was
  // started with, then exits with code 3 (or hangs, for "thread-hang" threads).
  if (boot.thread) {
    m.thread.envPort.once("message", (x) => {
      m.thread.envPort.postMessage({ got: x, tid: boot.thread.tid, name: boot.thread.name, pid: m.pid, ppid: m.ppid, argv: m.argv, env: m.env, cwd: m.cwd, bcPrefix: m.thread.bcPrefix, mounts: boot.mounts.map((b) => b.prefix) });
      if (x === "hang-busy") busy = true;
      else if (x !== "hang") report({ type: "exit", code: 3 });
    });
    return;
  }
  const out = (fd, s) => report({ type: "out", fd, data: te.encode(s) });
  const exit = (code) => report({ type: "exit", code, signal: null });
  if (m.argv[1]?.endsWith("npm-cli.js")) {
    out(1, "npm " + m.argv.slice(2).join(" ") + "\n");
    return exit(0);
  }
  const actions = m.argv[1] === "-e" ? m.argv[2] : m.env?.MOCK_ACTIONS;
  if (actions === undefined) {
    out(2, "mock: unknown argv " + JSON.stringify(m.argv) + "\n");
    return exit(9);
  }
  const pids = new Int32Array(boot.pids);
  const control = () => (controls.length ? Promise.resolve(controls.shift()) : new Promise((r) => (onControl = () => { onControl = null; r(controls.shift()); })));
  for (const a of JSON.parse(actions)) {
    const [op, ...x] = a;
    if (op === "out") out(x[0], x[1]);
    else if (op === "start") out(1, JSON.stringify({ argv: m.argv, cwd: m.cwd, pid: m.pid, ppid: m.ppid, uid: m.uid, gid: m.gid, umask: m.umask, tty: m.tty, size: m.size, stdinDemand: m.stdinDemand, env: m.env, marks: m.marks, landlock: m.landlock, landlockNotice: m.landlockNotice }) + "\n");
    else if (op === "signals" || op === "tty") {
      report(op === "signals" ? { type: "signals", signals: x[0] } : { type: "tty", fd: x[0], raw: x[1] });
      // (a child's to the controller too, as host-exec's worker.js host.onSignals: another process's kill reaches them)
      if (op === "signals" && m.port) parentPort.postMessage({ type: "signals", signals: x[0] });
    }
    else if (op === "await") out(1, JSON.stringify(await control()) + "\n");
    else if (op === "spam") {
      // Output until the stream loses its reader, then say so on the other.
      for (let i = 0; !controls.some((c) => c.type === "out-closed" && c.fd === x[0]); i++) {
        out(x[0], "x".repeat(4096));
        await new Promise((r) => setTimeout(r, 1));
        if (i > 20000) return exit(8);
      }
      out(x[0] === 1 ? 2 : 1, "closed\n");
    } else if (op === "catd") {
      // cat, asking for stdin as the shim's processes do (stdin-want before each read of an empty pipe).
      const r = new PipeReader(m.stdin);
      const buf = new Uint8Array(4096);
      for (;;) {
        if (r.available() === 0 && !r.closed()) report({ type: "stdin-want", bytes: buf.length });
        const n = r.read(buf);
        if (n <= 0) break;
        report({ type: "out", fd: 1, data: buf.slice(0, n) });
        if (x[0] === "once") break;
      }
    }
    else if (op === "exit") return exit(x[0]);
    else if (op === "ipc") {
      // An IPC channel (start's ipc and port, NODE_CHANNEL_FD): x[0] sent first (and a node-internal message, which the
      // app's end leaves out), split across frames; then each message back as { echo, fd, mode }, until { bye }, which
      // ends the channel; or the app's end of it.
      const send = (msg) => { const b = te.encode(JSON.stringify(msg) + "\n"); return b; };
      const first = new Uint8Array([...send({ cmd: "NODE_HANDLE_ACK" }), ...send(x[0])]);
      const cut = first.length - 3;
      m.port.postMessage({ type: "ipc", data: first.slice(0, cut) });
      m.port.postMessage({ type: "ipc", data: first.slice(cut) });
      let partial = "";
      await new Promise((resolve) => m.port.on("message", (f) => {
        if (f?.type === "ipc-end") return resolve();
        if (f?.type !== "ipc") return;
        const lines = (partial + td.decode(f.data)).split("\n");
        partial = lines.pop();
        for (const line of lines) {
          const msg = JSON.parse(line);
          if (msg.bye) { m.port.postMessage({ type: "ipc-end" }); return resolve(); }
          m.port.postMessage({ type: "ipc", data: send({ echo: msg, fd: m.env.NODE_CHANNEL_FD, mode: m.env.NODE_CHANNEL_SERIALIZATION_MODE, ipc: m.ipc }) });
        }
      }));
      out(1, "ipc ended\n");
    }
    else if (op === "cpus") out(1, boot.cpus + "\n");
    //: whether its owner takes its output (start's outCredit); output in 64 KB chunks
    else if (op === "credit") out(1, JSON.stringify({ outCredit: !!m.outCredit }) + "\n");
    else if (op === "big") { for (let n = 0; n < x[0]; n += 65536) out(1, "x".repeat(Math.min(65536, x[0] - n))); }
    else if (op === "bigw") {
      // As worker.js writes: waiting while 1 MB of what it wrote is not taken (outCredit); how far ahead it got, on stderr.
      const c = m.outCredit ? new Int32Array(m.outCredit) : null;
      let sent = 0, maxAhead = 0;
      for (let n = 0; n < x[0]; n += 65536) {
        const k = Math.min(65536, x[0] - n);
        if (c) for (;;) { const ahead = (sent - Atomics.load(c, 0)) | 0; if (ahead <= 0 || ahead + k <= 1 << 20 || Atomics.load(c, 1)) break; Atomics.wait(c, 0, Atomics.load(c, 0), 1000); }
        maxAhead = Math.max(maxAhead, (sent - (c ? Atomics.load(c, 0) : 0)) | 0);
        sent = (sent + k) | 0;
        out(1, "x".repeat(k));
      }
      out(2, JSON.stringify({ credit: !!c, maxAhead }) + "\n");
    }
    else if (op === "guestWindow") {
      // A guest cat of n bytes, this owner taking none of its output for a while: what came meanwhile, then all of it.
      const n = x[0], ch = new MessageChannel(), pid = Atomics.add(pids, 0, 1);
      parentPort.postMessage({ type: "spawn", pid, ppid: m.pid, runner: "guest", file: "cat", argv: ["cat"], env: {}, cwd: m.cwd, stdio: ["pipe", "pipe", "pipe"], stdin: null, outAcks: true, port: ch.port2 }, [ch.port2]);
      let acks = false, got = 0, taking = false, stdinAcked = 0;
      const ended = new Promise((resolve) => ch.port1.on("message", (r) => {
        if (r.type === "acks") acks = true;
        else if (r.type === "stdin-ack") stdinAcked++;
        else if (r.type === "out") { got += r.data.length; if (taking) ch.port1.postMessage({ type: "out-ack", bytes: r.data.length }); }
        else if (r.type === "exit") resolve(r);
      }));
      await new Promise((r) => setTimeout(r, 50));
      const chunk = te.encode("y".repeat(65536));
      for (let k = 0; k < n; k += chunk.length) ch.port1.postMessage({ type: "stdin", data: chunk, ack: acks });
      ch.port1.postMessage({ type: "stdin-end" });
      await new Promise((r) => setTimeout(r, 500));
      const early = got;
      taking = true;
      ch.port1.postMessage({ type: "out-ack", bytes: got });
      const st = await ended;
      ch.port1.close();
      parentPort.postMessage({ type: "reap", pid });
      out(1, JSON.stringify({ acks, stdinAcked, early, total: got, code: st.code }) + "\n");
    }
    else if (op === "guestChild") {
      // A guest child (a tool's fallback rerun: x[0] its reason, the rest its argv): its exit and what it said
      const [reason, ...argv] = x, ch = new MessageChannel(), pid = Atomics.add(pids, 0, 1);
      parentPort.postMessage({ type: "spawn", pid, ppid: m.pid, runner: "guest", file: argv[0], argv, env: {}, cwd: m.cwd, stdio: ["pipe", "pipe", "pipe"], stdin: null, outAcks: true, reason, port: ch.port2 }, [ch.port2]);
      let said = "";
      const st = await new Promise((resolve) => ch.port1.on("message", (r) => { if (r.type === "out") said += td.decode(r.data); else if (r.type === "exit") resolve(r); }));
      ch.port1.close();
      parentPort.postMessage({ type: "reap", pid });
      out(1, JSON.stringify({ code: st.code, said }) + "\n");
    }
    //: whether it has a stdin (none: a guest's < /dev/null)
    else if (op === "stdin") out(1, JSON.stringify({ stdin: m.stdin !== null }) + "\n");
    // A wasi child's: its start's module, and what its boot had.
    else if (op === "wasiInfo") out(1, JSON.stringify({ wasm: m.wasm ?? null, wasi: boot.wasi ?? null, sources: !!boot.sources, net: !!boot.net, ...(m.signals ? { signals: m.signals } : {}), ...(m.rootFiles ? { rootFiles: m.rootFiles.map((f) => f.path) } : {}) }) + "\n");
    //: start's rootFiles (their bytes, one SharedArrayBuffer for all) and the CA's variables of its environment
    else if (op === "rootFiles") out(1, JSON.stringify({ files: (m.rootFiles ?? []).map((f) => [f.path, f.mode.toString(8), new TextDecoder().decode(f.data.slice()), f.data.buffer instanceof SharedArrayBuffer]), SSL_CERT_FILE: m.env.SSL_CERT_FILE ?? null, SSL_CERT_DIR: m.env.SSL_CERT_DIR ?? null, CURL_CA_BUNDLE: m.env.CURL_CA_BUNDLE ?? null }) + "\n");
    else if (op === "libChunks") out(1, JSON.stringify({ boot: Object.keys(boot.libChunks ?? {}), start: Object.keys(m.libChunks ?? {}), shared: [...Object.values(boot.libChunks ?? {}), ...Object.values(m.libChunks ?? {})].every((b) => b instanceof SharedArrayBuffer), lib: boot.sources ? indexedLib(boot.sources) : null }) + "\n");
    else if (op === "info") out(1, JSON.stringify({ pid: m.pid, ppid: m.ppid, cwd: m.cwd, uid: m.uid, env: m.env, argv: m.argv, mounts: boot.mounts.map((b) => b.prefix), gen: boot.mounts[0].session.gen, net: !!boot.net, ifaces: boot.ifaces ?? null, events: !!boot.mounts[0].events, wasm: [...Object.keys(boot.wasmModules ?? {}), ...Object.keys(m.wasmModules ?? {})], startWasm: Object.keys(m.wasmModules ?? {}), sources: !!boot.sources, guest: m.guest ?? null, tree: !!boot.tree, trees: [boot.tree, ...(boot.trees ?? []), ...(m.trees ?? [])].filter(Boolean).map((t) => (t.buf ? ["deferred", t.id, new Uint8Array(t.buf)[0]] : [t instanceof SharedArrayBuffer, new Uint8Array(t)[0]])), bootTrees: boot.trees?.length ?? 0, startTrees: m.trees?.length ?? 0 }) + "\n");
    // A read of the last deferred tree's part x[0], as ro-tree.js's: it asks for it (tree-want: one that failed too) and
    // waits while it is not in; its state and its first bytes.
    else if (op === "treeRead") {
      const d = [boot.tree, ...(boot.trees ?? []), ...(m.trees ?? [])].filter((t) => t?.buf).at(-1), st = new Int32Array(d.state), at = new Float64Array(d.offsets)[x[0]];
      if (Atomics.load(st, x[0]) !== 1) parentPort.postMessage({ type: "tree-want", id: d.id, part: x[0] });
      while (Atomics.load(st, x[0]) === 0) Atomics.wait(st, x[0], 0, 1000);
      out(1, JSON.stringify({ state: Atomics.load(st, x[0]), bytes: [...new Uint8Array(d.buf, at, 4)] }) + "\n");
    }
    else if (op === "cat") {
      const r = m.stdin ? new PipeReader(m.stdin) : null;
      const buf = new Uint8Array(4096);
      for (let n; r && (n = r.read(buf)) > 0; ) report({ type: "out", fd: 1, data: buf.slice(0, n) });
    } else if (op === "wasm") parentPort.postMessage({ type: "wasm-module", key: x[0], module: new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0])) });
    else if (op === "fallback") return report({ type: "fallback", reason: x[0], rerun: x[1] });
    else if (op === "hang") return;
    // (its loop blocked for x[0] ms: no message is taken meanwhile)
    else if (op === "block") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, x[0]);
    else if (op === "wait") await new Promise((r) => setTimeout(r, x[0]));
    else if (op === "listen") {
      // tcp_wrap's listen: blocks on ctl for the controller's answer.
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "listen", address: x[0], port: x[1], uid: m.uid ?? 0 });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, td.decode(new Uint8Array(boot.ctl, 12, n).slice()) + "\n");
    } else if (op === "unlisten") parentPort.postMessage({ type: "unlisten", req: x[0] });
    // /proc (host-exec's src/proc-vfs.js): its proc-info as a Worker posts it at its start (x[0]: a cwd of its own, as
    // after a chdir), and a read that blocks on ctl for the controller's answer (pid "self": this process's)
    else if (op === "procInfo") parentPort.postMessage({ type: "proc-info", argv: m.argv, env: m.env, cwd: x[0] ?? m.cwd, start: 1000 });
    else if (op === "proc") {
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "proc", ...x[0], ...(x[0].pid === "self" ? { pid: myPid } : {}) });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, td.decode(new Uint8Array(boot.ctl, 12, n).slice()) + "\n");
    }
    else if (op === "guestWhich") {
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "guest-which", candidates: x[0] });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, td.decode(new Uint8Array(boot.ctl, 12, n).slice()) + "\n");
    }
    else if (op === "reserve") {
      // A tool's memoryMB: blocks on ctl for the controller's answer ({ granted } or { error }), when it answers.
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "reserve", mb: x[0], what: x[1] });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, JSON.stringify({ t: x[1], memory: !!boot.memory, ...JSON.parse(td.decode(new Uint8Array(boot.ctl, 12, n).slice())) }) + "\n");
    }
    else if (op === "killPid") {
      // process.kill of another pid ("ppid": its parent's; "pid": its own, as another's would be): blocks on ctl for the
      // controller's answer ({ errno }).
      const names = { 0: null, 9: "SIGKILL", 13: "SIGPIPE", 15: "SIGTERM" };
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "kill-pid", pid: x[0] === "ppid" ? m.ppid : x[0] === "pid" ? m.pid : x[0], signal: names[x[1]] ?? null, signum: x[1] });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, td.decode(new Uint8Array(boot.ctl, 12, n).slice()) + "\n");
    }
    else if (op === "unix-listen") {
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "unix-listen", key: x[0], ...(x[1] !== undefined ? { umask: x[1] } : {}) });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, td.decode(new Uint8Array(boot.ctl, 12, n).slice()) + "\n");
    } else if (op === "unix-unlisten") parentPort.postMessage({ type: "unix-unlisten", req: x[0] });
    // UDP: bind (blocks on ctl), send, and the next datagram that comes.
    else if (op === "udp-bind") {
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "udp-bind", family: x[0], address: x[1], port: x[2], reuse: !!x[3], v6only: false });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, td.decode(new Uint8Array(boot.ctl, 12, n).slice()) + "\n");
    } else if (op === "udp-send") {
      const data = te.encode(x[3]);
      parentPort.postMessage({ type: "udp-send", sid: x[0], family: 4, address: x[1], port: x[2], data }, [data.buffer]);
    } else if (op === "udp-close") parentPort.postMessage({ type: "udp-close", sid: x[0] });
    else if (op === "udp-recv") {
      if (!datagrams.length) await new Promise((r) => (onDatagram = () => { onDatagram = null; r(); }));
      const d = datagrams.shift();
      out(1, JSON.stringify({ sid: d.sid, data: td.decode(d.data), from: d.from }) + "\n");
    }
    else if (op === "crypto") {
      // impl-crypto.js's synchronous WebCrypto calls ({ hex } is bytes): blocks on ctl for the controller's answer.
      const bytes = (a) => (Array.isArray(a) ? a.map(bytes) : a && typeof a === "object" ? (typeof a.hex === "string" ? Uint8Array.from(a.hex.match(/../g) ?? [], (h) => parseInt(h, 16)) : Object.fromEntries(Object.entries(a).map(([k, v]) => [k, bytes(v)]))) : a);
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "crypto", calls: x[0].map((c) => ({ op: c.op, args: bytes(c.args) })) });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, td.decode(new Uint8Array(boot.ctl, 12, n).slice()) + "\n");
    }
    else if (op === "asset" || op === "lib-chunk") {
      // worker.js host.codecWasm: a file next to the Worker, fetched by the controller; its JSON and the bytes' hex (a
      // chunk of node-lib.json: its modules, from its indexed bytes, as id=source).
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: op, name: x[0] });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      const r = JSON.parse(td.decode(new Uint8Array(boot.ctl, 12, n).slice()));
      const bytes = r.size ? new Uint8Array(boot.ctl, 12 + n, r.size).slice() : null;
      out(1, JSON.stringify(r) + (bytes ? " " + (op === "asset" ? Buffer.from(bytes).toString("hex") : indexedLib(bytes.buffer)) : "") + "\n");
    }
    else if (op === "unix-connect") {
      // ["unix-connect", key, "hold"?]: what the listener sends until its FIN; held: then until it is gone.
      const id = Math.random();
      parentPort.postMessage({ type: "unix-connect", id, key: x[0] });
      const r = await unixMessage((u) => u.type === "unix-connected" && u.id === id);
      if (r.error) out(1, JSON.stringify({ error: r.error, ...(r.errno !== undefined ? { errno: r.errno } : {}), ...(r.guest ? { guest: true } : {}) }) + "\n");
      else {
        let got = "";
        await new Promise((resolve) => r.port.on("message", (d) => { if (d.type === "data") got += td.decode(d.data); else if (d.type === "end") resolve(); }));
        out(1, "got " + got + "\n");
        if (x[1] === "hold") {
          await unixMessage((u) => u.type === "unix-gone" && u.cid === r.cid);
          out(1, "gone\n");
        }
        // As close(2) of a connection whose bytes it read: its FIN, then the close.
        r.port.postMessage({ type: "end" });
        r.port.close();
        parentPort.postMessage({ type: "unix-close", cid: r.cid });
      }
    }
    else if (op === "sleep") await new Promise((r) => setTimeout(r, x[0]));
    else if (op === "spawnKill") {
      // A child killed at once, before its Worker is up: x[1] "own", its parent's kill, then process.kill(its pid, 0);
      // "other", process.kill(its pid, SIGTERM) as another process's. Blocks on ctl for { errno }.
      const pid = Atomics.add(new Int32Array(boot.pids), 0, 1), ch = new MessageChannel();
      parentPort.postMessage({ type: "spawn", pid, ppid: m.pid, runner: "node", file: "node", argv: x[0], env: {}, cwd: m.cwd, stdio: ["pipe", "pipe", "pipe"], stdin: createPipe(1 << 12), port: ch.port2 }, [ch.port2]);
      if (x[1] === "own") parentPort.postMessage({ type: "kill", pid, signal: "SIGTERM" });
      const ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "kill-pid", pid, ...(x[1] === "own" ? { signal: null, signum: 0 } : { signal: "SIGTERM", signum: 15 }) });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const n = new DataView(boot.ctl).getUint32(8, true);
      out(1, td.decode(new Uint8Array(boot.ctl, 12, n).slice()) + "\n");
    }
    else if (op === "spawnNoWait") {
      // A child left running (its parent exits without waiting for it): stdin never closed. x[1]: { detached }.
      const pid = Atomics.add(new Int32Array(boot.pids), 0, 1), ch = new MessageChannel();
      parentPort.postMessage({ type: "spawn", pid, ppid: m.pid, runner: "node", file: "node", argv: x[0], env: {}, cwd: m.cwd, stdio: ["pipe", "pipe", "pipe"], stdin: createPipe(1 << 12), port: ch.port2, ...(x[1]?.detached ? { detached: true } : {}) }, [ch.port2]);
    }
    else if (op === "thread") {
      // [op, message, end?]: starts thread 1, sends message on its environment port, prints the answer and its exit
      // (or the controller's refusal on the thread's port: maxThreads).
      const env = new MessageChannel(), ctl = new MessageChannel();
      parentPort.postMessage({ type: "thread", tid: 1, name: "T", env: { A: "1" }, execArgv: ["--x"], cwd: m.cwd, envPort: env.port2, port: ctl.port2, threadIds: new SharedArrayBuffer(4), bcPrefix: "p:" }, [env.port2, ctl.port2]);
      env.port1.postMessage(x[0]);
      const ctlMsgs = [];
      let wake = null;
      ctl.port1.on("message", (e) => { ctlMsgs.push(e); wake?.(); });
      const nextCtl = () => (ctlMsgs.length ? Promise.resolve(ctlMsgs.shift()) : new Promise((r) => (wake = () => { wake = null; r(ctlMsgs.shift()); })));
      // (a refused thread's environment port is closed by the controller: envClosed)
      let envClosed = false;
      env.port1.once("close", () => { envClosed = true; });
      const answer = await Promise.race([new Promise((r) => env.port1.once("message", r)), nextCtl().then((e) => ({ refused: e }))]);
      if (answer.refused) {
        for (let i = 0; i < 100 && !envClosed; i++) await new Promise((r) => setTimeout(r, 10));
        answer.envClosed = envClosed;
      }
      out(1, JSON.stringify(answer) + "\n");
      if (!answer.refused && x[0] !== "hang") {
        out(1, JSON.stringify(await nextCtl()) + "\n");
        if (x[1] !== false) parentPort.postMessage({ type: "thread-end", tid: 1 });
      }
      env.port1.close();
      ctl.port1.close();
    }
    else if (op === "relay") {
      // Starts thread 1 (it hangs), relays a message with a SharedArrayBuffer and a port to it and prints what came
      // back; ends it, relays again and prints what came back then (the controller's relay-bounced).
      const env = new MessageChannel(), ctl = new MessageChannel();
      parentPort.postMessage({ type: "thread", tid: 1, name: "T", env: {}, execArgv: [], cwd: m.cwd, envPort: env.port2, port: ctl.port2, threadIds: new SharedArrayBuffer(4), bcPrefix: "p:" }, [env.port2, ctl.port2]);
      env.port1.postMessage("hang");
      await new Promise((r) => env.port1.once("message", r));
      // (thread 1's answer to its drain, once it is ending, is not what this waits for: it may come before the bounce)
      const take = async () => (relays.length ? relays.shift() : await new Promise((r) => (onRelay = () => { onRelay = null; r(relays.shift()); })));
      const next = async () => { for (;;) { const m = await take(); if (m.msg?.echo !== "drain") return m; } };
      for (const end of [false, true]) {
        if (end) parentPort.postMessage({ type: "thread-end", tid: 1 });
        const ch = new MessageChannel();
        parentPort.postMessage({ type: "relay", tid: 1, msg: { text: "hi", sab: new SharedArrayBuffer(8), port: ch.port2 }, transfer: [ch.port2] }, [ch.port2]);
        const back = await next();
        // The port in it is a port still (its peer gets what goes on it).
        const echo = new Promise((r) => ch.port1.once("message", r));
        back.msg.port.postMessage("through");
        out(1, JSON.stringify({ type: back.type, relayFlag: m.relay, echo: back.msg.echo, from: back.msg.from, threadRelay: back.msg.relay, shared: back.msg.shared ?? back.msg.sab instanceof SharedArrayBuffer, port: await echo }) + "\n");
        ch.port1.close();
      }
      env.port1.close();
      ctl.port1.close();
    }
    else if (op === "threadEnd") {
      // [op]: starts thread 1 and ends it at once, before its Worker booted (terminate() right after new Worker()).
      const env = new MessageChannel(), ctl = new MessageChannel();
      parentPort.postMessage({ type: "thread", tid: 1, name: "T", env: {}, execArgv: [], cwd: m.cwd, envPort: env.port2, port: ctl.port2, threadIds: new SharedArrayBuffer(4), bcPrefix: "p:" }, [env.port2, ctl.port2]);
      parentPort.postMessage({ type: "thread-end", tid: 1, terminated: true });
      env.port1.close();
      ctl.port1.close();
    }
    else if (op === "wasixThread") {
      // A WASIX program's process: starts its wasm thread, prints what the thread says and its own pid, then
      // ends it (thread-end) unless [op, false].
      const ch = new MessageChannel();
      parentPort.postMessage({ type: "wasix-thread", tid: 1, port: ch.port2 }, [ch.port2]);
      const got = await new Promise((r) => ch.port1.once("message", r));
      out(1, JSON.stringify({ self: m.pid, thread: got }) + "\n");
      if (x[0] !== false) parentPort.postMessage({ type: "thread-end", tid: 1 });
      ch.port1.close();
    }
    else if (op === "relay-follow") {
      // Starts thread 1 (it hangs). A relay for a port's end on its way to a thread (tid -1, its inbox's header 0) waits
      // for its claim there, which says thread 1: it goes there. Thread 1 ends: drained (it relays "drain" to thread 0
      // first), and a relay to it goes to the thread the header says now (0: here); one whose end closed (-1) comes back.
      const env = new MessageChannel(), ctl = new MessageChannel();
      parentPort.postMessage({ type: "thread", tid: 1, name: "T", env: {}, execArgv: [], cwd: m.cwd, envPort: env.port2, port: ctl.port2, threadIds: new SharedArrayBuffer(4), bcPrefix: "p:" }, [env.port2, ctl.port2]);
      env.port1.postMessage("hang");
      await new Promise((r) => env.port1.once("message", r));
      const next = () => (relays.length ? Promise.resolve(relays.shift()) : new Promise((r) => (onRelay = () => { onRelay = null; r(relays.shift()); })));
      const box = new SharedArrayBuffer(64), head = new Int32Array(box, 0, 6), tag = 7, count = 16;
      const claim = (t) => { Atomics.store(head, 3, t); Atomics.notify(head, 3); };
      parentPort.postMessage({ type: "relay", tid: -1, msg: { text: "on its way", box, tag, count }, transfer: [] });
      await new Promise((r) => setTimeout(r, 100));
      const early = relays.length;
      claim(tag * count + 1 + 1);
      const to = await next();
      out(1, JSON.stringify({ early, type: to.type, echo: to.msg.echo, from: to.msg.from }) + "\n");
      parentPort.postMessage({ type: "thread-end", tid: 1 });
      const drained = await next();
      claim(tag * count + 0 + 1);
      parentPort.postMessage({ type: "relay", tid: 1, msg: { text: "after", box, tag, count }, transfer: [] });
      const after = await next();
      claim(-1);
      parentPort.postMessage({ type: "relay", tid: -1, msg: { text: "closed", box, tag, count }, transfer: [] });
      const closed = await next();
      // Closed, its sender's end on its way: back to the sender's thread once that one has it (here).
      const back = new SharedArrayBuffer(64), backHead = new Int32Array(back, 0, 6);
      parentPort.postMessage({ type: "relay", tid: -1, msg: { text: "back on its way", box, back, tag, count }, transfer: [] });
      await new Promise((r) => setTimeout(r, 100));
      const early2 = relays.length;
      Atomics.store(backHead, 3, tag * count + 0 + 1);
      Atomics.notify(backHead, 3);
      const backed = await next();
      out(1, JSON.stringify({ drained: drained.msg.echo, after: [after.type, after.msg.text], closed: [closed.type, closed.msg.text], early2, backed: [backed.type, backed.msg.text] }) + "\n");
      env.port1.close();
      ctl.port1.close();
    }
    else if (op === "thread-end-busy") {
      // [op, terminated]: starts thread 1, busy (it never answers drain), ends it (thread-end, terminated or not), prints
      // when, and stays a while.
      const env = new MessageChannel(), ctl = new MessageChannel();
      parentPort.postMessage({ type: "thread", tid: 1, name: "T", env: {}, execArgv: [], cwd: m.cwd, envPort: env.port2, port: ctl.port2, threadIds: new SharedArrayBuffer(4), bcPrefix: "p:" }, [env.port2, ctl.port2]);
      env.port1.postMessage("hang-busy");
      await new Promise((r) => env.port1.once("message", r));
      const at = Date.now();
      parentPort.postMessage({ type: "thread-end", tid: 1, ...(x[0] ? { terminated: true } : {}) });
      await new Promise((r) => setTimeout(r, 1500));
      out(1, JSON.stringify({ at }) + "\n");
      env.port1.close();
      ctl.port1.close();
    }
    else if (op === "crash") return parentPort.postMessage({ type: "error", message: x[0] });
    else if (op === "spawn") {
      const c = x[0], pid = Atomics.add(pids, 0, 1), ch = new MessageChannel();
      const stdin = c.runner === "node" || c.runner === "wasi" ? createPipe(1 << 12) : null;
      parentPort.postMessage({ type: "spawn", pid, ppid: m.pid, runner: c.runner, file: c.file ?? "node", argv: c.argv, env: c.env ?? {}, cwd: c.cwd ?? m.cwd, stdio: c.stdio ?? ["pipe", "pipe", "pipe"], stdin, ...(c.credit ? { outCredit: new SharedArrayBuffer(8) } : {}), port: ch.port2, ...(c.wasm ? { wasm: c.wasm } : {}), ...(c.signals ? { signals: c.signals } : {}), ...(c.pty ? { pty: c.pty } : {}), ...(c.landlock ? { landlock: c.landlock } : {}) }, [ch.port2]);
      // (a terminal's: its resize after c.resize.after ms; its input after c.inputAfter ms, not ended)
      if (c.resize) setTimeout(() => ch.port1.postMessage({ type: "resize", cols: c.resize.cols, rows: c.resize.rows }), c.resize.after);
      if (c.inputAfter !== undefined) setTimeout(() => ch.port1.postMessage({ type: "stdin", data: te.encode(c.input) }), c.inputAfter);
      else if (c.input !== undefined) {
        if (stdin) { const w = new PipeWriter(stdin); await w.write(te.encode(c.input)); w.close(); }
        else { ch.port1.postMessage({ type: "stdin", data: te.encode(c.input) }); ch.port1.postMessage({ type: "stdin-end" }); }
      } else if (stdin) new PipeWriter(stdin).close();
      else ch.port1.postMessage({ type: "stdin-end" });
      if (c.kill) setTimeout(() => (c.runner === "node" ? parentPort.postMessage({ type: "kill", pid, signal: "SIGTERM" }) : ch.port1.postMessage({ type: "kill", signal: "SIGTERM" })), c.kill);
      const got = { 1: "", 2: "" };
      const st = await new Promise((resolve) => {
        ch.port1.on("message", (r) => { if (r.type === "out") got[r.fd] += td.decode(r.data); else if (r.type === "exit") resolve(r); });
        if (c.kill && c.runner === "node") setTimeout(() => resolve({ code: null, signal: "SIGTERM" }), c.kill + 50);
      });
      ch.port1.close();
      parentPort.postMessage({ type: "reap", pid });
      out(1, JSON.stringify({ pid, code: st.code, signal: st.signal, stdout: got[1], stderr: got[2] }) + "\n");
    } else if (op === "spawnSync") {
      const c = x[0], pid = Atomics.add(pids, 0, 1), ctl = new Int32Array(boot.ctl, 0, 2);
      Atomics.store(ctl, 0, 0);
      parentPort.postMessage({ type: "spawnSync", pid, ppid: m.pid, runner: c.runner, file: c.file ?? "node", argv: c.argv, env: c.env ?? {}, cwd: m.cwd, stdio: c.stdio ?? ["pipe", "pipe", "pipe"], stdin: null, input: c.input === undefined ? null : te.encode(c.input), timeout: c.timeout, maxBuffer: c.maxBuffer });
      while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
      const dv = new DataView(boot.ctl), u8 = new Uint8Array(boot.ctl, 8);
      const jl = dv.getUint32(8, true), res = JSON.parse(td.decode(u8.slice(4, 4 + jl)));
      const got = { 1: "", 2: "" }, inh = [];
      let o = 4 + jl;
      for (const [k, n] of res.segs) { const s = td.decode(u8.slice(o, o + n)); o += n; if (k > 0) got[k] += s; else inh.push([-k, s]); }
      for (const [fd, s] of inh) out(fd, s);
      out(1, JSON.stringify({ status: res.status, signal: res.signal, error: res.error ?? null, stdout: got[1], stderr: got[2] }) + "\n");
    }
  }
  exit(0);
}
