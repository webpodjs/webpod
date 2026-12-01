// Node's source of node-version.json, for the build: $NODE_SRC (an unpacked node-v<version> tree), else the
// release tarball from nodejs.org, checked against the pinned sha256 and unpacked (only what the build reads)
// into .cache/. Either way src/node_version.h must say the pinned version.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const here = new URL("..", import.meta.url).pathname;
// What the build takes from the tree (scripts/build.mjs).
export const MEMBERS = ["LICENSE", "src/node_version.h", "lib", "deps/acorn", "deps/minimatch", "deps/cjs-module-lexer", "deps/undici", "deps/amaro"];

export function nodeVersion() {
  return JSON.parse(readFileSync(join(here, "node-version.json"), "utf8"));
}

function headerVersion(dir) {
  const h = readFileSync(join(dir, "src/node_version.h"), "utf8");
  const part = (k) => h.match(new RegExp("#define NODE_" + k + "_VERSION (\\d+)"))?.[1];
  return [part("MAJOR"), part("MINOR"), part("PATCH")].join(".");
}

export async function nodeSource() {
  const pin = nodeVersion();
  let dir = process.env.NODE_SRC;
  if (!dir) {
    dir = join(here, ".cache", "node-v" + pin.version);
    if (!existsSync(join(dir, ".complete"))) {
      const res = await fetch(pin.source.url);
      if (!res.ok) throw new Error("download " + pin.source.url + ": HTTP " + res.status);
      const data = Buffer.from(await res.arrayBuffer());
      const sum = createHash("sha256").update(data).digest("hex");
      if (sum !== pin.source.sha256) throw new Error(pin.source.url + ": sha256 " + sum + ", node-version.json pins " + pin.source.sha256);
      const tmp = dir + ".tmp";
      rmSync(tmp, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(tmp, { recursive: true });
      const tarball = join(tmp, "src.tar.xz");
      writeFileSync(tarball, data);
      const top = "node-v" + pin.version;
      execFileSync("tar", ["-xJf", tarball, "-C", tmp, "--strip-components=1", ...MEMBERS.map((m) => top + "/" + m)]);
      rmSync(tarball);
      writeFileSync(join(tmp, ".complete"), pin.source.sha256 + "\n");
      renameSync(tmp, dir);
    }
  }
  const v = headerVersion(dir);
  if (v !== pin.version) throw new Error("node source " + dir + " is v" + v + ", node-version.json pins v" + pin.version);
  return dir;
}
