// The read-only tree (src/ro-tree.js): the image's platform files under the tree's own entries, and files put
// over them all as a process starts (add: the start message's rootFiles).
import assert from "node:assert/strict";
import { test } from "node:test";
import { roTree } from "../src/ro-tree.js";
import { GUEST_FILES } from "../src/guest-files.js";

const td = new TextDecoder(), te = new TextEncoder();
// A tree in ro-tree.js's format: [u32 path length][path][u32 mode][u32 data length][data].
const pack = (entries) => {
  const parts = entries.map(([p, mode, data]) => { const pb = te.encode(p), db = te.encode(data), b = new Uint8Array(12 + pb.length + db.length), v = new DataView(b.buffer); v.setUint32(0, pb.length, true); b.set(pb, 4); v.setUint32(4 + pb.length, mode, true); v.setUint32(8 + pb.length, db.length, true); b.set(db, 12 + pb.length); return b; });
  const out = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let o = 0;
  for (const b of parts) { out.set(b, o); o += b.length; }
  return out.buffer;
};
const read = (t, p) => { const fd = t.open(p, 0); try { return td.decode(t.readAll(fd)); } finally { t.close(fd); } };
const text = (p) => { const f = GUEST_FILES.find((x) => x.path === p); return f.data; };

test("the image's /etc/alpine-release and /etc/os-release (a link, as in the image), without a tree too", () => {
  for (const buf of [null, pack([["/usr/local/lib/node_modules/npm/package.json", 0o100644, "{}"]])]) {
    const t = roTree(buf, { execPath: "/usr/local/bin/node" });
    assert.match(read(t, "/etc/alpine-release"), /^\d+\.\d+\.\d+\n$/);
    assert.equal(read(t, "/etc/alpine-release"), text("/etc/alpine-release"));
    assert.equal(t.readlink("/etc/os-release"), "../usr/lib/os-release");
    assert.match(read(t, "/usr/lib/os-release"), /^ID=alpine$/m);
    assert.deepEqual(t.readdir("/etc"), [["alpine-release", "file"], ["os-release", "link"]]);
    // a link is followed through the mount table (MountVfs starts over at its target)
    assert.throws(() => t.stat("/etc/os-release", true), (e) => e.constructor.name === "P9Escape" && e.path === "/usr/lib/os-release");
    assert.equal(t.stat("/etc/os-release", false).mode & 0o170000, 0o120000);
    assert.throws(() => t.open("/etc/alpine-release", 1), (e) => e.code === "EROFS");
    // OpenSSL's libraries by name only: links to /.webpod/guest-only, which is not there
    const ssl = t.readdir("/usr/lib").filter(([n]) => /^lib(?:ssl|crypto)\.so\./.test(n));
    assert.ok(ssl.length >= 2 && ssl.every(([, type]) => type === "link"), JSON.stringify(ssl));
    for (const [n] of ssl) assert.equal(t.readlink("/usr/lib/" + n), "/.webpod/guest-only/usr/lib/" + n);
    assert.throws(() => t.stat("/.webpod/guest-only/usr/lib/" + ssl[0][0], true), (e) => e.code === "ENOENT");
  }
});

test("the tree's entries over the image's, rootFiles over both", () => {
  const t = roTree(pack([["/etc/alpine-release", 0o100644, "tree\n"]]), { execPath: "/usr/local/bin/node" });
  assert.equal(read(t, "/etc/alpine-release"), "tree\n");
  t.add([{ path: "/etc/alpine-release", mode: 0o100644, data: "start\n" }, { path: "/etc/webpod/pod-ca.pem", mode: 0o100644, data: te.encode("-----BEGIN CERTIFICATE-----\n") }]);
  assert.equal(read(t, "/etc/alpine-release"), "start\n");
  assert.equal(read(t, "/etc/webpod/pod-ca.pem"), "-----BEGIN CERTIFICATE-----\n");
  assert.deepEqual(t.readdir("/etc/webpod"), [["pod-ca.pem", "file"]]);
});

