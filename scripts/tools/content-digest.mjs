#!/usr/bin/env node
// node scripts/tools/content-digest.mjs [--files] <tgz>...: a tool package's contents as one sha256, with the webpod
// commit it was built at taken out (package.json's build.webpod, which its build.script URL and SOURCES.md's rebuild
// line repeat): two builds of a recipe at different commits of webpod have the same digest when nothing else differs
//. --files: each file's sha256 too, to diff.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { gunzipSync } from "node:zlib";

const args = process.argv.slice(2), files = args.includes("--files"), tgzs = args.filter((a) => a !== "--files");
if (!tgzs.length) { console.error("usage: content-digest.mjs [--files] <tgz>..."); process.exit(2); }
const sha = (b) => createHash("sha256").update(b).digest("hex");

/** The regular files of a tar (ustar, npm pack's): [{ path, mode, data }]. */
function entries(tar) {
  const out = [];
  let longName = null;
  for (let o = 0; o + 512 <= tar.length; ) {
    const h = tar.subarray(o, o + 512);
    if (h.every((b) => b === 0)) break;
    const str = (a, n) => { const s = h.subarray(a, a + n); const z = s.indexOf(0); return s.subarray(0, z < 0 ? n : z).toString("utf8"); };
    const size = parseInt(str(124, 12).trim() || "0", 8), type = String.fromCharCode(h[156] || 48);
    const data = tar.subarray(o + 512, o + 512 + size);
    const prefix = str(345, 155), name = longName ?? (prefix ? prefix + "/" : "") + str(0, 100);
    longName = null;
    if (type === "x") { const m = /\d+ path=([^\n]*)\n/.exec(data.toString("utf8")); if (m) longName = m[1]; }
    else if (type === "L") longName = data.toString("utf8").replace(/\0+$/, "");
    else if (type === "0" || type === "7") out.push({ path: name, mode: parseInt(str(100, 8).trim() || "0", 8) & 0o777, data });
    o += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

for (const tgz of tgzs) {
  const list = entries(gunzipSync(readFileSync(tgz)));
  const pj = list.find((e) => e.path === "package/package.json");
  if (!pj) throw new Error(tgz + ": no package/package.json");
  const commit = JSON.parse(pj.data.toString("utf8")).build?.webpod;
  const lines = list.map(({ path, mode, data }) => {
    let d = data;
    if (commit && (path === "package/package.json" || path === "package/SOURCES.md")) d = Buffer.from(data.toString("utf8").split(commit).join("<webpod commit>"));
    return path + "\0" + mode.toString(8) + "\0" + sha(d);
  }).sort();
  console.log(sha(lines.join("\n")) + "  " + basename(tgz) + (commit ? "  (built at " + commit + ")" : ""));
  if (files) for (const l of lines) console.log("  " + l.split("\0").reverse().join("  "));
}
