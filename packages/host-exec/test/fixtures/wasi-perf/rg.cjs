//: ripgrep (wasm) over repo/ (an absolute path: this build does not start in $PWD).
const cp = require("child_process"), path = require("path");
const t0 = Date.now();
const r = cp.spawnSync(process.execPath, [path.resolve("run.mjs"), path.resolve("rg.wasm"), ...process.argv.slice(2), path.resolve("repo")], { encoding: "utf8" });
process.stdout.write(r.stdout.split(path.resolve("repo")).join("<repo>").split("\n").sort().slice(0, 3).join("\n") + "\nlines " + r.stdout.split("\n").length + "\n");
process.stderr.write(r.stderr + "rg: " + (Date.now() - t0) + " ms\n");
process.exitCode = r.status;
