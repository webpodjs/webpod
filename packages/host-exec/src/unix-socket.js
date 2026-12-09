// Unix domain sockets between the host processes of a pod: net.createServer().listen(path) and net.connect(path)
// on Pipe handles (src/impl-proc.js). A listener is registered with the controller by its path (the socket file's real
// path; a name starting with "\0" is Linux's abstract namespace), and the socket file is made in the file system at
// bind, as bind(2) makes it (stat says socket; close removes it, as libuv does). A connection is a MessagePort pair the
// controller makes between the two processes' Workers: the bytes go straight from one to the other. With an agent that
// has host-unix (docs/design/agent-protocol.md "Host unix sockets") the controller binds a listener's path in the guest
// too, and a connect to a path no host process listens on reaches a guest program's socket: such a connection's other
// end is the controller's, which carries it over the agent's channel. Without, only host processes take part.
//   <- unix-listen { key, umask } (blocks on ctl for { req } | { error }), unix-unlisten { req }, unix-connect { id, key },
//      unix-close { cid }, unix-pass { cid } (this process passes its end to another, a handle sent over IPC),
//      unix-adopt { cid } (this process took an end another passed: its peer's gone goes here now)
//   -> unix-accept { req, cid, port }, unix-connected { id, cid, port } | { id, error, errno?, guest? }, unix-gone { cid }
// On a connection's port: { type: "data", data }, { type: "ack", bytes } (the reader took them), { type: "end" } (FIN:
// the other way stays open), { type: "reset" }, { type: "held", on } (the writer has bytes waiting for the window).
const UV = { ENOENT: -2, EADDRINUSE: -98, ECONNREFUSED: -111, ECONNRESET: -104, EINVAL: -22, ECANCELED: -125 };
const S_IFMT = 0o170000, S_IFSOCK = 0o140000;
/** Bytes a writer may have sent that its reader did not take yet; past it, writes wait (as a full socket buffer). */
export const WINDOW = 256 << 10;
/** After a peer process is gone, what it sent before may still be on its way on the port (another channel). */
const GONE_AFTER_MS = 50;
/** Said with an ECONNREFUSED from a socket file no host process listens on. */
const NOT_HOST = " (no host process listens on it: host processes cannot connect to the guest's unix sockets)";
// The realm's: node replaces globalThis.queueMicrotask with its own.
const hostQueueMicrotask = globalThis.queueMicrotask;

