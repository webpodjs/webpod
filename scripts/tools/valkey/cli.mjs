#!/usr/bin/env node
// valkey-cli / redis-cli of @webpodjs/tool-valkey: valkey-cli's common use in JavaScript (a WASI program cannot
// connect a socket): a command from the command line, commands read from stdin, or a prompt on a terminal; replies
// printed as valkey-cli prints them (raw when stdout is not a terminal, as valkey-cli; --raw / --no-raw).
//   valkey-cli [-h host] [-p port] [-a password] [--user name] [-n db] [-u uri] [-r n] [-i s] [-x] [-e] [-2|-3] [cmd [arg ...]]
import net from "node:net";
import readline from "node:readline";
import { readFileSync } from "node:fs";

const VERSION = "9.1.1";
const argv = process.argv.slice(2);
const conf = { host: "127.0.0.1", port: 6379, auth: null, user: null, db: 0, repeat: 1, interval: 0, stdinLast: false, exitOnError: false, resp: 2, output: process.stdout.isTTY ? "standard" : "raw" };
let i = 0;
const need = (o) => { if (i + 1 >= argv.length) { process.stderr.write("Unrecognized option or bad number of args for: '" + o + "'\n"); process.exit(1); } return argv[++i]; };
for (; i < argv.length; i++) {
  const a = argv[i];
  if (a === "-h") conf.host = need(a);
  else if (a === "-p") conf.port = Number(need(a));
  else if (a === "-a" || a === "--pass") conf.auth = need(a);
  else if (a === "--user") conf.user = need(a);
  else if (a === "-n") conf.db = Number(need(a));
  else if (a === "-u") {
    const u = new URL(need(a));
    conf.host = u.hostname || conf.host; conf.port = Number(u.port || 6379);
    if (u.password) conf.auth = decodeURIComponent(u.password);
    if (u.username && u.username !== "default") conf.user = decodeURIComponent(u.username);
    if (u.pathname.length > 1) conf.db = Number(u.pathname.slice(1));
  }
  else if (a === "-r") conf.repeat = Number(need(a));
  else if (a === "-i") conf.interval = Number(need(a));
  else if (a === "-x") conf.stdinLast = true;
  else if (a === "-e") conf.exitOnError = true;
  else if (a === "-2") conf.resp = 2;
  else if (a === "-3") conf.resp = 3;
  else if (a === "--raw") conf.output = "raw";
  else if (a === "--no-raw") conf.output = "standard";
  else if (a === "--no-auth-warning") {}
  else if (a === "-v" || a === "--version") { process.stdout.write("valkey-cli " + VERSION + "\n"); process.exit(0); }
  else if (a === "--help") { process.stdout.write("valkey-cli " + VERSION + " (webpod)\n\nUsage: valkey-cli [OPTIONS] [cmd [arg [arg ...]]]\n  -h <hostname>   Server hostname (default: 127.0.0.1).\n  -p <port>       Server port (default: 6379).\n  -a <password>   Password to use when connecting to the server.\n  --user <name>   Used to send ACL style 'AUTH username pass'.\n  -u <uri>        Server URI: valkey://user:password@host:port/dbnum.\n  -r <repeat>     Execute specified command N times.\n  -i <interval>   When -r is used, waits <interval> seconds per command.\n  -n <db>         Database number.\n  -2 / -3         Start session in RESP2 / RESP3 protocol mode.\n  -x              Read last argument from STDIN.\n  -e              Return exit error code when command execution fails.\n  --raw           Use raw formatting for replies.\n  --no-raw        Force formatted output even when STDOUT is not a tty.\n  --help          Output this help and exit.\n  --version       Output version and exit.\n"); process.exit(0); }
  else if (a.startsWith("-") && a.length > 1) { process.stderr.write("Unrecognized option or bad number of args for: '" + a + "'\n"); process.exit(1); }
  else break;
}
const command = argv.slice(i);

