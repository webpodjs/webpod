// The pod's port of PGlite (postgres of @webpodjs/tool-postgres): PostgreSQL's protocol for many connections on
// PGlite's one backend. A connection's messages go to PGlite in batches (to a Sync, a Flush, a simple Query), one batch
// at a time for all connections, so that no other connection's message comes between a Parse and its Bind; a connection
// in a transaction, or with an extended query flushed and not yet synced, is served alone until it ends, the others'
// batches waiting (a warning in the log when they have waited 5 s; a new connection's startup does not). Each
// connection's prepared statements and portals have names of its own (the backend's are everyone's: two connections'
// "s1" collided; its unnamed statement too, which lives on from one Sync to the next), closed when it goes, as is its
// transaction (ROLLBACK). A COPY ... FROM STDIN goes to PGlite whole, its data with it: PGlite's backend reads the data
// from the batch it runs, and without it there it exits (the server with it). What is still every connection's: the
// session's settings (SET), temporary tables, LISTEN, SQL's PREPARE / DEALLOCATE (ALL).
import net from "node:net";

const SSL = 80877103, GSSENC = 80877104, CANCEL = 80877102, V3 = 196608;
const BATCH_END = new Set(["S", "H", "Q", "F", "p"]);
// A COPY ... FROM STDIN in a query's text (a statement of its, after comments).
const COPY_IN = /(?:^|;)(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*copy\b[^;]*?\bfrom\s+stdin\b/i;
const NO_EXTENDED_COPY = "DO $webpod$ BEGIN RAISE EXCEPTION 'COPY FROM STDIN in an extended query is not supported by this postgres (PGlite): send it as a simple query'; END $webpod$";

export function serve(db, { port, host, maxConnections = 100, log = () => {} }) {
  // { conn, segments: [{ bytes, close }], last, whole, at, done }, or { of: conn, at } (a gone connection's farewell)
  const queue = [];
  const conns = new Set();
  let busy = false, txConn = null, openConn = null, nextId = 1, warned = null;
  const cstr = (b, o) => { const e = b.indexOf(0, o); return [b.toString("utf8", o, e), e + 1]; };
  const message = (t, body) => { const b = Buffer.alloc(5 + body.length); b[0] = t.charCodeAt(0); b.writeInt32BE(4 + body.length, 1); body.copy(b, 5); return b; };
  const query = (sql) => message("Q", Buffer.from(sql + "\0"));
  const SYNC = message("S", Buffer.alloc(0)), FLUSH = message("H", Buffer.alloc(0));
  const errorMessage = (code, text) => message("E", Buffer.from("SFATAL\0VFATAL\0C" + code + "\0M" + text + "\0\0"));
  // The connection the backend is held for: its extended query, its transaction.
  const holder = () => openConn ?? (db.isInTransaction() ? txConn : null);
  // A gone connection's end on the backend: its transaction rolled back (a Sync between, for an extended query that
  // failed: the backend skips to it), its statements closed.
  const farewell = (c) => Buffer.concat([
    ...(openConn === c || (txConn === c && db.isInTransaction()) ? [query("ROLLBACK"), SYNC, query("ROLLBACK")] : []),
    ...[...c.names].map((n) => message("C", Buffer.from("S" + n + "\0"))), SYNC]);

  async function pump() {
    if (busy) return;
    busy = true;
    try {
      for (;;) {
        // (a startup, which PGlite answers with the session's parameters only, may come into another's transaction)
        const owner = holder(), may = (q) => !owner || (q.conn ?? q.of) === owner || (q.last === "startup" && owner !== openConn);
        let i = queue.findIndex((q) => q.of && may(q));
        if (i < 0) i = queue.findIndex(may);
        if (i < 0) break;
        const [job] = queue.splice(i, 1), c = job.conn ?? job.of, out = [];
        const write = (d) => { if (job.conn && !c.sock.destroyed) c.sock.write(d); };
        const run = (bytes, onRawData) => db.execProtocolRawStream(new Uint8Array(bytes), { onRawData });
        try {
          await db.runExclusive(async () => {
            for (const seg of job.of ? [{ bytes: farewell(c) }] : job.segments) {
              // (a Parse of the connection's unnamed statement: the one before closed first, as postgres replaces its own)
              if (seg.close) await run(Buffer.concat([message("C", Buffer.from("S" + c.prefix + "\0")), FLUSH]), () => {});
              // (a chunk is PGlite's memory, which its next one overwrites: copied, for the socket may write it later, to a
              // client that reads slower than this writes)
              await run(seg.bytes, (d) => (job.whole ? out.push(Buffer.from(d)) : write(Buffer.from(d))));
            }
          });
        } catch (e) { write(errorMessage("XX000", String(e?.message ?? e))); }
        // A whole COPY's answer, without its CopyInResponse (the connection had ours); a startup's, its ReadyForQuery
        // in no transaction.
        if (job.whole) {
          const a = Buffer.concat(out);
          for (let o = 0, n; o + 5 <= a.length; o += n) {
            n = 1 + a.readInt32BE(o + 1);
            if (a[o] === 0x5a && job.last === "startup") write(Buffer.from([0x5a, 0, 0, 0, 5, 0x49]));
            else if (a[o] !== 0x47) write(a.subarray(o, o + n));
          }
        }
        if (job.last !== "startup") {
          if (job.last === "H") openConn = c;
          else if (job.of || job.last === "S" || job.last === "Q") { if (openConn === c) openConn = null; }
          txConn = db.isInTransaction() ? c : null;
        }
        job.done?.();
      }
    } finally { busy = false; }
  }
  const enqueue = (conn, segments, last, whole) => new Promise((done) => {
    if (!conns.has(conn)) return done();
    queue.push({ conn, segments, last, whole, at: Date.now(), done });
    pump();
  });
  const watch = setInterval(() => {
    const owner = holder(), waiting = owner ? queue.filter((q) => q.conn && q.conn !== owner && Date.now() - q.at >= 5000).length : 0;
    if (!owner) warned = null;
    if (!waiting || warned === owner) return;
    warned = owner;
    log("WARNING", "connection " + owner.id + "'s " + (openConn === owner ? "extended query" : "transaction") + " has kept " + waiting + " other connection(s) waiting for 5 s: this postgres is PGlite, one backend, and a client that waits for another connection inside a transaction waits forever");
  }, 1000);
  watch.unref();

  const server = net.createServer({ allowHalfOpen: false }, (sock) => {
    if (conns.size >= maxConnections) { sock.end(errorMessage("53300", "sorry, too many clients already")); return; }
    const prefix = "_webpod" + nextId + "_";
    const conn = { id: nextId++, prefix, sock, buf: Buffer.alloc(0), started: false, pending: [], copy: null, names: new Set(), chain: Promise.resolve() };
    conns.add(conn);
    const send = (segments, last, whole) => { conn.chain = conn.chain.then(() => enqueue(conn, segments, last, whole)); };
    const segments = (pending) => pending.map((p) => ({ close: p.close, bytes: Buffer.concat(p.msgs) }));
    // The connection's own names: its statements' (its unnamed one the prefix), its named portals'.
    const stmt = (n) => prefix + n, portal = (n) => n && prefix + n;
    const name = (kind, n) => (kind === "S" ? stmt(n) : portal(n));
    // A message with its names the connection's own, in the batch (a Parse of the unnamed statement a segment's start).
    const add = (t, body) => {
      let m = message(t, body), close = false;
      if (t === "P") {
        const [n, o1] = cstr(body, 0), [sql] = cstr(body, o1);
        conn.names.add(stmt(n));
        close = !n;
        m = message("P", COPY_IN.test(sql) ? Buffer.from(stmt(n) + "\0" + NO_EXTENDED_COPY + "\0\0\0") : Buffer.concat([Buffer.from(stmt(n) + "\0"), body.subarray(o1)]));
      } else if (t === "B") { const [p, o1] = cstr(body, 0), [n, o2] = cstr(body, o1); m = message("B", Buffer.concat([Buffer.from(portal(p) + "\0" + stmt(n) + "\0"), body.subarray(o2)])); }
      else if (t === "D" || t === "C") { const kind = String.fromCharCode(body[0]), [n] = cstr(body, 1); if (t === "C" && kind === "S") conn.names.delete(stmt(n)); m = message(t, Buffer.from(kind + name(kind, n) + "\0")); }
      else if (t === "E") { const [p, o] = cstr(body, 0); m = message("E", Buffer.concat([Buffer.from(portal(p) + "\0"), body.subarray(o)])); }
      if (close || !conn.pending.length) conn.pending.push({ close, msgs: [] });
      conn.pending.at(-1).msgs.push(m);
    };
    sock.on("data", (d) => {
      conn.buf = Buffer.concat([conn.buf, d]);
      for (;;) {
        if (!conn.started) {
          if (conn.buf.length < 8) return;
          const len = conn.buf.readInt32BE(0), code = conn.buf.readInt32BE(4);
          if (conn.buf.length < len) return;
          const m = Buffer.from(conn.buf.subarray(0, len));
          conn.buf = conn.buf.subarray(len);
          if (code === SSL || code === GSSENC) { sock.write("N"); continue; }
          if (code === CANCEL) { sock.end(); return; }
          if (code !== V3) { sock.end(errorMessage("08P01", "unsupported frontend protocol " + (code >> 16) + "." + (code & 0xffff))); return; }
          conn.started = true;
          send([{ bytes: m }], "startup", true);
          continue;
        }
        if (conn.buf.length < 5) return;
        const t = String.fromCharCode(conn.buf[0]), len = conn.buf.readInt32BE(1);
        if (conn.buf.length < 1 + len) return;
        const body = Buffer.from(conn.buf.subarray(5, 1 + len));
        conn.buf = conn.buf.subarray(1 + len);
        if (t === "X") { sock.end(); return; }
        if (conn.copy) {
          // A COPY FROM STDIN's data, to PGlite at its CopyDone or CopyFail (Flush and Sync are nothing here, as in
          // postgres; another message fails the copy).
          if (t === "d") conn.copy.msgs.push(message(t, body));
          else if (t !== "H" && t !== "S") {
            const end = t === "c" || t === "f" ? message(t, body) : message("f", Buffer.from("unexpected message type 0x" + t.charCodeAt(0).toString(16).toUpperCase() + " during COPY from stdin\0"));
            send(segments([...conn.copy.pending, { msgs: [...conn.copy.msgs, end] }]), "Q", true);
            conn.copy = null;
          }
          continue;
        }
        if (t === "Q" && COPY_IN.test(cstr(body, 0)[0])) {
          // Ours the CopyInResponse (text or binary, no columns' count), PGlite's answer at the copy's end.
          conn.copy = { pending: conn.pending, msgs: [message(t, body)] };
          conn.pending = [];
          const binary = /\bbinary\b/i.test(cstr(body, 0)[0]);
          conn.chain = conn.chain.then(() => { if (!sock.destroyed) sock.write(message("G", Buffer.from([binary ? 1 : 0, 0, 0]))); });
          continue;
        }
        add(t, body);
        if (BATCH_END.has(t)) { send(segments(conn.pending), t); conn.pending = []; }
      }
    });
    const gone = () => {
      if (!conns.delete(conn)) return;
      for (let k = queue.length - 1; k >= 0; k--) if (queue[k].conn === conn) { queue[k].done(); queue.splice(k, 1); }
      queue.push({ of: conn, at: Date.now() });
      pump();
    };
    sock.on("close", gone);
    sock.on("error", gone);
  });
  return new Promise((ok, no) => {
    server.once("error", no);
    server.listen(port, host, () => ok({ close: () => new Promise((done) => { clearInterval(watch); for (const c of conns) c.sock.destroy(); server.close(() => done()); }) }));
  });
}
