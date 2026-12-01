// TypeScript 7's tsc (its bin execs the Go executable): a project with one type error, emitted; the diagnostics,
// the exit code, --version and the emitted files go to dist/.
const { spawnSync } = require("child_process"), fs = require("fs");
fs.rmSync("out", { recursive: true, force: true });
fs.rmSync("dist", { recursive: true, force: true });
const tsc = (args) => spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", ...args], { encoding: "utf8" });
const t = Date.now();
const r = tsc(["-p", "."]);
console.log("tsc -p .: exit", r.status, Date.now() - t, "ms");
const v = tsc(["--version"]);
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/result.txt", ["exit " + r.status, r.stdout, r.stderr, v.stdout].join("\n"));
fs.mkdirSync("dist/out");
for (const n of fs.readdirSync("out").sort()) fs.copyFileSync("out/" + n, "dist/out/" + n);
process.exit(0);
