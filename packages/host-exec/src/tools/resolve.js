// Tool packages: npm packages whose package.json "webpod" field (the manifest) names
// commands, installed by wpm into $HOME/.webpod/pkgs/<name>@<version> with a launcher per command in
// $HOME/.webpod/bin. One module for what a command is, used by wpm and its runner (lib/resolve.cjs, built from this
// file) and by spawn-route.js: no imports, no node APIs.
//   resolveTool({ launcher, command, args, env, cwd }, fs) -> plan
//     fs: { text(path) -> string | null (null: no such file), exists(path) -> boolean }
//   plan: { pkg: { name, version, dir }, abi, file, argv, env, needs, guest, guestRun, memoryMB, pinnedBy, missing, error }

/** The scope of webpod's own tool packages: wpm install git is @webpodjs/tool-git. */
export const SCOPE = "@webpodjs/tool-";
export const ABIS = ["wasip1", "wasix-lite", "node"];
/** What a manifest's needs may name: the host gives one when its caps say so (worker.js); jspi: JS Promise Integration. */
export const NEEDS = ["stdin", "net", "spawn", "threads", "jspi"];
/**
 * What runs a command in the guest (no host mode, a fallback; a program of its name later on PATH first in each case):
 * wasm, the guest's node on the same wasm; path, nothing else (exit 127); none, nothing else (exit 126: it needs the host).
 */
export const GUEST_RUNS = ["wasm", "path", "none"];
export const COMMAND = /^[a-z0-9][a-z0-9._+-]*$/;
/** npm's package names (lower case, an optional scope; not starting with . or _), at most 214 characters. */
export const NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;
/** A version (semver's characters): what a package directory, a launcher and a registry URL are made of. */
export const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
/** A dist-tag a spec may name instead of a version. */
export const TAG = /^[A-Za-z][A-Za-z0-9._-]*$/;
export const validName = (n) => typeof n === "string" && n.length <= 214 && NAME.test(n);
export const validVersion = (v) => typeof v === "string" && v.length <= 256 && VERSION.test(v);
/** Commands no tool package may take. */
export const RESERVED = ["node", "npm", "npx", "corepack", "pnpm", "pnpx", "yarn", "wpm", "sh", "bash", "dash", "ash", "env"];
/** The second line of a launcher: MARKER <package dir, relative to the launcher's directory> <command>. */
export const MARKER = "// webpod:tool ";

// Packages without a manifest of their own: what wpm knows of them (homescoop's recipes; R3-B §4.1). The file is the
// package's own; the recipe is saved as webpod.json next to its package.json when installed.
export const RECIPES = {
  // pandoc 3.10's wasm takes its working directory from PWD: cwd "chdir".
  "pandoc-wasm": { abi: "wasip1", commands: { pandoc: { wasm: "src/pandoc.wasm" } } },
  "@yowasp/clang": { abi: "node", commands: { clang: { main: "lib/api.js" } } },
};

// Commands of webpod's tool packages that are not their package's name: wpm install rg is @webpodjs/tool-ripgrep.
export const ALIASES = { rg: "ripgrep", sqlite3: "sqlite" };

/**
 * The package a name stands for: npm:<name> and @scope/name as they are, a recipe's name, else
 * @webpodjs/tool-<name> (or the package ALIASES names for that command).
 */
export function packageName(name) {
  if (name.startsWith("npm:")) return name.slice(4);
  if (name.startsWith("@") || Object.hasOwn(RECIPES, name)) return name;
  return SCOPE + (Object.hasOwn(ALIASES, name) ? ALIASES[name] : name);
}

/**
 * Whether command goes before the image's programs on PATH ($HOME/.webpod/bin), or after them ($HOME/.webpod/bin-low:
 * "shadow": false, for what a system has of its own, coreutils' ls or cat).
 */
export function shadows(m, command) {
  return (m?.commands?.[command]?.shadow ?? m?.shadow) !== false;
}

/**
 * <name>[@<version or dist-tag>] -> { name (the package's), spec ("latest" by default), typed (the name as given) }, or
 * { error } for what is no package name, version or dist-tag.
 */
export function parseSpec(s) {
  const at = s.indexOf("@", s.startsWith("@") ? 1 : s.startsWith("npm:@") ? 5 : 0);
  const typed = at < 0 ? s : s.slice(0, at), spec = (at < 0 ? "" : s.slice(at + 1)) || "latest", name = packageName(typed);
  if (!validName(name)) return { error: JSON.stringify(s) + ": " + JSON.stringify(name) + " is not a package name" };
  if (!validVersion(spec) && !TAG.test(spec)) return { error: JSON.stringify(s) + ": " + JSON.stringify(spec) + " is neither a version nor a dist-tag" };
  return { name, spec, typed };
}

