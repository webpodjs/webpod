// licenses.mjs <plan.json> <hackage repository> <boot sdists> <licenses dir>: the license texts of what pandoc.wasm
// links, pandoc-cli's executable and the libraries of the plan it depends on (not the build tools: alex, happy), each
// package's license-file(s) as <package>-<file> in <licenses dir>; GHC's own libraries (the toolchain's, their licenses
// its package database's) from their Hackage sdists of that version (boot.txt's, in <boot sdists>), else GHC's LICENSE.
// On stdout each license and its packages (tool.json's license is theirs).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const [planFile, repo, boot, out] = process.argv.slice(2);
const plan = JSON.parse(readFileSync(planFile, "utf8"))["install-plan"];
const byId = new Map(plan.map((u) => [u.id, u]));
const deps = (u) => [...(u.depends ?? []), ...Object.values(u.components ?? {}).flatMap((c) => c.depends ?? [])];
const root = plan.find((u) => u["pkg-name"] === "pandoc-cli" && (u["component-name"] === "exe:pandoc" || u.components?.["exe:pandoc"]));
if (!root) throw new Error("no pandoc-cli exe:pandoc in the plan");
const seen = new Set(), queue = [root.id];
while (queue.length) {
  const id = queue.shift();
  if (seen.has(id) || !byId.has(id)) continue;
  seen.add(id);
  queue.push(...deps(byId.get(id)));
}
// a .cabal file's top-level fields (name: value, its continuation lines indented)
const fields = (text) => {
  const f = {};
  let key = null;
  for (const line of text.split(/\r?\n/)) {
    const m = /^([A-Za-z][\w-]*)\s*:(.*)$/.exec(line);
    if (m) { key = m[1].toLowerCase(); f[key] = (f[key] ? f[key] + "\n" : "") + m[2].trim(); }
    else if (/^\s+\S/.test(line) && key && !/^\s*--/.test(line)) f[key] += "\n" + line.trim();
    else if (/^\S/.test(line)) key = null;
  }
  return f;
};
const tarFile = (tgz, path) => execFileSync("tar", ["-xzOf", tgz, path], { maxBuffer: 1 << 26 });
mkdirSync(out, { recursive: true });
const licenses = new Map();
const pkgs = new Map();
for (const id of seen) {
  const u = byId.get(id);
  pkgs.set(u["pkg-name"] + "-" + u["pkg-version"], u);
}
for (const [pv, u] of [...pkgs].sort()) {
  const type = u.type === "pre-existing" ? "pre-existing" : u["pkg-src"]?.type;
  let cabal, read;
  if (type === "pre-existing") {
    const l = execFileSync("wasm32-wasi-ghc-pkg", ["field", "--simple-output", "--ipid", u.id, "license"], { encoding: "utf8" }).trim();
    (licenses.get(l) ?? licenses.set(l, []).get(l)).push(pv + " (GHC's)");
    const tgz = join(boot, pv + ".tar.gz");
    if (!existsSync(tgz)) continue;
    const bf = fields(tarFile(tgz, pv + "/" + u["pkg-name"] + ".cabal").toString());
    for (const file of [bf["license-file"], bf["license-files"]].filter(Boolean).join("\n").split(/[\n,]+/).map((s) => s.trim()).filter(Boolean)) writeFileSync(join(out, u["pkg-name"] + "-" + basename(file)), tarFile(tgz, pv + "/" + file));
    continue;
  } else if (type === "repo-tar") {
    const rev = join(repo, pv + ".cabal"), tgz = join(repo, pv + ".tar.gz");
    cabal = existsSync(rev) ? readFileSync(rev, "utf8") : tarFile(tgz, pv + "/" + u["pkg-name"] + ".cabal").toString();
    read = (f) => tarFile(tgz, pv + "/" + f);
  } else if (type === "local") {
    const dir = u["pkg-src"].path;
    cabal = readFileSync(join(dir, u["pkg-name"] + ".cabal"), "utf8");
    read = (f) => readFileSync(join(dir, f));
  } else throw new Error(pv + ": a package of " + type);
  const f = fields(cabal);
  const l = (f.license ?? "").split("\n")[0].trim();
  (licenses.get(l) ?? licenses.set(l, []).get(l)).push(pv);
  const files = [f["license-file"], f["license-files"]].filter(Boolean).join("\n").split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  // (one whose sdist has no license text, erf's: what its .cabal says)
  if (!files.length) writeFileSync(join(out, u["pkg-name"] + "-NOTICE"), pv + ": its .cabal says license " + l + (f.copyright ? ", copyright " + f.copyright.split("\n")[0] : "") + (f.author ? ", author " + f.author.split("\n")[0] : "") + "; its sdist has no license text.\n");
  for (const file of files) writeFileSync(join(out, u["pkg-name"] + "-" + basename(file)), read(file));
}
for (const [l, ps] of [...licenses].sort()) console.log(l + ": " + ps.join(", "));
