// oxlint and oxfmt (their bindings: @webpodjs/<app>-binding-wasm32-wasi on the host): oxlint's diagnostics (sorted:
// the walk's order is the directory listing's) and --fix's result, oxfmt's --check and the files it writes; all to
// dist/result.txt.
const { spawnSync } = require("child_process");
const fs = require("fs"), path = require("path");
const run = (bin, args) => spawnSync(process.execPath, ["node_modules/" + bin, ...args], { encoding: "utf8" });
const out = [];
const t = Date.now();
fs.rmSync("dist", { recursive: true, force: true });
fs.mkdirSync("dist/lint", { recursive: true });
fs.cpSync("src", "dist/lint", { recursive: true });
let r = run("oxlint/bin/oxlint", ["--format", "unix", "--threads", "1", "dist/lint"]);
out.push("oxlint exit " + r.status, ...r.stdout.split("\n").filter((l) => l.includes(": ")).sort());
r = run("oxlint/bin/oxlint", ["--fix", "--threads", "1", "dist/lint/a.js"]);
out.push("oxlint --fix exit " + r.status, fs.readFileSync("dist/lint/a.js", "utf8"));
fs.mkdirSync("dist/fmt", { recursive: true });
fs.cpSync("src", "dist/fmt", { recursive: true });
r = run("oxfmt/bin/oxfmt", ["--check", "dist/fmt"]);
out.push("oxfmt --check exit " + r.status);
r = run("oxfmt/bin/oxfmt", ["dist/fmt"]);
out.push("oxfmt exit " + r.status);
const walk = (d) => fs.readdirSync(d).sort().flatMap((n) => (fs.statSync(path.join(d, n)).isDirectory() ? walk(path.join(d, n)) : [path.join(d, n)]));
for (const f of walk("dist/fmt")) out.push("== " + f, fs.readFileSync(f, "utf8"));
fs.rmSync("dist/lint", { recursive: true });
fs.rmSync("dist/fmt", { recursive: true });
fs.writeFileSync("dist/result.txt", out.join("\n") + "\n");
console.log(out.join("\n"), "\n" + (Date.now() - t) + " ms");
