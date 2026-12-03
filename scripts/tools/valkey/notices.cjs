// licenses/NOTICES of @webpodjs/tool-valkey (valkey/build.sh): the notices of the sources linked into valkey.wasm that
// COPYING does not have (other authors' copyrights, other licenses: MIT, BSD-2-Clause, BSL-1.0, Zlib, ISC, CC0, ...),
// their files' comments that hold a copyright, in the objects' order; fast_float's (a header, ffc.h) last.
//   node notices.cjs <valkey-wasm source> <out>
const fs = require("node:fs"), path = require("node:path");
const [src, out] = process.argv.slice(2);
const dirs = ["src/src", "src/src/trace", "src/src/modules/lua", "src/deps/lua/src", "src/deps/fpconv", "src/deps/hdr_histogram", "src/wasi"];
// (COPYING's: Valkey contributors', Redis Ltd.'s BSD-3-Clause; Lua's is licenses/Lua-COPYRIGHT)
const covered = /Redis Ltd|Valkey contributors|Salvatore Sanfilippo|Copyright Notice in lua\.h/i;
const seen = new Set(), notices = [];
const add = (file, comment) => {
  const text = comment.replace(/^\/\*+|\*+\/$/g, "").split("\n").map((l) => l.replace(/^\s*(\*|\/\/) ?/, "").trimEnd()).join("\n").trim();
  const holders = text.split("\n").filter((l) => (/\bCopyright\b|\(C\) \d/.test(l) || /public domain/i.test(l)) && !/copyright (notice|holder|owner)/i.test(l));
  if (!holders.length || (holders.every((h) => covered.test(h)) && !/permission is hereby granted/i.test(text)) || seen.has(text)) return false;
  seen.add(text);
  notices.push("== " + file + " ==\n\n" + text + "\n");
  return true;
};
for (const o of fs.readdirSync(path.join(src, "build/obj")).filter((f) => f.endsWith(".o")).sort()) {
  const c = o.replace(/\.o$/, ".c"), dir = dirs.find((d) => fs.existsSync(path.join(src, d, c)));
  if (!dir) throw new Error("valkey notices: no source for " + o);
  const text = fs.readFileSync(path.join(src, dir, c), "utf8");
  for (const m of text.matchAll(/\/\*[\s\S]*?\*\/|(?:^[ \t]*\/\/[^\n]*\n)+/gm)) if (/copyright|public domain/i.test(m[0])) add(path.join(dir, c).replace(/^src\//, ""), m[0]);
}
const ffc = "src/deps/fast_float/ffc.h";
if (!add("deps/fast_float/ffc.h", fs.readFileSync(path.join(src, ffc), "utf8").match(/^(?:\/\/[^\n]*\n)+/)?.[0] ?? "")) throw new Error("valkey notices: no notice in " + ffc);
fs.writeFileSync(out, notices.join("\n"));
