// internalBinding('messaging'): node's MessageChannel / MessagePort (node_messaging.cc semantics: queued until
// start(), delivered as loop callbacks through per_context/messageport's emitMessage, a started ref'd port keeps the
// loop alive, closing one port closes its peer).
// A port's peer is in this process (a local pair), or in another thread (worker_threads, impl-worker.js): then the
// port wraps a MessagePort of the realm, and messages are the realm's structured clones (SharedArrayBuffers shared,
// ArrayBuffers transferred), each { k: 0, v } (a message) or { k: 1 } (the peer closed). A port transferred to
// another thread leaves as a realm port: a local pair is split by a new realm channel first. BroadcastChannel is the
// realm's, its name under the process's prefix (host.bcPrefix: no other pod or tab shares it).
// receiveMessageOnPort only sees what reached this thread: a thread blocked in Atomics.wait gets no realm message.
import { impls } from "./impls.js";
// The realm's own (node's bootstrap replaces the globals with its own).
const nativeClone = globalThis.structuredClone;
const RealmChannel = globalThis.MessageChannel, RealmPort = globalThis.MessagePort, RealmBroadcast = globalThis.BroadcastChannel;

/** Copies of the arrays and plain objects of `v` on the way to what `f` replaces (f returns undefined: kept). */
function replaceIn(v, f, seen = new Map()) {
  const r = f(v);
  if (r !== undefined) return r;
  if (v === null || typeof v !== "object") return v;
  if (seen.has(v)) return seen.get(v);
  const plain = Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null;
  if (!plain) return v;
  let out = null;
  const keys = Object.keys(v);
  seen.set(v, v);
  for (const k of keys) {
    const x = replaceIn(v[k], f, seen);
    if (x !== v[k]) {
      if (!out) { out = Array.isArray(v) ? [...v] : Object.assign(Object.create(Object.getPrototypeOf(v)), v); seen.set(v, out); }
      out[k] = x;
    }
  }
  return out ?? v;
}

