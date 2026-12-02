// internalBinding('wasi') for node:wasi: 's WASI preview1 runner (bundled as
// WasiPreview1) on this process's VFS, so a wasm program sees the same files as host node (/dev's devices too).
// stdout/stderr go to the process's; stdin is the process's (a read blocks until data or the end, as a pipe's,
// and poll_oneoff waits for it), or the fd node:wasi was given for it. Node's lib/wasi.js does the rest (returnOnExit,
// start/initialize).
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
      // The preopens node's lib/wasi.js passes ([name, dir, ...]), and only those, as node does: napi-rs loaders
      // preopen "/" alone, and their addons resolve absolute paths against it (not against a "." of the cwd).
      const abs = (d) => { const out = []; for (const c of (d.startsWith("/") ? d : ctx.host.cwd + "/" + d).split("/")) { if (c === "..") out.pop(); else if (c && c !== ".") out.push(c); } return "/" + out.join("/"); };
      const pre = [], vfs = ctx.host.vfs, inFd = stdio?.[0] ?? 0, write = (fd, buf) => ctx.host.write(stdio?.[fd] ?? fd, buf.slice());
      // fds 0-2 as uvwasi has them: a terminal (the process's) a character device, a pipe a socket.
      const types = { tty: [0, 1, 2].map((n) => { const fd = stdio?.[n] ?? n; return fd <= 2 && !!ctx.host.tty[fd]; }), pipe: "socket" };
      for (let i = 0; i + 1 < (preopens?.length ?? 0); i += 2) pre.push([preopens[i], abs(preopens[i + 1])]);
      const w = WasiPreview1.createWasi({
        args, env: envObj, cwd: ctx.host.cwd, fs: wasiFs(vfs), preopens: pre,
        stdio: inFd === 0 ? wasiStdio({ stdin: ctx.host.stdinPipe(), want: ctx.host.wantStdin, write, ...types }) : { read: (buf) => vfs.read(inFd, buf, 0, buf.length, -1), write, ...types },
        sleep: (n) => (ctx.host.waitGC ?? Atomics.wait)(wait, 0, 0, Number(n) / 1e6),
      });
      Object.assign(this, w.imports.wasi_snapshot_preview1);
      this._setMemory = (memory) => w.setMemory(memory);
    }
    return { WASI };
  },
});
