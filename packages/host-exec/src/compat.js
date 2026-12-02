// Package-specific adjustments of a host process, made at its start (boot.js start): what a package needs to stay in
// host mode that is no binding's business. Each entry: test(script) on the main script's real path, then
// apply({ script, args, cwd, env, vfs, builtin, warn }) returns the arguments to run with (args: after the script;
// builtin(id): a node builtin). The process's argv[1] stays as it was given (node_modules/.bin/next for npm and npx).
// WEBPOD_COMPAT=0 turns the table off.
//   next (>= 16): next dev and next build (dev also as next's default command: next alone, or with a directory) get
//     --webpack, unless a bundler was chosen (--webpack, --turbopack, --turbo, TURBOPACK, NEXT_RSPACK, ...): Turbopack
//     has no WebAssembly build, and in 16 it is the default. SWC's wasm build, when installed (@next/swc-wasm-nodejs,
//     next's own node_modules or the project's), is what next loads (NEXT_TEST_WASM_DIR): next's own fallback imports
//     it by a path relative to the cwd, misses it and downloads it with npm instead, through sh, in the guest. next dev
//     --experimental-https without a certificate of its own gets a self-signed one for localhost (selfSignedLocalhost),
//     made once where mkcert's would be (certificates/localhost-key.pem and localhost.pem; an existing pair is kept):
//     next's own is mkcert's, which it downloads from GitHub (no CORS headers: the CORS proxy) and runs (in the guest),
//     else it serves http.
//   prisma (the CLI): before generate, validate, format, migrate, db, version and init it makes sure the schema-engine
//     binary is installed, else downloads it (binaries.prisma.sh, no CORS headers: it fails), though generate, validate
//     and format never run it; @prisma/engines' postinstall downloads it too. In host mode prisma cannot tell the pod's
//     platform (the image's /etc/os-release is not in host mode's tree): its binary is Debian's (debian-openssl-1.1.x),
//     which the guest (Alpine: musl, OpenSSL 3) does not run, and where the network lets it through the download
//     works. So for both, without PRISMA_SCHEMA_ENGINE_BINARY or PRISMA_MIGRATION_ENGINE_BINARY, the first names
//     prisma-engine.js's script for the engines' version (@prisma/engines-version) and the CLI's, written into the
//     cache: the engine's wasm build, for SQLite. A binary installed in @prisma/engines is not used.
//   expo (the CLI): expo start announces its dev server on the LAN over mDNS (Bonjour: dnssd-advertise), with a UDP
//     socket, which a host process does not have (udp_wrap): the process failed. Without EXPO_UNSTABLE_BONJOUR (or CI,
//     which turns it off too), it gets EXPO_UNSTABLE_BONJOUR=0.
import { CACHE } from "./substitutes.js";
import { prismaEngineScript } from "./prisma-engine.js";