// ---- RESP ----
const encode = (args) => Buffer.concat([Buffer.from("*" + args.length + "\r\n"), ...args.flatMap((a) => { const b = Buffer.isBuffer(a) ? a : Buffer.from(String(a)); return [Buffer.from("$" + b.length + "\r\n"), b, Buffer.from("\r\n")]; })]);
// A reply from buf at off: [reply, next offset], or null when buf has not all of it.
function parse(buf, off) {
  const nl = buf.indexOf("\r\n", off);
  if (nl < 0) return null;
  const t = String.fromCharCode(buf[off]), line = buf.toString("utf8", off + 1, nl);
  let at = nl + 2;
  const bulk = (type) => {
    const n = Number(line);
    if (n < 0) return [{ type: "nil" }, at];
    if (buf.length < at + n + 2) return null;
    const s = buf.subarray(at, at + n);
    return [type === "verb" ? { type, str: s.subarray(4) } : { type, str: s }, at + n + 2];
  };
  const agg = (type, n) => {
    if (n < 0) return [{ type: "nil" }, at];
    const elements = [];
    for (let k = 0; k < n; k++) { const r = parse(buf, at); if (!r) return null; elements.push(r[0]); at = r[1]; }
    return [{ type, elements }, at];
  };
  switch (t) {
    case "+": return [{ type: "status", str: Buffer.from(line) }, at];
    case "-": return [{ type: "error", str: Buffer.from(line) }, at];
    case ":": return [{ type: "integer", value: BigInt(line) }, at];
    case "$": return bulk("string");
    case "=": return bulk("verb");
    case "!": { const r = bulk("error"); return r; }
    case "*": return agg("array", Number(line));
    case "~": return agg("set", Number(line));
    case ">": return agg("push", Number(line));
    case "%": return agg("map", Number(line) * 2);
    case "|": { const r = agg("attr", Number(line) * 2); if (!r) return null; const next = parse(buf, r[1]); return next; }
    case "_": return [{ type: "nil" }, at];
    case "#": return [{ type: "bool", value: line === "t" }, at];
    case ",": return [{ type: "double", str: line }, at];
    case "(": return [{ type: "integer", value: BigInt(line) }, at];
    default: throw new Error("Protocol error, got " + JSON.stringify(t) + " as reply type byte");
  }
}

// ---- valkey-cli's formatting (cliFormatReplyTTY, cliFormatReplyRaw) ----
// sdscatrepr: a quoted string, escapes as C's.
const repr = (b) => {
  let s = '"';
  for (const c of b) {
    if (c === 0x5c) s += "\\\\"; else if (c === 0x22) s += '\\"'; else if (c === 0x0a) s += "\\n"; else if (c === 0x0d) s += "\\r"; else if (c === 0x09) s += "\\t"; else if (c === 0x07) s += "\\a"; else if (c === 0x08) s += "\\b";
    else if (c >= 0x20 && c < 0x7f) s += String.fromCharCode(c); else s += "\\x" + c.toString(16).padStart(2, "0");
  }
  return s + '"';
};
function tty(r, prefix = "") {
  switch (r.type) {
    case "error": return "(error) " + r.str.toString() + "\n";
    case "status": return r.str.toString() + "\n";
    case "integer": return "(integer) " + r.value + "\n";
    case "double": return "(double) " + r.str + "\n";
    case "string": return repr(r.str) + "\n";
    case "verb": return r.str.toString() + "\n";
    case "nil": return "(nil)\n";
    case "bool": return r.value ? "(true)\n" : "(false)\n";
    default: {
      if (!r.elements.length) return { array: "(empty array)\n", map: "(empty hash)\n", set: "(empty set)\n", push: "(empty push)\n" }[r.type] ?? "(empty aggregate type)\n";
      const n = r.type === "map" ? r.elements.length / 2 : r.elements.length;
      const idxlen = String(n).length, sep = r.type === "set" ? "~" : r.type === "map" ? "#" : ")";
      const sub = prefix + " ".repeat(idxlen + 2);
      let out = "";
      for (let k = 0; k < r.elements.length; k++) {
        const human = (r.type === "map" ? k / 2 : k) + 1;
        if (r.type === "map" && k % 2) continue;
        if (k > 0) out += prefix;
        out += String(human).padStart(idxlen) + sep + " ";
        if (r.type === "map") {
          const key = tty(r.elements[k], sub), v = r.elements[k + 1];
          out += key.slice(0, -1) + " => " + (v.elements?.length ? "\n" + sub : "") + tty(v, sub);
        } else out += tty(r.elements[k], sub);
      }
      return out;
    }
  }
}
function raw(r) {
  switch (r.type) {
    case "nil": return "";
    case "error": return r.str.toString() + "\n";
    case "status": case "string": case "verb": return r.str.toString("latin1");
    case "bool": return r.value ? "(true)" : "(false)";
    case "integer": return String(r.value);
    case "double": return r.str;
    case "map": { let out = ""; for (let k = 0; k < r.elements.length; k += 2) { if (k) out += "\n"; out += raw(r.elements[k]) + " " + raw(r.elements[k + 1]); } return out; }
    default: return r.elements.map(raw).join("\n");
  }
}
const format = (r) => conf.output === "raw" ? raw(r) + "\n" : tty(r);
const writeOut = (s) => process.stdout.write(conf.output === "raw" ? Buffer.from(s, "latin1") : s);

