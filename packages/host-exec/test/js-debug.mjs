#!/usr/bin/env node
// VS Code's JavaScript debugger (js-debug, its DAP server) launching a program on host processes, as WebCode's F5
// does: test/js-debug/dap-client.js runs natively and in host mode (run.mjs --project, which compares the two), with
// the host inspector (docs/design/host-inspector.md) under the program. js-debug's release is downloaded once
// (sha256 checked) into the cache.
//   node test/js-debug.mjs            BROWSERS=chromium,firefox,webkit as run.mjs
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

const JS_DEBUG = { version: "1.140.1", sha256: "c72fab31bcbfdce6ad1f42adfd28eff8d4681dd3b03b5e2e6f9e72e6f9927faf" };
const here = new URL(".", import.meta.url).pathname;
const cache = join(process.env.WEBPOD_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "webpod"), "js-debug-" + JS_DEBUG.version);
if (!existsSync(join(cache, "js-debug/src/dapDebugServer.js"))) {
  const url = "https://github.com/microsoft/vscode-js-debug/releases/download/v" + JS_DEBUG.version + "/js-debug-dap-v" + JS_DEBUG.version + ".tar.gz";
  const r = await fetch(url);
  if (!r.ok) throw new Error(url + ": " + r.status);
  const bytes = Buffer.from(await r.arrayBuffer());
  const sum = createHash("sha256").update(bytes).digest("hex");
  if (sum !== JS_DEBUG.sha256) throw new Error(url + ": sha256 " + sum + ", expected " + JS_DEBUG.sha256);
  mkdirSync(cache, { recursive: true });
  writeFileSync(join(cache, "js-debug.tar.gz"), bytes);
  execFileSync("tar", ["-xzf", join(cache, "js-debug.tar.gz"), "-C", cache]);
}
const project = mkdtempSync(join(tmpdir(), "host-exec-js-debug-"));
try {
  cpSync(join(cache, "js-debug"), join(project, "js-debug"), { recursive: true, filter: (p) => !p.endsWith(".node") });
  for (const f of ["dap-client.js", "app.js", "lib.js", "child.js"]) cpSync(join(here, "js-debug", f), join(project, f));
  const cmds = join(project, "..", "host-exec-js-debug-cmds.json");
  writeFileSync(cmds, JSON.stringify([{ name: "js-debug launch", args: ["dap-client.js"], env: { DAP_TIMINGS: "1", DAP_TIMEOUT: "60000" }, timeoutMs: 90000 }]));
  execFileSync(process.execPath, [join(here, "run.mjs"), "--project", project, cmds], { stdio: "inherit" });
} finally {
  rmSync(project, { recursive: true, force: true });
}