// next's commands (16); a first word that is none of them is dev's directory.
const NEXT_COMMANDS = new Set(["build", "dev", "start", "export", "info", "lint", "telemetry", "typegen", "upgrade", "analyze", "experimental-analyze", "experimental-test", "experimental-request-insights", "internal", "help"]);
const NEXT_BUNDLER_FLAGS = new Set(["--webpack", "--turbopack", "--turbo", "-h", "--help", "-v", "--version"]);
const NEXT_BUNDLER_ENV = ["TURBOPACK", "IS_TURBOPACK_TEST", "IS_WEBPACK_TEST", "NEXT_RSPACK", "NEXT_TEST_USE_RSPACK"];
// node's lookup of package name from the directory dir: the package's real directory, or null.
const lookup = (vfs, dir, name) => {
  for (let d = dir; d; d = d.slice(0, d.lastIndexOf("/"))) if (!d.endsWith("/node_modules") && vfs.isFile(d + "/node_modules/" + name + "/package.json")) return vfs.realpath(d + "/node_modules/" + name);
  return null;
};
// prisma's schema engine in host mode: PRISMA_SCHEMA_ENGINE_BINARY names prisma-engine.js's script for the engines'
// version (@prisma/engines-version, from engines: @prisma/engines' directory) and the CLI's (cli), written into the cache.
function prismaEngine(engines, cli, { args, env, vfs, builtin, warn }) {
  if (env.PRISMA_SCHEMA_ENGINE_BINARY || env.PRISMA_MIGRATION_ENGINE_BINARY || !engines || !cli) return args;
  let version, hash;
  try { ({ version, prisma: { enginesVersion: hash } } = JSON.parse(vfs.text(lookup(vfs, engines, "@prisma/engines-version") + "/package.json"))); } catch {}
  if (!version || !hash) return args;
  const fs = builtin("fs"), file = CACHE + "/prisma-schema-engine@" + version + "-" + cli + ".cjs", text = prismaEngineScript({ version, hash }, cli);
  try {
    if (!vfs.isFile(file) || vfs.text(file) !== text) {
      fs.mkdirSync(CACHE, { recursive: true });
      try { fs.writeFileSync(CACHE.slice(0, CACHE.lastIndexOf("/")) + "/.gitignore", "*\n", { flag: "wx" }); } catch {}
      const tmp = file + ".tmp-" + Math.random().toString(36).slice(2);
      fs.writeFileSync(tmp, text, { mode: 0o755 });
      fs.renameSync(tmp, file);
    }
  } catch (e) {
    warn("webpod: prisma's schema engine: " + file + ": " + (e?.message ?? e));
    return args;
  }
  env.PRISMA_SCHEMA_ENGINE_BINARY = file;
  warn("webpod: prisma's schema engine is webpod's, " + file + " (PRISMA_SCHEMA_ENGINE_BINARY): no download of the native binary");
  return args;
}
export const PACKAGE_COMPAT = [
  {
    name: "next",
    test: (script) => /\/node_modules\/next\/dist\/bin\/next$/.test(script),
    apply({ script, args, cwd, env, vfs, builtin, warn }) {
      const dir = script.slice(0, -"/dist/bin/next".length);
      let version = 0;
      try { version = Number(/^(\d+)\./.exec(JSON.parse(vfs.text(dir + "/package.json")).version)?.[1] ?? 0); } catch {}
      if (env.NEXT_TEST_WASM_DIR === undefined) {
        const dirs = [dir.slice(0, -"/next".length)];
        for (let d = cwd.replace(/\/$/, ""); d; d = d.slice(0, d.lastIndexOf("/"))) dirs.push(d + "/node_modules");
        const wasm = dirs.map((m) => m + "/@next/swc-wasm-nodejs").find((w) => vfs.isFile(w + "/wasm.js"));
        if (wasm) env.NEXT_TEST_WASM_DIR = wasm;
      }
      const first = args.findIndex((a) => !a.startsWith("-"));
      const command = first >= 0 && NEXT_COMMANDS.has(args[first]) ? args[first] : "dev";
      const has = (o) => args.some((a) => a === o || a.startsWith(o + "="));
      if (command === "dev" && has("--experimental-https") && !has("--experimental-https-key") && !has("--experimental-https-cert")) {
        const dir = (cwd === "/" ? "" : cwd.replace(/\/$/, "")) + "/certificates", key = dir + "/localhost-key.pem", cert = dir + "/localhost.pem";
        if (!vfs.isFile(key) || !vfs.isFile(cert)) {
          const made = selfSignedLocalhost(builtin("crypto"));
          builtin("fs").mkdirSync(dir, { recursive: true });
          builtin("fs").writeFileSync(key, made.key, { mode: 0o600 });
          builtin("fs").writeFileSync(cert, made.cert);
        }
        warn("webpod: next dev --experimental-https with a self-signed certificate for localhost (" + dir + "): mkcert's runs in the guest");
        args = [...args, "--experimental-https-key", key, "--experimental-https-cert", cert];
      }
      if (version < 16 || args.some((a) => NEXT_BUNDLER_FLAGS.has(a)) || NEXT_BUNDLER_ENV.some((k) => env[k])) return args;
      if (command !== "dev" && command !== "build") return args;
      warn("webpod: next " + command + " runs with --webpack: Turbopack has no WebAssembly build for host mode (WEBPOD_NODE=guest runs next in the guest, with it)");
      const at = first >= 0 && args[first] === command ? first + 1 : 0;
      return [...args.slice(0, at), "--webpack", ...args.slice(at)];
    },
  },
  {
    name: "prisma",
    test: (script) => /\/node_modules\/prisma\/build\/index\.js$/.test(script),
    apply(o) {
      const prisma = o.script.slice(0, -"/build/index.js".length);
      let cli;
      try { cli = JSON.parse(o.vfs.text(prisma + "/package.json")).version; } catch {}
      return prismaEngine(lookup(o.vfs, prisma, "@prisma/engines"), cli, o);
    },
  },
  {
    name: "expo",
    test: (script) => /\/node_modules\/(?:expo\/bin\/cli|@expo\/cli\/build\/bin\/cli)$/.test(script),
    apply({ args, env, warn }) {
      // expo alone is expo start
      if ((args.find((a) => !a.startsWith("-")) ?? "start") !== "start" || env.EXPO_UNSTABLE_BONJOUR !== undefined || env.CI) return args;
      env.EXPO_UNSTABLE_BONJOUR = "0";
      warn("webpod: expo start without its Bonjour (mDNS) announcement (EXPO_UNSTABLE_BONJOUR=0): host mode has no UDP sockets");
      return args;
    },
  },
  {
    // Its postinstall downloads the binary as the CLI would; with the variable set it downloads nothing.
    name: "@prisma/engines",
    test: (script) => /\/node_modules\/@prisma\/engines\/scripts\/postinstall\.js$/.test(script),
    apply(o) {
      const engines = o.script.slice(0, -"/scripts/postinstall.js".length);
      let cli;
      try { cli = JSON.parse(o.vfs.text(engines + "/package.json")).version; } catch {}
      return prismaEngine(engines, cli, o);
    },
  },
];

