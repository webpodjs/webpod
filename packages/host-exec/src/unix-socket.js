// Unix domain sockets between the host processes of a pod: net.createServer().listen(path) and net.connect(path)
// on Pipe handles (src/impl-proc.js). A listener is registered with the controller by its path (the absolute,
// normalized one; a name starting with "\0" is Linux's abstract namespace), and the socket file is made in the file
// system at bind, as bind(2) makes it (stat says socket; close removes it, as libuv does). A connection is a
// MessagePort pair the controller makes between the two processes' Workers: the bytes go straight from one to the
// other. Only host processes take part: a guest's socket file is there, but no host listens behind it.
//   <- unix-listen { key } (blocks on ctl for { req } | { error }), unix-unlisten { req }, unix-connect { id, key },
//      unix-close { cid }
//   -> unix-accept { req, cid, port }, unix-connected { id, cid, port } | { id, error }, unix-gone { cid }
// On a connection's port: { type: "data", data }, { type: "end" } (FIN: the other way stays open), { type: "reset" }.
const UV = { ENOENT: -2, EADDRINUSE: -98, ECONNREFUSED: -111, ECONNRESET: -104, EINVAL: -22 };
const S_IFMT = 0o170000, S_IFSOCK = 0o140000;
/** After a peer process is gone, what it sent before may still be on its way on the port (another channel). */
const GONE_AFTER_MS = 50;

export function unixClient({ post, call, vfs, abs, warn = () => {}, setTimeout = globalThis.setTimeout }) {
  let next = 1;
  /** req -> onconnection(attach) */
  const servers = new Map();
  /** id -> cb(status, attach) */
  const connecting = new Map();
  /** cid -> connection */
  const conns = new Map();
  // A path's key is where it leads (connect(2) follows symlinks to the socket).
  const real = (path) => { try { return vfs.realpath(path); } catch { return path; } };
  const keyOf = (name) => { if (name.startsWith("\0")) return { key: name }; const path = abs(name); return { key: real(path), path }; };

  function connection(cid, port, ev) {
    const queue = [];
    let paused = false, closed = false, ended = false, gotEnd = false;
    const END = null;
    const flush = () => {
      while (!paused && queue.length && !closed) {
        const d = queue.shift();
        if (d === END) ev.onend();
        else ev.ondata(d);
      }
    };
    const finish = () => {
      if (closed) return;
      closed = true;
      conns.delete(cid);
      port.onmessage = null;
      port.close();
    };
    port.onmessage = ({ data: m }) => {
      if (m.type === "data") queue.push(m.data);
      else if (m.type === "end") { gotEnd = true; queue.push(END); }
      else if (m.type === "reset") { finish(); post({ type: "unix-close", cid }); return ev.onerror(UV.ECONNRESET); }
      flush();
    };
    const c = {
      // Its peer process is gone (exited or killed): EOF after what it sent.
      gone: () => setTimeout(() => { if (closed || gotEnd) return; gotEnd = true; queue.push(END); flush(); }, GONE_AFTER_MS),
      // This process ends: FIN on what it has not ended, after its last data (the same port).
      bye: () => { if (!closed && !ended) { ended = true; port.postMessage({ type: "end" }); } },
      stream: {
        write: (bytes) => {
          if (closed) return;
          const data = Uint8Array.prototype.slice.call(bytes);
          port.postMessage({ type: "data", data }, [data.buffer]);
        },
        end: () => { if (!closed && !ended) { ended = true; port.postMessage({ type: "end" }); } },
        // As close(2): a reset when data arrived that the process never read, else FIN.
        close: () => {
          if (closed) return;
          if (queue.some((d) => d !== END)) port.postMessage({ type: "reset" });
          else if (!ended) port.postMessage({ type: "end" });
          finish();
          post({ type: "unix-close", cid });
        },
        pause: () => { paused = true; },
        resume: () => { paused = false; flush(); },
        get closed() { return closed; },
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
        cb?.(m.error ? UV.ECONNREFUSED : 0, m.port ? (ev) => connection(m.cid, m.port, ev) : null);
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
      const r = call({ type: "unix-listen", key });
      if (r.error) return { error: r.error };
      servers.set(r.req, onconnection);
      return { close: () => { if (servers.delete(r.req)) post({ type: "unix-unlisten", req: r.req }); } };
    },
    /** A bound socket's file, removed when it closes (libuv). */
    unlink(path) {
      try { vfs.unlink(path); } catch { /* gone already */ }
    },
    /** connect(2): cb(status, attach), attach(events) gives the connection's stream. */
    connect(name, cb) {
      const { key, path } = keyOf(String(name));
      if (path) {
        let st;
        try { st = vfs.stat(path, true); } catch (e) { return setTimeout(() => cb(e.errno ?? UV.ENOENT, null), 0); }
        if ((st.mode & S_IFMT) !== S_IFSOCK) return setTimeout(() => cb(UV.ECONNREFUSED, null), 0);
        cb = ((done) => (status, attach) => {
          if (status === UV.ECONNREFUSED) warn("no host process listens on " + path + " (a socket made in the guest cannot be reached from host processes)");
          done(status, attach);
        })(cb);
      }
      const id = next++;
      connecting.set(id, cb);
      post({ type: "unix-connect", id, key });
    },
    /** The process ends: its connections' last bytes, then FIN, before it is gone. */
    bye() { for (const c of conns.values()) c.bye(); },
  };
}
