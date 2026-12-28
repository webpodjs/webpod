// Child processes: process_wrap, pipe_wrap, spawn_sync on ctx.host.spawn / spawnSync. In the browser
// the host routes each child (src/spawn-route.js, design §8.1): node -> another host node, an executable
// with a wasm build -> the WASI runner, the rest -> the guest. In the vm spike they are native processes.
//   host.spawn({ file, args, cwd, env, stdio: ["pipe"|"ignore"|"inherit"|"ipc", ...], detached, pty? }, events)
//     -> { pid, write(fd, bytes), end(fd), kill(signal), resize(cols, rows), ipc? } | { error: errno }
//     pty ({ cols, rows }): the program on a terminal of the guest's, its output at fd 1 (node-pty's substitute)
//     events: ondata(fd, bytes), onend(fd), onexit(code, signal)
//   host.ipc(fd) -> the channel of a child started with one at fd (NODE_CHANNEL_FD), or null
//     An IPC channel (child.ipc, host.ipc): { write(bytes), end(), bind({ ondata(bytes), onend() }) }: bytes both ways,
//     framed by node's own lib (child_process/serialization.js: lines of JSON, or 'advanced' V8 serializer messages).
//   host.spawnSync({ ...same, input, timeout, maxBuffer, killSignal }) -> { pid, status, signal, output: [null, bytes, bytes], error }
import { impls } from "./impls.js";

