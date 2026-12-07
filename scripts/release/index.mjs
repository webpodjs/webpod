#!/usr/bin/env node
// Writes <assets>/release.json, the release's index: the engine build (the one webpodjs/webpod-images' release of this
// version binds its boot snapshots to, its images.json), the npm packages and the packed private ones.
// Usage: index.mjs <assets dir> <version>
import { execFileSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PRIVATE_PACKAGES } from "./packages.mjs";

const [dir, version] = process.argv.slice(2);
if (!dir || !version) {
  console.error("usage: index.mjs <assets dir> <version>");
  process.exit(2);
}
// One file out of a .tar.zst asset.
const member = (asset, file) => execFileSync("sh", ["-c", 'zstd -q -dc "$0" | tar -xO "$1"', join(dir, asset), file], { maxBuffer: 1 << 26 }).toString();
// Only this version's files: an OUT directory reused for another version keeps its old assets.
const assets = readdirSync(dir).filter((a) => a.endsWith(`-${version}.tar.zst`) || a.endsWith(`-${version}.tgz`));
const engineAsset = assets.find((a) => a.startsWith("webpod-engine-qemu-wasm-"));
if (!engineAsset) throw new Error(`no engine asset in ${dir}`);
const manifest = JSON.parse(member(engineAsset, "./engine-manifest.json"));
const build = typeof manifest.build === "string" ? manifest.build : `${manifest.build.commit}+${manifest.build.wasm}`;
const engineId = `${manifest.engine ?? "qemu-wasm"}@${build}`;
// npm: the published packages; packed: the private ones, only release assets (packages.mjs).
const privateTgz = new Set(PRIVATE_PACKAGES.map((p) => `webpodjs-${p.dir}-${version}.tgz`));
const tgz = assets.filter((a) => a.startsWith("webpodjs-") && a.endsWith(".tgz")).sort();
const npm = tgz.filter((a) => !privateTgz.has(a));
const packed = tgz.filter((a) => privateTgz.has(a));
const index = { version, engine: { asset: engineAsset, id: engineId, kernel: manifest.kernel ?? null }, images: `https://github.com/webpodjs/webpod-images/releases/tag/v${version}`, npm, packed };
writeFileSync(join(dir, "release.json"), JSON.stringify(index, null, 2) + "\n");
console.log(JSON.stringify(index, null, 2));