/** A package's manifest: its "webpod" field, else wpm's recipe, else null. */
export function manifestOf(pj) {
  if (pj && typeof pj.webpod === "object" && pj.webpod) return pj.webpod;
  return (pj && Object.hasOwn(RECIPES, pj.name) && RECIPES[pj.name]) || null;
}

const norm = (p) => {
  const out = [];
  for (const c of p.split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); }
  return "/" + out.join("/");
};
const join = (a, b) => norm(b.startsWith("/") ? b : a + "/" + b);
const dirname = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const inside = (dir, p) => p.startsWith(dir + "/");

/** What is wrong with a manifest (strings; none: it is fine). */
export function checkManifest(m) {
  const errs = [];
  if (!m || typeof m !== "object") return ["no webpod manifest"];
  if (m.abi !== undefined && !ABIS.includes(m.abi)) errs.push("abi " + JSON.stringify(m.abi) + " is none of " + ABIS.join(", "));
  const cmds = m.commands && typeof m.commands === "object" ? Object.entries(m.commands) : [];
  if (!cmds.length) errs.push("no commands");
  const strings = (x) => Array.isArray(x) && x.every((a) => typeof a === "string");
  const env = (x) => x === undefined || (typeof x === "object" && x && Object.values(x).every((v) => typeof v === "string"));
  const needs = (x) => x === undefined || (typeof x === "object" && x && Object.entries(x).every(([k, v]) => NEEDS.includes(k) && typeof v === "boolean"));
  if (!env(m.env)) errs.push("env: strings only");
  if (!needs(m.needs)) errs.push("needs: booleans of " + NEEDS.join(", "));
  const argsOf = (v) => typeof v === "object" && v && !Array.isArray(v) && Object.values(v).every(strings);
  const guestOk = (g) => g === undefined || strings(g) || (typeof g === "object" && g && !Array.isArray(g) && Object.entries(g).every(([k, v]) => (["args", "subcommands", "options"].includes(k) && strings(v)) || (k === "subcommandArgs" && argsOf(v))));
  const guestMsg = "guest: a list of arguments, or { args, subcommands, options, subcommandArgs }";
  if (!guestOk(m.guest)) errs.push(guestMsg);
  if (m.guestRun !== undefined && !GUEST_RUNS.includes(m.guestRun)) errs.push("guestRun: " + GUEST_RUNS.join(", "));
  if (m.shadow !== undefined && typeof m.shadow !== "boolean") errs.push("shadow: a boolean");
  const mb = (x) => x === undefined || (Number.isInteger(x) && x > 0 && x <= 65536);
  if (!mb(m.memoryMB)) errs.push("memoryMB: a whole number of MB, 1 to 65536");
  for (const [name, c] of cmds) {
    const at = "command " + name + ": ";
    if (!COMMAND.test(name)) { errs.push(at + "not a command name (" + COMMAND + ")"); continue; }
    if (RESERVED.includes(name)) { errs.push(at + "reserved"); continue; }
    if (!c || typeof c !== "object") { errs.push(at + "not an object"); continue; }
    const abi = c.abi ?? m.abi;
    if (!ABIS.includes(abi)) { errs.push(at + "abi " + JSON.stringify(abi) + " is none of " + ABIS.join(", ")); continue; }
    const file = abi === "node" ? c.main : c.wasm;
    if (typeof file !== "string" || !file || !inside("/p", join("/p", file))) errs.push(at + (abi === "node" ? "main" : "wasm") + ": a file inside the package");
    if (c.args !== undefined && !strings(c.args)) errs.push(at + "args: a list of strings");
    if (c.argv0 !== undefined && typeof c.argv0 !== "string") errs.push(at + "argv0: a string");
    if (c.cwd !== undefined && !["chdir", "argv", "none"].includes(c.cwd)) errs.push(at + "cwd: chdir, argv or none");
    if (!env(c.env)) errs.push(at + "env: strings only");
    if (!needs(c.needs)) errs.push(at + "needs: booleans of " + NEEDS.join(", "));
    if (!guestOk(c.guest)) errs.push(at + guestMsg);
    if (c.guestRun !== undefined && !GUEST_RUNS.includes(c.guestRun)) errs.push(at + "guestRun: " + GUEST_RUNS.join(", "));
    if (c.shadow !== undefined && typeof c.shadow !== "boolean") errs.push(at + "shadow: a boolean");
    if (!mb(c.memoryMB)) errs.push(at + "memoryMB: a whole number of MB, 1 to 65536");
  }
  return errs;
}

