#!/usr/bin/env node
// valkey-server / redis-server of @webpodjs/tool-valkey: Valkey (its wasm, valkey-wasm's node:net bridge) with
// redis-server's command line: [config file] [--option value ...]. The port and the addresses to bind are the
// bridge's; the other options are given to the running server (CONFIG SET), and one it cannot take stops it, as a bad
// configuration stops redis-server. No persistence: it has no fork (save and appendonly are off).
import { readFileSync } from "node:fs";
import net from "node:net";
import { ValkeyServer } from "./valkey-bridge.mjs";

const VERSION = "9.1.1";
const argv = process.argv.slice(2);
const fatal = (msg) => { process.stderr.write("\n*** FATAL CONFIG FILE ERROR (Valkey " + VERSION + ") ***\n" + msg + "\n"); process.exit(1); };
if (argv[0] === "-v" || argv[0] === "--version") {
  process.stdout.write("Valkey server v=" + VERSION + " sha=00000000:0 malloc=libc bits=32 build=webpod-wasm32-wasip1\n");
  process.exit(0);
}
if (argv[0] === "-h" || argv[0] === "--help") {
  process.stdout.write("Usage: valkey-server [/path/to/valkey.conf] [options]\n       valkey-server - (read config from stdin)\n       valkey-server -v or --version\n       valkey-server -h or --help\n\nExamples:\n       valkey-server (run the server with default config)\n       valkey-server /etc/valkey/6379.conf\n       valkey-server --port 7777\n       valkey-server /etc/myvalkey.conf --loglevel verbose\n");
  process.exit(0);
}

// The configuration: the file's lines, then the command line's --name value... (as valkey-server: later wins).
const opts = [];
const words = (line) => {
  const out = [];
  for (const m of line.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : m[2] ?? m[3]);
  return out;
};
let i = 0;
if (argv[0] && !argv[0].startsWith("--")) {
  const text = argv[0] === "-" ? readFileSync(0, "utf8") : (() => { try { return readFileSync(argv[0], "utf8"); } catch (e) { fatal("Fatal error, can't open config file '" + argv[0] + "': " + e.message); } })();
  for (const line of text.split("\n")) {
    const w = words(line.trim());
    if (!w.length || w[0].startsWith("#")) continue;
    opts.push([w[0].toLowerCase(), w.slice(1)]);
  }
  i = 1;
}
for (; i < argv.length; i++) {
  if (!argv[i].startsWith("--")) fatal("Invalid option '" + argv[i] + "'");
  const name = argv[i].slice(2).toLowerCase(), vals = [];
  while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) vals.push(argv[++i]);
  opts.push([name, vals]);
}

let port = 6379, host = "127.0.0.1";
const later = [];
// What has no meaning here (no fork, no files, no threads) is taken and ignored, as the bridge's own configuration is.
const IGNORED = new Set(["daemonize", "supervised", "pidfile", "logfile", "syslog-enabled", "io-threads", "save", "appendonly", "dir", "dbfilename", "appendfilename", "protected-mode", "always-show-logo", "include"]);
for (const [name, vals] of opts) {
  if (name === "port") port = Number(vals[0]);
  else if (name === "bind") host = vals.map((v) => v.replace(/^-/, "")).find((v) => v !== "::1" && v !== "::") ?? "127.0.0.1";
  else if (name === "daemonize" && /^yes$/i.test(vals[0] ?? "")) fatal("daemonize yes: webpod runs the server in this process");
  else if (!IGNORED.has(name)) later.push([name, vals]);
}
if (!Number.isInteger(port) || port < 0 || port > 65535) fatal("Invalid port");
if (host === "*") host = "0.0.0.0";

const server = new ValkeyServer({ port, host, wasmPath: new URL("../bin/valkey.wasm", import.meta.url).pathname });
await server.start();

// The other options, as CONFIG SET on a connection of its own.
if (later.length) {
  const sock = net.connect(port, host === "0.0.0.0" ? "127.0.0.1" : host);
  let buf = Buffer.alloc(0);
  const replies = [];
  let wake = null;
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    for (let nl; (nl = buf.indexOf("\r\n")) >= 0; ) { replies.push(buf.subarray(0, nl).toString()); buf = buf.subarray(nl + 2); }
    wake?.();
  });
  await new Promise((ok, no) => { sock.once("connect", ok); sock.once("error", no); });
  for (const [name, vals] of later) {
    const args = ["CONFIG", "SET", name, vals.join(" ")];
    sock.write("*" + args.length + "\r\n" + args.map((a) => "$" + Buffer.byteLength(a) + "\r\n" + a + "\r\n").join(""));
    while (!replies.length) await new Promise((ok) => { wake = ok; });
    const r = replies.shift();
    if (r.startsWith("-")) { await server.stop(); fatal("'" + name + " " + vals.join(" ") + "': " + r.slice(1)); }
  }
  sock.end();
}

const stop = async (sig) => {
  process.stdout.write(process.pid + ":signal-handler Received " + sig + " scheduling shutdown...\n");
  await server.stop();
  process.stdout.write(process.pid + ":M Valkey is now ready to exit, bye bye...\n");
  process.exit(0);
};
process.on("SIGINT", () => stop("SIGINT"));
process.on("SIGTERM", () => stop("SIGTERM"));
