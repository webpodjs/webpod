// pnpm 12 through its npm wrapper (node_modules/pnpm/bin/pnpm.mjs, as its placeholder bins run it): an install of
// app/; what is stable across runs goes to dist/. PNPM_TEST_REGISTRY: the registry (a native run behind a TLS-
// inspecting egress uses a plain-HTTP proxy).
// @pnpm/wasm is opt-in on the host (src/substitutes.js): its children inherit this.
process.env.WEBPOD_HOST_PNPM_WASM = "1";
const { spawnSync } = require("child_process"), fs = require("fs");
const head = fs.readFileSync("node_modules/pnpm/pnpm").subarray(0, 4);
console.log("node_modules/pnpm/pnpm is", head[0] === 0x7f && head.toString("latin1", 1, 4) === "ELF" ? "the native executable" : "the placeholder");
fs.rmSync("app/node_modules", { recursive: true, force: true });
const args = ["node_modules/pnpm/bin/pnpm.mjs", "-C", "app", "install", "--registry=" + (process.env.PNPM_TEST_REGISTRY ?? "https://registry.npmjs.org/")];
const t = Date.now();
const r = spawnSync(process.execPath, args, { stdio: "inherit" });
console.log("pnpm install: exit", r.status, Date.now() - t, "ms");
const list = fs.readdirSync("app/node_modules").filter((n) => !n.startsWith(".")).sort();
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/result.txt", [r.status, ...list, require("./app/node_modules/is-number")(5), require("./app/node_modules/picocolors").red("x").length > 0].join("\n") + "\n");
process.exit(r.status ?? 1);
