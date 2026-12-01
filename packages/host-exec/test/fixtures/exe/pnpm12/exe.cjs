// pnpm 12's native executable spawned directly (as a program that finds it on PATH would): an install of app/.
// @pnpm/wasm is opt-in on the host (src/substitutes.js): its children inherit this.
process.env.WEBPOD_HOST_PNPM_WASM = "1";
const { spawnSync } = require("child_process"), fs = require("fs");
const exe = fs.readdirSync("node_modules/@pnpm").map((n) => "node_modules/@pnpm/" + n + "/pnpm").find((p) => fs.existsSync(p));
console.log("exe", exe, "--version:", spawnSync(exe, ["--version"], { encoding: "utf8" }).stdout.trim());
fs.rmSync("app/node_modules", { recursive: true, force: true });
const t = Date.now();
const r = spawnSync(exe, ["-C", "app", "install", "--registry=" + (process.env.PNPM_TEST_REGISTRY ?? "https://registry.npmjs.org/")], { stdio: "inherit" });
console.log("pnpm install: exit", r.status, r.error?.code ?? "", Date.now() - t, "ms");
const list = fs.readdirSync("app/node_modules").filter((n) => !n.startsWith(".")).sort();
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/result.txt", [r.status, ...list, require("./app/node_modules/is-number")(5)].join("\n") + "\n");
process.exit(r.status ?? 1);
