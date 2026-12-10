// Generates a tree like a large repository's (microsoft/TypeScript: 69,827 files, 221 MB, about 3.2 KB a file):
// node gen.js <dir> <files> — 24 files a directory, 3 levels of directories; sizes from a fixed pseudo-random
// distribution, text.
const fs = require("fs"), path = require("path");
const [dir, n = "10000"] = process.argv.slice(2);
let s = 12345;
const rnd = () => ((s = (s * 1103515245 + 12345) >>> 0) / 4294967296);
// (mean about 3.6 KB: 75 % 0.2-2.5 KB, 22 % 2.5-10 KB, 2.8 % 10-50 KB, 0.2 % 50-400 KB)
const size = () => { const r = rnd(); return r < 0.75 ? 200 + Math.floor(rnd() * 2300) : r < 0.97 ? 2500 + Math.floor(rnd() * 7500) : r < 0.998 ? 10000 + Math.floor(rnd() * 40000) : 50000 + Math.floor(rnd() * 350000); };
const line = "export function f(x: number): number { return x * 2 + 1; } // a line of a TypeScript-like file\n";
const text = (n) => { let t = ""; while (t.length < n) t += line; return t.slice(0, n); };
let bytes = 0;
for (let i = 0; i < Number(n); i++) {
  const leaf = Math.floor(i / 24);
  const d = path.join(dir, "d" + (leaf % 7), "e" + (Math.floor(leaf / 7) % 11), "g" + leaf);
  if (i % 24 === 0) fs.mkdirSync(d, { recursive: true });
  const k = size();
  fs.writeFileSync(path.join(d, "file" + i + ".ts"), text(k));
  bytes += k;
}
console.log(JSON.stringify({ files: Number(n), bytes }));
