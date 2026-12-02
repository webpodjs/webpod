#!/usr/bin/env node
// Release notes: the tag's section of CHANGELOG.md ("## vX.Y.Z ..."), written for users, when it has
// one; otherwise the commit subjects since the previous release tag (conventional commits: feat,
// fix, perf; merges and the rest left out). Usage: changelog.mjs <tag> [<previous tag>]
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
// CHANGELOG.md as of the tag, from "## <tag>" (alone or followed by a space) to the next "## ".
const section = (() => {
  let text;
  try {
    text = git("show", `${head}:CHANGELOG.md`);
  } catch {
    return null;
  }
  const lines = text.split("\n");
  const start = lines.findIndex((l) => l === `## ${tag}` || l.startsWith(`## ${tag} `));
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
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
  "- `webpod-image-<name>-*.tar.zst`: built-in images (base, node, node-fast, python) with boot snapshots for this engine.",
  "- `webpodjs-<package>-*.tgz`: the npm packages (`npm install ./webpodjs-sdk-*.tgz ...`), `SHA256SUMS`: checksums.",
  `- \`webpodjs-host-exec-*.tgz\`: host processes' Workers (\`@webpodjs/host-exec\`, not on npm; \`https://webpodexec.top/webpod/${/^v\d/.test(tag) ? tag : "v<version>"}/\` serves it), \`webpod-npm-tree-*.bin\`: npm's read-only tree for them (\`hostExec.tree\`).`,
  "",
  "See docs/deploy.md, \"Release assets\".",
);
console.log(out.join("\n"));
