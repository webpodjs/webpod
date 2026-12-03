#!/usr/bin/env node
// pg_isready of @webpodjs/tool-postgres: whether a server takes connections (exit 0), rejects them (1), does not answer (2).
//   pg_isready [-h host] [-p port] [-U user] [-d dbname] [-t seconds] [-q]
import net from "node:net";

const argv = process.argv.slice(2);
let host = process.env.PGHOST ?? "127.0.0.1", port = Number(process.env.PGPORT ?? 5432), timeout = 3, quiet = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i], v = () => (a.length > 2 && !a.startsWith("--") ? a.slice(2) : a.includes("=") ? a.slice(a.indexOf("=") + 1) : argv[++i]);
  if (a.startsWith("-h") || a.startsWith("--host")) host = v();
  else if (a.startsWith("-p") || a.startsWith("--port")) port = Number(v());
  else if (a.startsWith("-t") || a.startsWith("--timeout")) timeout = Number(v());
  else if (a.startsWith("-U") || a.startsWith("--username") || a.startsWith("-d") || a.startsWith("--dbname")) v();
  else if (a === "-q" || a === "--quiet") quiet = true;
  else if (a === "-V" || a === "--version") { process.stdout.write("pg_isready (PostgreSQL) 19.0\n"); process.exit(0); }
}
const shown = host === "127.0.0.1" || host === "localhost" ? host : host;
const ok = await new Promise((done) => {
  const s = net.connect(port, host === "localhost" ? "127.0.0.1" : host);
  const t = setTimeout(() => { s.destroy(); done(2); }, timeout * 1000);
  s.on("connect", () => {
    // A startup message: any answer means the server accepts connections (or rejects them: 1).
    const p = Buffer.from("user\0postgres\0database\0postgres\0\0"), m = Buffer.alloc(8 + p.length);
    m.writeInt32BE(8 + p.length, 0); m.writeInt32BE(196608, 4); p.copy(m, 8);
    s.write(m);
  });
  s.once("data", (d) => { clearTimeout(t); s.destroy(); done(d[0] === 0x45 ? 1 : 0); });
  s.on("error", () => { clearTimeout(t); done(2); });
});
if (!quiet) process.stdout.write(shown + ":" + port + " - " + (ok === 0 ? "accepting connections" : ok === 1 ? "rejecting connections" : "no response") + "\n");
process.exit(ok);
