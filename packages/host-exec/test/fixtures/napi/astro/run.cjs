// astro 7 (its compiler, rolldown and satteri as their wasm32-wasi builds): astro build while another process keeps
// the pod busy (a JS loop), as an astro dev beside it would. A new napi-rs thread starts asynchronously in host mode;
// the loop idled during it and emitted beforeExit, emnapi destroyed its contexts and the compiler then failed
// ([UnknownCompilerError] unreachable). dist/: the site.
const { spawn, spawnSync } = require("child_process"), fs = require("fs");
fs.rmSync("dist", { recursive: true, force: true });
const busy = spawn(process.execPath, ["-e", "const t = Date.now(); while (Date.now() - t < 60000);"], { stdio: "ignore" });
const b = spawnSync(process.execPath, ["node_modules/astro/bin/astro.mjs", "build"], { stdio: "inherit", env: { ...process.env, ASTRO_TELEMETRY_DISABLED: "1" } });
busy.kill();
process.exitCode = b.status ?? 1;
