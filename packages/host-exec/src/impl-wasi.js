// internalBinding('wasi') for node:wasi: 's WASI preview1 runner (bundled as
// WasiPreview1) on this process's VFS, so a wasm program sees the same files as host node. stdout/stderr go to
// the process's; stdin reads EOF. Node's lib/wasi.js does the rest (returnOnExit, start/initialize).
import { impls } from "./impls.js";

Object.assign(impls, {
  wasi: (ctx) => {
    function WASI(args, env, preopens, stdio) {
      const envObj = {};
      for (const kv of env) { const i = kv.indexOf("="); envObj[kv.slice(0, i)] = kv.slice(i + 1); }
      const wait = new Int32Array(new SharedArrayBuffer(4));
      const w = WasiPreview1.createWasi({
        args, env: envObj, cwd: ctx.host.cwd, fs: wasiFs(ctx.host.vfs),
        stdio: { read: () => 0, write: (fd, buf) => ctx.host.write(stdio[fd - 1] ?? fd, buf.slice()) },
        sleep: (n) => (ctx.host.waitGC ?? Atomics.wait)(wait, 0, 0, Number(n) / 1e6),
      });
      Object.assign(this, w.imports.wasi_snapshot_preview1);
      this._setMemory = (memory) => w.setMemory(memory);
    }
    return { WASI };
  },
});
