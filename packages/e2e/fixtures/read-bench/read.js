// Reads every file of a tree: node read.js <dir> [sync|async <concurrency>] — a walk (readdirSync with types), then
// readFileSync of each (or fs.promises.readFile, n at a time); prints the times.
const fs = require("fs"), path = require("path");
const [dir, how = "sync", conc = "16"] = process.argv.slice(2);
const t0 = performance.now();
const files = [];
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
walk(dir);
const t1 = performance.now();
let bytes = 0;
const done = () => { const t2 = performance.now(); console.log(JSON.stringify({ how, files: files.length, bytes, walkMs: Math.round(t1 - t0), readMs: Math.round(t2 - t1), perFileUs: Math.round(((t2 - t1) / files.length) * 1000) })); };
if (how === "sync") { for (const f of files) bytes += fs.readFileSync(f).length; done(); }
else {
  let i = 0;
  const next = async () => { while (i < files.length) { const f = files[i++]; const b = await fs.promises.readFile(f); bytes += b.length; } };
  Promise.all(Array.from({ length: Number(conc) }, next)).then(done);
}
