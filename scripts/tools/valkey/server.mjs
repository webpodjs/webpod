#!/usr/bin/env node
// valkey-server / redis-server of @webpodjs/tool-valkey: Valkey (its wasm, valkey-wasm's node:net bridge) with
// redis-server's command line: [config file] [--option value ...], which Valkey takes as valkey-server does (wasi.patch:
// the bridge's port and address after them). Its files are the pod's, from this working directory (dir ./: dump.rdb,
// saved at its save points, SAVE, BGSAVE and SHUTDOWN, in this process: no fork; loaded at the start); no AOF.
// SIGTERM / SIGINT shut it down as valkey-server's (saving if it has save points), as SHUTDOWN does.
import { readFileSync } from "node:fs";

// (node's warning that WASI is experimental is not the server's to say)
const warn = process.emitWarning;
process.emitWarning = (w, ...rest) => { if (!/\bWASI\b/.test(String(w?.message ?? w))) warn.call(process, w, ...rest); };
const { ValkeyServer } = await import("./valkey-bridge.mjs");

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
const fileOpts = opts.length;
for (; i < argv.length; i++) {
  if (!argv[i].startsWith("--")) fatal("Invalid option '" + argv[i] + "'");
  const name = argv[i].slice(2).toLowerCase(), vals = [];
  while (i + 1 < argv.length && !argv[i + 1].startsWith("--")) vals.push(argv[++i]);
  opts.push([name, vals]);
}

let port = 6379, host = "127.0.0.1";
for (const [name, vals] of opts) {
  if (name === "port") port = Number(vals[0]);
  else if (name === "bind") host = vals.map((v) => v.replace(/^-/, "")).find((v) => v !== "::1" && v !== "::") ?? "127.0.0.1";
  else if (name === "daemonize" && /^yes$/i.test(vals[0] ?? "")) fatal("daemonize yes: webpod runs the server in this process");
  else if (name === "appendonly" && /^yes$/i.test(vals[0] ?? "")) process.stderr.write("WARNING: appendonly yes is not supported here (an AOF's rewrite forks): the data is saved as RDB snapshots\n");
}
if (!Number.isInteger(port) || port < 0 || port > 65535) fatal("Invalid port");
if (host === "*") host = "0.0.0.0";

const server = new ValkeyServer({
  port, host, wasmPath: new URL("../bin/valkey.wasm", import.meta.url).pathname,
  // (a configuration from stdin, read here: its directives as options)
  args: argv[0] === "-" ? [...opts.slice(0, fileOpts).flatMap(([n, v]) => ["--" + n, ...v]), ...argv.slice(1)] : argv,
  env: { PWD: process.cwd(), WEBPOD_PID: String(process.pid) }, preopens: { "/": "/" },
  onExit: (code) => process.exit(code),
});
await server.start();

// As valkey-server's handler: a second SIGINT exits at once; a SIGTERM (again) goes on with the shutdown, its save.
let shutting = false;
const stop = (sig, n) => {
  const say = (msg) => process.stdout.write(process.pid + ":signal-handler (" + Math.floor(Date.now() / 1000) + ") " + msg + "\n");
  if (shutting && sig === "SIGINT") { say("You insist... exiting now."); process.exit(1); }
  shutting = true;
  say("Received " + sig + " scheduling shutdown...");
  server.signal(n);
};
process.on("SIGINT", () => stop("SIGINT", 2));
process.on("SIGTERM", () => stop("SIGTERM", 15));