test("trees added over the first one: their entries over the ones before, the directories of all together", () => {
  const t = roTree(pack([["/usr/local/lib/node_modules/npm/package.json", 0o100644, "npm"], ["/opt/a/x.js", 0o100644, "first"]]), { execPath: "/usr/local/bin/node" });
  const shared = (entries) => { const b = pack(entries), s = new SharedArrayBuffer(b.byteLength); new Uint8Array(s).set(new Uint8Array(b)); return s; };
  t.addTree(shared([["/opt/a/x.js", 0o100644, "second"], ["/opt/b/y.js", 0o100755, "y"], ["/opt/b/link", 0o120777, "y.js"]]));
  assert.equal(read(t, "/opt/a/x.js"), "second");
  assert.equal(read(t, "/usr/local/lib/node_modules/npm/package.json"), "npm");
  assert.deepEqual(t.readdir("/opt").sort(), [["a", "dir"], ["b", "dir"]]);
  assert.equal(t.stat("/opt/b/y.js", true).mode & 0o777, 0o755);
  assert.equal(t.readlink("/opt/b/link"), "y.js");
  // (a shared tree's data is copied out: TextDecoder takes no shared view)
  const fd = t.open("/opt/b/y.js", 0);
  assert.ok(!(t.readAll(fd).buffer instanceof SharedArrayBuffer));
  t.close(fd);
  // rootFiles at a start go over every tree
  t.add([{ path: "/opt/a/x.js", mode: 0o100644, data: "root" }]);
  assert.equal(read(t, "/opt/a/x.js"), "root");
});

test("the directories on the way to the mount points, as Linux has them under its mounts", () => {
  const t = roTree(null, { execPath: "/usr/local/bin/node" });
  assert.throws(() => t.stat("/run", false), (e) => e.code === "ENOENT");
  t.addMountPoints(["/run/webpod/tools", "/workspace", "/"]);
  for (const p of ["/run", "/run/webpod"]) assert.ok(t.stat(p, false).isDir, p);
  assert.equal(t.realpath("/run/webpod"), "/run/webpod");
  assert.deepEqual(t.readdir("/run"), [["webpod", "dir"]]);
  assert.ok(t.readdir("/").some(([n, type]) => n === "run" && type === "dir"));
  // the mount points themselves are their mounts'
  assert.throws(() => t.stat("/run/webpod/tools", false), (e) => e.code === "ENOENT");
  assert.throws(() => t.mkdir("/run/x"), (e) => e.code === "EROFS");
});

test("a link to a directory, on the way of a path (a package's copy linked to another one's)", () => {
  const t = roTree(pack([["/opt/m/node_modules/a/node_modules/zod/package.json", 0o100644, "{}"], ["/opt/m/node_modules/b/node_modules/zod", 0o120777, "../../a/node_modules/zod"], ["/opt/m/abs", 0o120777, "/opt/m/node_modules/a"]]), { execPath: "/usr/local/bin/node" });
  const escapes = (f, to) => assert.throws(f, (e) => e.constructor.name === "P9Escape" && e.path === to);
  const into = "/opt/m/node_modules/a/node_modules/zod";
  // below the link: its target's, the rest of the path after it
  escapes(() => t.stat("/opt/m/node_modules/b/node_modules/zod/package.json", true), into + "/package.json");
  escapes(() => t.stat("/opt/m/node_modules/b/node_modules/zod/package.json", false), into + "/package.json");
  escapes(() => t.open("/opt/m/node_modules/b/node_modules/zod/package.json", 0), into + "/package.json");
  escapes(() => t.stat("/opt/m/node_modules/b/node_modules/zod/missing.js", true), into + "/missing.js");
  escapes(() => t.realpath("/opt/m/abs/node_modules"), "/opt/m/node_modules/a/node_modules");
  escapes(() => t.mkdir("/opt/m/abs/x"), "/opt/m/node_modules/a/x");
  // the link itself: listed, followed when read as a directory
  escapes(() => t.readdir("/opt/m/node_modules/b/node_modules/zod"), into);
  assert.equal(t.readlink("/opt/m/node_modules/b/node_modules/zod"), "../../a/node_modules/zod");
  assert.equal(t.stat("/opt/m/node_modules/b/node_modules/zod", false).mode & 0o170000, 0o120000);
  // not below a link: as before
  assert.throws(() => t.stat("/opt/m/node_modules/b/missing", true), (e) => e.code === "ENOENT");
  assert.equal(read(t, into + "/package.json"), "{}");
});
