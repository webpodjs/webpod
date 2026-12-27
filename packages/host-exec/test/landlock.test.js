// landlock-run for host processes (src/landlock.js): the launcher's arguments, and a MountVfs confined to its rules,
// on p9-mem.js's tree (the browser tests' 9P server).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { A, PROBE, confine, landlockRun, rightsAt } from "../src/landlock.js";
import { MountVfs, P9Vfs } from "../src/p9-vfs.js";
import { route, vfsRouteFs } from "../src/spawn-route.js";

const built = existsSync(new URL("../dist/abi/index.js", import.meta.url));
globalThis.self ??= {};
const { session } = built ? await import("./p9-mem.js") : {};
const skip = !built && "dist/ is not built";
const ERR = { 2: "ENOENT", 9: "EBADF", 13: "EACCES", 17: "EEXIST", 20: "ENOTDIR", 21: "EISDIR", 39: "ENOTEMPTY" };
const O = { WRONLY: 1, CREAT: 0o100, TRUNC: 0o1000 };
const W = "/workspace/ll";
const LAUNCHER = W + "/node_modules/@deepseek-ai/node-addon-system-linux-x64/bin/landlock-run";
const te = new TextEncoder(), td = new TextDecoder();

/** A MountVfs of one P9Vfs at /workspace, with W's tree: ro/f, rw/, symlinks out of and into rw. */
function tree() {
  const serve = session(() => {}, () => {});
  const v = new P9Vfs({ call: (msg) => serve(msg.slice()).slice(), prefix: "/workspace", errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), msize: 65536 });
  const mv = new MountVfs([{ prefix: "/workspace", vfs: v }]);
  for (const d of [W, W + "/ro", W + "/rw", W + "/rw/sub"]) { try { mv.mkdir(d, 0o755); } catch (e) { if (e.code !== "EEXIST") throw e; } }
  write(mv, W + "/ro/f", "ro");
  write(mv, W + "/rw/g", "rw");
  for (const [target, p] of [[W + "/ro", W + "/rw/out"], ["../ro", W + "/rw/rel"], ["../rw", W + "/ro/in"]]) { try { mv.symlink(target, p); } catch (e) { if (e.code !== "EEXIST") throw e; } }
  return mv;
}
const write = (v, p, text, flags = O.WRONLY | O.CREAT | O.TRUNC) => { const fd = v.open(p, flags, 0o644); try { v.write(fd, te.encode(text), 0, text.length, 0); } finally { v.close(fd); } };
const read = (v, p) => { const fd = v.open(p, 0); try { return td.decode(v.readAll(fd)); } finally { v.close(fd); } };
const eacces = (f) => assert.throws(f, (e) => e?.code === "EACCES" && e.errno === -13);
/** mv confined to landlock-run's args (each a layer: [--ro|--rw, path]...). */
const confined = (mv, ...layers) => confine(mv, layers.map((args) => { const r = landlockRun(LAUNCHER, LAUNCHER, ["landlock-run", ...args, "--", "true"], vfsRouteFs(mv)); assert.ok(r.layer, JSON.stringify(r)); return r.layer; }));

test("landlock-run's arguments: --probe, usage, grants", { skip }, () => {
  const mv = tree(), fs = vfsRouteFs(mv);
  assert.equal(landlockRun("/usr/bin/true", "/usr/bin/true", ["true"], fs), null);
  assert.deepEqual(landlockRun(LAUNCHER, LAUNCHER, ["landlock-run", "--probe"], fs).answer, { code: 0, stdout: PROBE });
  for (const args of [[], ["--ro", W], ["--ro", W, "--"], ["--rx", W, "--", "true"], ["--ro"], ["--probe", "--", "true"]]) {
    const a = landlockRun(LAUNCHER, LAUNCHER, ["landlock-run", ...args], fs).answer;
    assert.equal(a.code, 125, args.join(" "));
    assert.match(a.stderr, /^landlock-run: /);
  }
  assert.match(landlockRun(LAUNCHER, LAUNCHER, ["landlock-run", "--rw", W + "/none", "--", "true"], fs).answer.stderr, /^landlock-run: cannot open .*\/none/);
  const r = landlockRun(LAUNCHER, LAUNCHER, ["landlock-run", "--ro", W, "--rw", W + "/rw/out", "--rw", W + "/ro/f", "--", "sh", "-c", "x"], fs);
  assert.deepEqual(r.argv, ["sh", "-c", "x"]);
  assert.equal(r.layer.launcher, LAUNCHER);
  // (a grant's path resolved; a file's rule has a file's rights only)
  assert.deepEqual(r.layer.rules.map((x) => [x.path, x.dir, x.rw]), [[W, true, false], [W + "/ro", true, true], [W + "/ro/f", false, true]]);
  assert.equal(r.layer.rules[2].rights & A.REMOVE_FILE, 0);
  assert.equal(rightsAt(r.layer, W + "/x") & A.WRITE_FILE, 0);
  assert.equal(rightsAt(r.layer, W + "/ro/x") & A.WRITE_FILE, A.WRITE_FILE);
  assert.equal(rightsAt(r.layer, W + "/rox") & A.WRITE_FILE, 0);
});

