#!/usr/bin/env node
// Sets one version on every published package (lockstep: the release tag vX.Y.Z is X.Y.Z) and pins
// the packages' references to each other to it. Usage: node scripts/release/version.mjs 0.1.0
import { readFileSync, writeFileSync } from "node:fs";
import { PACKAGES } from "./packages.mjs";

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
