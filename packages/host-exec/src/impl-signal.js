// internalBinding('signal_wrap'): process.on('SIGINT') & co. A started, ref'd Signal keeps the loop alive, as a
// uv_signal_t does (node unrefs the ones process.on creates). Signals reach it through ctx.deliverSignal(signum),
// which the controller calls for the guest shim's forwarded signals (design §4.1, §9); ctx.host.onSignals hears
// which signals have a handler, so the controller takes the default action for the others.
import { impls } from "./impls.js";

Object.assign(impls, {
  signal_wrap: (ctx) => {
    const active = new Set();
    let told = "";
    const tell = () => {
      const now = [...new Set([...active].map((w) => w.signum))].sort((a, b) => a - b);
      if (now.join() !== told) { told = now.join(); ctx.host.onSignals?.(now); }
    };
    ctx.deliverSignal = (signum) => {
      const hit = [...active].filter((w) => w.signum === signum);
      for (const w of hit) ctx.loop.callback(() => w.onsignal?.(signum));
      return hit.length > 0;
    };
    ctx.handles = (signum) => [...active].some((w) => w.signum === signum);
    class Signal {
      constructor() { this.refd = true; this.counted = false; this.active = false; this.closed = false; this.signum = 0; }
      live() { const want = this.refd && this.active && !this.closed; if (want !== this.counted) { this.counted = want; if (want) ctx.loop.ref(); else ctx.loop.unref(); } }
      start(signum) { this.signum = signum; this.active = true; active.add(this); this.live(); tell(); return 0; }
      stop() { this.active = false; active.delete(this); this.live(); tell(); return 0; }
      close(cb) {
        if (this.closed) return;
        this.stop();
        this.closed = true;
        this.live();
        if (typeof cb === "function") { ctx.loop.ref(); ctx.host.defer(() => { ctx.loop.unref(); ctx.loop.callback(cb); }); }
      }
      ref() { this.refd = true; this.live(); }
      unref() { this.refd = false; this.live(); }
      hasRef() { return this.refd; }
      getAsyncId() { return -1; }
    }
    return { Signal };
  },
});
