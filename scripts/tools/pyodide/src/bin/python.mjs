#!/usr/bin/env node
// python, python3, python3.14 (@webpodjs/tool-pyodide): CPython 3.14 on Pyodide, as a node program (lib/runtime.mjs).
import { run, withJspi } from "../lib/runtime.mjs";

const again = await withJspi(new URL(import.meta.url).pathname);
if (again !== null) process.exit(again);
const args = process.argv.slice(2);
// --webpod-as <command>, --webpod-exe <path>, --webpod-venv <dir>: what the launcher that ran this knows (manifest's
// args, a venv's bin/python), before python's own arguments.
const o = {};
while (args[0]?.startsWith("--webpod-")) { const [k] = args.splice(0, 1); o[k.slice(9)] = args.splice(0, 1)[0]; }
// (this package's own failure: its message, not Pyodide's minified source around it)
try {
  process.exitCode = await run(args, { command: o.as ?? "python3", exe: o.exe ?? null, venv: o.venv ?? null });
} catch (e) {
  process.stderr.write("python: " + (e?.message ?? e) + "\n");
  process.exitCode = 1;
}
