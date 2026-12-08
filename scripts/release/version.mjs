#!/usr/bin/env node
// Sets one version on every package of a release, published or only packed (lockstep: the release
// tag vX.Y.Z is X.Y.Z) and pins the packages' references to each other to it, and the SDK's VERSION
// constant. Usage: node scripts/release/version.mjs 0.1.0
import { readFileSync, writeFileSync } from "node:fs";
import { PACKAGES as PUBLISHED, PRIVATE_PACKAGES } from "./packages.mjs";

const PACKAGES = [...PUBLISHED, ...PRIVATE_PACKAGES];

const version = process.argv[2]?.replace(/^v/, "");
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("usage: version.mjs <semver>, e.g. 0.1.0 or 0.1.0-rc.1");
  process.exit(2);
}
const ours = new Set(PACKAGES.map((p) => p.name));
for (const { dir } of PACKAGES) {
  const file = new URL(`../../packages/${dir}/package.json`, import.meta.url);
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  pkg.version = version;
  // Runtime dependencies on our packages: this exact release; peers: compatible releases.
  for (const [field, range] of [["dependencies", version], ["peerDependencies", `^${version}`]]) {
    for (const dep of Object.keys(pkg[field] ?? {})) if (ours.has(dep)) pkg[field][dep] = range;
  }
  writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
  console.log(`${pkg.name}@${version}`);
}
// @webpodjs/sdk exports VERSION (packages/sdk/src/version.ts): the same version, set before the build. host-exec's
// Workers and the net Worker say theirs to the SDK (booted, ready), which refuses another release's for host processes.
for (const [file, line] of [
  ["sdk/src/version.ts", "export const VERSION"],
  ["host-exec/src/worker.js", "const VERSION"],
  ["host-exec/src/wasi-worker.js", "const VERSION"],
  ["net-worker/src/worker.js", "const VERSION"],
]) {
  const url = new URL(`../../packages/${file}`, import.meta.url);
  const src = readFileSync(url, "utf8");
  const constant = new RegExp(`^${line} = "[^"]*";$`, "m");
  if (!constant.test(src)) {
    console.error(`version.mjs: no '${line} = "...";' line in packages/${file}`);
    process.exit(1);
  }
  writeFileSync(url, src.replace(constant, `${line} = "${version}";`));
  console.log(`packages/${file} VERSION = ${version}`);
}