export function unixClient({ post, call, vfs, abs, umask = () => 0o22, setTimeout = globalThis.setTimeout }) {
  let next = 1;
  /** req -> onconnection(attach) */
  const servers = new Map();
  /** id -> cb(status, attach, note) */
  const connecting = new Map();
  /** cid -> connection */
  const conns = new Map();
  // A path's key is where it leads (connect(2) follows symlinks to the socket).
  const real = (path) => { try { return vfs.realpath(path); } catch { return path; } };
  const keyOf = (name) => { if (name.startsWith("\0")) return { key: name }; const path = abs(name); return { key: real(path), path }; };

  // A connection's end, on its port; from (an end another process passed, below): its state there.
  function connection(cid, port, ev, from = null) {
    /** What arrived and the reader has not taken: bytes, or END. */
    const queue = from ? from.queue : [];
    const END = null;
    /** Writes waiting for the window: [bytes | END, done?]. */
    const held = from ? from.held.map((d) => [d]) : [];
    // Paused until the handle reads (uv_read_start): what was not taken is not acknowledged.
    let paused = true, closed = false, ended = !!from?.ended, gotEnd = !!from?.gotEnd, unacked = from?.unacked ?? 0, peerHeld = !!from?.peerHeld, heldSaid = !!from?.heldSaid;
    const send = (data) => { unacked += data.length; port.postMessage({ type: "data", data }, [data.buffer]); };
    const pump = () => {
      while (held.length && !closed) {
        const [d, done] = held[0];
        if (d !== END && unacked > 0 && unacked + d.length > WINDOW) break;
        held.shift();
        if (d === END) port.postMessage({ type: "end" }); else send(d);
        done?.(0);
      }
      if (!held.length && heldSaid) { heldSaid = false; port.postMessage({ type: "held", on: false }); }
    };
    const flush = () => {
      while (!paused && queue.length && !closed) {
        const d = queue.shift();
        if (d === END) { ev.onend(); continue; }
        ev.ondata(d);
        port.postMessage({ type: "ack", bytes: d.length });
      }
    };
    const finish = () => {
      if (closed) return;
      closed = true;
      // Writes still waiting are cancelled, as libuv's of a closed stream.
      for (const [, done] of held.splice(0)) done?.(UV.ECANCELED);
      conns.delete(cid);
      port.onmessage = null;
      port.close();
    };
    const reset = () => { finish(); post({ type: "unix-close", cid }); ev.onerror(UV.ECONNRESET); };
    port.onmessage = ({ data: m }) => {
      if (m.type === "data") queue.push(m.data);
      else if (m.type === "end") { gotEnd = true; queue.push(END); }
      else if (m.type === "ack") { unacked -= m.bytes; return pump(); }
      else if (m.type === "held") { peerHeld = m.on; return; }
      else if (m.type === "reset") return reset();
      flush();
    };
    const c = {
      // Its peer process is gone (killed: no end came). As the kernel closes its socket: a reset when it had not
      // taken what was sent to it, or had bytes left to send; else EOF, after what it sent.
      gone: () => setTimeout(() => {
        if (closed || gotEnd) return;
        if (unacked > 0 || peerHeld) return reset();
        gotEnd = true;
        queue.push(END);
        flush();
      }, GONE_AFTER_MS),
      // This process ends: as close(2) of each of its connections.
      bye: () => c.stream.close(),
      stream: {
        // To another process (a handle sent over IPC): { state, transfer }, the port with what it has not delivered
        // (its messages go with it) and this end's state, adopted there (adopt below). Writes waiting for the window go
        // with it, done here, as written into the socket's buffer.
        pass: () => {
          if (closed) return null;
          closed = true;
          conns.delete(cid);
          port.onmessage = null;
          post({ type: "unix-pass", cid });
          const state = { cid, port, queue: queue.splice(0), held: held.map(([d]) => d), ended, gotEnd, unacked, peerHeld, heldSaid };
          for (const [, done] of held.splice(0)) done?.(0);
          return { state, transfer: [port] };
        },
        // false: written; true: waiting for the window, done(status) when it went (or was cancelled).
        write: (bytes, done) => {
          if (closed) return false;
          const data = Uint8Array.prototype.slice.call(bytes);
          if (!held.length && (unacked === 0 || unacked + data.length <= WINDOW)) { send(data); return false; }
          held.push([data, done]);
          if (!heldSaid) { heldSaid = true; port.postMessage({ type: "held", on: true }); }
          return true;
        },
        end: () => {
          if (closed || ended) return;
          ended = true;
          if (held.length) held.push([END]); else port.postMessage({ type: "end" });
        },
        // As close(2): a reset when data arrived that the process never read; else what was written still goes, then FIN.
        close: () => {
          if (closed) return;
          if (queue.some((d) => d !== END)) port.postMessage({ type: "reset" });
          else {
            for (const [d, done] of held.splice(0)) { if (d !== END) send(d); done?.(0); }
            if (!ended) port.postMessage({ type: "end" });
          }
          finish();
          post({ type: "unix-close", cid });
        },
        pause: () => { paused = true; },
        // As net-client.js's: what was held goes to the process from a microtask of its own, not inside the read().
        resume: () => { paused = false; if (queue.length) hostQueueMicrotask(flush); },
        get closed() { return closed; },
        /** Bytes of writes waiting for the window. */
        get waiting() { return held.reduce((n, [d]) => n + (d ? d.length : 0), 0); },
      },
    };
    conns.set(cid, c);
    return c.stream;
  }

  return {
    /** The controller's messages for this process's sockets. */
    onMessage(m) {
      if (m.type === "unix-accept") {
        const onconnection = servers.get(m.req);
        if (!onconnection) {
          m.port.postMessage({ type: "reset" });
          m.port.close();
          return;
        }
        onconnection((ev) => connection(m.cid, m.port, ev));
      } else if (m.type === "unix-connected") {
        const cb = connecting.get(m.id);
        connecting.delete(m.id);
        // (guest: the guest was asked too, and said errno)
        cb?.(m.error ? (m.errno ?? UV.ECONNREFUSED) : 0, m.port ? (ev) => connection(m.cid, m.port, ev) : null, m.guest === true);
      } else if (m.type === "unix-gone") conns.get(m.cid)?.gone();
    },
    /** bind(2): the socket file at name (relative to the cwd), or the abstract name. { key, path? } | { error } */
    bind(name) {
      const k = keyOf(String(name));
      if (!k.path) return k;
      try {
        vfs.mknod(k.path, S_IFSOCK | 0o777);
      } catch (e) {
        return { error: e.errno === -17 ? UV.EADDRINUSE : (e.errno ?? UV.EINVAL) };
      }
      return { key: real(k.path), path: k.path };
    },
    /** Takes the connections to key: { close() } | { error }. */
    listen(key, onconnection) {
      const r = call({ type: "unix-listen", key, umask: umask() });
      if (r.error) return { error: r.error };
      servers.set(r.req, onconnection);
      return { close: () => { if (servers.delete(r.req)) post({ type: "unix-unlisten", req: r.req }); } };
    },
    /** A bound socket's file, removed when it closes (libuv). */
    unlink(path) {
      try { vfs.unlink(path); } catch { /* gone already */ }
    },
    /**
     * connect(2): cb(status, attach, note), attach(events) gives the connection's stream; note, with an ECONNREFUSED
     * from a socket file no host process listens on, says why (for the error's message).
     */
    connect(name, cb) {
      const { key, path } = keyOf(String(name));
      if (path) {
        let st;
        try { st = vfs.stat(path, true); } catch (e) { return setTimeout(() => cb(e.errno ?? UV.ENOENT, null), 0); }
        if ((st.mode & S_IFMT) !== S_IFSOCK) return setTimeout(() => cb(UV.ECONNREFUSED, null), 0);
        const done = cb;
        cb = (status, attach, guest) => done(status, attach, status === UV.ECONNREFUSED && !guest ? NOT_HOST : undefined);
      }
      const id = next++;
      connecting.set(id, cb);
      post({ type: "unix-connect", id, key });
    },
    /** An end another process passed to this one (stream.pass's state): its stream, events as connect's. */
    adopt(state, ev) {
      post({ type: "unix-adopt", cid: state.cid });
      return connection(state.cid, state.port, ev, state);
    },
    /** The process ends: as close(2) of its connections, before it is gone. */
    bye() { for (const c of [...conns.values()]) c.bye(); },
  };
}
