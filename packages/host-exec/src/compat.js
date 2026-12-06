// Package-specific adjustments of a host process, made at its start (boot.js start): what a package needs to stay in
// host mode that is no binding's business. Each entry: test(script) on the main script's real path, then
// apply({ script, args, cwd, env, vfs, builtin, warn }) returns the arguments to run with (args: after the script;
// builtin(id): a node builtin), or { guest: why, args } for a program to run in the guest with them (guestRun). The
// process's argv[1] stays as it was given (node_modules/.bin/next for npm and npx). An entry may add a preload to
// NODE_OPTIONS (boot.js reads it after the table). WEBPOD_COMPAT=0 turns the table off.
//   next (>= 16): next dev and next build (dev also as next's default command: next alone, or with a directory) get
//     --webpack, unless a bundler was chosen (--webpack, --turbopack, --turbo, TURBOPACK, NEXT_RSPACK, ...): Turbopack
//     has no WebAssembly build, and in 16 it is the default. SWC's wasm build, when installed (@next/swc-wasm-nodejs,
//     next's own node_modules or the project's), is what next loads (NEXT_TEST_WASM_DIR): next's own fallback imports
//     it by a path relative to the cwd, misses it and downloads it with npm instead, through sh, in the guest. next dev
//     --experimental-https without a certificate of its own gets a self-signed one for localhost (selfSignedLocalhost),
//     made once where mkcert's would be (certificates/localhost-key.pem and localhost.pem; an existing pair is kept):
//     next's own is mkcert's, which it downloads from GitHub (no CORS headers: the CORS proxy) and runs (in the guest),
//     else it serves http. A project whose next.config gives Turbopack loaders (turbopack.rules, experimental.turbo.rules:
//     create-next-app 16's tailwind, @tailwindcss/turbopack) would build with webpack without them, successfully, its
//     CSS left as written: webpack gets them as rules of its own (NEXT_RULES, a preload in NODE_OPTIONS; a Turbopack
// loader is a webpack loader), where they are a glob and loaders. Where they are not (a condition, as
//     another type of file), next dev and build run in the guest instead (WEBPOD_NODE=guest, a child of this process
//     through guestRun's script), with Turbopack, unless webpack has what they do (tailwind: a PostCSS config; other
//     loaders: next.config's webpack). @tailwindcss/turbopack without a PostCSS config or rules counts too.
//     nextProject reads the text (next.config.ts is not run): a config it misjudges runs in the guest, slower;
//     --webpack keeps next on the host without the rules.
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
//   yarn 1 (classic): root's cache is /usr/local/share/.cache/yarn (yarn's home for root on Linux is /usr/local/share),
//     which the read-only tree has not got writable for host processes: yarn skipped it with two warnings and took
//     /tmp/.yarn-cache-0. Unless yarn's cache folder is configured (YARN_CACHE_FOLDER, XDG_CACHE_HOME, the command line;
//     a .yarnrc's cache-folder wins anyway), it gets YARN_PREFERRED_CACHE_FOLDER=$HOME/.cache/yarn, any other user's.
//     Not when it hands its command to a yarnPath (a .yarnrc.yml's yarnPath, a .yarnrc's yarn-path; in the cwd's
//     directories or $HOME, and YARN_IGNORE_PATH unset): that yarn runs with yarn 1's environment, and yarn 2 and later
//     fail on a YARN_ variable that is none of their settings (Usage Error: Unrecognized or legacy configuration
// settings found: preferredCacheFolder; heath's). A yarnPath that is yarn 1, a release the project keeps, its
// version in its name (yarn policies set-version's.yarn/releases/yarn-1.22.19.cjs), gets it itself:
//     yarn 1 starts it with YARN_IGNORE_PATH=1. Its check of yarn's latest version on a terminal
// (yarnpkg.com sends no CORS headers: yarn threw, exit 1 about 12 s into an install) is off in the images'
//     /usr/local/etc/yarnrc, which the tree has too: yarn 1 reads <prefix>/etc/yarnrc, the prefix node's (/usr/local),
//     and yarn 2 and later do not.
import { CACHE } from "./substitutes.js";
// prisma-engine.js is a chunk, loaded when first used (lazy.js).
import { lazy } from "./lazy.js";