/** A launcher's text: a node script (the guest's node runs it without host mode), runner the absolute path of run.cjs. */
export function launcherText(rel, command, runner) {
  return "#!/usr/bin/env node\n" + MARKER + rel + " " + command + "\nrequire(" + JSON.stringify(runner) + ")(__filename, " + JSON.stringify(command) + ");\n";
}

/** A launcher's marker (from the start of its text): { dir (relative to the launcher's directory), command } or null. */
export function readMarker(head) {
  const nl = head.indexOf("\n");
  if (!head.startsWith("#!") || nl < 0 || !head.startsWith(MARKER, nl + 1)) return null;
  const end = head.indexOf("\n", nl + 1);
  const line = head.slice(nl + 1 + MARKER.length, end < 0 ? head.length : end).trim();
  const sp = line.lastIndexOf(" ");
  return sp > 0 ? { dir: line.slice(0, sp), command: line.slice(sp + 1) } : null;
}

const json = (fs, p) => { try { const t = fs.text(p); return t == null ? null : JSON.parse(t); } catch { return null; } };

/** The nearest .webpod/tools.json from cwd up: { path, tools } or null. */
export function projectLock(cwd, fs) {
  for (let d = norm(cwd); ; d = dirname(d)) {
    const p = (d === "/" ? "" : d) + "/.webpod/tools.json", t = json(fs, p);
    if (t && typeof t.tools === "object" && t.tools) return { path: p, tools: t.tools };
    if (d === "/") return null;
  }
}

/** The version (and integrity) lock pins of package name: { version, integrity? } or null; an entry that names no valid package or version is none. */
export function pinOf(lock, name) {
  for (const [key, v] of Object.entries(lock?.tools ?? {})) {
    if (packageName(key) !== name || !validName(name)) continue;
    const version = typeof v === "string" ? v : v?.version;
    if (validVersion(version)) return { version, ...(typeof v?.integrity === "string" && /^sha512-[A-Za-z0-9+/=]+$/.test(v.integrity) ? { integrity: v.integrity } : {}) };
  }
  return null;
}

// A manifest's guest field, as { args, subcommands, options }: an array is args.
const guestOf = (g) => (Array.isArray(g) ? { args: g } : g && typeof g === "object" ? g : {});

/**
 * Why args run in the guest by the manifest's guest fields (null: they do not): an argument of args (one ending with
 * "=" by its prefix), a subcommand of subcommands (the first argument that is no option, past options' values; options:
 * those that take the next argument, git's -C and -c), or an argument after a subcommand of those subcommandArgs lists
 * for it ({ "commit": ["-S", "--gpg-sign="] }: git commit -S, not git log -S).
 */
export function guestReason(fields, args) {
  const g = fields.map(guestOf), list = (k) => g.flatMap((x) => (Array.isArray(x[k]) ? x[k] : []));
  const flat = list("args"), subs = list("subcommands"), takes = list("options");
  const matches = (a, x) => a === x || (x.endsWith("=") && a.startsWith(x));
  const hit = args.find((a) => flat.some((x) => matches(a, x)));
  if (hit !== undefined) return "the argument " + hit;
  let at = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") { at = i + 1 < args.length ? i + 1 : -1; break; }
    if (a.startsWith("-")) { if (takes.includes(a)) i++; continue; }
    at = i;
    break;
  }
  if (at < 0) return null;
  const sub = args[at];
  if (subs.includes(sub)) return "the subcommand " + sub;
  const own = g.flatMap((x) => (x.subcommandArgs && Array.isArray(x.subcommandArgs[sub]) ? x.subcommandArgs[sub] : []));
  const arg = own.length ? args.slice(at + 1).find((a) => own.some((x) => matches(a, x))) : undefined;
  return arg !== undefined ? "the argument " + arg + " of " + sub : null;
}

/** What running command (args, env, cwd) through the launcher at path launcher (its real path) is. */
/** wpm's record of a package's files as installed, in its directory: each one's size and sha512 (tools/run.cjs). */
export const RECORD = ".wpm-files.json";
/** wpm's runner's mark of package `pkg` checked at this boot, in the temporary directory: its files' sizes then. */
export function checkMark(pkg, env) {
  return String(env?.TMPDIR || "/tmp").replace(/\/+$/, "") + "/.wpm-checked/" + encodeURIComponent(pkg.name + "@" + pkg.version);
}

