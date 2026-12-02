// A PostgreSQL frontend/backend protocol client (version 3, the simple query protocol) for psql: startup with
// trust, cleartext or MD5 password authentication, queries and their results, errors and notices.
import { createHash } from "node:crypto";
import net from "node:net";

export class PgError extends Error {
  constructor(fields) { super(fields.M); this.fields = fields; }
}

export async function connect({ host = "127.0.0.1", port = 5432, user = "postgres", database = user, password = null, application = "psql" }) {
  const sock = net.connect(port, host);
  await new Promise((ok, no) => { sock.once("connect", ok); sock.once("error", no); });
  let buf = Buffer.alloc(0), wake = null, closed = false;
  sock.on("data", (d) => { buf = Buffer.concat([buf, d]); wake?.(); });
  sock.on("close", () => { closed = true; wake?.(); });
  sock.on("error", () => {});
  // The next message: [type, body].
  const next = async () => {
    for (;;) {
      if (buf.length >= 5) {
        const n = buf.readInt32BE(1);
        if (buf.length >= 1 + n) { const t = String.fromCharCode(buf[0]), body = buf.subarray(5, 1 + n); buf = buf.subarray(1 + n); return [t, body]; }
      }
      if (closed) throw new Error("server closed the connection unexpectedly");
      await new Promise((ok) => { wake = ok; });
      wake = null;
    }
  };
  const msg = (type, body) => { const b = Buffer.alloc(5 + body.length); b[0] = type.charCodeAt(0); b.writeInt32BE(4 + body.length, 1); body.copy(b, 5); sock.write(b); };
  const cstr = (s) => Buffer.from(s + "\0");
  const fields = (body) => { const f = {}; for (let o = 0; body[o]; ) { const t = String.fromCharCode(body[o]), e = body.indexOf(0, o + 1); f[t] = body.toString("utf8", o + 1, e); o = e + 1; } return f; };
  const params = Buffer.concat([cstr("user"), cstr(user), cstr("database"), cstr(database), cstr("application_name"), cstr(application), cstr("client_encoding"), cstr("UTF8"), Buffer.from([0])]);
  const startup = Buffer.alloc(8 + params.length); startup.writeInt32BE(8 + params.length, 0); startup.writeInt32BE(196608, 4); params.copy(startup, 8);
  sock.write(startup);
  const parameters = {};
  for (;;) {
    const [t, body] = await next();
    if (t === "R") {
      const kind = body.readInt32BE(0);
      if (kind === 0) continue;
      if (password === null) throw new PgError({ S: "FATAL", M: "password authentication failed for user \"" + user + "\"" , C: "28P01" });
      if (kind === 3) msg("p", cstr(password));
      else if (kind === 5) { const inner = createHash("md5").update(password + user).digest("hex"); msg("p", cstr("md5" + createHash("md5").update(Buffer.concat([Buffer.from(inner), body.subarray(4, 8)])).digest("hex"))); }
      else throw new PgError({ S: "FATAL", M: "authentication method " + kind + " is not supported by this psql" });
    } else if (t === "S") { const e = body.indexOf(0); parameters[body.toString("utf8", 0, e)] = body.toString("utf8", e + 1, body.length - 1); }
    else if (t === "E") throw new PgError(fields(body));
    else if (t === "Z") break;
  }
  return {
    parameters,
    // sql's results, in order: { command, fields: [{ name, type }], rows: [[text | null]] } or { error } or { notice }.
    async query(sql) {
      msg("Q", cstr(sql));
      const out = [];
      let cur = null;
      for (;;) {
        const [t, body] = await next();
        if (t === "T") {
          const n = body.readInt16BE(0), fs = [];
          for (let o = 2, k = 0; k < n; k++) { const e = body.indexOf(0, o); fs.push({ name: body.toString("utf8", o, e), type: body.readInt32BE(e + 7) }); o = e + 19; }
          cur = { fields: fs, rows: [] };
        } else if (t === "D") {
          const n = body.readInt16BE(0), row = [];
          for (let o = 2, k = 0; k < n; k++) { const len = body.readInt32BE(o); o += 4; if (len < 0) row.push(null); else { row.push(body.toString("utf8", o, o + len)); o += len; } }
          cur.rows.push(row);
        } else if (t === "C") { out.push({ command: body.toString("utf8", 0, body.length - 1), ...(cur ?? {}) }); cur = null; }
        else if (t === "I") { out.push({ empty: true }); cur = null; }
        else if (t === "E") { out.push({ error: fields(body) }); cur = null; }
        else if (t === "N") out.push({ notice: fields(body) });
        else if (t === "S") { const e = body.indexOf(0); parameters[body.toString("utf8", 0, e)] = body.toString("utf8", e + 1, body.length - 1); }
        else if (t === "Z") return { results: out, status: String.fromCharCode(body[0]) };
        else if (t === "G") { msg("f", cstr("COPY from stdin is not supported by this psql")); }
        else if (t === "H") { cur = { copy: [] }; }
        else if (t === "d" && cur?.copy) cur.copy.push(Buffer.from(body));
        else if (t === "c") {}
      }
    },
    close() { if (!closed) { msg("X", Buffer.alloc(0)); sock.end(); } },
  };
}
