// PHP on php-wasm (@webpodjs/tool-php): one PHP CLI run in this node process, as the php command runs it. php-wasm's
// node runtime (WordPress Playground's emscripten build of PHP, its asyncify variant: lib/node_modules) with the
// real file system (every top-level directory mounted at its own path), the environment, stdio and exit code of this
// process; its processes (proc_open, shell_exec, exec, ...) are node's (child_process, with a shell), its sockets
// node's (php-wasm's own proxy to node:net: php -S listens on a real port).
//   import { run } from "./php-wasm.mjs"; process.exitCode = await run(args);
import { createNodeFsMountHandler, loadNodeRuntime } from "@php-wasm/node";
import { PHP } from "@php-wasm/universal";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rootCertificates } from "node:tls";
import { fileURLToPath } from "node:url";

const lib = dirname(fileURLToPath(import.meta.url));
const bin = join(lib, "..", "bin");
export const PHP_VERSION = "8.4";

// The trust store PHP's openssl and curl use, as a file: what a native PHP's OpenSSL would trust (SSL_CERT_FILE, or
// the system's bundle), else node's (tls.rootCertificates, Mozilla's), and node's extra ones (NODE_EXTRA_CA_CERTS).
function caFile() {
  const read = (f) => { try { return f ? readFileSync(f, "utf8") : null; } catch { return null; } };
  const base = read(process.env.SSL_CERT_FILE) ?? read("/etc/ssl/certs/ca-certificates.crt") ?? read("/etc/ssl/cert.pem") ?? rootCertificates.join("\n") + "\n";
  const pem = base + "\n" + (read(process.env.NODE_EXTRA_CA_CERTS) ?? "");
  const f = join(tmpdir(), "webpod-php-ca-" + createHash("sha256").update(pem).digest("hex").slice(0, 16) + ".pem");
  if (!existsSync(f)) writeFileSync(f, pem);
  return f;
}

// OPcache's file cache: one directory per PHP build (opcache keys its files by the build too).
function opcacheDir() {
  const dir = join(tmpdir(), "webpod-php-opcache");
  try { mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}

// A compiled Module shared by the page's processes in host mode (webpod's host: keyed by path, size and mtime).
function instantiateWasm(file) {
  return (imports, done) => {
    const compile = () => new WebAssembly.Module(readFileSync(file));
    const host = globalThis[Symbol.for("webpod.host")];
    let mod;
    if (host?.wasmModule) { const st = statSync(file); mod = host.wasmModule(file + ":" + st.size + ":" + st.mtimeMs, compile); }
    else mod = compile();
    // (after this call returns, as an asynchronous instantiation would: php-wasm's loader expects that)
    WebAssembly.instantiate(mod, imports).then((instance) => done(instance, mod));
    return {};
  };
}

// The directories to mount: those of "/" (but /dev and /proc, php-wasm's own), and the top ones of the working
// directory, HOME, TMPDIR and this package, which a host where readdir("/") lists less still has.
function topDirectories() {
  const tops = new Set();
  try { for (const d of readdirSync("/")) tops.add("/" + d); } catch {}
  for (const p of [process.cwd(), homedir(), tmpdir(), lib]) if (p.startsWith("/") && p.split("/")[1]) tops.add("/" + p.split("/")[1]);
  return [...tops].filter((d) => d !== "/dev" && d !== "/proc").filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } }).sort();
}

export async function run(args) {
  // A trap of PHP's wasm (an emscripten abort: what this build has not, as Fibers' getcontext) ends PHP as a fatal error.
  process.on("uncaughtException", (e) => {
    if (!(e instanceof WebAssembly.RuntimeError)) throw e;
    process.stderr.write("php: PHP's WebAssembly runtime stopped: " + e.message + "\n", () => process.exit(255));
  });
  const { dependencyFilename } = await (await import("@php-wasm/node-8-4")).getPHPLoaderModule();
  const env = { ...process.env, PATH: bin + ":" + (process.env.PATH ?? "/usr/bin:/bin") };
  const php = new PHP(await loadNodeRuntime(PHP_VERSION, {
    emscriptenOptions: { processId: process.pid, ENV: env, instantiateWasm: instantiateWasm(dependencyFilename) },
  }));
  // PHP's own defaults, as a php without a php.ini has them (php-wasm's ini sets memory_limit, log_errors, html_errors
  // and others for its web server), but OPcache's file cache: the compiled scripts in TMPDIR, for the next processes.
  php.writeFile("/internal/shared/php.ini", [
    "opcache.enable_cli = 1",
    "opcache.jit = 0",
    "opcache.file_cache = " + opcacheDir(),
    "opcache.file_cache_only = 1",
    "opcache.file_cache_consistency_checks = 1",
    "opcache.validate_timestamps = 1",
    "",
  ].join("\n"));
  // proc_open's array form comes as (command, its arguments) with argvForm (vendor.mjs): run as given, as PHP execs it;
  // a command line (proc_open's string, popen, exec, system, ...) through the shell, as PHP's /bin/sh -c (php-wasm's
  // options say shell: true for both).
  php.setSpawnHandler((command, argv, { argvForm, ...options } = {}) => spawn(command, argv, { stdio: ["pipe", "pipe", "pipe"], env, ...options, shell: !argvForm }));
  for (const d of topDirectories()) {
    if (!php.fileExists(d)) php.mkdirTree(d);
    php.mount(d, createNodeFsMountHandler(d));
  }
  php.chdir(process.cwd());
  const ca = caFile();
  // argv[0] is this package's php (bin/php): PHP_BINARY, which PHP's own children (artisan serve's php -S) run.
  const r = await php.cli([join(bin, "php"), "-d", "openssl.cafile=" + ca, "-d", "curl.cainfo=" + ca, ...args]);
  const pump = (from, to) => from.pipeTo(new WritableStream({ write: (chunk) => new Promise((ok) => to.write(chunk, ok)) }));
  const [code] = await Promise.all([r.exitCode.catch((e) => { if (e?.name === "ExitStatus") return e.status ?? 1; throw e; }), pump(r.stdout, process.stdout), pump(r.stderr, process.stderr)]);
  return code;
}