// ---- the connection ----
const sock = net.connect(conf.port, conf.host);
let inbuf = Buffer.alloc(0);
const waiting = [];
sock.on("data", (d) => {
  inbuf = Buffer.concat([inbuf, d]);
  for (let r; waiting.length && (r = parse(inbuf, 0)); ) { inbuf = inbuf.subarray(r[1]); waiting.shift().ok(r[0]); }
});
const closed = new Promise((ok) => sock.on("close", ok));
sock.on("close", () => { for (const w of waiting.splice(0)) w.no(new Error("Server closed the connection")); });
const send = (args) => new Promise((ok, no) => { waiting.push({ ok, no }); sock.write(encode(args)); });
try { await new Promise((ok, no) => { sock.once("connect", ok); sock.once("error", no); }); }
catch (e) { process.stderr.write("Could not connect to Valkey at " + conf.host + ":" + conf.port + ": " + ({ ECONNREFUSED: "Connection refused" }[e.code] ?? e.message) + "\n"); process.exit(1); }
sock.on("error", () => {});
if (conf.auth !== null) {
  const r = await send(conf.user ? ["AUTH", conf.user, conf.auth] : ["AUTH", conf.auth]);
  if (r.type === "error") process.stderr.write("AUTH failed: " + r.str + "\n");
}
if (conf.resp === 3) await send(["HELLO", "3"]);
if (conf.db) { const r = await send(["SELECT", String(conf.db)]); if (r.type === "error") process.stderr.write(r.str + "\n"); }

// sdssplitargs: a line's arguments (quotes, escapes).
function splitArgs(line) {
  const args = [];
  let k = 0;
  for (;;) {
    while (k < line.length && /\s/.test(line[k])) k++;
    if (k >= line.length) return args;
    let cur = "", inq = false, insq = false, done = false;
    while (!done) {
      const c = line[k];
      if (inq) {
        if (c === undefined) return null;
        if (c === "\\" && line[k + 1] === "x" && /^[0-9a-fA-F]{2}$/.test(line.slice(k + 2, k + 4))) { cur += String.fromCharCode(parseInt(line.slice(k + 2, k + 4), 16)); k += 3; }
        else if (c === "\\" && line[k + 1] !== undefined) { k++; cur += { n: "\n", r: "\r", t: "\t", b: "\b", a: "\x07" }[line[k]] ?? line[k]; }
        else if (c === '"') { if (line[k + 1] !== undefined && !/\s/.test(line[k + 1])) return null; done = true; }
        else cur += c;
      } else if (insq) {
        if (c === undefined) return null;
        if (c === "\\" && line[k + 1] === "'") { k++; cur += "'"; }
        else if (c === "'") { if (line[k + 1] !== undefined && !/\s/.test(line[k + 1])) return null; done = true; }
        else cur += c;
      } else if (c === undefined || /\s/.test(c)) done = true;
      else if (c === '"') inq = true;
      else if (c === "'") insq = true;
      else cur += c;
      if (c !== undefined) k++;
    }
    args.push(cur);
  }
}

// (-e: a command line's command that gets an error says it on stderr and exits 1, as valkey-cli; not commands read)
let interactive = false;
const issue = async (args) => {
  for (let n = 0; n < conf.repeat; n++) {
    // (the server gone: after a SHUTDOWN, as valkey-cli, not an error)
    const r = await send(args).catch((e) => { if (/^shutdown$/i.test(args[0])) process.exit(0); process.stderr.write("Error: " + e.message + "\n"); process.exit(1); });
    if (r.type === "error" && conf.exitOnError && !interactive) { process.stderr.write(r.str.toString() + "\n"); process.exit(1); }
    writeOut(format(r));
    if (conf.interval && n + 1 < conf.repeat) await new Promise((ok) => setTimeout(ok, conf.interval * 1000));
  }
};

if (command.length) {
  const args = [...command];
  if (conf.stdinLast) args.push(readFileSync(0));
  await issue(args);
} else if (process.stdin.isTTY) {
  interactive = true;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: conf.host + ":" + conf.port + (conf.db ? "[" + conf.db + "]" : "") + "> " });
  rl.prompt();
  for await (const line of rl) {
    const args = splitArgs(line);
    if (args === null) process.stdout.write("Invalid argument(s)\n");
    else if (args.length && /^(quit|exit)$/i.test(args[0])) break;
    else if (args.length) await issue(args);
    rl.prompt();
  }
  rl.close();
} else {
  // Commands from stdin, one a line (valkey-cli without a terminal).
  interactive = true;
  const text = readFileSync(0, "utf8");
  for (const line of text.split("\n")) {
    const args = splitArgs(line);
    if (args === null) { process.stdout.write("Invalid argument(s)\n"); continue; }
    if (args.length) await issue(args);
  }
}
sock.end();
await closed;
// (once stdout and stderr have written what they were given: to a pipe they write later, and an exit would cut it)
let open = 2;
for (const s of [process.stdout, process.stderr]) s.write("", () => { if (--open === 0) process.exit(0); });
