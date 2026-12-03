#!/usr/bin/env node
// python, python3, python3.14 (@webpodjs/tool-pyodide): CPython 3.14 on Pyodide, as a node program (lib/runtime.mjs).
import { run, unsupported, withJspi } from "../lib/runtime.mjs";

const no = unsupported();
if (no) { process.stderr.write("python: " + no + "\n"); process.exit(126); }

const again = await withJspi(new URL(import.meta.url).pathname);
if (again !== null) process.exit(again);
const args = process.argv.slice(2);
// --webpod-as <command>, --webpod-exe <path>, --webpod-venv <dir>: what the launcher that ran this knows (manifest's
// args, a venv's bin/python), before python's own arguments; --webpod-script <path> --webpod-entry <module:attr>: a
// console script pip wrote (lib/webpod_py/launchers.py), whose arguments are its program's.
const o = {};
while (args[0]?.startsWith("--webpod-")) { const [k] = args.splice(0, 1); o[k.slice(9)] = args.splice(0, 1)[0]; }
// (this package's own failure: its message, not Pyodide's minified source around it). The process ends with the
// program, as CPython's does: what is left of node's (a server's sockets, a timer) does not keep it.
let code;
try {
  if (o.entry) {
    const [mod, attr] = o.entry.split(":");
    args.unshift("-P", "-c", "import sys\nfrom " + mod + " import " + attr.split(".")[0] + "\nsys.exit(" + attr + "())");
  }
  code = await run(args, { command: o.as ?? "python3", exe: o.exe ?? null, venv: o.venv ?? null, script: o.script ?? null });
} catch (e) {
  process.stderr.write("python: " + (e?.message ?? e) + "\n");
  code = 1;
}
process.exit(code);