// next's commands (16); a first word that is none of them is dev's directory.
const NEXT_COMMANDS = new Set(["build", "dev", "start", "export", "info", "lint", "telemetry", "typegen", "upgrade", "analyze", "experimental-analyze", "experimental-test", "experimental-request-insights", "internal", "help"]);
const NEXT_BUNDLER_FLAGS = new Set(["--webpack", "--turbopack", "--turbo", "-h", "--help", "-v", "--version"]);
const NEXT_BUNDLER_ENV = ["TURBOPACK", "IS_TURBOPACK_TEST", "IS_WEBPACK_TEST", "NEXT_RSPACK", "NEXT_TEST_USE_RSPACK"];
// node's lookup of package name from the directory dir: the package's real directory, or null.
const lookup = (vfs, dir, name) => {
  for (let d = dir; d; d = d.slice(0, d.lastIndexOf("/"))) if (!d.endsWith("/node_modules") && vfs.isFile(d + "/node_modules/" + name + "/package.json")) return vfs.realpath(d + "/node_modules/" + name);
  return null;
};
// next's config files, and PostCSS's (as next looks for them: postcss-load-config's names, package.json's "postcss").
const NEXT_CONFIGS = ["next.config.js", "next.config.mjs", "next.config.cjs", "next.config.ts", "next.config.mts", "next.config.cts"];
const POSTCSS_CONFIGS = [".postcssrc", ".postcssrc.json", ".postcssrc.yaml", ".postcssrc.yml", ".postcssrc.js", ".postcssrc.cjs", ".postcssrc.mjs", ".postcssrc.ts", "postcss.config.js", "postcss.config.cjs", "postcss.config.mjs", "postcss.config.ts", "postcss.config.mts", "postcss.config.cts", "postcss.config.json"];
const TAILWIND_TURBOPACK = "@tailwindcss/turbopack";
// JavaScript or TypeScript without its comments (strings, template literals and regular expressions' slashes kept as
// they are: a // in a string is not one).
function uncommented(s) {
  let out = "", q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      out += c;
      if (c === "\\") out += s[++i] ?? "";
      else if (c === q) q = null;
    } else if (c === '"' || c === "'" || c === "`") { q = c; out += c; }
    else if (c === "/" && s[i + 1] === "/") { while (i < s.length && s[i] !== "\n") i++; out += "\n"; }
    else if (c === "/" && s[i + 1] === "*") { const e = s.indexOf("*/", i + 2); i = e < 0 ? s.length : e + 1; out += " "; }
    else out += c;
  }
  return out;
}
// The object literal whose { is at s[at]: its text, to the matching }.
function objectAt(s, at) {
  let depth = 0, q = null;
  for (let i = at; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = null; }
    else if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return s.slice(at, i + 1);
  }
  return s.slice(at);
}
// A rules object's entries at its top level, from its text ({ ... }): [{ key, value }], an entry null where it is not
// "key: value" (a spread, a computed key).
function ruleEntries(body) {
  const inner = body.slice(1, -1), parts = [];
  let depth = 0, q = null, from = 0;
  for (let i = 0; i <= inner.length; i++) {
    const c = inner[i];
    if (q) { if (c === "\\") i++; else if (c === q) q = null; continue; }
    if (c === '"' || c === "'" || c === "`") q = c;
    else if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") depth--;
    else if ((c === "," && depth === 0) || i === inner.length) { const t = inner.slice(from, i).trim(); if (t) parts.push(t); from = i + 1; }
  }
  return parts.map((t) => { const m = /^(?:["'`]([^"'`]+)["'`]|([\w$]+))\s*:\s*([\s\S]*)$/.exec(t); return m ? { key: m[1] ?? m[2], value: m[3] } : null; });
}
// What next.config in dir asks of next that host mode's next (webpack's) would not do, from its text (next.config.ts
// is not run): { guest, rules }. guest: null, or { text, fix } (fix: how to keep next on the host) for next to run in
// the guest. rules: whether NEXT_RULES is to give webpack the loaders of turbopack.rules (experimental.turbo.rules):
// an entry whose glob, loaders and as (the same file type) webpack can have, as NEXT_RULES makes them, and next's
// config.js has the place it hooks into (hookable). The loaders webpack would leave out: tailwind's without a PostCSS
// config (@tailwindcss/postcss is webpack's then), the others without next.config's own webpack (a function there is
// taken to add them). Without rules, @tailwindcss/turbopack in package.json's dependencies and no PostCSS config
// sends next to the guest.
function nextProject(dir, vfs, hookable) {
  const at = (n) => (dir === "/" ? "" : dir) + "/" + n;
  let pkg = {};
  try { pkg = JSON.parse(vfs.text(at("package.json"))); } catch {}
  const postcss = pkg.postcss !== undefined || POSTCSS_CONFIGS.some((n) => vfs.isFile(at(n)));
  const config = NEXT_CONFIGS.find((n) => vfs.isFile(at(n)));
  let text = "";
  try { if (config) text = uncommented(vfs.text(at(config))); } catch {}
  const webpack = /\bwebpack\s*[:(=]/.test(text);
  const extOf = (g) => /\.([\w-]+)$/.exec(g)?.[1];
  const left = new Set(), translated = new Set();
  let rules = false, tailwindLeft = false;
  for (const m of text.matchAll(/\b(?:turbopack|turbo)\s*[:=]\s*\{/g)) {
    const obj = objectAt(text, m.index + m[0].length - 1);
    const r = /\brules\s*:\s*\{/.exec(obj);
    if (!r) continue;
    rules = true;
    for (const e of ruleEntries(objectAt(obj, r.index + r[0].length - 1))) {
      // Loaders: the strings of its arrays (loaders: [...], or the glob's array itself) and of loader: "...".
      const loaders = new Set();
      for (const a of (e?.value ?? "").matchAll(/\[([^\]]*)\]/g)) for (const s of a[1].matchAll(/["'`]([^"'`]+)["'`]/g)) loaders.add(s[1]);
      for (const s of (e?.value ?? "").matchAll(/\bloader\s*:\s*["'`]([^"'`]+)["'`]/g)) loaders.add(s[1]);
      const tailwind = loaders.size > 0 && [...loaders].every((l) => l === TAILWIND_TURBOPACK);
      if (tailwind ? postcss : webpack) continue;
      const as = e && /\bas\s*:\s*["'`]([^"'`]+)["'`]/.exec(e.value)?.[1];
      const plain = e && loaders.size > 0 && !/\b(?:condition|browser|foreign|default|development|production|node|edge-light)\s*:/.test(e.value) && (!as || (extOf(as) !== undefined && extOf(as) === extOf(e.key)));
      for (const l of loaders.size ? loaders : ["loaders"]) (plain && hookable ? translated : left).add(l);
      if (tailwind && !(plain && hookable)) tailwindLeft = true;
    }
  }
  const why = [];
  let fix = null;
  if (left.size) {
    why.push(config + "'s turbopack.rules (" + [...left].join(", ") + "), which webpack leaves out");
    fix = tailwindLeft ? "give tailwind a PostCSS config (postcss.config.mjs with @tailwindcss/postcss)" : "give next.config's webpack the same loaders";
  } else if (!rules && { ...pkg.dependencies, ...pkg.devDependencies }[TAILWIND_TURBOPACK] && !postcss) {
    why.push(TAILWIND_TURBOPACK + " without a PostCSS config, which webpack leaves out");
    fix = "give tailwind a PostCSS config (postcss.config.mjs with @tailwindcss/postcss)";
  }
  return { guest: why.length ? { text: why.join(", and "), fix } : null, rules: !why.length && translated.size ? [...translated] : null };
}
// Where NEXT_RULES hooks into next's dist/server/config.js: the user's config as next normalizes it (next 16).
const NEXT_CONFIG_AT = "normalizeConfig)(phase, (0, _interopdefault.interopDefault)(userConfigModule))";
// The preload (--require, in NODE_OPTIONS: next and its children, its build workers) that gives next's webpack the
// loaders of next.config's turbopack.rules. next's server/config.js, as it loads, hands the user's config to
// __webpodNextConfig first, which gives it a webpack function that runs the user's, then puts the rules first: enforce
// "pre", so that a loader has the file as written, before next's own (css-loader, postcss-loader); matched by resource,
// as a rule whose test or include matches .css turns next's own CSS off. A glob of a name matches the file's name, one
// with a / its path; an entry with a condition, or whose as is another type of file, is not given (nextProject sent
// next to the guest for it), nor tailwind's loader when the project has a PostCSS config, nor the others when
// next.config has its own webpack.
const NEXT_RULES = `// webpod (host-exec's src/compat.js): next.config's turbopack.rules as webpack rules (next on the host has only webpack).
"use strict";
const Module = require("module"), fs = require("fs"), path = require("path");
const AT = ${JSON.stringify(NEXT_CONFIG_AT)};
const TAILWIND = ${JSON.stringify(TAILWIND_TURBOPACK)};
const POSTCSS = ${JSON.stringify(POSTCSS_CONFIGS)};
const compile = Module.prototype._compile;
Module.prototype._compile = function (content, filename, ...rest) {
  if (typeof content === "string" && /[\\\\/]next[\\\\/]dist[\\\\/]server[\\\\/]config\\.js$/.test(filename) && content.includes(AT)) {
    content = content.replace(AT, AT.replace("(0, _interopdefault", "globalThis.__webpodNextConfig((0, _interopdefault") + ")");
  }
  return compile.call(this, content, filename, ...rest);
};
const escape = (s) => s.replace(/[.+^$()|[\\]\\\\]/g, "\\\\$&");
function globRegExp(g) {
  let re = "";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*" && g[i + 1] === "*") { if (g[i + 2] === "/") { re += "(?:.*/)?"; i += 2; } else { re += ".*"; i++; } }
    else if (c === "*") re += "[^/]*";
    else if (c === "?") re += "[^/]";
    else if (c === "{") { const e = g.indexOf("}", i); if (e < 0) { re += escape(c); continue; } re += "(?:" + g.slice(i + 1, e).split(",").map(escape).join("|") + ")"; i = e; }
    else re += escape(c);
  }
  return new RegExp("(?:^|/)" + re + "$");
}
const extOf = (g) => /\\.([\\w-]+)$/.exec(g)?.[1];
// [{ rule, tailwind }] of the entries webpack can have.
function translate(rules) {
  const out = [];
  for (const [key, value] of Object.entries(rules ?? {})) {
    let r = value;
    if (Array.isArray(r)) r = r.every((l) => typeof l === "string" || (l && typeof l.loader === "string" && !l.loaders)) ? { loaders: r } : r.length === 1 ? r[0] : null;
    if (!r || typeof r !== "object" || !Array.isArray(r.loaders) || !r.loaders.length || Object.keys(r).some((k) => k !== "loaders" && k !== "as")) continue;
    if (r.as !== undefined && (typeof r.as !== "string" || extOf(r.as) === undefined || extOf(r.as) !== extOf(key))) continue;
    const use = r.loaders.map((l) => (typeof l === "string" ? { loader: l } : { loader: l.loader, ...(l.options !== undefined ? { options: l.options } : {}) }));
    if (use.some((u) => typeof u.loader !== "string")) continue;
    out.push({ rule: { resource: globRegExp(key), enforce: "pre", use }, tailwind: use.every((u) => u.loader === TAILWIND) });
  }
  return out;
}
const hasPostcss = (dir) => POSTCSS.some((n) => fs.existsSync(path.join(dir, n))) || (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).postcss !== undefined; } catch { return false; } })();
function withRules(config) {
  if (!config || typeof config !== "object") return config;
  const rules = translate(config.turbopack?.rules ?? config.experimental?.turbo?.rules);
  if (!rules.length) return config;
  const user = config.webpack;
  return { ...config, webpack(webpackConfig, options) {
    const c = typeof user === "function" ? user.call(this, webpackConfig, options) : webpackConfig;
    const postcss = hasPostcss(options?.dir ?? process.cwd());
    const add = rules.filter((r) => (r.tailwind ? !postcss : typeof user !== "function")).map((r) => r.rule);
    if (add.length) (c.module ??= {}).rules = [...add, ...(c.module.rules ?? [])];
    return c;
  } };
}
globalThis.__webpodNextConfig = (config) =>
  typeof config === "function" ? (...a) => Promise.resolve(config(...a)).then(withRules) : config && typeof config.then === "function" ? config.then(withRules) : withRules(config);
`;
// The script a process runs instead of its program when that is to run in the guest: node with the rest of the command
// line, WEBPOD_NODE=guest, as its child, with its stdio (colours kept for a terminal), signals and exit status.
const GUEST_RUN = `// webpod (host-exec's src/compat.js): node with the rest of the command line in the guest (WEBPOD_NODE=guest), as
// this process's child, with its stdio, signals and exit status.
const { spawn } = require("child_process");
const env = { ...process.env, WEBPOD_NODE: "guest" };
if (env.FORCE_COLOR === undefined && process.stdout.isTTY) env.FORCE_COLOR = "1";
const child = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(2)], { stdio: "inherit", env });
for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => child.kill(s));
child.on("error", (e) => { console.error("webpod: " + e.message); process.exit(127); });
child.on("exit", (code, signal) => {
  if (signal) { process.removeAllListeners(signal); process.kill(process.pid, signal); }
  process.exit(code ?? 1);
});
`;
// A script of ours in the cache, name with text (rewritten when its content differs): its path, or null.
function cacheScript(name, text, fs, vfs, warn) {
  const file = CACHE + "/" + name;
  try {
    if (!vfs.isFile(file) || vfs.text(file) !== text) {
      fs.mkdirSync(CACHE, { recursive: true });
      const tmp = file + ".tmp-" + Math.random().toString(36).slice(2);
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, file);
    }
    return file;
  } catch (e) {
    warn("webpod: " + file + ": " + (e?.message ?? e));
    return null;
  }
}
const guestRun = (fs, vfs, warn) => cacheScript("guest-run.cjs", GUEST_RUN, fs, vfs, warn);
// prisma's schema engine in host mode: PRISMA_SCHEMA_ENGINE_BINARY names prisma-engine.js's script for the engines'
// version (@prisma/engines-version, from engines: @prisma/engines' directory) and the CLI's (cli), written into the cache.
function prismaEngine(engines, cli, { args, env, vfs, builtin, warn }) {
  if (env.PRISMA_SCHEMA_ENGINE_BINARY || env.PRISMA_MIGRATION_ENGINE_BINARY || !engines || !cli) return args;
  let version, hash;
  try { ({ version, prisma: { enginesVersion: hash } } = JSON.parse(vfs.text(lookup(vfs, engines, "@prisma/engines-version") + "/package.json"))); } catch {}
  if (!version || !hash) return args;
  const fs = builtin("fs"), file = CACHE + "/prisma-schema-engine@" + version + "-" + cli + ".cjs", text = lazy("prisma-engine").prismaEngineScript({ version, hash }, cli);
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
      const rest = first >= 0 && args[first] === command ? args.slice(first + 1) : first >= 0 ? args.slice(first) : [];
      const project = rest[0] && !rest[0].startsWith("-") ? (rest[0].startsWith("/") ? rest[0] : (cwd === "/" ? "" : cwd.replace(/\/$/, "")) + "/" + rest[0]) : cwd;
      let hookable = false;
      try { hookable = vfs.text(dir + "/dist/server/config.js").includes(NEXT_CONFIG_AT); } catch {}
      const needs = nextProject(project.replace(/\/$/, "") || "/", vfs, hookable);
      const hook = needs.rules && cacheScript("next-turbopack-rules.cjs", NEXT_RULES, builtin("fs"), vfs, warn);
      if (needs.rules && !hook) needs.guest = { text: "turbopack.rules (" + needs.rules.join(", ") + "), which webpack leaves out", fix: null };
      // (WEBPOD_NODE=guest here: a host process all the same, which is not to start itself again.)
      if (needs.guest && env.WEBPOD_NODE !== "guest") {
        return { guest: "next " + command + " runs in the guest, with Turbopack: host mode's next is webpack's, and this project has " + needs.guest.text + (needs.guest.fix ? "; for the host, " + needs.guest.fix + ", or pass --webpack" : ""), args };
      }
      let rules = "";
      if (hook) {
        const preload = "--require " + hook;
        if (!(env.NODE_OPTIONS ?? "").split(" ").includes(hook)) env.NODE_OPTIONS = (env.NODE_OPTIONS ? env.NODE_OPTIONS + " " : "") + preload;
        rules = " and next.config's turbopack.rules as webpack rules (" + needs.rules.join(", ") + ")";
      }
      warn("webpod: next " + command + " runs with --webpack" + rules + ": Turbopack has no WebAssembly build for host mode (WEBPOD_NODE=guest runs next in the guest, with it)");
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
  {
    name: "yarn 1",
    // yarn's npm package, or a release of it that a project keeps as its yarn-path (yarn policies set-version's
    // .yarn/releases/yarn-1.22.19.cjs), its version in its name
    test: (script) => /\/bin\/yarn\.js$|\/yarn-1\.\d+\.\d+(?:-[\w.]+)?\.c?js$/.test(script),
    apply({ script, args, cwd, env, vfs, builtin }) {
      if (script.endsWith("/bin/yarn.js")) {
        let pj = null;
        try { pj = JSON.parse(vfs.text(script.slice(0, -"/bin/yarn.js".length) + "/package.json")); } catch {}
        if (pj?.name !== "yarn" || !/^1\./.test(pj.version ?? "")) return args;
      }
      // (YARN_IGNORE_PATH as yarn 1 reads it: unset, "", "false" and "0" are false)
      if (!env.YARN_IGNORE_PATH || /^(?:false|0)$/i.test(env.YARN_IGNORE_PATH)) {
        const dirs = [];
        for (let d = cwd.replace(/\/$/, ""); ; d = d.slice(0, d.lastIndexOf("/"))) { dirs.push(d); if (!d) break; }
        if (env.HOME) dirs.push(env.HOME.replace(/\/$/, ""));
        const has = (file, re) => { try { return re.test(vfs.text(file)); } catch { return false; } };
        if (dirs.some((d) => has(d + "/.yarnrc.yml", /^\s*yarnPath\s*:\s*\S/m) || has(d + "/.yarnrc", /^\s*"?yarn-path"?\s+\S/m))) return args;
      }
      const set = (k) => Object.keys(env).some((e) => e.toLowerCase() === k);
      // yarn's own configuration of its cache (rc files too) comes first; preferred-cache-folder only goes before the
      // defaults it tries.
      if (set("yarn_cache_folder") || set("yarn_preferred_cache_folder") || set("xdg_cache_home") || args.some((a) => /^--(?:preferred-)?cache-folder(?:=|$)/.test(a))) return args;
      env.YARN_PREFERRED_CACHE_FOLDER = (env.HOME || builtin("os").homedir()).replace(/\/$/, "") + "/.cache/yarn";
      return args;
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

// CommonJS modules compiled with an edit (impl-misc.js compileFunctionForCJSLoader): a package's file whose default
// makes a host process hold much more than it needs, which the browser counts and the native build does not. test: the
// module's real path; from: its text, replaced by to (a file without it compiles as it is). Not with WEBPOD_COMPAT=0.
//   yoga-layout-prebuilt 1.x (Yoga in asm.js: ink 2's and 3's layout, so gatsby-cli's reporter, which every process
//     of gatsby's loads): its heap is one ArrayBuffer of a fixed 128 MiB (TOTAL_MEMORY, no growth), which node
//     commits only where it is touched; JavaScriptCore counts a Worker's buffers in the garbage it lets the Worker keep
// (about twice its heap and buffers), and gatsby build's processes (six with six CPUs) held 0.8 GB of them
//. 32 MiB holds its 5 MiB stack and some 26000 layout nodes; a terminal's layout has a few hundred.
export const MODULE_COMPAT = [
  { test: /\/yoga-layout-prebuilt\/yoga-layout\/build\/Release\/nbind\.js$/, from: 'var TOTAL_MEMORY = Module["TOTAL_MEMORY"] || 134217728;', to: 'var TOTAL_MEMORY = Module["TOTAL_MEMORY"] || 33554432;' },
];

// ES modules loaded with an edit (impl-esm.js textOf), as MODULE_COMPAT's: test on the module's path, from replaced
// by to. Not with WEBPOD_COMPAT=0. (A module of 64 KB and more is kept rewritten in the rewrite cache, by its file, under
// a key that has neither these edits nor WEBPOD_COMPAT: an edit of one would need a new ESM_REWRITE_VERSION and
// WEBPOD_COMPAT in that key, else a process with WEBPOD_COMPAT=0 gets the edited rewrite, or one without it the
// unedited one. @pnpm/wasm's run.mjs has 6 KB.)
// @pnpm/wasm (pnpm 12 in host mode): its runtime reads and compiles its 58 MB pnpm.wasm in every process that
//     runs pnpm, 0.2 s to read it and 0.1 s (Chromium) to 0.5 s (WebKit) to compile it, a third of a pnpm install's
// time when the store has what it needs. It gets the page's shared Module of that file instead
//     (webpod.wasm.module: impl-napi.js wasmModuleOf, by its path, size and mtime), as sharp's own build does (#231).
//     And its WASI (@tybys/wasm-util's) has fds 0 to 2 a terminal always (a character device without seek rights:
//     wasi-libc's isatty), so pnpm 12 colored what it wrote into a pipe or a file, which its native executable does
// not: one of them that is no terminal (tty.isatty) is a socket there, as node:wasi has a pipe.
//     And its wasm threads (light threads, impl-worker.js) sent each WASI call to its supervisor, the process's main
// thread, which ran it for all of them, one after the other, and answered (150,000 for nuxt's install from its
//     store, 0.9 ms each, most of it waiting there); a clock, a yield, random bytes are theirs now (impl-worker.js
//     wasiLocal: the supervisor's timeOrigin in their workerData, their memory to createWasiImports).
const PNPM_WASM_RUN = /\/@pnpm\/wasm(?:@[^/]*)?\/dist\/run\.mjs$/;
const PNPM_WASM_WORKER = /\/@pnpm\/wasm(?:@[^/]*)?\/dist\/worker\.mjs$/;
const PNPM_WASM_WASI = /\/@pnpm\/wasm(?:@[^/]*)?\/dist\/host\/wasi-imports\.mjs$/;
export const ESM_COMPAT = [
  { test: PNPM_WASM_RUN, from: "workerData: { atomicControl },", to: "workerData: { atomicControl, timeOrigin: performance.timeOrigin }," },
  { test: PNPM_WASM_WORKER, from: "createWasiImports(wasmModule, postMessage, 'wasi_snapshot_preview1', checkCancelled)", to: "createWasiImports(wasmModule, postMessage, 'wasi_snapshot_preview1', checkCancelled, wasmMemory, workerData.timeOrigin)" },
  { test: PNPM_WASM_WASI, from: "export function createWasiImports (module, postMessage, namespace = 'wasi_snapshot_preview1', checkCancelled) {", to: "export function createWasiImports (module, postMessage, namespace = 'wasi_snapshot_preview1', checkCancelled, memory, timeOrigin) {\n  const imports = webpodWasiImports(module, postMessage, namespace, checkCancelled)\n  return Object.assign(imports, globalThis[Symbol.for('webpod.light')]?.wasiLocal?.(namespace, memory, timeOrigin, imports) ?? {})\n}\nfunction webpodWasiImports (module, postMessage, namespace, checkCancelled) {" },
  { test: PNPM_WASM_RUN, from: "const module = await WebAssembly.compile(await readFile(file))", to: "const module = await (globalThis[Symbol.for(\"webpod.wasm.module\")]?.(file) ?? WebAssembly.compile(await readFile(file)))" },
  { test: PNPM_WASM_RUN, from: "  const operations = createGuestOperations(", to: "  { const isatty = (await import(\"node:tty\")).isatty, fdstat = wasi.wasiImport.fd_fdstat_get; wasi.wasiImport.fd_fdstat_get = (fd, buf) => { const r = fdstat(fd, buf); if (r === 0 && fd <= 2 && !isatty(fd)) new DataView(memory.buffer).setUint8(buf, 6); return r } }\n  const operations = createGuestOperations(" },
];

/**
 * An ES module's source with ESM_COMPAT's edits of it (path: its file's; env: the process's). An edit whose text the
 * module has not got (another version of the package) is said to trace ("compat-missed": what it went without).
 */
export function esmCompat(path, text, env, trace) {
  if (env?.WEBPOD_COMPAT === "0") return text;
  for (const m of ESM_COMPAT) {
    if (!m.test.test(path)) continue;
    if (text.includes(m.from)) text = text.replace(m.from, m.to);
    else trace?.("compat-missed", path + ": " + m.from.slice(0, 80));
  }
  return text;
}

/** A CommonJS module's source with MODULE_COMPAT's edit of it (filename: its real path; env: the process's). */
export function moduleCompat(filename, content, env) {
  if (typeof filename !== "string" || env?.WEBPOD_COMPAT === "0") return content;
  for (const m of MODULE_COMPAT) if (m.test.test(filename) && content.includes(m.from)) return content.replace(m.from, m.to);
  return content;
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
  const res = hit.apply({ script, args: argv.slice(2), cwd, env, vfs: { text, isFile, realpath }, builtin, warn });
  if (Array.isArray(res)) return [argv[0], argv[1], ...res];
  // { guest: why, args }: the program runs in the guest, a child of this process (guestRun).
  const run = guestRun(builtin("fs"), { text, isFile }, warn);
  if (!run) return [argv[0], argv[1], ...res.args];
  warn("webpod: " + res.guest);
  return [argv[0], run, argv[1], ...res.args];
}
