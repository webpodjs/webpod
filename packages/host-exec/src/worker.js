// A host node process: one dedicated (classic) Worker running Node's own lib on our bindings (design
// §3). The controller (the SDK's HostExec) drives it with the messages of
// protocol 1, README.md "Worker protocol":
//   -> { type: "boot", protocol: 1, mounts, ctl, pids?, tree?, sources?, net?, options? }   <- { type: "booted" } | { type: "error" }
//   -> { type: "start", argv, env, cwd, pid, ppid, uid?, gid?, umask?, stdin, port?, tty?, size?, stdinDemand? }
//   -> { type: "signal", signal } | { type: "resize", cols, rows } | { type: "out-closed", fd }   (after start)
//   <- { type: "out", fd, data } ... { type: "exit", code, signal }  (on port when given, else here)
//   <- { type: "fallback", reason, rerun } | { type: "signals", signals } | { type: "tty", fd, raw } | { type: "stdin-want", bytes }
//   <- spawn / spawnSync / reap / kill (child processes, always here)
//   <- listen { address, port, uid } (blocks on ctl for { port, req } | { error }), unlisten { req }
// A signal without a handler is the controller's terminate(). Sockets go to the net Worker over net
// (src/net-client.js), listening through the controller; fs.watch takes each mount's event stream (mounts[i].events).
"use strict";
// Node's bootstrap replaces these globals with its own; the realm's are needed later.
const HostBlob = Blob, HostWorker = Worker, HostMessageChannel = MessageChannel, hostSetTimeout = setTimeout, hostClearTimeout = clearTimeout;
const createObjectURL = URL.createObjectURL.bind(URL), hostImport = (u) => import(u), hostPost = self.postMessage.bind(self), hostConsole = console;
importScripts("./host-node.js", "./node-ref.js");
const PROTOCOL = 1;
const td = new TextDecoder(), te = new TextEncoder();
const copyBytes = (b) => Uint8Array.prototype.slice.call(b);
// Promise rejections nobody handled, as the realm reports them (node's PromiseRejectCallback; src/impl-loop.js).
let onRejection = null;
self.addEventListener("unhandledrejection", (e) => { if (onRejection) { e.preventDefault(); onRejection(0, e.promise, e.reason); } });
self.addEventListener("rejectionhandled", (e) => onRejection?.(1, e.promise));
const EXEC_PATH = "/usr/local/bin/node";
// Signals whose default action is to do nothing: SIGCHLD, SIGCONT, SIGURG, SIGWINCH.
const DEFAULT_IGNORED = new Set([17, 18, 23, 28]);

let booting = null;
self.onmessage = ({ data: m }) => {
  if (m?.type === "boot") {
    booting = boot(m).then((start) => { hostPost({ type: "booted" }); return start; }, (e) => { hostPost({ type: "error", message: String(e?.message ?? e) }); throw e; });
  } else if (m?.type === "start") {
    if (!booting) return hostPost({ type: "error", message: "start before boot" });
    booting.then((start) => start(m), () => {});
  } else if (m?.type === "signal" || m?.type === "resize" || m?.type === "out-closed") {
    booting?.then(() => control?.(m), () => {});
  }
};
// The started process's handler of the controller's signal / resize / out-closed.
let control = null;

