// sync(2), syncfs(2) and a directory's fsync of host processes (src/p9-vfs.js, src/wasi-vfs.js, src/wasi-preview1.js):
// a Tfsync on the mount's root with FSYNC_SYNCFS (0x2) in its datasync word, which the FS Worker takes for a sync of
// the whole store (docs/design/workspace-fs.md), and a Tfsync with 0 on a directory's fid.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { MountVfs, P9Vfs } from "../src/p9-vfs.js";
import { createWasi } from "../src/wasi-preview1.js";
import { wasiFs } from "../src/wasi-vfs.js";

// p9-mem.js is the browser tests' server Worker (it imports dist/abi).
const built = existsSync(new URL("../dist/abi/index.js", import.meta.url));
globalThis.self ??= {};
const { session } = built ? await import("./p9-mem.js") : {};
const skip = !built && "dist/ is not built";
const ERR = { 2: "ENOENT", 9: "EBADF", 17: "EEXIST", 20: "ENOTDIR", 21: "EISDIR", 28: "ENOSPC" };
const FSYNC = 50, LOPEN = 12, LERROR = 6;

/** A P9Vfs at prefix (p9-mem.js's sessions share one tree); sent: [type, fid, datasync] of its Tfsyncs (and its Tlopens' fids); full: Tfsync fails with ENOSPC. */
function mount(prefix, opts = {}) {
  const serve = session(() => {}, () => {});
  const sent = [];
  const call = (msg) => {
    msg = msg.slice();
    const dv = new DataView(msg.buffer);
    if (msg[4] === FSYNC) {
      sent.push(["fsync", dv.getUint32(7, true), dv.getUint32(11, true)]);
      if (opts.full) {
        const r = new Uint8Array(11);
        new DataView(r.buffer).setUint32(0, 11, true);
        r[4] = LERROR + 1;
        r.set(msg.subarray(5, 7), 5);
        new DataView(r.buffer).setUint32(7, 28, true);
        return r;
      }
    }
    if (msg[4] === LOPEN) sent.push(["lopen", dv.getUint32(7, true)]);
    return serve(msg).slice();
  };
  const vfs = new P9Vfs({ call, prefix, errname: (e) => ERR[e], creds: () => ({ uid: 0, gid: 0, umask: 0o22 }), msize: 65536 });
  return { vfs, sent, prefix };
}
const syncs = (m) => m.sent.filter((s) => s[0] === "fsync");

test("syncfs: one Tfsync on the mount's root fid with FSYNC_SYNCFS", { skip }, () => {
  const m = mount("/workspace");
  m.vfs.syncfs();
  assert.deepEqual(syncs(m), [["fsync", m.vfs.root, 2]]);
});

test("the mount table: sync() syncs every 9P mount, syncfs(path) the one path is on; the others have nothing to sync", { skip }, () => {
  const ws = mount("/workspace"), home = mount("/root");
  const ro = { stat: () => ({ isDir: true }), realpath: (p) => p };
  const t = new MountVfs([{ prefix: "/workspace", vfs: ws.vfs }, { prefix: "/root", vfs: home.vfs }, { prefix: "/", vfs: ro }]);
  t.sync();
  assert.deepEqual([syncs(ws), syncs(home)], [[["fsync", ws.vfs.root, 2]], [["fsync", home.vfs.root, 2]]]);
  ws.vfs.mkdir("/workspace/sync-d");
  t.syncfs("/workspace/sync-d");
  assert.equal(syncs(ws).length, 2);
  assert.equal(syncs(home).length, 1);
  t.syncfs("/usr");
  assert.deepEqual([syncs(ws).length, syncs(home).length], [2, 1]);
  assert.throws(() => t.syncfs("/workspace/missing"), { code: "ENOENT" });
});

test("sync(): a store that cannot be synced (a full origin) is ENOSPC, after the others were synced", { skip }, () => {
  const ws = mount("/workspace", { full: true }), home = mount("/root");
  const t = new MountVfs([{ prefix: "/workspace", vfs: ws.vfs }, { prefix: "/root", vfs: home.vfs }]);
  assert.throws(() => t.sync(), { code: "ENOSPC" });
  assert.equal(syncs(home).length, 1);
  assert.throws(() => t.syncfs("/workspace"), { code: "ENOSPC" });
});

test("a WASI program's fd_sync of a directory: a Tfsync on that directory's fid, as of a file", { skip }, () => {
  const ws = mount("/workspace");
  ws.vfs.mkdir("/workspace/fsync-d");
  wasiFs(new MountVfs([{ prefix: "/workspace", vfs: ws.vfs }])).fsyncDir("/workspace/fsync-d");
  const opened = ws.sent.find((s) => s[0] === "lopen")[1];
  assert.deepEqual(syncs(ws), [["fsync", opened, 0]]);
});

test("createWasi: fd_sync and fd_datasync of a directory fd call the backend's fsyncDir with its path, of a file its fsync", () => {
  const calls = [];
  const fs = { fsync: (h) => calls.push(["fsync", h]), fsyncDir: (p) => calls.push(["dir", p]) };
  const w = createWasi({ args: ["x"], env: {}, cwd: "/work", fs, preopens: [["/work", "/work"]], stdio: { read: () => 0, write: () => {}, tty: [false, false, false], pipe: "socket" } });
  const imp = w.imports.wasi_snapshot_preview1;
  assert.equal(imp.fd_sync(3), 0);
  assert.equal(imp.fd_datasync(3), 0);
  assert.deepEqual(calls, [["dir", "/work"], ["dir", "/work"]]);
  // a backend without fsyncDir: nothing, as before
  const w2 = createWasi({ args: ["x"], env: {}, cwd: "/work", fs: {}, preopens: [["/work", "/work"]], stdio: { read: () => 0, write: () => {}, tty: [false, false, false], pipe: "socket" } });
  assert.equal(w2.imports.wasi_snapshot_preview1.fd_sync(3), 0);
});
