#!/usr/bin/env node
// Release notes: docs/release-notes/X.Y.Z.md as of the tag (a release candidate's X.Y.Z-rc.N.md, else its X.Y.Z.md),
// written for users, when there is one; otherwise the commit subjects since the previous release tag (conventional
// commits: feat, fix, perf; merges and the rest left out). Usage: changelog.mjs <tag> [<previous tag>]
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const tag = process.argv[2] ?? "HEAD";
const exists = (ref) => {
  try {
    git("rev-parse", "--verify", "--quiet", ref);
    return true;
  } catch {
    return false;
  }
};
// Before the tag exists (a workflow_dispatch build): the notes up to HEAD.
const head = exists(`${tag}^{commit}`) ? tag : "HEAD";
let previous = process.argv[3];
if (!previous) {
  try {
    previous = git("describe", "--tags", "--abbrev=0", "--match", "v*", `${head}^`);
  } catch {
    previous = ""; // first release: everything
  }
}
// The release's page in docs/release-notes/ as of the tag, without its title and language links; its relative links
// point at the files of the tag on GitHub, where the release's notes are read.
const section = (() => {
  const version = tag.replace(/^v/, "");
  for (const name of new Set([version, version.replace(/-.*$/, "")])) {
    const path = `docs/release-notes/${name}.md`;
    let text;
    try {
      text = git("show", `${head}:${path}`);
    } catch {
      continue;
    }
    const base = `https://github.com/webpodjs/webpod/blob/${exists(`${tag}^{commit}`) ? tag : "main"}/${path}`;
    return text
      .split("\n")
      .filter((l, i) => !(i === 0 && l.startsWith("# ")) && !/^\[English\]\(.*\) \| \[简体中文\]\(.*\)$/.test(l))
      .join("\n")
      .replace(/\]\((?![a-z][a-z0-9+.-]*:|#)([^)\s]+)\)/gi, (_, link) => `](${new URL(link, base).href})`)
      .trim();
  }
  return null;
})();
const range = previous ? `${previous}..${head}` : head;
const sections = { feat: "Features", fix: "Fixes", perf: "Performance" };
const groups = Object.fromEntries(Object.keys(sections).map((k) => [k, []]));
for (const line of git("log", "--no-merges", "--format=%s", range).split("\n").filter(Boolean)) {
  const m = /^(feat|fix|perf)(\(([^)]+)\))?!?: (.+)$/.exec(line);
  if (m) groups[m[1]].push(m[3] ? `**${m[3]}**: ${m[4]}` : m[4]);
}
const out = [`# webpod ${tag}`, ""];
if (section) {
  out.push(section, "");
} else {
  if (previous) out.push(`Changes since ${previous}.`, "");
  for (const [k, title] of Object.entries(sections)) {
    if (!groups[k].length) continue;
    out.push(`## ${title}`, "", ...groups[k].map((s) => `- ${s}`), "");
  }
}
out.push(
  "## Assets",
  "",
  "- `webpod-engine-qemu-wasm-*.tar.zst`: the engine (QEMU-Wasm, GPL-2.0), unpack and serve it (`engine-manifest.json`).",
  "- `webpodjs-<package>-*.tgz`: the npm packages (`npm install ./webpodjs-sdk-*.tgz ...`), `SHA256SUMS`: checksums.",
  `- \`webpodjs-host-exec-*.tgz\`: host processes' Workers (\`@webpodjs/host-exec\`, not on npm; \`https://webpodexec.top/webpod/${/^v\d/.test(tag) ? tag : "v<version>"}/\` serves it).`,
  `- The built-in images (base, node, node-fast, python) with boot snapshots for this engine, and npm's read-only tree for host processes (\`webpod-npm-tree-*.bin\`, \`hostExec.tree\`): [webpodjs/webpod-images' release ${tag}](https://github.com/webpodjs/webpod-images/releases/tag/${tag}).`,
  "",
  "See docs/deploy.md, \"Release assets\".",
);
console.log(out.join("\n"));
