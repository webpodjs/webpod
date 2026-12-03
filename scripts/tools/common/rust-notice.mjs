// licenses/THIRD-PARTY.md of a Rust tool: the crates its wasm32-wasip1 build links (cargo metadata's resolve, with the
// features of the build) and their license files' texts.
//   node rust-notice.mjs <source dir> <out file> [cargo build's feature arguments...]
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [dir, outFile, ...features] = process.argv.slice(2);
const cargo = (process.env.CARGO ?? "cargo").split(" ");
const meta = JSON.parse(execFileSync(cargo[0], [...cargo.slice(1), "metadata", "--format-version", "1", "--locked", "--filter-platform", "wasm32-wasip1", ...features], { cwd: dir, encoding: "utf8", maxBuffer: 1 << 28 }));
const byId = new Map(meta.packages.map((p) => [p.id, p]));
const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
// From the root package, the normal dependencies (not dev, not build: those run on the build machine).
const seen = new Set(), todo = [meta.resolve.root];
while (todo.length) {
  const id = todo.pop();
  if (seen.has(id)) continue;
  seen.add(id);
  for (const d of nodes.get(id)?.deps ?? []) if (d.dep_kinds.some((k) => k.kind === null)) todo.push(d.pkg);
}
const members = new Set(meta.workspace_members);
const crates = [...seen].filter((id) => !members.has(id)).map((id) => byId.get(id)).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
const texts = (p) => {
  const d = dirname(p.manifest_path);
  const files = readdirSync(d).filter((f) => /^(licen[cs]e|copying|unlicense|notice|copyright)/i.test(f)).sort();
  if (p.license_file) files.push(p.license_file);
  return [...new Set(files)].map((f) => ({ f, text: readFileSync(join(d, f), "utf8").trim() }));
};
const out = ["# Third-party crates", "", "The Rust crates linked into this package's wasm, with their licenses (from each crate's own files).", ""];
for (const p of crates) {
  out.push("## " + p.name + " " + p.version, "", "License: " + (p.license ?? "see below") + (p.repository ? ". Source: " + p.repository : ""), "");
  for (const { f, text } of texts(p)) out.push("### " + f, "", "```", text, "```", "");
}
writeFileSync(outFile, out.join("\n"));
console.log(outFile + ": " + crates.length + " crates");
