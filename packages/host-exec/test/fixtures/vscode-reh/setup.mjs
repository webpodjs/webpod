// node test/fixtures/vscode-reh/setup.mjs <dir>: openvscode-server's server in <dir> (out/, node_modules/, package.json,
// product.json of its linux-x64 release, checked against the sha256 here), with this fixture's scripts.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const VERSION = "1.109.5";
const SHA256 = "b433bf4f0227321a7014d8460d10a8f958adc0f45aa79bd889e84e65e8f88363";
const NAME = "openvscode-server-v" + VERSION + "-linux-x64";
const dir = process.argv[2];
if (!dir) { console.error("usage: setup.mjs <dir>"); process.exit(2); }
const url = "https://github.com/gitpod-io/openvscode-server/releases/download/openvscode-server-v" + VERSION + "/" + NAME + ".tar.gz";
const res = await fetch(url);
if (!res.ok) throw new Error(url + ": " + res.status);
const tgz = Buffer.from(await res.arrayBuffer());
const sum = createHash("sha256").update(tgz).digest("hex");
if (sum !== SHA256) throw new Error(url + ": sha256 " + sum + ", expected " + SHA256);
const tmp = mkdtempSync(join(tmpdir(), "vscode-reh-"));
try {
  writeFileSync(join(tmp, "s.tgz"), tgz);
  const t = spawnSync("tar", ["-xzf", "s.tgz", NAME + "/out", NAME + "/node_modules", NAME + "/package.json", NAME + "/product.json"], { cwd: tmp, stdio: "inherit" });
  if (t.status !== 0) throw new Error("tar: exit " + t.status);
  rmSync(dir, { recursive: true, force: true });
  cpSync(join(tmp, NAME), dir, { recursive: true });
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
for (const f of ["drive.cjs", "exthost.cjs", "trace-proc.cjs"]) cpSync(join(import.meta.dirname, f), join(dir, f));
console.log("openvscode-server " + VERSION + " in " + dir + "; PROJECT_SKIP='\\.map$|/\\.vsdata' node test/run.mjs --project " + dir + " " + join(import.meta.dirname, "cmds.json"));
