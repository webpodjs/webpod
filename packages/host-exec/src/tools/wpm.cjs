#!/usr/bin/env node
// wpm: webpod's tool packages. npm packages with a "webpod" manifest (resolve.js),
// installed from the npm registry into $HOME/.webpod/pkgs/<name>@<version>, a launcher per command in $HOME/.webpod/bin.
//   wpm install [<spec>...] [--save] [--force] [--integrity <sha512>]   no spec: what the nearest .webpod/tools.json pins
//     [--commands a,b]              only these of its commands get launchers
//     [--shadow]                    its "shadow": false commands too go before the image's programs on PATH
//   wpm install --lazy <json>       launchers only, [{ name, version, integrity, commands, low? }]: downloaded on first use
//   wpm list | wpm remove <name|command|name@version>... | wpm which <command>          --json: machine-readable output
//   wpm repair <name@version>       downloads an installed package again into place (its launchers and state as they are):
//                                   the launchers do when one of its files does not match its record (run.cjs)
// spec: git (@webpodjs/tool-git: the version the nearest .webpod/tools.json pins, else the latest), git@<version or
// dist-tag>, @scope/name[@...], npm:<name>[@...], ./file.tgz.
// The registry is npm_config_registry's; every tarball's sha512 is checked; no package script runs.
// Where the pod has the origin's tool store (/run/webpod/tools: the FS Worker's webpod-tools share, docs/design/tool-store.md)
// a package that needs nothing of wpm's own (a webpod manifest of its own, no dependencies) goes there once for every
// pod: wpm publishes its tarball (.incoming/), and pkgs/<name>@<version> is a symbolic link to /run/webpod/tools/<hex>.
// WPM_STORE: another store's directory; "" none.
"use strict";
const fs = require("fs");
const path = require("path");
const R = require("../lib/resolve.cjs");
const npmLib = require("../lib/npm.cjs");

const HOME = process.env.WPM_HOME || path.join(process.env.HOME || "/root", ".webpod");
// bin: before the image's programs on PATH; bin-low: after them (a manifest's "shadow": false commands).
const PKGS = path.join(HOME, "pkgs"), BIN = path.join(HOME, "bin"), LOW = path.join(HOME, "bin-low"), STATE = path.join(HOME, "state.json");
const RUNNER = path.join(__dirname, "..", "lib", "run.cjs");
const REGISTRY = process.env.npm_config_registry || process.env.NPM_CONFIG_REGISTRY || "https://registry.npmjs.org";
const MAX = Number(process.env.WPM_MAX_SIZE) || 2 ** 30;
const STORE = process.env.WPM_STORE ?? "/run/webpod/tools";

class Fail extends Error {}
const fail = (m) => { throw new Fail(m); };
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, "utf8")); } catch { return null; } };
// (fsynced before its rename: a new file renamed over another new one is not durable until the workspace's next sync, so
// a page gone first left no state.json, or an older one, beside the packages and launchers it records)
const writeJson = (p, v) => {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const t = p + ".tmp-" + process.pid, fd = fs.openSync(t, "w");
  try { fs.writeSync(fd, JSON.stringify(v, null, 2) + "\n"); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(t, p);
};
const fsView = { text: (p) => { try { return fs.readFileSync(p, "utf8"); } catch { return null; } }, exists: (p) => fs.existsSync(p) };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// Each file of a package as installed, its size and sha512 (R.RECORD in its directory, written before the directory
// takes its name): the launchers' runner checks what runs against it (run.cjs).
const sha512 = (p) => "sha512-" + require("crypto").createHash("sha512").update(fs.readFileSync(p)).digest("base64");
function recordFiles(dir) {
  const files = {};
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name), r = rel + e.name;
      if (e.isDirectory()) walk(p, r + "/");
      else if (e.isFile() && r !== R.RECORD) files[r] = [fs.statSync(p).size, sha512(p)];
    }
  };
  walk(dir, "");
  writeJson(path.join(dir, R.RECORD), { version: 1, files });
}

