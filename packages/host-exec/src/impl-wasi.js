// internalBinding('wasi') for node:wasi: 's WASI preview1 runner (bundled as
// WasiPreview1) on this process's VFS, so a wasm program sees the same files as host node. stdout/stderr go to
// the process's; stdin reads EOF. Node's lib/wasi.js does the rest (returnOnExit, start/initialize).
import { impls } from "./impls.js";

Object.assign(impls, {
  wasi: (ctx) => {
    // A wasm file's compiled Module, shared by the page's processes (ctx.host.wasmModule, keyed by path, size and
    // mtime): for the runners of substitutes.js (RUNNERS: TS 7's 54 MB tsc.wasm), which load node:wasi first.
    globalThis[Symbol.for("webpod.wasm.module")] ??= (path) => {
      const vfs = ctx.host.vfs, st = vfs.stat(path, true);
      const compile = () => { const fd = vfs.open(path, 0, 0); try { return new WebAssembly.Module(vfs.readAll(fd)); } finally { vfs.close(fd); } };
      return ctx.host.wasmModule ? ctx.host.wasmModule(path + ":" + st.size + ":" + st.mtimeMs, compile) : compile();
    };
    function WASI(args, env, preopens, stdio) {
      const envObj = {};
      for (const kv of env) { const i = kv.indexOf("="); envObj[kv.slice(0, i)] = kv.slice(i + 1); }
      const wait = new Int32Array(new SharedArrayBuffer(4));
      const w = WasiPreview1.createWasi({
        args, env: envObj, cwd: ctx.host.cwd, fs: wasiFs(ctx.host.vfs),
        stdio: { read: () => 0, write: (fd, buf) => ctx.host.write(stdio[fd] ?? fd, buf.slice()) },
        sleep: (n) => (ctx.host.waitGC ?? Atomics.wait)(wait, 0, 0, Number(n) / 1e6),
      });
      Object.assign(this, w.imports.wasi_snapshot_preview1);
      this._setMemory = (memory) => w.setMemory(memory);
    }
    return { WASI };
  },
});
