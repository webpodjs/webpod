#!/usr/bin/env node
// pip, pip3, pip3.14 (@webpodjs/tool-pyodide): python -m pip (lib/webpod_py/pip.py: micropip's resolver, installing
// into the active virtual environment or the user's site-packages).
import { run, unsupported, withJspi } from "../lib/runtime.mjs";

const no = unsupported();
if (no) { process.stderr.write("pip: " + no + "\n"); process.exit(126); }

const again = await withJspi(new URL(import.meta.url).pathname);
if (again !== null) process.exit(again);
const args = process.argv.slice(2);
const o = {};
while (args[0]?.startsWith("--webpod-")) { const [k] = args.splice(0, 1); o[k.slice(9)] = args.splice(0, 1)[0]; }
// (this package's own failure: its message, not Pyodide's minified source around it)
// The process ends with the program, as CPython's does: what is left of node's (a server's sockets, a timer) does not
// keep it.
let code;
try {
  code = await run(["-m", "pip", ...args], { command: o.as ?? "pip3", exe: o.exe ?? null, venv: o.venv ?? null });
} catch (e) {
  process.stderr.write("pip: " + (e?.message ?? e) + "\n");
  code = 1;
}
process.exit(code);
