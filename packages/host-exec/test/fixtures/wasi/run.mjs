//: runs a WASI program as a runner would (webpod's convention): only "/" preopened, the cwd as $PWD, the
// version of WASI its imports ask for (wasi_unstable: preview0); python's stdlib beside python.wasm.
import fs from "node:fs";
import path from "node:path";
const [file, ...args] = process.argv.slice(2);
process.emitWarning = () => {};
const { WASI } = await import("node:wasi");
const mod = new WebAssembly.Module(fs.readFileSync(file));
const version = WebAssembly.Module.imports(mod).some((i) => i.module === "wasi_unstable") ? "unstable" : "preview1";
const env = { ...process.env, PWD: process.cwd() };
if (/python/.test(file)) env.PYTHONHOME ??= path.resolve(path.dirname(file));
const wasi = new WASI({ version, args: [path.basename(file, ".wasm"), ...args], env, preopens: { "/": "/" }, returnOnExit: true });
process.exitCode = wasi.start(new WebAssembly.Instance(mod, wasi.getImportObject()));
