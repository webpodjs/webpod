// exportTar / importTar on the in-memory PodFs, and against the system tar when there is one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { exportTar, importTar } from "../dist/index.js";
import { createMemoryBackend } from "../dist/testing/index.js";

const LONG = "deep/" + "n".repeat(60) + "/" + "m".repeat(60) + "/file-with-a-long-name.txt";
const BIG = new Uint8Array(2.5 * 1024 * 1024).map((_, i) => (i * 7) % 251);

async function tree(fs, root) {
  await fs.mkdir(`${root}/src/lib`, { recursive: true });
  await fs.writeFile(`${root}/README.md`, "# hello\n");
  await fs.writeFile(`${root}/run.sh`, "#!/bin/sh\necho hi\n", { mode: 0o755 });
  await fs.writeFile(`${root}/src/lib/empty`, "");
  await fs.writeFile(`${root}/src/big.bin`, BIG);
  await fs.writeFile(`${root}/src/ünïcødé.txt`, "utf-8 name");
  await fs.mkdir(`${root}/${LONG.slice(0, LONG.lastIndexOf("/"))}`, { recursive: true });
  await fs.writeFile(`${root}/${LONG}`, "long");
  await fs.symlink("src/lib", `${root}/link`);
  await fs.chmod(`${root}/src`, 0o750);
}

async function collect(stream) {
  const parts = [];
  for await (const p of stream) parts.push(p);
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

async function snapshot(fs, root, rel = "") {
  const out = {};
  for (const e of await fs.readdir(rel ? `${root}/${rel}` : root)) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    const st = await fs.lstat(`${root}/${r}`);
    if (st.type === "dir") {
      out[r + "/"] = st.mode & 0o777;
      Object.assign(out, await snapshot(fs, root, r));
    } else if (st.type === "symlink") out[r] = "-> " + (await fs.readlink(`${root}/${r}`));
    else out[r] = [st.mode & 0o777, Buffer.from(await fs.readFile(`${root}/${r}`)).toString("base64")];
  }
  return out;
}

test("export and import keep contents, modes, symlinks, long and UTF-8 names", async () => {
  const a = createMemoryBackend().fs;
  await tree(a, "/ws");
  const tar = await collect(exportTar(a, "/ws"));
  assert.equal(tar.length % 512, 0);
  const b = createMemoryBackend().fs;
  await b.mkdir("/other", { recursive: true });
  const r = await importTar(b, tar, "/other");
  assert.deepEqual(r, { files: 6, dirs: 5, symlinks: 1, skipped: 0 });
  assert.deepEqual(await snapshot(b, "/other"), await snapshot(a, "/ws"));
  // From a stream and a Blob too.
  const c = createMemoryBackend().fs;
  await c.mkdir("/c");
  await importTar(c, exportTar(a, "/ws"), "/c");
  await importTar(c, new Blob([tar]), "/c"); // over itself: files are overwritten
  assert.deepEqual(await snapshot(c, "/c"), await snapshot(a, "/ws"));
});

test("entries that would leave the root are skipped", async () => {
  // A hand-made archive: "../evil" and a hard link to it.
  const a = createMemoryBackend().fs;
  await a.mkdir("/x");
  await a.writeFile("/x/ok.txt", "ok");
  const tar = await collect(exportTar(a, "/x"));
  const evil = tar.slice();
  evil.set(new TextEncoder().encode("../evil.txt\0\0\0"), 0); // rename ok.txt (the first header)
  let sum = 0;
  evil.fill(0x20, 148, 156);
  for (let i = 0; i < 512; i++) sum += evil[i];
  evil.set(new TextEncoder().encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
  const b = createMemoryBackend().fs;
  await b.mkdir("/in", { recursive: true });
  const r = await importTar(b, evil, "/in");
  assert.equal(r.skipped, 1);
  assert.deepEqual((await b.readdir("/")).map((e) => e.name).sort(), ["in"]);
  await assert.rejects(importTar(b, tar.slice(0, 1024).fill(1, 0, 100), "/in"), /checksum/);
});

let haveTar = true;
try {
  execFileSync("tar", ["--version"], { stdio: "ignore" });
} catch {
  haveTar = false;
}

test("the system tar reads ours, and we read its (GNU and POSIX formats)", { skip: !haveTar && "no tar" }, async () => {
  const a = createMemoryBackend().fs;
  await tree(a, "/ws");
  const dir = mkdtempSync(join(tmpdir(), "webpod-tar-"));
  try {
    writeFileSync(join(dir, "ours.tar"), await collect(exportTar(a, "/ws")));
    mkdirSync(join(dir, "out"));
    execFileSync("tar", ["-xf", join(dir, "ours.tar"), "-C", join(dir, "out")]);
    assert.equal(readFileSync(join(dir, "out", LONG), "utf8"), "long");
    assert.deepEqual(readFileSync(join(dir, "out/src/big.bin")), Buffer.from(BIG));
    assert.equal(statSync(join(dir, "out/run.sh")).mode & 0o777, 0o755);
    assert.equal(statSync(join(dir, "out/src")).mode & 0o777, 0o750);
    assert.equal(readlinkSync(join(dir, "out/link")), "src/lib");
    // Theirs: a tree on disk, archived by tar in both formats.
    const src = join(dir, "src");
    mkdirSync(join(src, LONG.slice(0, LONG.lastIndexOf("/"))), { recursive: true });
    writeFileSync(join(src, LONG), "theirs");
    writeFileSync(join(src, "x.sh"), "x", { mode: 0o700 });
    symlinkSync("x.sh", join(src, "l"));
    for (const format of ["gnu", "posix"]) {
      const file = join(dir, `${format}.tar`);
      execFileSync("tar", [`--format=${format}`, "-cf", file, "-C", src, "."]);
      const b = createMemoryBackend().fs;
      await b.mkdir("/t");
      const r = await importTar(b, readFileSync(file), "/t");
      assert.equal(r.skipped, 0, format);
      assert.equal(await b.readFile(`/t/${LONG}`, "utf8"), "theirs", format);
      assert.equal((await b.stat("/t/x.sh")).mode & 0o777, 0o700, format);
      assert.equal(await b.readlink("/t/l"), "x.sh", format);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("import writes without a sync each, then syncs once", async () => {
  const a = createMemoryBackend().fs;
  await tree(a, "/ws");
  const tar = await collect(exportTar(a, "/ws"));
  const b = createMemoryBackend().fs;
  const durable = [];
  let syncs = 0;
  const counted = new Proxy(b, {
    get(fs, k) {
      if (k === "writeFile") return (p, d, o = {}) => (durable.push(o.durable), fs.writeFile(p, d, o));
      if (k === "sync") return async () => void syncs++;
      return typeof fs[k] === "function" ? fs[k].bind(fs) : fs[k];
    },
  });
  await b.mkdir("/x");
  await importTar(counted, tar, "/x");
  assert.deepEqual([...new Set(durable)], [false]);
  assert.equal(syncs, 1);
});
