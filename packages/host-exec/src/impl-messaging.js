// internalBinding('messaging'): MessageChannel / MessagePort inside one process (node_messaging.cc semantics:
// queued until start(), delivered as loop callbacks through per_context/messageport's emitMessage, a started
// ref'd port keeps the loop alive (started or not: a uv handle), closing one port closes its peer). Transferring ports and other contexts
// (worker_threads, BroadcastChannel) are not here yet.
import { impls } from "./impls.js";
// The realm's own (node's global structuredClone is this binding's, below).
const nativeClone = globalThis.structuredClone;

Object.assign(impls, {
  messaging: (ctx) => {
    const syms = () => ctx.internalBinding("symbols");
    const emit = ctx.perContextExports.emitMessage;
    const S = new WeakMap();
    const live = (p) => {
      const s = S.get(p);
      const want = s.refd && !s.closed;
      if (want !== s.counted) { s.counted = want; if (want) ctx.loop.ref(); else ctx.loop.unref(); }
    };
    const flush = (p) => {
      const s = S.get(p);
      if (s.posted || !s.started || !s.queue.length) return;
      s.posted = true;
      ctx.loop.ref();
      ctx.host.defer(() => {
        s.posted = false;
        ctx.loop.unref();
        ctx.loop.callback(() => { while (s.started && !s.closed && s.queue.length) emit.call(p, s.queue.shift(), [], "message"); });
      });
    };
    const closeOne = (p) => {
      const s = S.get(p);
      if (s.closed) return;
      s.closed = true;
      s.queue.length = 0;
      live(p);
      ctx.loop.ref();
      ctx.host.defer(() => { ctx.loop.unref(); ctx.loop.callback(() => p[syms().handle_onclose]?.()); });
    };
    function MessagePort() { throw new TypeError("Illegal constructor"); }
    Object.assign(MessagePort.prototype, {
      postMessage(value, transfer) {
        const s = S.get(this);
        const list = Array.isArray(transfer) ? transfer : transfer?.transfer ?? [];
        if (list.some((t) => S.has(t))) throw ctx.unsupported?.("transferring a MessagePort") ?? new Error("transferring a MessagePort is not supported in host mode");
        const data = nativeClone(value, { transfer: list });
        if (s.closed || !s.peer || S.get(s.peer).closed) return;
        S.get(s.peer).queue.push(data);
        flush(s.peer);
      },
      start() { const s = S.get(this); s.started = true; live(this); flush(this); },
      close() { const s = S.get(this); closeOne(this); if (s.peer) closeOne(s.peer); },
      ref() { S.get(this).refd = true; live(this); },
      unref() { S.get(this).refd = false; live(this); },
      hasRef() { const s = S.get(this); return s.closed ? undefined : s.refd; },
    });
    const make = () => {
      const p = Object.create(MessagePort.prototype);
      S.set(p, { peer: null, queue: [], started: false, closed: false, refd: true, counted: false, posted: false });
      p[syms().oninit]?.();
      return p;
    };
    function MessageChannel() {
      if (!new.target) throw new TypeError("Class constructor MessageChannel cannot be invoked without 'new'");
      const a = make(), b = make();
      S.get(a).peer = b; S.get(b).peer = a;
      this.port1 = a; this.port2 = b;
    }
    return {
      MessagePort, MessageChannel,
      structuredClone: (value, options) => nativeClone(value, options),
      drainMessagePort: (p) => { const s = S.get(p); while (s.queue.length) emit.call(p, s.queue.shift(), [], "message"); },
      receiveMessageOnPort: (p) => { const s = S.get(p); return s.queue.length ? s.queue.shift() : syms().no_message_symbol; },
      stopMessagePort: (p) => { S.get(p).started = false; live(p); },
      moveMessagePortToContext: () => { throw ctx.unsupported?.("moveMessagePortToContext") ?? new Error("moveMessagePortToContext is not supported in host mode"); },
      broadcastChannel: () => { throw ctx.unsupported?.("BroadcastChannel") ?? new Error("BroadcastChannel is not supported in host mode"); },
    };
  },
});
