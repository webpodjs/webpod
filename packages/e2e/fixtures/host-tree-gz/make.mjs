// Writes this fixture's trees (host-tree-gz.spec.ts): gz/tree.bin with its gzip copy, whose program says another
// name, and raw/tree.bin without one. A tree is [u32 path length][path][u32 mode][u32 data length][data]...
// (host-exec's src/ro-tree.js); the copy is gzip with the tree's size in the header's "WP" subfield, as the vite
// plugin's gzipCopy writes it.   node make.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { crc32, deflateRawSync } from "node:zlib";

const here = new URL(".", import.meta.url);
const tree = (say) => {
  const path = Buffer.from("/opt/hello/index.js"), data = Buffer.from(`console.log(${JSON.stringify(say)});\n`);
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
  return Buffer.concat([u32(path.length), path, u32(0o100644), u32(data.length), data]);
};
const gzipCopy = (data) => {
  const head = Buffer.from([0x1f, 0x8b, 8, 4, 0, 0, 0, 0, 2, 0xff, 12, 0, 0x57, 0x50, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  head.writeBigUInt64LE(BigInt(data.length), 16);
  const tail = Buffer.alloc(8);
  tail.writeUInt32LE(crc32(data), 0);
  tail.writeUInt32LE(data.length >>> 0, 4);
  return Buffer.concat([head, deflateRawSync(data, { level: 9 }), tail]);
};
for (const d of ["gz", "raw"]) mkdirSync(new URL(d, here), { recursive: true });
writeFileSync(new URL("gz/tree.bin", here), tree("tree.bin"));
writeFileSync(new URL("gz/tree.bin.gz", here), gzipCopy(tree("tree.bin.gz")));
writeFileSync(new URL("raw/tree.bin", here), tree("tree.bin"));
