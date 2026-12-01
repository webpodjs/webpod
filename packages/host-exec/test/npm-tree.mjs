// Packs a directory tree (npm itself, for the browser page) into dist/<name>.bin:
// repeated [u32 path length][path][u32 mode][u32 data length][data]; symlinks store their target.
// node test/npm-tree.mjs <dir> <mount path> <out.bin>   (entries sorted: the same tree gives the same bytes)
import { readdirSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [dir, mount, out] = process.argv.slice(2);
const parts = [];
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
let files = 0;
(function walk(d, m) {
  for (const n of readdirSync(d).sort()) {
    const p = join(d, n), mp = m + "/" + n, st = lstatSync(p);
    if (st.isDirectory()) { walk(p, mp); continue; }
    const data = st.isSymbolicLink() ? Buffer.from(readlinkSync(p)) : readFileSync(p);
    const pb = Buffer.from(mp);
    parts.push(u32(pb.length), pb, u32(st.mode), u32(data.length), data);
    files++;
  }
})(dir, mount);
writeFileSync(out, Buffer.concat(parts));
console.log(files, "files ->", out);
