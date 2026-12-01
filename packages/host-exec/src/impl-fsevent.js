// internalBinding('fs_event_wrap'): fs.watch on ctx.host.watch(path, { recursive }, (eventType, filename) => ...)
// -> { close() }. In the browser the host subscribes to the FS Worker's event stream (design §5.1: every
// origin, this process's own writes included, as inotify); in the vm spike it is node's fs.watch.
import { impls } from "./impls.js";

Object.assign(impls, {
  fs_event_wrap: (ctx) => {
    const UV_ENOSYS = -38;
    class FSEvent {
      constructor() { this.initialized = false; this.refd = true; this.counted = false; this.closed = false; }
      live() { const want = this.refd && this.initialized && !this.closed; if (want !== this.counted) { this.counted = want; if (want) ctx.loop.ref(); else ctx.loop.unref(); } }
      start(path, persistent, recursive) {
        if (!ctx.host.watch) return UV_ENOSYS;
        try {
          this.w = ctx.host.watch(path, { recursive: !!recursive }, (eventType, filename) => {
            if (!this.closed) ctx.loop.callback(() => this.onchange?.(0, eventType, filename));
          });
        } catch (e) { return typeof e?.errno === "number" ? e.errno : -2; }
        this.initialized = true;
        this.refd = persistent !== false;
        this.live();
        return 0;
      }
      close() { if (this.closed) return; this.closed = true; this.w?.close(); this.live(); }
      ref() { this.refd = true; this.live(); }
      unref() { this.refd = false; this.live(); }
      hasRef() { return this.refd; }
      getAsyncId() { return -1; }
    }
    return { FSEvent };
  },
});
