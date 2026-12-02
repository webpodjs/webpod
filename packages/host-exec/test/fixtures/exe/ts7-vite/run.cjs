// TypeScript 7.0's tsc -b on create-vite 9's react-ts template (its build is tsc -b && vite build): on the project as
// it is, then with a file that has errors; each run's exit code, diagnostics and .tsbuildinfo files go to dist/, as
// does --version.
const { spawnSync } = require("child_process"), fs = require("fs");
fs.rmSync("dist", { recursive: true, force: true });
fs.mkdirSync("dist/runs", { recursive: true });
const tsc = (args) => spawnSync(process.execPath, ["node_modules/typescript/bin/tsc", ...args], { encoding: "utf8" });
const run = (name) => {
  const t = Date.now();
  const r = tsc(["-b"]);
  console.log(name + ": tsc -b exit " + r.status + ", " + (Date.now() - t) + " ms");
  fs.mkdirSync("dist/runs/" + name);
  fs.writeFileSync("dist/runs/" + name + "/result.txt", ["exit " + r.status, r.stdout, r.stderr].join("\n"));
  for (const n of fs.readdirSync("node_modules/.tmp").sort()) fs.copyFileSync("node_modules/.tmp/" + n, "dist/runs/" + name + "/" + n);
};
fs.rmSync("node_modules/.tmp", { recursive: true, force: true });
run("clean");
fs.writeFileSync("src/bad.ts", "const unused = 1;\nexport const n: number = 'x';\nexport function f(a: string) { return a.toFixed(2); }\n");
try { run("errors"); } finally { fs.rmSync("src/bad.ts"); }
fs.writeFileSync("dist/version.txt", tsc(["--version"]).stdout);
process.exit(0);