Object.assign(impls, {
  messaging: (ctx) => {
    const syms = () => ctx.internalBinding("symbols");
    const emit = ctx.perContextExports.emitMessage;
    const S = new WeakMap();
    const dataCloneError = (m) => new (ctx.perContextExports.DOMException ?? Error)(m, "DataCloneError");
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
        ctx.loop.callback(() => { while (s.started && !s.closed && s.queue.length) { const m = s.queue.shift(); emit.call(p, m.data, m.ports, "message"); } });
        if (s.peerClosed && !s.queue.length) closeOne(p);
      });
    };
    const closeOne = (p) => {
      const s = S.get(p);
      if (s.closed) return;
      s.closed = true;
      s.queue.length = 0;
      if (s.remote) { s.remote.onmessage = null; try { s.remote.close(); } catch {} }
      live(p);
      ctx.loop.ref();
      ctx.host.defer(() => { ctx.loop.unref(); ctx.loop.callback(() => p[syms().handle_onclose]?.()); });
    };
    /** After a transfer: unusable here, no close event. */
    const neuter = (p) => {
      const s = S.get(p);
      s.closed = true;
      s.queue.length = 0;
      s.peer = null;
      s.remote = null;
      live(p);
    };
    function MessagePort() { throw new TypeError("Illegal constructor"); }
    const make = () => {
      const p = Object.create(MessagePort.prototype);
      S.set(p, { peer: null, remote: null, broadcast: false, queue: [], started: false, closed: false, refd: true, counted: false, posted: false });
      p[syms().oninit]?.();
      return p;
    };
    /** A realm port (or BroadcastChannel) as this thread's end of a node port. */
    const attach = (p, w) => {
      const s = S.get(p);
      s.remote = w;
      w.onmessage = (e) => {
        if (s.closed) return;
        const d = e.data;
        // The peer closed: what it sent before is delivered first.
        if (d?.k === 1) { if (s.queue.length && s.started) { s.peerClosed = true; return flush(p); } return closeOne(p); }
        const { data, ports } = incoming(d?.v);
        s.queue.push({ data, ports });
        flush(p);
      };
    };
    const remotePort = (w) => { const p = make(); attach(p, w); return p; };
    // Realm ports in a received message become node ports (one each).
    const incoming = (v) => {
      const ports = [];
      const map = new Map();
      const data = replaceIn(v, (x) => {
        if (!(RealmPort && x instanceof RealmPort)) return undefined;
        if (!map.has(x)) { const p = remotePort(x); map.set(x, p); ports.push(p); }
        return map.get(x);
      });
      return { data, ports };
    };
    /** Node port `t`, leaving for another thread: the realm port to send in its place. */
    const exportPort = (t) => {
      const st = S.get(t);
      if (st.closed) throw dataCloneError("A MessagePort was closed or transferred already");
      if (st.broadcast) throw dataCloneError("A BroadcastChannel cannot be transferred");
      const queued = st.queue.splice(0);
      if (st.remote && !queued.length) {
        const w = st.remote;
        w.onmessage = null;
        neuter(t);
        return w;
      }
      const ch = new RealmChannel();
      if (st.remote) {
        // Messages it already received go first, then it relays (this thread stays in the path).
        const w = st.remote;
        for (const m of queued) ch.port1.postMessage({ k: 0, v: m.data });
        w.onmessage = (e) => ch.port1.postMessage(e.data, e.ports ?? []);
        ch.port1.onmessage = (e) => w.postMessage(e.data, e.ports ?? []);
        S.get(t).remote = null;
        neuter(t);
        return ch.port2;
      }
      // A local pair: its peer stays here, on a realm channel to where t goes.
      const u = st.peer;
      neuter(t);
      for (const m of queued) ch.port1.postMessage({ k: 0, v: m.data });
      if (u && !S.get(u).closed) { S.get(u).peer = null; attach(u, ch.port1); }
      else ch.port1.postMessage({ k: 1 });
      return ch.port2;
    };
    const transferList = (transfer) => (Array.isArray(transfer) ? transfer : transfer?.transfer ?? []);
    Object.assign(MessagePort.prototype, {
      postMessage(value, transfer) {
        const s = S.get(this);
        const list = transferList(transfer);
        const ports = list.filter((t) => S.has(t));
        const rest = list.filter((t) => !S.has(t));
        if (ports.includes(this)) throw dataCloneError("Transfer list contains the source port");
        if (s.remote) {
          if (s.closed) return true;
          if (s.broadcast && ports.length) throw dataCloneError("A BroadcastChannel message cannot transfer ports");
          const map = new Map(ports.map((t) => [t, exportPort(t)]));
          const v = map.size ? replaceIn(value, (x) => map.get(x)) : value;
          try {
            if (s.broadcast) s.remote.postMessage({ k: 0, v });
            else s.remote.postMessage({ k: 0, v }, [...rest, ...map.values()]);
          } catch (e) {
            throw dataCloneError(e?.message ?? String(e));
          }
          return true;
        }
        // In this thread: ports stay the same objects (placeholders through the clone).
        const marks = new Map(ports.map((t, i) => [t, { __webpodPort: i }]));
        const marked = marks.size ? replaceIn(value, (x) => marks.get(x)) : value;
        let data = nativeClone(marked, { transfer: rest });
        if (marks.size) data = replaceIn(data, (x) => (x && typeof x === "object" && typeof x.__webpodPort === "number" && Object.keys(x).length === 1 ? ports[x.__webpodPort] : undefined));
        if (s.closed || !s.peer || S.get(s.peer).closed) return true;
        S.get(s.peer).queue.push({ data, ports });
        flush(s.peer);
        return true;
      },
      start() { const s = S.get(this); s.started = true; live(this); flush(this); },
      close() {
        const s = S.get(this);
        if (s.remote && !s.closed && !s.broadcast) { try { s.remote.postMessage({ k: 1 }); } catch {} }
        const peer = s.peer;
        closeOne(this);
        if (peer) closeOne(peer);
      },
      ref() { S.get(this).refd = true; live(this); },
      unref() { S.get(this).refd = false; live(this); },
      hasRef() { const s = S.get(this); return s.closed ? undefined : s.refd; },
    });
    function MessageChannel() {
      if (!new.target) throw new TypeError("Class constructor MessageChannel cannot be invoked without 'new'");
      const a = make(), b = make();
      S.get(a).peer = b; S.get(b).peer = a;
      this.port1 = a; this.port2 = b;
    }
    // For impl-worker.js: a thread's environment port, and the parent's end of it.
    ctx.remotePort = remotePort;
    return {
      MessagePort, MessageChannel,
      structuredClone: (value, options) => nativeClone(value, options),
      checkMessagePort: (p) => S.has(p),
      drainMessagePort: (p) => { const s = S.get(p); while (s.queue.length) { const m = s.queue.shift(); emit.call(p, m.data, m.ports, "message"); } },
      receiveMessageOnPort: (p) => { const s = S.get(p); return s.queue.length ? s.queue.shift().data : syms().no_message_symbol; },
      stopMessagePort: (p) => { S.get(p).started = false; live(p); },
      moveMessagePortToContext: () => { throw ctx.unsupported?.("moveMessagePortToContext") ?? new Error("moveMessagePortToContext is not supported in host mode"); },
      broadcastChannel: (name) => {
        if (!RealmBroadcast) throw ctx.unsupported?.("BroadcastChannel") ?? new Error("BroadcastChannel is not supported in host mode");
        const p = make();
        S.get(p).broadcast = true;
        attach(p, new RealmBroadcast((ctx.host.bcPrefix ?? "webpod-bc:") + String(name)));
        return p;
      },
    };
  },
});