Object.assign(impls, {
  pipe_wrap: (ctx, b) => {
    if (!ctx.TCPStreamBase) ctx.internalBinding("tcp_wrap");
    const StreamBase = ctx.TCPStreamBase;
    const later = (f) => ctx.loop.later(f);
    const UV_EOF = -4095, UV_ENOTSUP = -95, UV_EINVAL = -22, UV_EPIPE = -32;
    let ownerSymbol;
    // Why a connection was refused, in its error's message (net's afterConnect made it; it is emitted later).
    const noteError = (handle, note) => {
      ownerSymbol ??= ctx.requireBuiltin("internal/async_hooks").symbols.owner_symbol;
      const ex = handle[ownerSymbol]?.errored;
      if (!ex || typeof ex !== "object" || ex.code !== "ECONNREFUSED" || typeof ex.message !== "string") return;
      const first = ex.message;
      ex.message += note;
      if (typeof ex.stack === "string") ex.stack = ex.stack.replace(first, ex.message);
    };
    // A unix socket's events (src/unix-socket.js), into the handle's reads.
    const events = (p) => ({
      ondata: (bytes) => ctx.loop.callback(() => p.deliver(bytes)),
      onend: () => ctx.loop.callback(() => p.deliver(UV_EOF)),
      onerror: (errno) => ctx.loop.callback(() => p.deliver(errno)),
    });
    const IPC = b.constants?.IPC ?? 2;
    class Pipe extends StreamBase {
      constructor(type) {
        super();
        this.type = type; this.refd = true; this.counted = false; this.closed = false; this.child = null; this.fdNo = -1; this.pending = 0;
      }
      live() {
        const want = this.refd && !this.closed && (this.reading || this.pending > 0 || !!this.server);
        if (want !== this.counted) { this.counted = want; if (want) ctx.loop.ref(); else ctx.loop.unref(); }
      }
      // Wired by Process.spawn: this pipe is the parent's end of the child's fd.
      attach(child, fd) { this.child = child; this.fdNo = fd; }
      // A child's bytes, and what tells it they were taken: when they reach the program, as a pipe's reader takes
      // them; a closed pipe's go nowhere, at once.
      deliver(item, took) {
        if (took) { if (this.closed) return took(item.length); (this.takers ??= new Map()).set(item, took); }
        super.deliver(item);
      }
      emitRead(item) {
        const h = this.handles?.get(item);
        if (h) { this.handles.delete(item); this.pendingHandle = h; }
        super.emitRead(item);
        const took = this.takers?.get(item);
        if (took) { this.takers.delete(item); took(item.length); }
      }
      ref() { this.refd = true; this.live(); }
      unref() { this.refd = false; this.live(); }
      hasRef() { return this.refd; }
      // The process's own stdout / stderr (open(1 | 2)): node makes them net.Sockets on a Pipe when they are pipes,
      // as a host process's are (guessHandleType, worker.js host.handleType). Writes complete at once, as with
      // libuv's blocking stdio pipes, so nothing is lost at exit.
      // An IPC pipe (fork, stdio 'ipc'): the parent's end of the child's channel, or the child's own (open(fd)).
      attachIpc(channel) {
        this.ipc = channel;
        // Nothing reaches a closed handle (libuv): after this side disconnected, the peer's end is not an EOF. A message
        // with a handle: the handle made here, node's pendingHandle when that message is read (the message is a read of
        // its own, as one with SCM_RIGHTS is).
        channel.bind({
          ondata: (bytes, passed) => ctx.loop.callback(() => {
            const h = passed ? ctx.adoptHandle(passed) : null;
            if (this.closed) return h?.close();
            if (h) (this.handles ??= new Map()).set(bytes, h);
            this.deliver(bytes);
          }),
          onend: () => ctx.loop.callback(() => { this.ipcEnded = true; if (!this.closed) this.deliver(-4095); }),
        });
      }
      // The parent's end of a child's fd: its stdin, or a pipe at fd 3 and up (both ways), takes writes.
      sinkClosed() {
        if (this.sock) return this.closed || this.sock.closed;
        return this.closed || (this.ipc ? !!this.ipcEnded : this.stdio ? !!ctx.host.outClosed?.[this.fdNo] : !this.child || this.fdNo === 1 || this.fdNo === 2 || !!this.peerClosed);
      }
      sink(bytes, req) {
        if (this.sock) return this.sockWrite(bytes, req);
        if (this.ipc) this.ipc.write(bytes); else if (this.stdio) ctx.host.write(this.fdNo, bytes);
        else {
          // The child's stdin or fd 3 and up: done once it is in the pipe (the program's stream waits, as for a pipe
          // the reader does not empty), at once when the child's end takes it at once (a guest child's).
          const done = this.child.write(this.fdNo, bytes);
          if (!done) return false;
          this.pending++; this.live();
          this.writeQueueSize += bytes.length;
          const end = (status) => { this.pending--; this.writeQueueSize -= bytes.length; this.live(); ctx.loop.callback(() => req?.oncomplete?.(status)); };
          done.then(() => end(0), () => end(UV_EPIPE));
          return true;
        }
      }
      // A unix socket's write: done at once, or held for the window (an async write, in writeQueueSize meanwhile).
      sockWrite(bytes, req) {
        const waits = this.sock.write(bytes, (status) => {
          this.pending--; this.live();
          this.writeQueueSize = this.sock.waiting;
          ctx.loop.callback(() => req?.oncomplete?.(status));
        });
        if (waits) { this.pending++; this.live(); }
        this.writeQueueSize = this.sock.waiting;
        return waits;
      }
      writeBuffer(req, buf, handle) { return handle ? this.writeHandle(req, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), handle) : super.writeBuffer(req, buf); }
      writeUtf8String(req, s, handle) { return handle ? this.writeHandle(req, ctx.requireBuiltin("buffer").Buffer.from(s, "utf8"), handle) : super.writeUtf8String(req, s); }
      // An IPC message with a handle (send's sendHandle: a socket's, net.Native's): the handle passes to the process at
      // the other end, which makes its own of it (adoptHandle); the write completes when it went.
      writeHandle(req, bytes, handle) {
        if (!this.ipc) throw noHandles("a handle over a pipe that is no IPC channel");
        const pass = handle.passOut?.();
        if (!pass) throw noHandles(handle.passWhy?.() ?? "a handle of this kind (" + (handle.constructor?.name ?? typeof handle) + ")");
        const s = ctx.streamBaseState ?? ctx.internalBinding("stream_wrap").streamBaseState;
        s[2] = bytes.length; s[3] = 0;
        if (this.sinkClosed()) return UV_EPIPE;
        this.bytesWritten += bytes.length;
        this.pending++; this.live();
        s[3] = 1;
        this.ipc.write(bytes, (send) => pass((state, transfer) => {
          send(state, transfer);
          // (later: node sets req.oncomplete once this returned)
          later(() => { this.pending--; this.live(); req?.oncomplete?.(0); });
        }));
        return 0;
      }
      // This handle to another process (writeHandle): null when it cannot go (passWhy says why), else pass(cb), cb(state,
      // transfer) once it is ready to go. Only a unix socket's connection; once passed, nothing of it reaches this handle.
      passOut() {
        if (!this.sock?.pass || this.closed || this.kept()) return null;
        const pre = this.queue.splice(0);
        const out = this.sock.pass();
        if (!out) return null;
        this.passed = true;
        return (cb) => cb({ kind: "unix", pre, state: out.state }, out.transfer);
      }
      passWhy() {
        if (this.kept()) return "a handle kept open after it was sent (send's keepOpen)";
        return this.sock ? null : this.server ? "a unix socket server (net.Server)" : "a pipe that is no unix socket connection";
      }
      // Still its socket's (send's keepOpen): it would be this process's and the other's at once.
      kept() { return ctx.keptOpen(this); }
      readStart() { this.reading = true; this.live(); this.sock?.resume(); if (this.queue.length) later(() => this.flush()); if (this.stdio && this.fdNo > 2) this.pull(); return 0; }
      // An fd of 3 and up the parent gave this process (open(fd)): what its pipe has, while reading; at EOF the stream's
      // end. An empty pipe is waited for off the thread (as tty_wrap's stdin).
      pull() {
        if (this.waiting || !this.reading || this.closed || this.ended) return;
        this.waiting = true;
        ctx.host.defer(() => {
          this.waiting = false;
          if (!this.reading || this.closed || this.ended) return;
          const buf = new Uint8Array(65536);
          const n = ctx.host.readFd(this.fdNo, buf);
          if (n > 0) { ctx.loop.callback(() => this.deliver(buf.slice(0, n))); this.pull(); }
          else if (n === 0) { this.ended = true; ctx.loop.callback(() => this.deliver(UV_EOF)); }
          else { this.waiting = true; ctx.host.whenFd(this.fdNo, () => { this.waiting = false; this.pull(); }); }
        });
      }
      readStop() { this.reading = false; this.live(); this.sock?.pause(); return 0; }
      shutdown(req) {
        this.pending++; this.live();
        if (this.sock) this.sock.end(); else if (this.stdio && this.fdNo > 2) ctx.host.endFd?.(this.fdNo); else this.child?.end(this.fdNo);
        this.shut = true;
        later(() => { this.pending--; this.live(); req.oncomplete(0); });
        return 0;
      }
      close(cb) {
        if (this.closed) return;
        this.closed = true; this.live();
        // What the child sent that the program never read goes nowhere: taken.
        if (this.takers) { for (const [item, took] of this.takers) took(item.length); this.takers.clear(); }
        this.ipc?.end();
        // A pipe at fd 3 and up closed ends it for the other side too, as a socketpair end's close: the child's reads, or (in
        // the child) the parent's (fd-end).
        // And its reads gone, the other side's writes fail with EPIPE from then on (a socketpair end's close, not a shutdown).
        if (this.fdNo > 2) { if (this.stdio) ctx.host.closeFd?.(this.fdNo); else { if (!this.shut) this.child?.end(this.fdNo); this.child?.closed?.(this.fdNo); } }
        this.sock?.close();
        this.server?.close();
        // libuv removes the socket file of a pipe it bound.
        if (this.sockPath) ctx.host.unix.unlink(this.sockPath);
        later(() => { if (typeof cb === "function") cb(); });
      }
      open(fd) {
        if (this.type === IPC) {
          const channel = ctx.host.ipc?.(fd);
          if (!channel) return -9;
          this.fd = fd;
          this.attachIpc(channel);
          return 0;
        }
        if (fd !== 1 && fd !== 2 && !(fd > 2 && ctx.host.handleType?.(fd) === "PIPE")) return -22;
        this.stdio = true; this.fdNo = fd; this.fd = fd;
        return 0;
      }
      setBlocking() { return 0; }
      // Unix sockets between host processes (src/unix-socket.js): bind makes the socket file, listen takes
      // the connections to it, connect reaches another host process's.
      bind(name) {
        if (!ctx.host.unix) return UV_ENOTSUP;
        const r = ctx.host.unix.bind(name);
        if (r.error) return r.error;
        this.sockKey = r.key;
        this.sockPath = r.path ?? null;
        return 0;
      }
      listen() {
        if (!this.sockKey) return UV_EINVAL;
        const r = ctx.host.unix.listen(this.sockKey, (attach) => {
          const c = new Pipe(0);
          c.sock = attach(events(c));
          ctx.loop.callback(() => this.onconnection?.(0, c));
        });
        if (r.error) return r.error;
        this.server = r;
        this.live();
        return 0;
      }
      connect(req, name) {
        if (!ctx.host.unix) return UV_ENOTSUP;
        this.pending++; this.live();
        ctx.host.unix.connect(name, (status, attach, note) => {
          this.pending--;
          if (status === 0) {
            const s = attach(events(this));
            if (this.closed) s.close(); else this.sock = s;
          }
          this.live();
          ctx.loop.callback(() => {
            req.oncomplete(status, this, req, true, true);
            if (note) noteError(this, note);
          });
        });
        return 0;
      }
      fchmod() { return 0; }
      setPendingInstances() {}
    }
    const noHandles = (what) => ctx.unsupported?.("sending " + what + " over IPC (send's sendHandle)") ?? new Error("sending " + what + " over IPC is not supported in host mode");
    // A handle another process passed to this one over IPC (writeHandle there): this process's own of it.
    const adopters = (ctx.handleAdopters ??= {});
    adopters.unix = (passed) => {
      const p = new Pipe(0);
      p.queue.push(...passed.pre);
      p.sock = ctx.host.unix.adopt(passed.state, events(p));
      return p;
    };
    ctx.adoptHandle = (passed) => {
      if (passed.kind === "tcp" && !adopters.tcp) ctx.internalBinding("tcp_wrap");
      return adopters[passed.kind](passed);
    };
    class PipeConnectWrap {}
    return { Pipe, PipeConnectWrap, constants: b.constants };
  },

  process_wrap: (ctx, b) => {
    const host = () => ctx.host.spawn ? ctx.host : (() => { throw ctx.unsupported?.("child processes") ?? new Error("no child processes in host mode"); })();
    const env = (pairs) => { const o = {}; for (const p of pairs ?? []) { const i = p.indexOf("="); if (i > 0) o[p.slice(0, i)] = p.slice(i + 1); } return o; };
    class Process {
      // No pid until it started (a spawn that failed has none, as process_wrap's).
      constructor() { this.refd = true; this.counted = false; this.closed = false; this.running = false; }
      live() {
        const want = this.refd && this.running && !this.closed;
        if (want !== this.counted) { this.counted = want; if (want) ctx.loop.ref(); else ctx.loop.unref(); }
      }
      // node 24's lib passes the options one by one, its flags as kProcessFlag* bits.
      // (and its process group the host shell's job's: webpod.host's inGroup)
      spawn(file, args, cwd, envPairs, stdio, flags) { return this.spawnWith({ file, args, cwd, envPairs, stdio, detached: (flags & b.constants.kProcessFlagDetached) !== 0, ...(ctx.host.spawnGroup !== undefined ? { [Symbol.for("webpod.pgroup")]: ctx.host.spawnGroup } : {}) }); }
      spawnWith(options) {
        // fds 3 and up: a pipe there is one both ways (libuv's socketpair); inherit, an fd number or a stream on
        // one of this process's own fds ({ fd }: 0 to 2, or one its parent gave it) passes that fd on. Inherit of an fd
        // this process has not got leaves it closed in the child (node's own fds are what it would get natively).
        const own = (fd) => fd >= 0 && (fd <= 2 || ctx.host.handleType?.(fd) === "PIPE");
        const fdOf = (s) => (s.type === "inherit" || s.type === "fd" ? s.fd : s.type === "wrap" && s.handle?.stdio ? s.handle.fdNo : -1);
        // fd 1 or 2 of the child to another of this process's (an fd number, a stream: [.., .., 1], 2>&1's), as an fd
        // above 2. fd 0 to 2 to one of this process's files (an fd number, a stream on it: a log file's), { fd }:
        // this process writes what the child writes there, its stdin from it (worker.js host.spawn); /dev/null's is
        // ignore.
        const kind = (s) => (s.type === "fd" && s.fd > 2 ? ctx.host.fdKind?.(s.fd) : undefined);
        const stdio = (options.stdio ?? []).map((s, i) => (s.ipc ? "ipc" : s.type === "pipe" || s.type === "overlapped" ? "pipe" : s.type === "ignore" ? "ignore"
          : i > 2 ? (s.type === "inherit" && !own(i) ? "ignore" : own(fdOf(s)) ? { fd: fdOf(s) } : null)
          : kind(s) === "null" ? "ignore" : kind(s) === "file" ? { fd: s.fd }
          : s.type === "inherit" || fdOf(s) === i ? "inherit"
          : i > 0 && fdOf(s) > 0 && own(fdOf(s)) ? { fd: fdOf(s) }
          : s.type === "fd" && s.fd <= 2 ? "inherit" : null));
        const pipes = (options.stdio ?? []).map((s) => ((s.type === "pipe" || s.type === "overlapped") && !s.ipc ? s.handle : null));
        const ipc = (options.stdio ?? []).find((s) => s.ipc)?.handle ?? null;
        if (stdio.includes(null)) throw ctx.unsupported?.("child process stdio of this kind (a stream or fd that is not this process's stdio, a file or /dev/null)") ?? new Error("unsupported child stdio");
        // (webpod's own option: its process group on a host terminal, the host shell's jobs' setpgid; 0, one of its own)
        const pgroup = options[Symbol.for("webpod.pgroup")];
        const child = host().spawn({ file: options.file, args: options.args ?? [], cwd: options.cwd ?? ctx.host.cwd, env: env(options.envPairs), stdio, detached: !!options.detached, ...(pgroup !== undefined ? { pgroup } : {}) }, {
          // (took: what the child is told this process took, once the program has it)
          ondata: (fd, bytes, took) => ctx.loop.callback(() => (pipes[fd] ? pipes[fd].deliver(bytes, took) : took?.(bytes.length))),
          onend: (fd) => ctx.loop.callback(() => pipes[fd]?.deliver(-4095)),
          // The child closed its end of a pipe at fd 3 and up: this side's writes fail with EPIPE.
          onclosed: (fd) => ctx.loop.callback(() => { if (pipes[fd]) pipes[fd].peerClosed = true; }),
          onexit: (code, signal) => ctx.loop.callback(() => { this.running = false; this.live(); this.onexit?.(code ?? 0, signal ?? null); }),
          // Its stop by a signal and its continuation (waitpid's WUNTRACED, WCONTINUED), which node does not tell: the
          // handle's own callbacks, for the host shell.
          onstop: (signal) => ctx.loop.callback(() => this.onwebpodstop?.(signal)),
          oncont: () => ctx.loop.callback(() => this.onwebpodcont?.()),
        });
        if (child.error) {
          // A spawn that failed (ENOENT): its output pipes end at once, as libuv's that never opened.
          pipes.forEach((p, fd) => { if (p && fd > 0) ctx.loop.callback(() => p.deliver(-4095)); });
          return child.error;
        }
        this.child = child;
        this.pid = child.pid;
        this.running = true;
        this.live();
        pipes.forEach((p, fd) => p?.attach(child, fd));
        if (ipc && child.ipc) ipc.attachIpc(child.ipc);
        return 0;
      }
      kill(signal) { if (!this.running) return -3; this.child.kill(signal); return 0; }
      close(cb) { this.closed = true; this.live(); if (typeof cb === "function") ctx.loop.later(cb); }
      ref() { this.refd = true; this.live(); }
      unref() { this.refd = false; this.live(); }
      hasRef() { return this.refd; }
      getAsyncId() { return (this._id ??= 9000 + Math.floor(Math.random() * 1e6)); }
    }
    // A child's environment by default (no options.env): this process's, as KEY=value.
    const getEnvPairs = () => Object.entries(ctx.process.env).map(([k, v]) => k + "=" + v);
    return { Process, getEnvPairs };
  },

  spawn_sync: (ctx) => ({
    spawn: (options) => {
      if (!ctx.host.spawnSync) throw ctx.unsupported?.("spawnSync") ?? new Error("no spawnSync in host mode");
      const env = {};
      for (const p of options.envPairs ?? []) { const i = p.indexOf("="); if (i > 0) env[p.slice(0, i)] = p.slice(i + 1); }
      if ((options.stdio ?? []).some((s, i) => i > 2 && s.type !== "ignore")) throw ctx.unsupported?.("spawnSync with stdio fds 3 and up") ?? new Error("unsupported child stdio");
      // (fd 1 or 2 of the child to another of this process's, the other one or a pipe its parent gave it: { fd };
      // fd 0 to 2 to one of its files, { fd }, /dev/null's ignore, as spawn's)
      const other = (s, i) => i > 0 && s.type === "fd" && s.fd !== i && (s.fd === 1 || s.fd === 2 || (s.fd > 2 && ctx.host.handleType?.(s.fd) === "PIPE"));
      const kind = (s) => (s.type === "fd" && s.fd > 2 ? ctx.host.fdKind?.(s.fd) : undefined);
      const stdio = (options.stdio ?? []).map((s, i) => (s.type === "pipe" ? "pipe" : s.type === "ignore" ? "ignore" : s.type !== "fd" || s.fd === i ? "inherit"
        : kind(s) === "null" ? "ignore" : kind(s) === "file" ? { fd: s.fd } : other(s, i) ? { fd: s.fd } : s.fd <= 2 ? "inherit" : null));
      if (stdio.includes(null)) throw ctx.unsupported?.("spawnSync's stdio of an fd that is not this process's stdio, a file or /dev/null (a directory's, another device's)") ?? new Error("unsupported child stdio");
      const input = options.stdio?.[0]?.input;
      const r = ctx.host.spawnSync({ file: options.file, args: options.args ?? [], cwd: options.cwd ?? ctx.host.cwd, env, stdio, input, timeout: options.timeout, maxBuffer: options.maxBuffer, killSignal: options.killSignal });
      const Buffer = ctx.requireBuiltin("buffer").Buffer;
      const out = { pid: r.pid ?? 0, status: r.status ?? null, signal: r.signal ?? null, output: r.output ? r.output.map((x) => (x == null ? null : Buffer.from(x))) : null };
      if (r.error) out.error = r.error;
      return out;
    },
  }),
});