test("a confined VFS: reads where granted, writes in --rw only", { skip }, () => {
  const mv = confined(tree(), ["--ro", "/workspace", "--rw", W + "/rw"]);
  assert.equal(read(mv, W + "/ro/f"), "ro");
  assert.ok(mv.readdir(W + "/ro").some((e) => e[0] === "f"));
  write(mv, W + "/rw/a", "a");
  assert.equal(read(mv, W + "/rw/a"), "a");
  write(mv, W + "/rw/g", "g");
  eacces(() => write(mv, W + "/ro/f", "x"));
  eacces(() => write(mv, W + "/ro/new", "x"));
  eacces(() => mv.mkdir(W + "/ro/d", 0o755));
  eacces(() => mv.unlink(W + "/ro/f"));
  eacces(() => mv.symlink("x", W + "/ro/s"));
  eacces(() => mv.rename(W + "/rw/a", W + "/ro/a"));
  eacces(() => mv.rename(W + "/ro/f", W + "/rw/f"));
  // (rmdir of the granted directory itself: a right of its parent's)
  eacces(() => mv.rmdir(W + "/rw"));
  mv.mkdir(W + "/rw/d", 0o755);
  mv.rename(W + "/rw/a", W + "/rw/d/a");
  mv.symlink("a", W + "/rw/d/s");
  mv.unlink(W + "/rw/d/s");
  mv.unlink(W + "/rw/d/a");
  mv.rmdir(W + "/rw/d");
  // Linux's own errors first: an existing name, a missing one
  assert.throws(() => mv.mkdir(W + "/ro", 0o755), { code: "EEXIST" });
  assert.throws(() => mv.unlink(W + "/ro/none"), { code: "ENOENT" });
  assert.throws(() => mv.open(W + "/ro/none", 1), { code: "ENOENT" });
  // metadata is not governed
  mv.chmod(W + "/ro/f", 0o600);
  assert.ok(mv.stat(W + "/ro/f", true));
});

test("a confined VFS: the path as the access resolves it (symlinks out of and into a grant)", { skip }, () => {
  const mv = confined(tree(), ["--ro", "/workspace", "--rw", W + "/rw"]);
  eacces(() => write(mv, W + "/rw/out/x", "x"));
  eacces(() => write(mv, W + "/rw/rel/x", "x"));
  eacces(() => write(mv, W + "/rw/out/f", "x"));
  write(mv, W + "/ro/in/y", "y");
  assert.equal(read(mv, W + "/rw/y"), "y");
  // (the link itself is in rw: removing it is allowed, not what it points to)
  mv.unlink(W + "/rw/y");
});

test("a confined VFS: layers stack, file rules", { skip }, () => {
  const mv = confined(tree(), ["--ro", "/workspace", "--rw", W + "/rw"], ["--ro", "/workspace", "--rw", W + "/rw/sub", "--rw", W + "/ro/f"]);
  eacces(() => write(mv, W + "/rw/g", "x"));
  write(mv, W + "/rw/sub/z", "z");
  // (a file rule of the second layer: the first does not grant f)
  eacces(() => write(mv, W + "/ro/f", "x"));
  const one = confined(tree(), ["--ro", "/workspace", "--rw", W + "/ro/f"]);
  write(one, W + "/ro/f", "f");
  eacces(() => one.unlink(W + "/ro/f"));
  eacces(() => write(one, W + "/ro/g", "g"));
  // nothing granted: nothing read either
  const none = confined(tree(), ["--ro", W + "/rw"]);
  eacces(() => read(none, W + "/ro/f"));
  eacces(() => none.readdir(W + "/ro"));
  assert.equal(read(none, W + "/rw/g"), "rw");
  eacces(() => none.landlock.exec(W + "/ro/f"));
});

