// node test/fixtures/pm/setup.mjs <fixture> <dir> [--node-modules]: a fresh copy of a package-manager fixture in <dir>
// (run.mjs --project runs its commands natively in place first), with what it needs and does not commit: yarn's release
// (.yarnrc.yml yarnPath, from @yarnpkg/cli-dist; yarn 1's npm package for packageManager yarn@1.x). corepack's
// commands ($COREPACK) take run.mjs --with-npm.
// --node-modules: yarn's nodeLinker node-modules instead of PnP.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
const [name, dir] = process.argv.slice(2);
if (!name || !dir) { console.error("usage: setup.mjs <fixture> <dir> [--node-modules]"); process.exit(2); }
const src = join(import.meta.dirname, name);
rmSync(dir, { recursive: true, force: true });
cpSync(src, dir, { recursive: true, filter: (p) => !p.endsWith("/cmds.json") });
const cmds = readFileSync(join(src, "cmds.json"), "utf8");
const yarnrc = join(dir, ".yarnrc.yml");
if (existsSync(yarnrc)) {
  const release = /^yarnPath: (.*yarn-(.+)\.cjs)$/m.exec(readFileSync(yarnrc, "utf8"));
  const res = await fetch("https://registry.npmjs.org/@yarnpkg/cli-dist/-/cli-dist-" + release[2] + ".tgz");
  if (!res.ok) throw new Error("@yarnpkg/cli-dist " + release[2] + ": " + res.status);
  const tar = gunzipSync(Buffer.from(await res.arrayBuffer()));
  for (let at = 0; at + 512 <= tar.length; ) {
    const field = (o, n) => tar.subarray(at + o, at + o + n).toString("latin1").replace(/\0.*$/s, "");
    const path = field(0, 100), size = parseInt(field(124, 12).trim() || "0", 8);
    if (!path) break;
    if (path === "package/bin/yarn.js") { mkdirSync(dirname(join(dir, release[1])), { recursive: true }); writeFileSync(join(dir, release[1]), tar.subarray(at + 512, at + 512 + size)); }
    at += 512 + Math.ceil(size / 512) * 512;
  }
  if (!existsSync(join(dir, release[1]))) throw new Error("no bin/yarn.js in @yarnpkg/cli-dist " + release[2]);
  if (process.argv.includes("--node-modules")) appendFileSync(yarnrc, "nodeLinker: node-modules\n");
}
// yarn 1 (packageManager yarn@1.x): its npm package in .yarn1/ (bin/yarn.js, lib/cli.js).
const pm = /^yarn@(1\.[\d.]+)$/.exec(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).packageManager ?? "");
if (pm) {
  const res = await fetch("https://registry.npmjs.org/yarn/-/yarn-" + pm[1] + ".tgz");
  if (!res.ok) throw new Error("yarn " + pm[1] + ": " + res.status);
  const tar = gunzipSync(Buffer.from(await res.arrayBuffer()));
  for (let at = 0; at + 512 <= tar.length; ) {
    const field = (o, n) => tar.subarray(at + o, at + o + n).toString("latin1").replace(/\0.*$/s, "");
    const path = field(0, 100), size = parseInt(field(124, 12).trim() || "0", 8), type = field(156, 1);
    if (!path) break;
    if ((type === "0" || type === "") && path.startsWith("package/")) {
      const to = join(dir, ".yarn1", path.slice("package/".length));
      mkdirSync(dirname(to), { recursive: true });
      writeFileSync(to, tar.subarray(at + 512, at + 512 + size));
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
}
console.log(dir + ": " + name + "; node test/run.mjs --project " + dir + " " + join(src, "cmds.json") + (/\$NPM|\$COREPACK/.test(cmds) ? " --with-npm" : ""));