export function resolveTool({ launcher, command, args = [], env = {}, cwd = "/" }, fs) {
  const plan = { pkg: null, abi: null, file: null, argv: null, env: null, needs: {}, guest: null, guestRun: "wasm", memoryMB: 0, pinnedBy: null, missing: null, error: null, check: null };
  const fail = (code, message) => ((plan.error = { code, message }), plan);
  const marker = readMarker(fs.text(launcher) ?? "");
  if (!marker) return fail(126, launcher + " is not a tool launcher");
  command ??= marker.command;
  const home = dirname(dirname(launcher)), pkgs = home + "/pkgs";
  let dir = join(dirname(launcher), marker.dir);
  const rel = dir.startsWith(pkgs + "/") ? dir.slice(pkgs.length + 1) : "", at = rel.lastIndexOf("@");
  if (at <= 0) return fail(126, launcher + ": " + marker.dir + " is not a package directory of " + pkgs);
  const id = { name: rel.slice(0, at), version: rel.slice(at + 1) };
  if (!validName(id.name) || !validVersion(id.version)) return fail(126, launcher + ": " + marker.dir + " is not a package directory of " + pkgs);
  // The project's lock picks another version of the same package.
  const lock = projectLock(cwd, fs), pin = pinOf(lock, id.name);
  if (pin) {
    plan.pinnedBy = lock.path;
    if (pin.version !== id.version) { id.version = pin.version; dir = pkgs + "/" + id.name + "@" + pin.version; }
    if (pin.integrity) id.integrity = pin.integrity;
  }
  plan.pkg = { name: id.name, version: id.version, dir };
  const pj = json(fs, dir + "/package.json");
  if (!pj) {
    plan.missing = { name: id.name, version: id.version, ...(id.integrity ? { integrity: id.integrity } : {}) };
    return fail(127, command + ": " + id.name + "@" + id.version + " is not installed" + (plan.pinnedBy ? " (" + plan.pinnedBy + " pins it); run wpm install" : "; run wpm install " + id.name + "@" + id.version));
  }
  const m = (typeof pj.webpod === "object" && pj.webpod) || json(fs, dir + "/webpod.json") || manifestOf(pj);
  const c = m?.commands?.[command];
  if (!c) return fail(127, command + ": " + id.name + "@" + id.version + " has no command " + command);
  const abi = (plan.abi = c.abi ?? m.abi);
  if (!ABIS.includes(abi)) return fail(126, command + ": abi " + abi + " is not supported");
  const file = join(dir, (abi === "node" ? c.main : c.wasm) ?? "");
  if (!inside(dir, file)) return fail(126, command + ": " + file + " is not a file of its package");
  plan.file = file;
  const sub = (s) => String(s).replaceAll("${pkg}", dir).replaceAll("${cwd}", cwd).replaceAll("${home}", env.HOME ?? "/root");
  // cwd "argv": the arguments that are paths of existing files, relative to cwd, made absolute (a build without
  // crt-cwd starts in "/"). The node abi has a cwd of its own.
  const user = abi !== "node" && c.cwd === "argv" ? args.map((a) => (a && !a.startsWith("-") && !a.startsWith("/") && fs.exists(join(cwd, a)) ? join(cwd, a) : a)) : args;
  plan.argv = [abi === "node" ? file : sub(c.argv0 ?? command), ...(c.args ?? []).map(sub), ...user];
  plan.env = abi === "node" || c.cwd === "none" ? {} : { PWD: cwd };
  for (const [k, v] of Object.entries({ ...m.env, ...c.env })) plan.env[k] = sub(v);
  plan.needs = { ...m.needs, ...c.needs };
  plan.guestRun = c.guestRun ?? m.guestRun ?? "wasm";
  // What it holds more than a node process: the host's controller lets it start within its budget.
  const memoryMB = c.memoryMB ?? m.memoryMB;
  plan.memoryMB = Number.isInteger(memoryMB) && memoryMB > 0 ? memoryMB : 0;
  const why = guestReason([m.guest, c.guest], args);
  if (why) plan.guest = why + " runs in the guest (" + id.name + "'s manifest)";
  // A package with wpm's record (installed by 0.4.4 and later): its program runs directly (the host's WASI runner, the
  // SDK's) only once its runner checked the package at this boot (check.size: its file's size then, as the runner's
  // mark has it, null without one) and the file is that size now; else the launcher runs as the node script it is,
  // its runner checking the package first (tools/run.cjs).
  if (fs.exists(dir + "/" + RECORD)) {
    plan.check = { mark: checkMark(plan.pkg, env), size: null };
    try {
      const size = JSON.parse(fs.text(plan.check.mark) ?? "")[file.slice(dir.length + 1)];
      if (Number.isInteger(size)) plan.check.size = size;
    } catch {}
  }
  return plan;
}
