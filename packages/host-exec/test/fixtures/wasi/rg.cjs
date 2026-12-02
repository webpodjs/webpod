//: ripgrep 16 (cargo install --target wasm32-wasip1) on a tree, its relative paths through $PWD not linked: absolute.
const cp = require("child_process"), fs = require("fs"), path = require("path");
fs.rmSync("tree", { recursive: true, force: true });
for (let i = 0; i < 30; i++) { fs.mkdirSync("tree/d" + (i % 3), { recursive: true }); fs.writeFileSync("tree/d" + (i % 3) + "/f" + i + ".txt", "hello " + i + "\n" + (i % 7 === 0 ? "7 world\n" : "")); }
const rg = (...a) => { const r = cp.spawnSync(process.execPath, ["run.mjs", "rg.wasm", ...a], { encoding: "utf8" }); return (r.stdout + r.stderr).split(path.resolve("tree")).join("<tree>").replace(/\s+$/, "") + " [" + r.status + "]"; };
console.log(rg("-c", "--sort", "path", "7 world", path.resolve("tree")));
console.log(rg("--files", "--sort", "path", path.resolve("tree/d1")));
console.log(rg("-n", "hello 2\\b", path.resolve("tree")));
console.log(rg("nothing-here", path.resolve("tree")));