test("a confined VFS: a link to nothing that a create follows, relative grants, another process's fds", { skip }, () => {
  const mv = tree();
  try { mv.symlink(W + "/ro/made", W + "/rw/dangling"); } catch (e) { if (e.code !== "EEXIST") throw e; }
  const fs = vfsRouteFs(mv);
  const r = landlockRun(LAUNCHER, LAUNCHER, ["landlock-run", "--ro", "/workspace", "--rw", "rw", "--", "true"], fs, W);
  assert.deepEqual(r.layer.rules.map((x) => x.path), ["/workspace", W + "/rw"]);
  confine(mv, [r.layer], 7);
  // (the file a create through the link would make is in ro/)
  eacces(() => write(mv, W + "/rw/dangling", "x"));
  assert.throws(() => mv.stat(W + "/ro/made", true), { code: "ENOENT" });
  // /proc/<pid>/fd: this process's is its own fds (no mount here: ENOENT), another's a path that is not granted
  assert.throws(() => mv.open("/proc/7/fd/1", 0o101), (e) => e?.code !== "EACCES");
  eacces(() => mv.open("/proc/8/fd/1", 0o101));
});

test("route: landlock-run's command with its layer, its probe answered, a guest command under the launcher", () => {
  const ELF = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0]);
  const files = { [LAUNCHER]: ELF, "/usr/local/bin/node": ELF };
  const fs = {
    kind: (p) => (p in files ? "file" : p === "/" || p === W ? "dir" : null),
    head: (p) => files[p] ?? null, text: () => null, realpath: (p) => (p in files || p === "/" || p === W ? p : null), size: () => 0,
  };
  const o = { fs, execPath: "/usr/local/bin/node", wasm: { has: () => false }, wasi: true };
  const at = (args) => route({ file: LAUNCHER, args: ["landlock-run", ...args], env: { PATH: "/usr/local/bin:/usr/bin" }, cwd: W }, o);
  assert.deepEqual(at(["--probe"]), { kind: "answer", file: LAUNCHER, argv: ["landlock-run", "--probe"], code: 0, stdout: PROBE, via: "landlock-run" });
  assert.equal(at(["--ro"]).code, 125);
  const n = at(["--ro", "/", "--rw", W, "--", "node", "x.js"]);
  assert.equal(n.kind, "node");
  assert.deepEqual(n.argv, ["/usr/local/bin/node", "x.js"]);
  assert.deepEqual(n.landlock.map((l) => l.rules.map((x) => [x.path, x.rw])), [[["/", false], [W, true]]]);
  // landlock-run of landlock-run: two layers, the outer first
  const two = at(["--ro", "/", "--", LAUNCHER, "--ro", "/", "--rw", W, "--", "node", "x.js"]);
  assert.deepEqual(two.landlock.map((l) => l.rules.length), [1, 2]);
  // (the inner launcher's layer lets it execute nothing of /usr: the outer's answer is its failure)
  assert.equal(at(["--ro", "/", "--", LAUNCHER, "--rw", W, "--", "node", "x.js"]).code, 125);
  // (a command the host does not have: the launcher itself, in the guest)
  // (a command its layer does not let it execute: the launcher's execvp fails)
  const denied = at(["--ro", W, "--", "node", "x.js"]);
  assert.equal(denied.code, 125);
  assert.match(denied.stderr, /^landlock-run: execvp node: Permission denied/);
  assert.equal(n.landlockExec, "/usr/local/bin/node");
  const g = at(["--ro", "/", "--", "make"]);
  assert.equal(g.kind, "guest");
  assert.deepEqual(g.argv, ["landlock-run", "--ro", "/", "--", "make"]);
  assert.equal(g.env.WEBPOD_NODE, "guest");
});
