// pnpm 12 (its wrapper, then @pnpm/wasm on the host) installs the bench's tools fixture (esbuild, prettier, typescript,
// vitest: 41 packages, the pnpm12-install compat case's) into app/: node_modules and node_modules/.pnpm listed to dist/.
// On the host @pnpm/wasm's 40 to 60 wasm threads are light threads: run with MAX_THREADS=16, the SDK's limit.
// The platform packages of a libc (<name>-linux-x64-gnu, -musl) are not listed: @pnpm/wasm keeps those of every libc (it
// cannot tell its own, and takes no --libc), a native run its own. PNPM_TEST_REGISTRY: the registry of a native run
// (behind a TLS-inspecting egress, a plain-HTTP proxy).
process.env.WEBPOD_HOST_PNPM_WASM = "1";
const { spawnSync } = require("child_process"), fs = require("fs");
fs.rmSync("app/node_modules", { recursive: true, force: true });
const args = ["node_modules/pnpm/bin/pnpm.mjs", "-C", "app", "install", "--reporter=append-only", "--config.strict-dep-builds=false", "--registry=" + (process.env.PNPM_TEST_REGISTRY ?? "https://registry.npmjs.org/")];
const t = Date.now();
const r = spawnSync(process.execPath, args, { stdio: "inherit" });
console.log("pnpm install: exit", r.status, Date.now() - t, "ms");
const ls = (d) => fs.readdirSync(d).filter((n) => !n.startsWith(".") && !/-linux-[^@]*-(?:gnu|musl)@/.test(n)).sort();
fs.mkdirSync("dist", { recursive: true });
fs.writeFileSync("dist/result.txt", [r.status, ...ls("app/node_modules"), "--", ...ls("app/node_modules/.pnpm")].join("\n") + "\n");
process.exit(r.status ?? 1);