// bin/ and state.json change under a lock (a directory): installs of two processes do not interleave. A host process's
// wpm names itself in it (owner: host-lock.js's "<pid>.<thread id>.<session>", the host's lockOwner()), so that another
// tells when it is gone and takes the lock over at once: one of an earlier page session (the pod disposed, or its tab
// closed, while that wpm held it: the pids count again after a reload), or one that is not running. A lock without an
// owner (a guest's wpm, an older one), or whose owner this wpm cannot judge, is taken over once 120 s old.
const OWNER = /^(\d+)\.(\d+)\.([0-9a-f]+)$/;
const lockOwner = () => { const h = globalThis[Symbol.for("webpod.host")]; const o = typeof h?.lockOwner === "function" ? h.lockOwner() : null; return OWNER.test(o ?? "") ? o : null; };
const ownerIn = (lock) => { try { return fs.readFileSync(path.join(lock, "owner"), "utf8"); } catch { return null; } };
function ownerGone(lock, me) {
  const o = OWNER.exec(ownerIn(lock) ?? ""), m = OWNER.exec(me ?? "");
  if (!o || !m) return false;
  if (o[3] !== m[3]) return true;
  if (o[1] === m[1]) return false;
  try { process.kill(Number(o[1]), 0); return false; } catch (e) { return e.code === "ESRCH"; }
}
// The lock of a gone owner removed, under <lock>.takeover (only one of those who found it gone removes it, and only while
// it is still that owner's); a takeover lock left by a process that ended inside it goes once 10 s old.
function takeOver(lock, me) {
  const t = lock + ".takeover";
  try { fs.mkdirSync(t); } catch (e) {
    if (e.code !== "EEXIST") throw e;
    try { if (Date.now() - fs.statSync(t).mtimeMs > 10e3) fs.rmdirSync(t); } catch {}
    return;
  }
  try {
    const gone = ownerIn(lock);
    if (gone !== null && ownerGone(lock, me) && ownerIn(lock) === gone) {
      fs.rmSync(path.join(lock, "owner"), { force: true });
      fs.rmdirSync(lock);
      process.stderr.write("wpm: took " + lock + " over from " + gone + ", which is gone\n");
    }
  } catch {} finally { try { fs.rmdirSync(t); } catch {} }
}
const unlock = (lock) => { fs.rmSync(path.join(lock, "owner"), { force: true }); fs.rmdirSync(lock); };
function locked(f) {
  const lock = path.join(HOME, ".lock"), me = lockOwner();
  fs.mkdirSync(HOME, { recursive: true });
  for (let waits = 0; ; ) {
    try { fs.mkdirSync(lock); break; } catch (e) {
      if (e.code !== "EEXIST") throw e;
      if (ownerGone(lock, me)) takeOver(lock, me);
      else {
        try { if (Date.now() - fs.statSync(lock).mtimeMs > 120e3) { unlock(lock); continue; } } catch {}
        if (++waits > 1200) fail(lock + " is held by another wpm" + (ownerIn(lock) ? " (" + ownerIn(lock) + ")" : "") + " (remove it if none runs)");
      }
      sleep(50);
    }
  }
  if (me) {
    try { fs.writeFileSync(path.join(lock, "owner"), me); } catch (e) { try { unlock(lock); } catch {} throw e; }
  }
  try { return f(); } finally {
    // (only its own: one taken over meanwhile is another's)
    if (ownerIn(lock) === (me ?? null)) unlock(lock);
  }
}
const state = () => { const s = readJson(STATE) ?? {}; return { version: 1, packages: s.packages ?? {}, commands: s.commands ?? {} }; };
// A package's key and directory: only of a valid name and version (a tarball's, a lock's, --lazy's: none of them is
// trusted to stay inside pkgs/ or on one line of a launcher).
const checkId = (name, version, what) => {
  if (!R.validName(name)) fail(what + ": " + JSON.stringify(name) + " is not a package name");
  if (!R.validVersion(version)) fail(what + ": " + JSON.stringify(version) + " is not a version");
};
const keyOf = (name, version) => { checkId(name, version, name + "@" + version); return name + "@" + version; };
const dirOf = (key) => { const at = key.lastIndexOf("@"); checkId(key.slice(0, at), key.slice(at + 1), key); return path.join(PKGS, key); };
const launcherOf = (cmd) => [BIN, LOW].map((d) => path.join(d, cmd)).find((p) => fs.existsSync(p)) ?? null;
const markerOf = (cmd) => { try { return R.readMarker(fs.readFileSync(launcherOf(cmd), "utf8").slice(0, 4096)); } catch { return null; } };
// The package (name) a launcher runs.
const ownerOf = (cmd) => { const m = markerOf(cmd); if (!m) return null; const rel = m.dir.replace(/^\.\.\/pkgs\//, ""), at = rel.lastIndexOf("@"); return at > 0 ? rel.slice(0, at) : null; };
const link = (cmd, key, low) => {
  const dir = low ? LOW : BIN;
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, cmd), t = p + ".tmp-" + process.pid;
  fs.writeFileSync(t, R.launcherText("../pkgs/" + key, cmd, RUNNER), { mode: 0o755 });
  fs.renameSync(t, p);
  fs.rmSync(path.join(low ? BIN : LOW, cmd), { force: true });
};
// The launchers' directories made durable (a launcher renamed to a new name is not, until the workspace's next sync: a
// page gone first would leave state.json naming a command with no launcher).
const syncBins = () => { for (const d of [BIN, LOW]) { try { const fd = fs.openSync(d, "r"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } catch {} } };
const unlink = (cmd) => { for (const d of [BIN, LOW]) fs.rmSync(path.join(d, cmd), { force: true }); };
const isLow = (s, key, cmd) => (s.packages[key]?.low ?? []).includes(cmd);
const du = (d) => { let n = 0; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); n += e.isDirectory() ? du(p) : fs.lstatSync(p).size; } return n; };
const info = (s, key) => { const p = s.packages[key]; return { ...p, default: Object.values(s.commands).includes(key) }; };