/**
 * A self-signed certificate for localhost (127.0.0.1, ::1): EC P-256, ECDSA with SHA-256, a server's (not a CA's),
 * valid 825 days (Apple's limit for a TLS server's), in PEM: { key (PKCS #8), cert }. crypto: node's.
 */
export function selfSignedLocalhost(crypto, days = 825) {
  const te = new TextEncoder();
  const cat = (a) => { const out = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let o = 0; for (const x of a) { out.set(x, o); o += x.length; } return out; };
  const len = (n) => (n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255]);
  const tlv = (tag, ...parts) => { const body = cat(parts); return cat([Uint8Array.from([tag, ...len(body.length)]), body]); };
  const seq = (...p) => tlv(0x30, ...p);
  const oid = (s) => {
    const a = s.split(".").map(Number), out = [40 * a[0] + a[1]];
    for (const v of a.slice(2)) { const b = []; let x = v; do { b.unshift(x & 127); x = Math.floor(x / 128); } while (x); for (let i = 0; i < b.length - 1; i++) b[i] |= 128; out.push(...b); }
    return tlv(0x06, Uint8Array.from(out));
  };
  // UTCTime until 2049, GeneralizedTime after (RFC 5280 4.1.2.5).
  const time = (d) => { const t = d.toISOString().replace(/[-:T]/g, "").slice(0, 14) + "Z"; return d.getUTCFullYear() < 2050 ? tlv(0x17, te.encode(t.slice(2))) : tlv(0x18, te.encode(t)); };
  const ext = (id, value, critical) => seq(oid(id), ...(critical ? [tlv(0x01, Uint8Array.of(0xff))] : []), tlv(0x04, value));
  const name = seq(tlv(0x31, seq(oid("2.5.4.3"), tlv(0x0c, te.encode("localhost")))));
  const from = new Date(), until = new Date(from.getTime() + days * 864e5);
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const ecdsaSha256 = seq(oid("1.2.840.10045.4.3.2"));
  // subjectAltName (DNS localhost, IP 127.0.0.1 and ::1), basicConstraints (not a CA), keyUsage (digitalSignature),
  // extKeyUsage (serverAuth).
  const san = seq(tlv(0x82, te.encode("localhost")), tlv(0x87, Uint8Array.of(127, 0, 0, 1)), tlv(0x87, Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1)));
  const extensions = seq(ext("2.5.29.17", san), ext("2.5.29.19", seq(), true), ext("2.5.29.15", tlv(0x03, Uint8Array.of(7, 0x80)), true), ext("2.5.29.37", seq(oid("1.3.6.1.5.5.7.3.1"))));
  const tbs = seq(tlv(0xa0, tlv(0x02, Uint8Array.of(2))), tlv(0x02, serial), ecdsaSha256, name, seq(time(from), time(until)), name, new Uint8Array(publicKey.export({ type: "spki", format: "der" })), tlv(0xa3, extensions));
  const signature = new Uint8Array(crypto.sign("sha256", tbs, privateKey));
  const der = seq(tbs, ecdsaSha256, tlv(0x03, Uint8Array.of(0), signature));
  let bin = "";
  for (let i = 0; i < der.length; i += 0x8000) bin += String.fromCharCode(...der.subarray(i, i + 0x8000));
  const b64 = btoa(bin);
  let lines = "";
  for (let i = 0; i < b64.length; i += 64) lines += b64.slice(i, i + 64) + "\n";
  return { key: privateKey.export({ type: "pkcs8", format: "pem" }), cert: "-----BEGIN CERTIFICATE-----\n" + lines + "-----END CERTIFICATE-----\n" };
}

/** argv ([node, script, ...args]) after the adjustments of PACKAGE_COMPAT; env is changed in place. */
export function packageCompat(argv, { cwd, env, vfs, builtin, warn }) {
  if (argv.length < 2 || env.WEBPOD_COMPAT === "0") return argv;
  const out = [];
  for (const c of (argv[1].startsWith("/") ? argv[1] : cwd.replace(/\/$/, "") + "/" + argv[1]).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); }
  let script = "/" + out.join("/");
  try { script = vfs.realpath(script) || script; } catch {}
  const hit = PACKAGE_COMPAT.find((c) => c.test(script));
  if (!hit) return argv;
  const text = (p) => { const fd = vfs.open(p, 0, 0); try { return new TextDecoder().decode(vfs.readAll(fd)); } finally { vfs.close(fd); } };
  const isFile = (p) => { try { return !vfs.stat(p, true).isDir; } catch { return false; } };
  const realpath = (p) => { try { return vfs.realpath(p) || p; } catch { return p; } };
  return [argv[0], argv[1], ...hit.apply({ script, args: argv.slice(2), cwd, env, vfs: { text, isFile, realpath }, builtin, warn })];
}
