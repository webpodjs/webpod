//: node's walk of the same tree: readdirSync of each directory, lstatSync of each entry.
const fs = require("fs"), path = require("path");
const t0 = Date.now();
let n = 0;
const walk = (d) => { for (const e of fs.readdirSync(d)) { const p = d + "/" + e; const st = fs.lstatSync(p); n++; if (st.isDirectory()) walk(p); } };
walk(path.resolve("repo/src"));
console.log("entries", n);
process.stderr.write("walk: " + (Date.now() - t0) + " ms\n");
