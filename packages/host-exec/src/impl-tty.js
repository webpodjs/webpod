// internalBinding('tty_wrap'): the terminals a guest shim hands over (start's tty: which of fds 0-2 are terminals,
// design §4.1). Writes go to the process's own fd 1 / 2 (EPIPE once the owner said out-closed); fd 0 reads the
// stdin pipe while reading, without blocking the thread, asking the owner for input as it waits (stdin-want);
// setRawMode is the owner's (the agent sets the terminal itself); the window size is start's size, then resize.
import { impls } from "./impls.js";

const UV_EOF = -4095, UV_EINVAL = -22, UV_EBADF = -9;

Object.assign(impls, {
  tty_wrap: (ctx) => {
    if (!ctx.TCPStreamBase) ctx.internalBinding("tcp_wrap");
    const StreamBase = ctx.TCPStreamBase;
    const later = (f) => ctx.loop.later(f);
    const isTTY = (fd) => Number.isInteger(fd) && fd >= 0 && fd <= 2 && !!ctx.host.tty?.[fd];
    class TTY extends StreamBase {
      constructor(fd, info) {
        super();
        if (!isTTY(fd) && info) Object.assign(info, { code: "EINVAL", errno: UV_EINVAL, syscall: "uv_tty_init", message: "invalid argument" });
        this.fd = fd; this.refd = true; this.counted = false; this.closed = false; this.waiting = false;
      }
      live() {
        const want = this.refd && !this.closed && this.reading;
        if (want !== this.counted) { this.counted = want; if (want) ctx.loop.ref(); else ctx.loop.unref(); }
      }
      ref() { this.refd = true; this.live(); }
      unref() { this.refd = false; this.live(); }
      hasRef() { return this.refd; }
      sinkClosed() { return this.closed || this.fd === 0 || !!ctx.host.outClosed?.[this.fd]; }
      sink(bytes) { ctx.host.write(this.fd, bytes); }
      getWindowSize(size) {
        const { cols, rows } = ctx.host.winsize ?? {};
        if (!cols || !rows) return UV_EBADF;
        size[0] = cols; size[1] = rows;
        return 0;
      }
      setRawMode(flag) { ctx.host.setRawMode?.(this.fd, !!flag); return 0; }
      setBlocking() { return 0; }
      readStart() {
        if (this.fd !== 0) return UV_EINVAL;
        this.reading = true; this.live();
        if (this.queue.length) later(() => this.flush());
        this.pull();
        return 0;
      }
      readStop() { this.reading = false; this.live(); return 0; }
      // What the pipe has, while reading; at EOF the stream's end. An empty pipe is waited for off the thread.
      pull() {
        if (this.waiting || !this.reading || this.closed || this.ended) return;
        this.waiting = true;
        ctx.host.defer(() => {
          this.waiting = false;
          if (!this.reading || this.closed || this.ended) return;
          const buf = new Uint8Array(65536);
          const n = ctx.host.readStdin(buf);
          if (n > 0) { ctx.loop.callback(() => this.deliver(buf.slice(0, n))); this.pull(); }
          else if (n === 0) { this.ended = true; ctx.loop.callback(() => this.deliver(UV_EOF)); }
          else { this.waiting = true; ctx.host.whenStdin(() => { this.waiting = false; this.pull(); }); }
        });
      }
      shutdown(req) { later(() => req.oncomplete(0)); return 0; }
      close(cb) {
        if (this.closed) return;
        this.closed = true; this.live();
        later(() => { if (typeof cb === "function") cb(); });
      }
    }
    return { TTY, isTTY };
  },
});