async function boot(m) {
  if (m.protocol !== PROTOCOL) throw new Error("host-exec worker speaks protocol " + PROTOCOL + ", got " + m.protocol);
  const opt = m.options ?? {};
  // Node's lib: the controller's shared copy of node-lib.json (one fetch for the page), else our own fetch.
  // A shared view cannot be decoded: copied first.
  const libSources = m.sources
    ? Promise.resolve().then(() => JSON.parse(td.decode(new Uint8Array(m.sources).slice())))
    : fetch(new URL("./node-lib.json", self.location.href)).then((r) => {
      if (!r.ok) throw new Error("node-lib.json: HTTP " + r.status);
      return r.json();
    });
  const [{ RingConsumer, RingProducer }, { P9Vfs, MountVfs }, { PipeWriter, PipeReader }, { route, vfsRouteFs, SIGNALS }, { roTree }, { netClient }, { CACHE, FETCH }] = await Promise.all(
    ["./abi/index.js", "./p9-vfs.js", "./pipe.js", "./spawn-route.js", "./ro-tree.js", "./net-client.js", "./substitutes.js"].map((p) => hostImport(new URL(p, self.location.href).href)),
  );
  const errmap = new Map(NodeRef.uv.errmap); // [-errno, [name, message]]
  // WEBPOD_HOST_STATS: where the process's time went, posted as a trace at its exit.
  const stats = { t0: performance.now(), busyMs: 0, callbacks: 0, p9: { calls: 0, posts: 0, waits: 0, waitMs: 0, bytesOut: 0 } };
  const reportStats = (code) => {
    if (!host.env.WEBPOD_HOST_STATS) return;
    const r = (x) => Math.round(x);
    const n = host.net?.stats?.();
    const vfs = Object.fromEntries((host.vfs?.mounts ?? []).filter((x) => x.vfs.cstats).map((x) => [x.prefix, x.vfs.cstats]));
    const out = { pid: host.pid, argv: host.argv.slice(1, 3).join(" ").slice(0, 80), code, wallMs: r(performance.now() - stats.t0), busyMs: r(stats.busyMs), callbacks: stats.callbacks, p9: { ...stats.p9, waitMs: r(stats.p9.waitMs) }, ...(n ? { net: n } : {}), vfs, batches: host.batchSizes ?? {} };
    hostPost({ type: "trace", pid: host.pid, text: "stats " + JSON.stringify(out) });
  };
  // WEBPOD_HOST_PROFILE: the process's CPU profile, from its start to its exit, as console.profile (a DevTools client
  // attached to the Worker gets it; bench/webcontainers/profile.mjs).
  const profileTitle = () => "host-exec " + host.pid + " " + host.argv.slice(1, 2).join(" ").split("/").pop().slice(0, 40);
  const host = {
    stats,
    argv: [EXEC_PATH], env: {}, cwd: "/", umask: 0o22, uid: 0, gid: 0, pid: 0, ppid: 0, execPath: EXEC_PATH,
    // debug: "post" sends the trace to the controller ({ type: "trace" }; consoles of Workers are not always visible).
    trace: opt.debug === "post" ? (kind, what) => hostPost({ type: "trace", pid: host.pid, text: kind + " " + String(what).slice(0, 300) })
      : opt.debug ? (kind, what) => console.debug("[host-exec " + host.pid + "] " + kind + " " + String(what).slice(0, 300)) : () => {},
  };
  // Where stdio and the exit go: the owner's port (a child process) or the controller.
  let sink = hostPost;
  host.write = (fd, s) => {
    host.effects = true;
    // A copy of its own (a node Buffer's slice() is a view, often of the shared pool): its buffer is transferred.
    const data = typeof s === "string" ? te.encode(s) : copyBytes(s);
    sink({ type: "out", fd, data }, [data.buffer]);
  };

  // Deferred work on a MessageChannel (setTimeout(0) is clamped to 4 ms once nested).
  const ch = new HostMessageChannel(), jobs = [];
  ch.port1.onmessage = () => jobs.shift()?.();
  host.defer = (f) => { jobs.push(f); ch.port2.postMessage(0); };
  // After the work queued so far, and again while more keeps coming (at most batchTurns times): the fs batch of
  // impl-fs.js gathers the calls of several callbacks that way.
  const batchTurns = opt.batchTurns ?? 8;
  host.deferIdle = (f) => { let n = 0; const g = () => { if (jobs.length && n++ < batchTurns) host.defer(g); else f(); }; host.defer(g); };
  host.onRejection = (f) => { onRejection = f; };
  // Sockets: the net Worker's host connections, when the controller gave this process a port to it. A listen
  // blocks until the controller answered (libuv's listen is synchronous: vite tries the next port on EADDRINUSE).
  const listen = (address, port) => {
    const ctl = new Int32Array(m.ctl, 0, 2);
    Atomics.store(ctl, 0, 0);
    hostPost({ type: "listen", address, port, uid: host.uid });
    while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
    const n = new DataView(m.ctl).getUint32(8, true);
    return JSON.parse(td.decode(new Uint8Array(m.ctl, 12, n).slice()));
  };
  const unlisten = (req) => hostPost({ type: "unlisten", req });
  if (m.net) host.net = netClient(m.net, { warn: (why) => host.write(2, "webpod: " + why + "\n"), listen, unlisten });
  host.setTimeout = (f, ms) => hostSetTimeout(f, ms);
  host.clearTimeout = (t) => hostClearTimeout(t);

  // ---- 9P mounts: one session each, a request ring and a reply ring with Atomics.wait ----
  const clientSpin = (opt.clientSpinUs ?? 0) / 1000;
  const drains = [];
  // Batches of asynchronous fs calls complete without blocking (whenDrained below) where Atomics.waitAsync wakes this
  // thread; elsewhere (Firefox) a batch waits for its replies (options.asyncBatches: false, the same everywhere).
  const asyncBatches = opt.asyncBatches !== false && typeof Atomics.waitAsync === "function";
  const p9mount = ({ prefix, session: s, events }) => {
    const tx = new RingProducer(s.memory, s.req), rx = new RingConsumer(s.memory, s.rep);
    const st = host.stats.p9;
    // post() sends without waiting: the server answers in order, so the replies of posted requests come first and
    // go to their callbacks when call() or drain() reads them.
    const posted = [];
    // whenDrained: a batch of asynchronous calls (impl-fs.js) completes once the replies up to its last request
    // are in, without blocking: replies are taken as they come (waitReadable) while the loop runs other work; a call()
    // or drain() meanwhile takes them too. [the posted count to reach, cb], counts increasing.
    let postedN = 0, takenN = 0, waiting = false;
    const waiters = [];
    const settle = () => { while (waiters.length && takenN >= waiters[0][0]) host.defer(waiters.shift()[1]); };
    const take = (r) => { takenN++; posted.shift()?.(r); };
    const nextReply = (block) => {
      let r = rx.tryPop();
      if (r || !block) return r;
      const t0 = performance.now();
      try {
      if (clientSpin) { const until = performance.now() + clientSpin; do { r = rx.tryPop(); if (r) return r; } while (performance.now() < until); }
      for (;;) {
        r = rx.tryPop();
        if (r) return r;
        if (rx.prepareWait()) { const [w, i, v] = rx.waitTarget(); Atomics.wait(w, i, v, 1000); }
      }
      } finally { st.waits++; st.waitMs += performance.now() - t0; }
    };
    const send = (msg) => {
      while (!tx.tryPush(msg)) {
        // The server may be waiting for room in the reply ring: take what is there.
        const r = posted.length ? nextReply(false) : null;
        if (r) { take(r); settle(); } else Atomics.wait(...tx.waitTarget(), 1);
      }
    };
    const drain = () => { while (posted.length) take(nextReply(true)); settle(); };
    const types = (st.types ??= {});
    const callTypes = (st.callTypes ??= {});
    const call = (msg) => { st.calls++; st.bytesOut += msg.length; types[msg[4]] = (types[msg[4]] ?? 0) + 1; callTypes[msg[4]] = (callTypes[msg[4]] ?? 0) + 1; send(msg); drain(); return nextReply(true); };
    const post = (msg, onReply) => { st.posts++; st.bytesOut += msg.length; types[msg[4]] = (types[msg[4]] ?? 0) + 1; send(msg); postedN++; posted.push(onReply ?? (() => {})); };
    // The wait for more replies: one Atomics.waitAsync on the reply ring outstanding at a time, and a watchdog on the
    // realm's own timer (node's would keep its loop alive and post loop turns; WebKit can lose a waitAsync wake-up).
    let armed = null, watchdog = 0;
    const wake = () => { if (!waiting) return; waiting = false; hostClearTimeout(watchdog); takeReplies(); };
    const takeReplies = () => {
      while (posted.length) { const r = rx.tryPop(); if (!r) break; take(r); }
      settle();
      if (!waiters.length || waiting) return;
      waiting = true;
      if (!rx.prepareWait()) { Promise.resolve().then(wake); return; }
      if (!armed) {
        const [w, i, v] = rx.waitTarget(), res = Atomics.waitAsync(w, i, v);
        if (!res.async) { Promise.resolve().then(wake); return; }
        armed = res.value.then(() => { armed = null; });
      }
      armed.then(wake);
      watchdog = hostSetTimeout(wake, 20);
    };
    const whenDrained = (cb) => {
      if (!posted.length) return cb();
      st.async = (st.async ?? 0) + 1;
      waiters.push([postedN, cb]);
      takeReplies();
    };
    drains.push(drain);
    const pipeline = opt.pipeline !== false;
    const vfs = new P9Vfs({
      call, prefix, errname: (e) => errmap.get(-e)?.[0], creds: () => ({ uid: host.uid, gid: host.gid, umask: host.umask }),
      msize: opt.msize ?? 512 << 10, gen: typeof s.gen === "number" ? new Int32Array(s.memory, s.gen, 1) : null, serverAppend: s.append === true,
      ...(pipeline ? { post, drain, ...(asyncBatches ? { whenDrained } : {}) } : {}),
    });
    // eventSeq: an Int32 the server increments before it posts an events message, whose seq is the new value. A watch
    // started at seq n skips messages up to n: changes made before it (this process's own included, once drained).
    const seq = events && typeof s.eventSeq === "number" ? new Int32Array(s.memory, s.eventSeq, 1) : null;
    if (events) events.onmessage = ({ data }) => { if (data?.type === "events") onEvents(data.events, data.seq); };
    // quiet: set while no fs.watch is on this mount, so the server does not post its events.
    const quiet = events && typeof s.quiet === "number" ? new Int32Array(s.memory, s.quiet, 1) : null;
    if (quiet) Atomics.store(quiet, 0, 1);
    return { prefix, vfs, events, seqNow: () => (seq ? Atomics.load(seq, 0) : null), quiet, watching: 0 };
  };
  // ---- fs.watch (src/impl-fsevent.js): the mounts' event streams (the FS Worker's: every origin, this
  // process's own changes included) as inotify reports them to libuv. A watched file: "change" when it is
  // modified, "rename" when it is deleted or renamed, which ends the watch (an unlink is "change" first: the link
  // count). A watched directory: the same for itself, and for each direct entry "rename" (created, deleted,
  // renamed) or "change" (modified), with the entry's name. Recursive watching is node's own on Linux (internal/fs/recursive_watch.js), on these. ----
  const watchers = new Set();
  const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1);
  const onEvents = (events, seq) => {
    const live = [...watchers].filter((w) => w.since === null || typeof seq !== "number" || seq > w.since);
    events.forEach((e, i) => {
      const parent = e.path.slice(0, e.path.lastIndexOf("/")) || "/";
      // A rename is a delete and a create of the same kind of entry, one after the other.
      const renamed = e.type === "delete" && events[i + 1]?.type === "create" && !!events[i + 1].dir === !!e.dir;
      const self = () => {
        for (const w of live) {
          if (e.path !== w.path || !watchers.has(w)) continue;
          if (e.type === "modify") w.cb("change", baseOf(w.path));
          else if (e.type === "delete") { unwatch(w); if (!renamed && !w.dir) w.cb("change", baseOf(w.path)); w.cb("rename", baseOf(w.path)); }
        }
      };
      const dir = () => { for (const w of live) if (w.dir && parent === w.path && watchers.has(w)) w.cb(e.type === "modify" ? "change" : "rename", baseOf(e.path)); };
      // inotify's order: a modification reaches the directory's watch first, a deletion the entry's own.
      if (e.type === "delete") { self(); dir(); } else { dir(); self(); }
    });
  };
  host.watch = (path, opts, cb) => {
    let real = host.vfs.realpath(absDir(path));
    if (real.length > 1 && real.endsWith("/")) real = real.slice(0, -1);
    const st = host.vfs.stat(real, true);
    const mount = host.vfs.find(real);
    // The read-only tree at / never changes; a mount without an event stream cannot be watched.
    if (mount.prefix !== "/" && !mount.events) throw { code: "ENOSYS", errno: -38 };
    drainAll();
    // Events posted again before the seq is read: what comes after it reaches the watch.
    if (mount.prefix !== "/" && mount.watching++ === 0 && mount.quiet) Atomics.store(mount.quiet, 0, 0);
    const w = { path: real, dir: st.isDir, cb, since: mount.seqNow?.() ?? null, mount };
    if (mount.prefix !== "/") watchers.add(w);
    return { close: () => unwatch(w) };
  };
  const unwatch = (w) => {
    if (!watchers.delete(w)) return;
    if (--w.mount.watching === 0 && w.mount.quiet) Atomics.store(w.mount.quiet, 0, 1);
  };
  const drainAll = () => { for (const d of drains) d(); };

  let stdinPipe = null;
  // stdout and stderr are pipes (to the controller or the parent): node gives them net.Sockets on a Pipe
  // (impl-proc.js), whose write callbacks are asynchronous like a real pipe's (esbuild-wasm's Go runtime relies on
  // it). stdin stays a file read (readFileSync(0) and the read loop of fs streams). A terminal (start's tty, the
  // guest shim's fds) is a TTY (impl-tty.js) instead.
  host.tty = [false, false, false];
  host.winsize = { cols: 0, rows: 0 };
  host.handleType = (fd) => (fd <= 2 && host.tty[fd] ? "TTY" : fd === 1 || fd === 2 ? "PIPE" : undefined);
  // The owner's raw mode for a terminal fd (setRawMode).
  host.setRawMode = (fd, raw) => sink({ type: "tty", fd, raw: !!raw });
  // fd 1 / 2 with no reader any more (out-closed): writes fail with EPIPE.
  host.outClosed = [false, false, false];
  // Side effects: a process that made none can run again from the start in the guest.
  host.effects = false;
  // stdinDemand (the guest shim's processes): the owner hands stdin over only when it is read, so each read of an
  // empty pipe says how much it wants.
  let stdinDemand = false;
  const wantStdin = (bytes) => { if (stdinDemand) sink({ type: "stdin-want", bytes }); };
  // Asynchronous reads of fd 0 wait for data or EOF without blocking (impl-fs.js).
  host.stdinBlocked = () => !!stdinPipe && stdinPipe.available() === 0 && !stdinPipe.closed();
  host.readStdin = (buf) => stdinPipe ? stdinPipe.read(buf, true) : 0;
  host.whenStdin = (cb, bytes = 65536) => {
    const i = new Int32Array(host.stdin, 0, 4);
    if (host.stdinBlocked()) wantStdin(bytes);
    // Atomics.waitAsync, raced by a short poll: WebKit sometimes never settles a waitAsync, notified or timed out.
    let done = false;
    const check = () => {
      if (done) return;
      const w = Atomics.load(i, 0);
      if (!host.stdinBlocked()) { done = true; return cb(); }
      const x = Atomics.waitAsync ? Atomics.waitAsync(i, 0, w, 1000) : null;
      if (x?.async) x.value.then(check);
      hostSetTimeout(check, x?.async ? 20 : 2);
    };
    check();
  };
  const now = Date.now();
  const stdio = {
    fstat: () => ({ dev: 1, mode: 0o10600, nlink: 1, uid: host.uid, gid: host.gid, rdev: 0, blksize: 4096, ino: 3, size: 0, blocks: 0, atimeMs: now, mtimeMs: now, ctimeMs: now, birthtimeMs: now, isDir: false }),
    write: (fd, buf, off, len) => {
      if (host.outClosed[fd]) throw { code: "EPIPE", errno: -32 };
      host.write(fd, buf.subarray(off, off + len));
      return len;
    },
    // fd 0 reads the stdin pipe, blocking like a read of a pipe; no pipe is EOF.
    read: (fd, buf, off, len) => (fd === 0 && stdinPipe ? readBlocking(buf.subarray(off, off + len)) : 0),
    readAll: (fd) => {
      const parts = [];
      for (let n = 0; ;) { const b = new Uint8Array(65536); const k = fd === 0 && stdinPipe ? readBlocking(b) : 0; if (!k) break; parts.push(b.subarray(0, k)); n += k; }
      const out = new Uint8Array(parts.reduce((t, p) => t + p.length, 0));
      let o = 0;
      for (const p of parts) { out.set(p, o); o += p.length; }
      return out;
    },
    close() {},
  };
  const readBlocking = (buf) => {
    if (host.stdinBlocked()) wantStdin(buf.length);
    return stdinPipe.read(buf, false);
  };
  host.vfs = new MountVfs([...(m.mounts ?? []).map(p9mount), { prefix: "/", vfs: roTree(m.tree ?? null, { execPath: EXEC_PATH }) }], stdio);
  // What changes a file system is a side effect (an open for writing or creating included).
  for (const k of ["write", "writeBehind", "mkdir", "rmdir", "unlink", "symlink", "chmod", "chown", "utimes", "rename", "link", "copyFile", "fchmod", "fchown", "futimes", "ftruncate"]) {
    const f = host.vfs[k];
    host.vfs[k] = function (...a) { if (!(k === "write" && a[0] <= 2)) host.effects = true; return f.apply(this, a); };
  }
  const writing = (flags) => (flags & 3) !== 0 || (flags & 0o1100) !== 0;
  const open = host.vfs.open, begin = host.vfs.begin;
  host.vfs.open = function (p, flags, mode) { if (writing(flags)) host.effects = true; return open.call(this, p, flags, mode); };
  host.vfs.begin = function (op, ...a) { if ((op === "open" && writing(a[1])) || op === "mkdir" || op === "mkdirp" || op === "rename") host.effects = true; return begin.call(this, op, ...a); };

  // ---- ESM: every module of a graph becomes a blob: URL, dependencies first (design §6 serves them from a
  // Service Worker instead; that loader replaces host.importModule / host.moduleUrl). Cycles are unsupported. ----
  let deps = null;
  const blobs = new Map();
  host.moduleUrl = (u) => { deps?.push(u); return u; };
  const blobOf = (u, source, path = []) => {
    if (blobs.has(u)) return blobs.get(u);
    if (path.includes(u)) throw unsupported("an ES module cycle through " + u);
    const mine = (deps = []);
    let text = source(u);
    deps = null;
    for (const d of new Set(mine)) text = text.split(JSON.stringify(d)).join(JSON.stringify(blobOf(d, source, [...path, u])));
    const b = createObjectURL(new HostBlob([text + "\n//# sourceURL=" + u], { type: "text/javascript" }));
    blobs.set(u, b);
    return b;
  };
  host.importModule = (url, source) => hostImport(blobOf(url, source));

  // ---- child processes (design §8): src/spawn-route.js picks node (another host node Worker) or the guest; the
  // controller starts them. A child talks to its owner over a MessagePort; spawnSync blocks on ctl. ----
  const pids = m.pids ? new Int32Array(m.pids) : null;
  let nextChild = 0;
  const newPid = () => (pids ? Atomics.add(pids, 0, 1) : host.pid * 100 + ++nextChild);
  const sigName = (s) => (typeof s === "string" ? s : Object.keys(SIGNALS).find((k) => SIGNALS[k] === s) ?? "SIGTERM");
  const absDir = (d) => { const out = []; for (const c of (d.startsWith("/") ? d : host.cwd + "/" + d).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); } return "/" + out.join("/"); };
  const noWasm = { has: () => false };
  const substitute = ({ pkg, version }) => host.wasmPackage(pkg, version);
  const routeOf = (o) => { o.cwd = absDir(o.cwd ?? host.cwd); return route(o, { fs: vfsRouteFs(host.vfs), execPath: host.execPath, wasm: noWasm, substitute }); };
  const stdinOf = (o) => {
    if (o.stdio[0] === "inherit" && host.stdin) return host.stdin;
    const sab = PipeWriter.create();
    if (o.stdio[0] !== "pipe") new PipeWriter(sab).close();
    return sab;
  };
  // reason: why a guest child is not a host one (the route's), for the controller's diagnostics.
  const spec = (o, r, pid) => ({ pid, ppid: host.pid, runner: r.kind, argv: r.argv, file: o.file, env: o.env, cwd: o.cwd, stdio: o.stdio, ...(r.reason ? { reason: r.reason } : {}) });
  host.spawn = (o, ev) => {
    host.effects = true;
    drainAll(); // what this process wrote is on the server before a child (another session) looks
    const r = routeOf(o);
    host.trace("spawn", r.kind + " " + r.argv.join(" ") + (r.reason ? " (" + r.reason + ")" : ""));
    if (r.kind === "answer") return answered(o, r, ev);
    const pid = newPid(), guest = r.kind === "guest";
    const chan = new HostMessageChannel(), sab = guest ? null : stdinOf(o), stdin = sab && o.stdio[0] === "pipe" ? new PipeWriter(sab) : null;
    let exited = false, writes = Promise.resolve();
    const finish = (code, signal) => {
      if (exited) return;
      exited = true;
      children.delete(pid);
      for (const fd of [1, 2]) if (o.stdio[fd] === "pipe") ev.onend(fd);
      ev.onexit(code, signal);
      chan.port1.close();
      hostPost({ type: "reap", pid });
    };
    chan.port1.onmessage = ({ data: x }) => {
      if (x.type === "out") { if (o.stdio[x.fd] === "pipe") ev.ondata(x.fd, x.data); else if (o.stdio[x.fd] === "inherit") host.write(x.fd, x.data); }
      else if (x.type === "exit") finish(x.code ?? null, x.signal ?? null);
    };
    hostPost({ type: "spawn", ...spec(o, r, pid), stdin: sab, port: chan.port2 }, [chan.port2]);
    const kill = (sig) => {
      if (guest) chan.port1.postMessage({ type: "kill", signal: sigName(sig) });
      else { hostPost({ type: "kill", pid, signal: sigName(sig) }); hostSetTimeout(() => finish(null, sigName(sig)), 0); }
    };
    children.set(pid, kill);
    return {
      pid,
      write: (fd, b) => { const copy = copyBytes(b); if (guest) chan.port1.postMessage({ type: "stdin", data: copy }, [copy.buffer]); else if (stdin) writes = writes.then(() => stdin.write(copy)); },
      end: () => { if (guest) chan.port1.postMessage({ type: "stdin-end" }); else if (stdin) writes = writes.then(() => stdin.close()); },
      kill,
    };
  };
  /** pid -> kill of this process's running children (process.kill of their pid). */
  const children = new Map();
  // A child the route answers itself (kind "answer": its stdout, exit 0), on later turns as a child's events come.
  const answered = (o, r, ev) => {
    const pid = newPid(), out = te.encode(r.stdout ?? "");
    hostSetTimeout(() => {
      if (out.length && o.stdio[1] === "pipe") ev.ondata(1, out); else if (out.length && o.stdio[1] === "inherit") host.write(1, out);
      for (const fd of [1, 2]) if (o.stdio[fd] === "pipe") ev.onend(fd);
      ev.onexit(0, null);
    }, 0);
    return { pid, write: () => {}, end: () => {}, kill: () => {} };
  };
  host.spawnSync = (o) => {
    host.effects = true;
    drainAll();
    const r = routeOf(o);
    host.trace("spawnSync", r.kind + " " + r.argv.join(" ") + (r.reason ? " (" + r.reason + ")" : ""));
    if (r.kind === "answer") {
      const out = te.encode(r.stdout ?? "");
      if (o.stdio[1] === "inherit") host.write(1, out);
      return { pid: newPid(), status: 0, signal: null, output: [null, o.stdio[1] === "pipe" ? out : null, o.stdio[2] === "pipe" ? new Uint8Array(0) : null], error: undefined };
    }
    const pid = newPid(), ctl = new Int32Array(m.ctl, 0, 2);
    Atomics.store(ctl, 0, 0);
    const input = o.input ? new Uint8Array(o.input.buffer ?? o.input, o.input.byteOffset ?? 0, o.input.byteLength ?? o.input.length).slice() : null;
    hostPost({ type: "spawnSync", ...spec(o, r, pid), stdin: o.stdio[0] === "inherit" ? host.stdin ?? null : null, input, timeout: o.timeout, maxBuffer: o.maxBuffer, killSignal: o.killSignal === undefined ? undefined : sigName(o.killSignal) });
    while (Atomics.load(ctl, 0) === 0) Atomics.wait(ctl, 0, 0);
    // [u32 json length][json { pid, status, signal, error, segs: [[kind, length]] }][segments]; kind 1/2 the
    // pipes, -1/-2 output to inherit (written here, in order, now that this process runs again).
    const dv = new DataView(m.ctl), u8 = new Uint8Array(m.ctl, 8);
    const jl = dv.getUint32(8, true), res = JSON.parse(td.decode(u8.slice(4, 4 + jl)));
    const output = [null, o.stdio[1] === "pipe" ? [] : null, o.stdio[2] === "pipe" ? [] : null];
    let off = 4 + jl;
    for (const [k, n] of res.segs) { const b = u8.slice(off, off + n); off += n; if (k > 0) output[k].push(b); else host.write(-k, b); }
    const cat = (l) => { if (!l) return null; const b = new Uint8Array(l.reduce((t, x) => t + x.length, 0)); let p = 0; for (const x of l) { b.set(x, p); p += x.length; } return b; };
    return { pid: res.pid, status: res.status, signal: res.signal, output: output.map(cat), error: res.error };
  };

  // ---- wasm substitutes (substitutes.js): <pkg>@<version> unpacked in the workspace's cache, fetched from the
  // registry on first use by a host node child (FETCH; its sockets follow the guest's egress rules). ----
  const packages = new Map();
  const isFile = (p) => { try { return !host.vfs.stat(p, true).isDir; } catch { return false; } };
  host.wasmPackage = (pkg, version) => {
    const key = pkg + "@" + version, dir = CACHE + "/" + key;
    if (packages.has(key)) return packages.get(key);
    let got;
    if (isFile(dir + "/package.json")) got = { dir };
    else if (!host.net) got = { reason: key + " is not in " + CACHE + " and this process has no network to fetch it" };
    else {
      const registry = host.env.npm_config_registry || host.env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org";
      const r = host.spawnSync({ file: host.execPath, args: [host.execPath, "-e", FETCH, pkg, version, CACHE, registry], env: host.env, cwd: host.cwd, stdio: ["ignore", "pipe", "pipe"] });
      got = r.status === 0 && isFile(dir + "/package.json") ? { dir } : { reason: "fetching " + key + " failed: " + (r.output?.[2] ? td.decode(r.output[2]).trim() : "exit " + r.status + (r.error ? " (" + r.error + ")" : "")) };
    }
    host.trace("wasm-package", key + " " + (got.dir ?? got.reason));
    packages.set(key, got);
    return got;
  };
  // Compiled wasm Modules shared by the page's processes: the controller hands over the ones it has (boot's
  // wasmModules) and keeps the ones a process compiles ({ type: "wasm-module" }).
  const modules = new Map(Object.entries(m.wasmModules ?? {}));
  host.wasmModule = (key, compile) => {
    let mod = modules.get(key);
    if (!mod && compile) {
      mod = compile();
      modules.set(key, mod);
      hostPost({ type: "wasm-module", key, module: mod });
    }
    return mod;
  };
  // A Web Worker running an ES module source (the wasm threads of napi-rs addons, impl-napi.js).
  host.threadWorker = (source) => new HostWorker(createObjectURL(new HostBlob([source], { type: "text/javascript" })), { type: "module" });

  host.exit = (code) => {
    drainAll(); // posted writes and clunks answered before the process is gone
    if (host.env.WEBPOD_HOST_PROFILE) hostConsole.profileEnd(profileTitle());
    reportStats(code);
    host.net?.bye(); // its sockets' last data reaches the net Worker before it closes them
    sink({ type: "exit", code, signal: null });
  };
  // An uncaught HostUnsupported (boot.js fatal): the owner runs the program on regular node instead, from the start
  // when nothing visible happened yet (rerun), else it ends with 70.
  host.fallback = (reason) => {
    drainAll();
    sink({ type: "fallback", reason, rerun: !host.effects });
  };
  // Signals with a handler (signal_wrap): the owner delivers those, and takes the default action for the others.
  host.onSignals = (signals) => sink({ type: "signals", signals });
  // process.kill: another process's pid goes to the controller (its table has the children, host and guest); the
  // process's own (or its group's) is delivered to a handler, else takes the default action, as the kernel does: npm
  // run re-raises its script's SIGINT that way (exit 130 after ^C). Ending by a signal stops this Worker's JS here.
  host.kill = (pid, signum) => {
    if (pid !== host.pid && pid !== 0 && pid !== -host.pid) {
      if (!signum) return 0;
      if (children.has(pid)) children.get(pid)(signum);
      else hostPost({ type: "kill", pid, signal: sigName(signum) });
      return 0;
    }
    if (!signum || booted.ctx.deliverSignal?.(signum) || DEFAULT_IGNORED.has(signum)) return 0;
    drainAll();
    host.net?.bye?.();
    sink({ type: "exit", code: null, signal: sigName(signum) });
    for (const stop = new Int32Array(new SharedArrayBuffer(4)); ; ) Atomics.wait(stop, 0, 0);
  };

  const unsupported = (what) => {
    const e = new Error("webpod: " + what + " is not supported in host mode (WEBPOD_NODE=guest runs it on regular node)");
    e.code = "ERR_WEBPOD_HOST_UNSUPPORTED";
    return e;
  };
  const booted = HostNode.bootNode({
    sources: await libSources, processInfo: NodeRef.process, env: host.env,
    makeBindings: (ctx) => { ctx.host = host; ctx.trace = (k, w) => host.trace(k, w); ctx.unsupported = unsupported; return HostNode.makeBindingsFactory(NodeRef, HostNode.impls)(ctx); },
  });
  return (s) => {
    Object.assign(host, { argv: s.argv, env: s.env ?? {}, cwd: s.cwd ?? "/", pid: s.pid, ppid: s.ppid ?? 0, stdin: s.stdin ?? null });
    stats.t0 = performance.now();
    if (host.env.WEBPOD_HOST_PROFILE) hostConsole.profile(profileTitle());
    if (Array.isArray(s.tty)) host.tty = [0, 1, 2].map((i) => !!s.tty[i]);
    if (s.size) host.winsize = { cols: s.size.cols | 0, rows: s.size.rows | 0 };
    stdinDemand = s.stdinDemand === true;
    control = (c) => {
      if (c.type === "signal") booted.ctx.deliverSignal?.(c.signal);
      else if (c.type === "out-closed") { if (c.fd === 1 || c.fd === 2) host.outClosed[c.fd] = true; }
      else if (c.type === "resize") {
        host.winsize = { cols: c.cols | 0, rows: c.rows | 0 };
        booted.ctx.deliverSignal?.(28); // SIGWINCH
      }
    };
    if (s.uid !== undefined) host.uid = s.uid;
    if (s.gid !== undefined) host.gid = s.gid;
    if (s.umask !== undefined) host.umask = s.umask;
    booted.ctx.process.env = host.env;
    if (s.port) sink = (msg, transfer) => s.port.postMessage(msg, transfer);
    stdinPipe = host.stdin ? new PipeReader(host.stdin) : null;
    booted.start();
  };
}
