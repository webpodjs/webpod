// wasm-run.mjs <wasm> <args...>: a build tool of the pandoc build (alex, happy: wasm32-wasi-ghc's) run here on node's
// WASI, with the file system at "/" and this directory its PWD (GHC's programs start in it), as ghc-wasm-meta's
// wasm-run does; its exit code this one's.
import { readFileSync } from "node:fs";
import { WASI } from "node:wasi";

const [file, ...args] = process.argv.slice(2);
const wasi = new WASI({ version: "preview1", args: [file, ...args], env: { PATH: "", PWD: process.cwd() }, preopens: { "/": "/" }, returnOnExit: true });
const mod = await WebAssembly.compile(readFileSync(file));
const instance = await WebAssembly.instantiate(mod, { wasi_snapshot_preview1: wasi.wasiImport });
process.exitCode = wasi.start(instance);
