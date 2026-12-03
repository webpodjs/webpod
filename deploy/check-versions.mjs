#!/usr/bin/env node
// deploy/check-versions.mjs <versions file> [<version being deployed>]: fails when an SDK version published on npm (a
// release, not a pre-release), from the oldest one the file lists on, is not in the file. A deploy rebuilds the site
// from that list and so would stop serving it: v0.2.4's execution origin was gone for minutes, deployed from a release
// branch cut from the previous tag without v0.2.4's deploy-versions commit. deploy.sh runs it before a deploy.
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const [file, deploying = ""] = process.argv.slice(2);
if (!file) {
  console.error("usage: check-versions.mjs <versions file> [<version being deployed>]");
  process.exit(2);
}
const parts = (v) => v.split(".").map(Number);
const older = (a, b) => {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i];
  return false;
};
const listed = readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
const oldest = listed.reduce((a, v) => (older(v, a) ? v : a));
const published = [].concat(JSON.parse(execFileSync("npm", ["view", "@webpodjs/sdk", "versions", "--json"], { encoding: "utf8" })));
const missing = published.filter((v) => !v.includes("-") && v !== deploying.replace(/^v/, "") && !older(v, oldest) && !listed.includes(v));
if (missing.length) {
  console.error(`${file} lacks ${missing.join(", ")}, published on npm: the deploy would stop serving ${missing.length > 1 ? "them" : "it"}. Add ${missing.length > 1 ? "them" : "it"} (one version a line), then deploy.`);
  process.exit(1);
}
