// OPFS quota probe: what navigator.storage.estimate() charges for OPFS files by size and by how they were
// written (a sync access handle, a writable stream, created only), and what removing them gives back. Each case writes
// n files in a directory of its own, measures, removes the directory and measures again. Posts { cases } or { error }.
const KiB = 1024, MiB = 1024 * KiB;
const CASES = [
  { name: "create only (0 B)", n: 64, size: 0, how: "create" },
  { name: "SAH opened, 0 B", n: 64, size: 0, how: "sah" },
  { name: "SAH 1 KiB", n: 64, size: KiB, how: "sah" },
  { name: "writable 1 KiB", n: 64, size: KiB, how: "writable" },
  { name: "SAH 4 KiB", n: 32, size: 4 * KiB, how: "sah" },
  { name: "SAH 16 KiB", n: 32, size: 16 * KiB, how: "sah" },
  { name: "SAH 64 KiB", n: 32, size: 64 * KiB, how: "sah" },
  { name: "writable 64 KiB", n: 32, size: 64 * KiB, how: "writable" },
  { name: "SAH 256 KiB", n: 16, size: 256 * KiB, how: "sah" },
  { name: "SAH 1 MiB", n: 8, size: MiB, how: "sah" },
  { name: "SAH 1 MiB + 1", n: 8, size: MiB + 1, how: "sah" },
  { name: "writable 1 MiB + 1", n: 8, size: MiB + 1, how: "writable" },
  { name: "SAH 1.5 MiB", n: 8, size: 1.5 * MiB, how: "sah" },
  { name: "SAH 4 MiB", n: 4, size: 4 * MiB, how: "sah" },
  { name: "SAH 1 B at 8 MiB (sparse)", n: 4, size: 1, at: 8 * MiB, how: "sah" },
  { name: "SAH 4 MiB, truncated to 1 KiB", n: 4, size: 4 * MiB, truncate: KiB, how: "sah" },
  { name: "SAH 64 KiB x 16 appends", n: 4, size: 64 * KiB, appends: 16, how: "sah" },
  { name: "SAH truncate(1.5 MiB), then write it", n: 8, size: 1.5 * MiB, presize: true, how: "sah" },
  { name: "SAH truncate(4 MiB), then write it", n: 4, size: 4 * MiB, presize: true, how: "sah" },
  { name: "SAH truncate(5 MiB), then write it", n: 4, size: 5 * MiB, presize: true, how: "sah" },
  { name: "SAH truncate(20 KiB), then write it", n: 32, size: 20 * KiB, presize: true, how: "sah" },
  { name: "SAH truncate(4 MiB - 1), then write 4 MiB", n: 4, size: 4 * MiB, presize: 4 * MiB - 1, how: "sah" },
  { name: "SAH truncate(1 MiB - 1), then write 1 MiB", n: 8, size: MiB, presize: MiB - 1, how: "sah" },
  { name: "SAH 4 KiB at 4 MiB - 4 KiB after truncate(4 MiB - 1)", n: 4, size: 4 * KiB, presize: 4 * MiB - 1, at: 4 * MiB - 4 * KiB, how: "sah" },
  { name: "SAH 4 KiB at 0, then 4 KiB at 4 MiB - 4 KiB", n: 4, size: 4 * KiB, at2: 4 * MiB - 4 * KiB, how: "sah" },
  { name: "SAH 1 KiB in 1 file x 64 dirs", n: 64, size: KiB, how: "sah", dirs: true },
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// WebKit updates its usage after a while: the reading once two in a row 100 ms apart agree (at most 3 s)
async function usage() {
  let last = (await navigator.storage.estimate()).usage;
  for (let i = 0; i < 30; i++) {
    await sleep(100);
    const u = (await navigator.storage.estimate()).usage;
    if (u === last) return u;
    last = u;
  }
  return last;
}
async function writeFile(dir, name, c) {
  const fh = await dir.getFileHandle(name, { create: true });
  if (c.how === "create") return;
  const data = new Uint8Array(c.size);
  for (let i = 0; i < data.length; i += 4096) data[i] = (i / 4096) & 255;
  if (c.how === "writable") {
    const w = await fh.createWritable();
    await w.write(data);
    await w.close();
    return;
  }
  const h = await fh.createSyncAccessHandle();
  try {
    if (c.presize) h.truncate(c.presize === true ? c.size : c.presize);
    if (c.appends) for (let i = 0; i < c.appends; i++) h.write(data, { at: i * c.size });
    else if (c.at2 !== undefined) { h.write(data, { at: 0 }); h.write(data, { at: c.at2 }); }
    else if (c.size) h.write(data, { at: c.at ?? 0 });
    if (c.truncate !== undefined) h.truncate(c.truncate);
    h.flush();
  } finally {
    h.close();
  }
}
async function run() {
  const root = await navigator.storage.getDirectory();
  const top = await root.getDirectoryHandle("opfs-quota-" + Date.now(), { create: true });
  const out = [];
  const { quota } = await navigator.storage.estimate();
  for (const c of CASES) {
    const dir = await top.getDirectoryHandle("c" + out.length, { create: true });
    const before = await usage();
    const bytes = c.n * (c.at2 !== undefined ? 2 * c.size : (c.appends ?? 1) * c.size + (c.at ?? 0));
    try {
      // (iOS 18 has no createWritable; a full origin refuses writes)
      if (c.how === "writable" && typeof FileSystemFileHandle.prototype.createWritable !== "function") throw new Error("no createWritable");
      for (let i = 0; i < c.n; i++) await writeFile(c.dirs ? await dir.getDirectoryHandle("d" + i, { create: true }) : dir, "f" + i, c);
    } catch (e) {
      out.push({ name: c.name, n: c.n, bytes, error: String(e?.message ?? e) });
      await top.removeEntry("c" + (out.length - 1), { recursive: true }).catch(() => {});
      continue;
    }
    const written = await usage();
    await top.removeEntry("c" + out.length, { recursive: true });
    const removed = await usage();
    out.push({ name: c.name, n: c.n, bytes, charged: written - before, perFile: Math.round((written - before) / c.n), givenBack: written - removed });
  }
  await root.removeEntry(top.name, { recursive: true });
  return { quota, usage: await usage(), cases: out };
}
run().then((r) => postMessage(r), (e) => postMessage({ error: String(e?.stack ?? e) }));
