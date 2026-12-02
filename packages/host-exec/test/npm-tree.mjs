// Packs directory trees (npm itself, for the browser page) into dist/<name>.bin:
// repeated [u32 path length][path][u32 mode][u32 data length][data]; symlinks store their target.
// node test/npm-tree.mjs <dir> <mount path> [<dir> <mount path>...] <out.bin>   (entries sorted: the same trees give the
// same bytes). A <dir> may be a symlink (the image's bin links: npm, npx, corepack), packed as one.
import { readdirSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2), out = args.pop();
if (!out || args.length < 2 || args.length % 2) { console.error("usage: npm-tree.mjs <dir> <mount path> [<dir> <mount path>...] <out.bin>"); process.exit(2); }
const parts = [];
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
let files = 0;
const one = (p, mp, st) => {
  const data = st.isSymbolicLink() ? Buffer.from(readlinkSync(p)) : readFileSync(p);
  const pb = Buffer.from(mp);
  parts.push(u32(pb.length), pb, u32(st.mode), u32(data.length), data);
  files++;
};
function walk(d, m) {
  for (const n of readdirSync(d).sort()) {
    const p = join(d, n), mp = m + "/" + n, st = lstatSync(p);
    if (st.isDirectory()) walk(p, mp);
    else one(p, mp, st);
  }
}
const pairs = [];
for (let i = 0; i < args.length; i += 2) pairs.push([args[i], args[i + 1]]);
for (const [dir, mount] of pairs.sort((a, b) => (a[1] < b[1] ? -1 : 1))) {
  const st = lstatSync(dir);
  if (st.isDirectory()) walk(dir, mount);
  else one(dir, mount, st);
}
writeFileSync(out, Buffer.concat(parts));
console.log(files, "files ->", out);