// The store's directory when the pod has one that takes packages, else null.
function store() {
  if (!STORE) return null;
  try {
    const m = JSON.parse(fs.readFileSync(path.join(STORE, ".webpod-store.json"), "utf8"));
    return m?.version === 1 && m.writable === true ? STORE : null;
  } catch {
    return null;
  }
}

// A tarball into the store: its entry's directory, or null when the store does not take it (the package needs wpm's
// own install: a recipe, dependencies), or could not (then it goes into pkgs/ as before).
function publish(dir, tgz) {
  const incoming = path.join(dir, ".incoming", process.pid + "-" + Math.random().toString(36).slice(2) + ".tgz");
  try {
    // Its last close publishes it: once it returns, the entry is there.
    fs.writeFileSync(incoming, tgz);
  } catch (e) {
    if (e.code !== "EINVAL") process.stderr.write("wpm: the tool store did not take it (" + (e.code || e.message) + "): installing it into " + PKGS + "\n");
    return null;
  }
  const hex = require("crypto").createHash("sha512").update(tgz).digest("hex");
  const entry = path.join(dir, hex);
  return fs.existsSync(path.join(entry, "package.json")) ? entry : null;
}

// One package into pkgs/: from the registry (name, spec) or a tarball (file). Returns its state entry.
async function fetchOne({ name, spec, file, integrity, force, commands, shadow }, npm) {
  let meta, tgz;
  if (file) {
    tgz = fs.readFileSync(file);
    meta = { name: path.basename(file), dist: { tarball: file, integrity: npm.sha512(tgz) } };
  } else {
    if (!force && !commands && !shadow && /^\d/.test(spec) && fs.existsSync(path.join(dirOf(keyOf(name, spec)), "package.json")) && state().packages[keyOf(name, spec)] && !state().packages[keyOf(name, spec)].lazy) return state().packages[keyOf(name, spec)];
    try { meta = await npm.metadata(name, spec); } catch (e) { fail(e instanceof npm.NotFound ? name + "@" + spec + ": not in the registry (" + REGISTRY + ")" : e.message); }
  }
  fs.mkdirSync(PKGS, { recursive: true });
  const shared = store();
  if (shared) {
    // The store's copy: its tarball checked here as for an install of our own, then published.
    if (!file) {
      if (integrity && integrity !== meta.dist?.integrity) fail(name + "@" + meta.version + ": the registry's integrity is " + meta.dist?.integrity + ", not the expected " + integrity);
      if (!/^sha512-/.test(meta.dist?.integrity ?? "")) fail(name + "@" + meta.version + ": no tarball or sha512 integrity in the registry metadata");
      tgz = await npm.get(meta.dist.tarball, "application/octet-stream");
      if (npm.sha512(tgz) !== meta.dist.integrity) fail(meta.dist.tarball + ": integrity mismatch");
    } else if (integrity && integrity !== meta.dist.integrity) fail(file + ": its integrity is " + meta.dist.integrity + ", not the expected " + integrity);
    if (tgz.length > MAX) fail((file ?? name + "@" + meta.version) + ": its tarball is more than " + MAX + " bytes");
    const entry = publish(shared, tgz);
    if (entry) return linkStored(entry, meta, { name, file, commands, shadow });
  }
  const tmp = path.join(PKGS, ".tmp-" + process.pid);
  fs.rmSync(tmp, { recursive: true, force: true });
  try {
    await npm.unpack(meta, tmp, { integrity, tgz, max: MAX });
    const pj = readJson(path.join(tmp, "package.json"));
    if (!pj?.name || !pj.version) fail(meta.dist.tarball + ": its package.json has no name or version");
    checkId(pj.name, pj.version, meta.dist.tarball);
    if (!file && (pj.name !== name || pj.version !== meta.version)) fail(meta.dist.tarball + " is " + pj.name + "@" + pj.version + ", not " + name + "@" + meta.version);
    const m = R.manifestOf(pj);
    if (!m) fail(pj.name + "@" + pj.version + " has no webpod manifest (its package.json's \"webpod\"), and wpm has no recipe for it");
    const errs = R.checkManifest(m);
    if (errs.length) fail(pj.name + "@" + pj.version + "'s webpod manifest: " + errs.join("; "));
    if (!pj.webpod) writeJson(path.join(tmp, "webpod.json"), m);
    // Dependencies the tarball does not bundle (third-party packages; ours have none): FETCH's installer, no scripts.
    if (Object.keys(pj.dependencies ?? {}).length) await npm.install(tmp);
    const key = keyOf(pj.name, pj.version), dir = dirOf(key);
    const all = Object.keys(m.commands), unknown = (commands ?? []).filter((c) => !all.includes(c));
    if (unknown.length) fail(pj.name + "@" + pj.version + " has no command " + unknown.join(", ") + " (it has " + all.join(", ") + ")");
    const cmds = commands ?? all, low = shadow ? [] : cmds.filter((c) => !R.shadows(m, c));
    // (file: the tarball it came from, for wpm repair)
    const entry = { name: pj.name, version: pj.version, integrity: meta.dist.integrity, abi: m.abi ?? null, commands: cmds, ...(low.length ? { low } : {}), size: du(tmp), ...(pj.license ? { license: pj.license } : {}), ...(m.source ? { source: m.source } : {}), ...(file ? { file } : {}), installed: new Date().toISOString() };
    recordFiles(tmp);
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(tmp, dir);
    return entry;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// A package of the store: pkgs/<name>@<version> a symbolic link to its entry (what was there before goes). Its state
// entry has the entry's name (store), which the launchers' runner downloads again if the store gave it back.
function linkStored(entry, meta, { name, file, commands, shadow }) {
  const pj = readJson(path.join(entry, "package.json"));
  if (!pj?.name || !pj.version) fail(meta.dist.tarball + ": its package.json has no name or version");
  checkId(pj.name, pj.version, meta.dist.tarball);
  if (!file && (pj.name !== name || pj.version !== meta.version)) fail(meta.dist.tarball + " is " + pj.name + "@" + pj.version + ", not " + name + "@" + meta.version);
  const m = R.manifestOf(pj);
  const errs = R.checkManifest(m);
  if (errs.length) fail(pj.name + "@" + pj.version + "'s webpod manifest: " + errs.join("; "));
  const all = Object.keys(m.commands), unknown = (commands ?? []).filter((c) => !all.includes(c));
  if (unknown.length) fail(pj.name + "@" + pj.version + " has no command " + unknown.join(", ") + " (it has " + all.join(", ") + ")");
  const cmds = commands ?? all, low = shadow ? [] : cmds.filter((c) => !R.shadows(m, c));
  const key = keyOf(pj.name, pj.version), dir = dirOf(key);
  const index = readJson(path.join(entry, ".store.json"));
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const t = dir + ".tmp-" + process.pid;
  fs.rmSync(t, { recursive: true, force: true });
  fs.symlinkSync(entry, t);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.renameSync(t, dir);
  return { name: pj.name, version: pj.version, integrity: meta.dist.integrity, abi: m.abi ?? null, commands: cmds, ...(low.length ? { low } : {}), size: Number(index?.bytes) || 0, ...(pj.license ? { license: pj.license } : {}), ...(m.source ? { source: m.source } : {}), ...(file ? { file } : {}), store: path.basename(entry), installed: new Date().toISOString() };
}

// Records an installed (or lazy) package; links its commands when asked (an explicit install) or when none does yet.
function record(entry, { makeDefault, force }) {
  return locked(() => {
    const s = state(), key = keyOf(entry.name, entry.version);
    for (const cmd of entry.commands) {
      const owner = ownerOf(cmd) ?? (s.commands[cmd] ? s.packages[s.commands[cmd]]?.name : null);
      if (owner && owner !== entry.name && !force) fail("command " + cmd + " is " + owner + "'s; wpm install --force " + entry.name + " takes it");
    }
    // A version installed again (--commands, --shadow) keeps the launchers it has.
    const prev = s.packages[key], kept = prev && !prev.lazy ? prev.commands.filter((c) => s.commands[c] === key && !entry.commands.includes(c)) : [];
    const linked = entry.commands;
    if (kept.length) {
      const low = [...(entry.low ?? []), ...kept.filter((c) => (prev.low ?? []).includes(c))];
      entry = { ...entry, commands: [...kept, ...entry.commands], ...(low.length ? { low } : {}) };
    }
    s.packages[key] = entry;
    let relinked = false;
    for (const cmd of linked) {
      if (!makeDefault && s.commands[cmd] && s.packages[s.commands[cmd]] && launcherOf(cmd)) continue;
      s.commands[cmd] = key;
      link(cmd, key, (entry.low ?? []).includes(cmd));
      relinked = true;
    }
    if (relinked) syncBins();
    writeJson(STATE, s);
    return info(s, key);
  });
}

function save(entry, typed, cwd) {
  const lock = R.projectLock(cwd, fsView);
  const file = lock?.path ?? path.join(cwd, ".webpod", "tools.json");
  const doc = readJson(file) ?? {};
  doc.tools ??= {};
  const key = Object.keys(doc.tools).find((k) => R.packageName(k) === entry.name) ?? (R.packageName(typed) === entry.name ? typed : entry.name);
  doc.tools[key] = { version: entry.version, integrity: entry.integrity };
  writeJson(file, doc);
}

async function install(specs, o) {
  const npm = npmLib(require, REGISTRY);
  const cwd = process.cwd();
  if (o.lazy) {
    let list;
    try { list = JSON.parse(o.lazy); } catch { fail("--lazy: not JSON"); }
    const out = [];
    for (const t of Array.isArray(list) ? list : []) {
      if (!R.validName(t?.name) || !R.validVersion(t.version) || !/^sha512-[A-Za-z0-9+/=]+$/.test(t.integrity ?? "") || !Array.isArray(t.commands) || !t.commands.every((c) => R.COMMAND.test(c) && !R.RESERVED.includes(c))) fail("--lazy: each tool is { name, version, integrity (sha512-...), commands }");
      const key = keyOf(t.name, t.version), had = state().packages[key];
      if (had && fs.existsSync(path.join(dirOf(key), "package.json"))) { out.push(locked(() => info(state(), key))); continue; }
      const low = Array.isArray(t.low) ? t.low.filter((c) => t.commands.includes(c)) : [];
      out.push(record({ name: t.name, version: t.version, integrity: t.integrity, abi: null, commands: t.commands, ...(low.length ? { low } : {}), size: 0, lazy: t.integrity }, { makeDefault: false, force: o.force }));
    }
    return out;
  }
  let todo;
  if (!specs.length) {
    const lock = R.projectLock(cwd, fsView);
    if (!lock) fail("no spec, and no .webpod/tools.json from " + cwd + " up");
    todo = Object.entries(lock.tools).map(([k, v]) => ({ name: R.packageName(k), spec: typeof v === "string" ? v : v?.version, integrity: v?.integrity, typed: k }));
    for (const t of todo) if (!R.validName(t.name) || !R.validVersion(t.spec)) fail(lock.path + ": " + JSON.stringify(t.typed) + " is not a package name with a version");
  } else {
    if ((o.integrity || o.commands) && specs.length !== 1) fail((o.integrity ? "--integrity" : "--commands") + " is for one spec");
    todo = specs.map((s) => {
      const file = /\.(tgz|tar\.gz)$/.test(s) && (s.includes("/") || fs.existsSync(s)) ? path.resolve(s) : null;
      if (file) return { file, typed: s, makeDefault: true };
      const { name, spec, typed, error } = R.parseSpec(s);
      if (error) fail(error);
      // A name alone: the version the project pins (and its integrity), else the latest; a version or a tag: that one.
      const pin = R.pinOf(R.projectLock(cwd, fsView), name);
      const version = s === typed && pin ? pin.version : spec;
      return { name, spec: version, typed, integrity: o.integrity ?? (pin && version === pin.version ? pin.integrity : undefined), makeDefault: true };
    });
  }
  const out = [];
  for (const t of todo) {
    const entry = await fetchOne({ ...t, force: o.force, commands: o.commands, shadow: o.shadow }, npm);
    const key = keyOf(entry.name, entry.version), known = !!state().packages[key];
    let done;
    try { done = record(entry, { makeDefault: t.makeDefault ?? false, force: o.force }); }
    catch (e) { if (!known) fs.rmSync(dirOf(key), { recursive: true, force: true }); throw e; }
    if (o.save) save(entry, t.typed, cwd);
    out.push(done);
  }
  return out;
}

// A package whose files do not match its record (run.cjs): downloaded again into place as it was installed (its
// version's tarball from the registry, or the file it came from, its integrity checked), its launchers and state as
// they are.
async function repair(keys) {
  if (keys.length !== 1) fail("wpm repair <name@version>");
  const entry = state().packages[keys[0]];
  if (!entry || entry.lazy) fail(keys[0] + " is not installed");
  if (entry.file && !fs.existsSync(entry.file)) fail(keys[0] + " was installed from " + entry.file + ", which is not there any more");
  await fetchOne({ name: entry.name, spec: entry.version, file: entry.file, integrity: entry.integrity, force: true, commands: entry.commands }, npmLib(require, REGISTRY));
  return [keys[0]];
}

function remove(names) {
  if (!names.length) fail("wpm remove <name|command|name@version>...");
  return locked(() => {
    const s = state(), gone = [];
    for (const n of names) {
      let keys = Object.keys(s.packages).filter((k) => k === n);
      if (!keys.length) keys = Object.keys(s.packages).filter((k) => s.packages[k].name === R.packageName(n) || s.packages[k].name === n);
      if (!keys.length && s.commands[n]) keys = Object.keys(s.packages).filter((k) => s.packages[k].name === s.packages[s.commands[n]]?.name);
      if (!keys.length) fail(n + " is not installed");
      for (const k of keys) { fs.rmSync(dirOf(k), { recursive: true, force: true }); gone.push(k); delete s.packages[k]; }
    }
    // The commands of what went: another version of the same package, the latest installed, else no launcher.
    for (const [cmd, key] of Object.entries(s.commands)) {
      if (s.packages[key]) continue;
      const name = key.slice(0, key.lastIndexOf("@"));
      const next = Object.keys(s.packages).filter((k) => s.packages[k].name === name && s.packages[k].commands.includes(cmd)).sort((a, b) => String(s.packages[b].installed).localeCompare(String(s.packages[a].installed)))[0];
      if (next) { s.commands[cmd] = next; link(cmd, next, isLow(s, next, cmd)); }
      else { delete s.commands[cmd]; if (ownerOf(cmd) === name) unlink(cmd); }
    }
    writeJson(STATE, s);
    return gone;
  });
}

function which(cmd) {
  const launcher = cmd && launcherOf(cmd);
  if (!cmd || !markerOf(cmd)) fail((cmd ?? "wpm which <command>") + (cmd ? ": no tool command" : ""));
  const plan = R.resolveTool({ launcher, command: cmd, args: [], env: process.env, cwd: process.cwd() }, fsView);
  return { command: cmd, launcher, package: plan.pkg?.name ?? null, version: plan.pkg?.version ?? null, abi: plan.abi, file: plan.file, installed: !plan.missing, ...(plan.pinnedBy ? { pinnedBy: plan.pinnedBy } : {}), ...(plan.error && !plan.missing ? { error: plan.error.message } : {}) };
}

const human = {
  install: (r) => r.map((p) => (p.lazy ? "registered " : "installed ") + p.name + "@" + p.version + ": " + p.commands.join(", ")).join("\n"),
  list: (r) => r.length ? r.map((p) => p.name + "@" + p.version + (p.lazy ? " (not downloaded yet)" : "") + "  " + p.commands.map((c) => ((p.low ?? []).includes(c) ? c + " (after the image's)" : c)).join(", ") + (p.default ? "" : "  (not the default)") + (p.license ? "  " + p.license : "") + (p.source ? "  source " + p.source : "")).join("\n") : "no tools in " + HOME + " (with hostExec, node-fast's $HOME is a host share: a pod booted without it has another $HOME)",
  remove: (r) => r.map((k) => "removed " + k).join("\n"),
  repair: (r) => r.map((k) => "repaired " + k).join("\n"),
  // The launcher first: what to run (the file is a WebAssembly module or a node program, which a shell does not run).
  which: (r) => r.command + ": " + r.launcher + " runs " + r.package + "@" + r.version + " (" + r.abi + ") " + (r.file ?? "") + (r.installed ? "" : " (not installed)") + (r.pinnedBy ? " (pinned by " + r.pinnedBy + ")" : "") + (r.error ? "\n" + r.error : ""),
};

// A host process whose $HOME is read-only (hostExec with the node image: no host shares) has none of wpm's packages,
// which are the guest's: wpm runs there instead (WEBPOD_NODE=guest, a host process's child in the guest), and the
// tools it installs run there too.
function inGuest(op, argv) {
  if (!globalThis[Symbol.for("webpod.host")] || !["install", "i", "add", "list", "ls", "remove", "rm", "uninstall", "which", "repair"].includes(op)) return false;
  try {
    fs.mkdirSync(HOME, { recursive: true });
    return false;
  } catch (e) {
    if (e.code !== "EROFS") throw e;
  }
  const r = require("child_process").spawnSync(process.execPath, [__filename, ...argv], { stdio: "inherit", env: { ...process.env, WEBPOD_NODE: "guest" } });
  process.exitCode = r.status ?? 1;
  return true;
}

const USAGE = "usage: wpm install [<spec>...] [--save] [--force] [--shadow] [--commands a,b] [--integrity <sha512>] | wpm install --lazy <json>\n" +
  "       wpm list | wpm remove <name|command|name@version>... | wpm which <command> | wpm repair <name@version>    (--json: machine-readable)\n";

async function main(argv) {
  if (argv[0] === "--version" || argv[0] === "-v" || argv[0] === "version") { process.stdout.write(readJson(path.join(__dirname, "..", "package.json"))?.version + "\n"); return; }
  if (!argv.length || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") { process.stdout.write(USAGE); return; }
  const o = { json: false, save: false, force: false, quiet: false, shadow: false, integrity: undefined, lazy: undefined, commands: undefined };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json") o.json = true;
    else if (a === "--save" || a === "-S") o.save = true;
    else if (a === "--force" || a === "-f") o.force = true;
    else if (a === "--quiet" || a === "-q") o.quiet = true;
    else if (a === "--shadow") o.shadow = true;
    else if (a === "--commands") { if (i + 1 >= argv.length) fail(a + " needs a value"); o.commands = argv[++i].split(",").filter(Boolean); }
    else if (a === "--integrity" || a === "--lazy") { if (i + 1 >= argv.length) fail(a + " needs a value"); o[a.slice(2)] = argv[++i]; }
    else if (a.startsWith("-") && a !== "-") fail("unknown option " + a);
    else rest.push(a);
  }
  const [op, ...args] = rest;
  if (inGuest(op, argv)) return;
  let r;
  if (op === "install" || op === "i" || op === "add") r = await install(args, o);
  else if (op === "list" || op === "ls") { const s = state(); r = Object.keys(s.packages).sort().map((k) => info(s, k)); }
  else if (op === "remove" || op === "rm" || op === "uninstall") r = remove(args);
  else if (op === "which") r = which(args[0]);
  else if (op === "repair") r = await repair(args);
  else { process.stderr.write(USAGE); process.exitCode = 2; return; }
  if (o.json) process.stdout.write(JSON.stringify({ [op === "i" || op === "add" ? "install" : op === "ls" ? "list" : op === "rm" || op === "uninstall" ? "remove" : op]: r }) + "\n");
  else if (!o.quiet) { const k = op === "i" || op === "add" ? "install" : op === "ls" ? "list" : op === "rm" || op === "uninstall" ? "remove" : op; const t = human[k](r); if (t) process.stdout.write(t + "\n"); }
}

const json = process.argv.includes("--json");
main(process.argv.slice(2)).catch((e) => {
  const message = e instanceof Fail ? e.message : (e && e.message) || String(e);
  if (json) process.stdout.write(JSON.stringify({ error: { message } }) + "\n");
  process.stderr.write("wpm: " + message + "\n");
  process.exitCode = 1;
});
