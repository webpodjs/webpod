// internalBinding('messaging'): node's MessageChannel / MessagePort (node_messaging.cc semantics: queued until
// start(), delivered as loop callbacks through per_context/messageport's emitMessage, a started ref'd port keeps the
// loop alive, closing one port closes its peer).
// A port's peer is in this process (a local pair), or in another thread (worker_threads, impl-worker.js): then the
// port wraps a MessagePort of the realm plus two mailboxes (SharedArrayBuffers, one each way). A message that
// v8.serialize can write (no ports, no SharedArrayBuffer; ArrayBuffers it transfers are copied, then detached) goes
// into the peer's mailbox, with a doorbell; any other goes on the realm port as the realm's structured clone
// (SharedArrayBuffers shared, ArrayBuffers transferred). Each carries a sequence number: the receiver takes them in
// order from both.
// The doorbell: the counter of the thread whose the mailbox is, in the process's buffer (worker.js host.bells), which
// that thread waits on with Atomics.waitAsync (one, while it has a mailbox), then looks in its mailboxes: a realm
// message between Workers takes 0.2 ms on Firefox and WebKit, this 0.02. Else (no waitAsync, or the mailbox is
// nobody's: its port on its way to another thread) a { k: 2 } on the realm port. WebKit sometimes settles a waitAsync
// only once something else wakes its Worker: there a { k: 2 } follows the counter too, one at a time on its way (the
// mailbox's header says so).
// So receiveMessageOnPort works while the realm cannot deliver anything (a thread blocked in Atomics.wait, then
// reading the answer synchronously: esbuild-wasm's transformSync, node's hooks thread), for what is in the mailbox.
// Realm messages: { k: 0, s, v } (a message), { k: 1, s } (the peer closed), { k: 2 } (look in the mailbox).
// Firefox delivers a SharedArrayBuffer over a MessagePort between Workers only sometimes (else messageerror, the
// message gone and the ports in it with it; a port's mark has its mailboxes): there a { k: 0 } with one goes through
// the controller instead (worker.js host.relay, when the controller can), to the thread whose the port's other end is
// (its inbox's header says), which takes it by the pair's id, in sequence as the others. The relay carries that
// inbox: one that does not find the end there (it has left that thread, or that thread has ended) goes on to the thread
// the header says has it now, the controller waiting for its claim while the end is on its way to one (and a thread
// that ended gets what was relayed to it before it is terminated: drain); one sent while the end is on its way goes
// that way too. Firefox and WebKit lose realm messages on their way to a port when it is sent on to another
// thread (Firefox each time the thread that had it was blocked meanwhile, WebKit some of the time: LOSES): there every
// { k: 0 } goes through the controller, and a { k: 1 }'s sequence is in the other end's inbox too (closeAt), which the
// end takes where it comes to (attach).
// What the parent sends on a new thread's environment port before starting it (node's LOAD_SCRIPT, with the thread's
// public port and workerData) is held, then sent at the start (impl-worker.js): the thread may be started while its
// parent is blocked. sendHeld puts the messages on the environment port itself, as its first, the realm ports in them
// by number (__webpodPortRef) with the start, through the controller (Firefox loses ports sent through a channel that
// is itself still in transit): what else they carry (workerData's SharedArrayBuffers, views of a wasm Memory) is then
// never in the controller's realm, which kept it until its garbage collection (WebKit reserves a shared Memory's
// maximum, 4 GiB for napi-rs addons', and refused a new one with 15 alive). takeHeld gives them all to the start
// (Firefox's: there a message posted to a port on its way goes once the sender's event loop runs).
// A port transferred to another thread leaves as { __webpodPort: realm port, id, inbox, outbox, sseq, rseq, queued?,
// later? } (queued: the messages it had received, which the other thread can take at once; later: those sent to it
// from here before the message that carries it went, below); a local pair is split by a new realm channel first.
// BroadcastChannel is the realm's, its name under the process's prefix.
// A realm message that carries a port whose other end stays here waits for the end of the turn (a microtask, an
// Atomics.wait, the thread's exit): what that end sends meanwhile on the realm goes inside it (later), so the thread
// that gets the port has it in the same event. WebKit and Firefox deliver what is posted to a port on its way only in
// later events, which a thread that blocks in Atomics.wait right after it got the port never runs: piscina's worker
// with atomics: 'sync' reads its first task with receiveMessageOnPort, and angular's parallel TypeScript hands it its
// ports and an Atomics signal in that task.
import { impls } from "./impls.js";
// The realm's own (node's bootstrap replaces the globals with its own).
const realmClone = globalThis.structuredClone;
// iOS Safari 26's structuredClone copies a SharedArrayBuffer (an ArrayBuffer of its bytes) where the standard shares it,
// and throws for a shared WebAssembly.Memory (its postMessage shares both): there the SharedArrayBuffers, their views and
// the shared Memories (in arrays and plain objects, as replaceIn goes) go through the clone as placeholders and come
// back shared, a view as a new one on the same memory, a Memory as itself.
const cloneShares = (() => {
  try {
    if (!(realmClone(new SharedArrayBuffer(4)) instanceof SharedArrayBuffer)) return false;
    realmClone(new WebAssembly.Memory({ initial: 0, maximum: 1, shared: true }));
    return true;
  } catch { return false; }
})();
const SHARED_MARK = "__webpodSharedRef";
const isShared = (x) => x instanceof SharedArrayBuffer || (ArrayBuffer.isView(x) && x.buffer instanceof SharedArrayBuffer) || (typeof WebAssembly === "object" && x instanceof WebAssembly.Memory && x.buffer instanceof SharedArrayBuffer);
const nativeClone = cloneShares ? realmClone : (value, options) => {
  const shared = [];
  const marked = replaceIn(value, (x) => (isShared(x) ? { [SHARED_MARK]: shared.push(x) - 1 } : undefined));
  if (!shared.length) return realmClone(value, options);
  const back = (x) => (!ArrayBuffer.isView(x) ? x : x instanceof DataView ? new DataView(x.buffer, x.byteOffset, x.byteLength) : new x.constructor(x.buffer, x.byteOffset, x.length));
  return replaceIn(realmClone(marked, options), (x) => (x && typeof x === "object" && typeof x[SHARED_MARK] === "number" && Object.keys(x).length === 1 ? back(shared[x[SHARED_MARK]]) : undefined));
};
const RealmChannel = globalThis.MessageChannel, RealmPort = globalThis.MessagePort, RealmBroadcast = globalThis.BroadcastChannel;
const ua = globalThis.navigator?.userAgent ?? "";
const WEBKIT = /AppleWebKit\//.test(ua) && !/(Chrome|Chromium|Edg)\//.test(ua);
const FIREFOX = /\bFirefox\//.test(ua);
// A port sent on to another thread loses realm messages on their way to it (above).
const LOSES = FIREFOX || WEBKIT;

/** Copies of the arrays and plain objects of `v` on the way to what `f` replaces (f returns undefined: kept). */
function replaceIn(v, f, seen = new Map()) {
  const r = f(v);
  if (r !== undefined) return r;
  if (v === null || typeof v !== "object") return v;
  if (seen.has(v)) return seen.get(v);
  const plain = Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null;
  if (!plain) return v;
  let out = null;
  seen.set(v, v);
  for (const k of Object.keys(v)) {
    const x = replaceIn(v[k], f, seen);
    if (x !== v[k]) {
      if (!out) { out = Array.isArray(v) ? [...v] : Object.assign(Object.create(Object.getPrototypeOf(v)), v); seen.set(v, out); }
      out[k] = x;
    }
  }
  return out ?? v;
}

/**
 * One direction's mailbox in a (growable) SharedArrayBuffer: [i32 lock][i32 write][i32 read][i32 whose][i32 rung]
 * [i32 end][i32 closeAt] then records of [u32 length][bytes] from byte 64, emptied (both offsets 0) whenever the reader
 * catches up.
 * whose: the reader's doorbell (host.bells' tag * count + its thread id + 1), 0 while it is on its way to a thread,
 * CLOSED once it closed, NO_BELL in a thread without a doorbell (notified when it changes: the controller waits for
 * it); rung: 1 while a { k: 2 } after a ring is on its way; end: the reader's (random: a pair's two ends share its id);
 * closeAt: the writer's { k: 1 } sequence + 1, once it closed (its realm message may be lost: LOSES).
 */
const BOX_HEADER = 64;
const BOX_INITIAL = 64 << 10;
// WebKit reserves a growable SharedArrayBuffer's maximum up front (and ran out after a few of 1 GiB): a message
// bigger than this goes on the realm port.
const BOX_MAX = 16 << 20;
const BOX_FIXED = 1 << 20;
const growable = typeof SharedArrayBuffer.prototype.grow === "function";
const pad4 = (n) => (n + 3) & ~3;
const CLOSED = -1, NO_BELL = -2;
export class Mailbox {
  static create() {
    let sab = null;
    if (growable) try { sab = new SharedArrayBuffer(BOX_INITIAL, { maxByteLength: BOX_MAX }); } catch {}
    sab ??= new SharedArrayBuffer(BOX_FIXED);
    new Int32Array(sab, 0, 6)[5] = 1 + Math.floor(Math.random() * 0x7ffffffe);
    return sab;
  }
  constructor(sab) { this.sab = sab; this.w = new Int32Array(sab, 0, 7); }
  lock() { while (Atomics.compareExchange(this.w, 0, 0, 1) !== 0) Atomics.wait(this.w, 0, 1, 1); }
  unlock() { Atomics.store(this.w, 0, 0); Atomics.notify(this.w, 0); }
  empty() { return Atomics.load(this.w, 1) === Atomics.load(this.w, 2); }
  /** Appends `bytes`; false when it does not fit (a fixed buffer, or past its maximum). */
  push(bytes) {
    this.lock();
    try {
      let wr = this.w[1];
      if (wr === this.w[2]) { wr = 0; this.w[1] = 0; this.w[2] = 0; }
      const end = BOX_HEADER + wr + pad4(4 + bytes.length);
      if (end > this.sab.byteLength) {
        if (!this.sab.growable || end > this.sab.maxByteLength) return false;
        this.sab.grow(Math.min(this.sab.maxByteLength, Math.max(end, this.sab.byteLength * 2)));
      }
      const u8 = new Uint8Array(this.sab);
      new DataView(this.sab).setUint32(BOX_HEADER + wr, bytes.length, true);
      u8.set(bytes, BOX_HEADER + wr + 4);
      this.w[1] = wr + pad4(4 + bytes.length);
      return true;
    } finally { this.unlock(); }
  }
  /** The oldest record (a copy), or null. */
  pop() {
    if (this.empty()) return null;
    this.lock();
    try {
      const rd = this.w[2];
      if (rd === this.w[1]) return null;
      const len = new DataView(this.sab).getUint32(BOX_HEADER + rd, true);
      const out = new Uint8Array(this.sab, BOX_HEADER + rd + 4, len).slice();
      this.w[2] = rd + pad4(4 + len);
      if (this.w[2] === this.w[1]) { this.w[1] = 0; this.w[2] = 0; }
      return out;
    } finally { this.unlock(); }
  }
}

Object.assign(impls, {
  messaging: (ctx) => {
    const syms = () => ctx.internalBinding("symbols");
    const emit = ctx.perContextExports.emitMessage;
    const S = new WeakMap();
    // Doorbells: this thread's (mine: what its mailboxes' headers say, slot: its counter), while it has mailboxes
    // (belled: their ports) one waitAsync on it, from the count it last saw.
    const tid = ctx.host.thread?.tid ?? 0;
    let bell;
    const bells = () => (bell !== undefined ? bell : (bell = ctx.host.bells?.() ?? null));
    const canWait = typeof Atomics.waitAsync === "function";
    const belled = new Set();
    let mine = 0, slot = -1, seen = 0, waiting = false;
    const setWhose = (box, v) => { Atomics.store(box.w, 3, v); Atomics.notify(box.w, 3); };
    const claim = (box) => {
      const b = bells();
      if (!canWait || !b) return false;
      if (tid >= b.count) { setWhose(box, NO_BELL); return false; }
      mine = b.tag * b.count + tid + 1;
      slot = b.base + tid;
      setWhose(box, mine);
      return true;
    };
    // (no longer this thread's: on its way to another, its senders ring on the realm port meanwhile)
    const unclaim = (box) => { const v = mine || NO_BELL; if (box && Atomics.compareExchange(box.w, 3, v, 0) === v) Atomics.notify(box.w, 3); };
    // A relay's end (a pair's two ends share its id): its id and that of its inbox.
    const endKey = (id, sab) => id + ":" + new Int32Array(sab, 0, 6)[5];
    /** The thread whose `box` is (its header's): -1 for none (or no doorbells), -2 for one that has ended. */
    const owner = (box) => {
      const b = bells(), v = Atomics.load(box.w, 3) - 1;
      if (!b || v < 0) return -1;
      const t = v - b.tag * b.count;
      if (t < 0 || t >= b.count) return -1;
      return ctx.host.threadAlive(t) ? t : -2;
    };
    /** The doorbell of the thread whose `box` is: false if none. */
    const ring = (box) => {
      const t = owner(box);
      if (t < 0) return false;
      Atomics.add(bell.board, bell.base + t, 1);
      Atomics.notify(bell.board, bell.base + t);
      return true;
    };
    /** A { k: 0 } of node port state `s`: on its realm port, or (Firefox, one with a SharedArrayBuffer or a port) through
     * the controller, to the thread whose its other end is (its inbox's header; -1, none while the end is on its way to
     * one: the controller waits for its claim), where the process's threads have doorbells to say so; one with ports to
     * an end that closed or a thread that has ended goes nowhere (its ports closed, as node's to a closed port, the
     * ArrayBuffers it transfers detached). The relay has both inboxes: box, where the other end is; back, this end's,
     * whose realm port takes it if the other end is not in a thread in time (relay-bounced). */
    // (LOSES: any)
    const post = (s, msg, transfer, relayable) => {
      const whose = (relayable || LOSES) && s.outbox ? Atomics.load(s.outbox.w, 3) : NO_BELL;
      const t = whose > 0 ? owner(s.outbox) : -1;
      if (t === -2 || whose === CLOSED) { detach(transfer); return dropPorts(msg.v); }
      const b = whose !== NO_BELL && LOSES && ctx.host.relay && canWait ? bells() : null;
      if (!b) return s.remote.postMessage(msg, transfer);
      ctx.host.relay(t, { id: s.id, s: msg.s, v: msg.v, box: s.outbox.sab, back: s.inbox.sab, tag: b.tag, count: b.count }, transfer);
    };
    /** The ArrayBuffers of a transfer list detached (a message that goes nowhere: node's are). */
    const detach = (transfer) => {
      const abs = transfer.filter((t) => t instanceof ArrayBuffer);
      if (abs.length) try { nativeClone(abs, { transfer: abs }); } catch {}
    };
    // From the count it saw before it looked: what is rung after that ends the wait at once.
    const rung = () => {
      seen = Atomics.load(bell.board, slot);
      for (const p of belled) { const s = S.get(p); if (!s.inbox.empty()) { pump(p); flush(p); } }
      if (!belled.size) { waiting = false; return; }
      const w = Atomics.waitAsync(bell.board, slot, seen);
      if (w.async) w.value.then(rung); else ctx.host.defer(rung);
    };
    const listen = (p) => { belled.add(p); if (!waiting) { waiting = true; ctx.host.defer(rung); } };
    // The last one gone: its wait ends (no wait left behind).
    const unlisten = (p) => { if (belled.delete(p) && !belled.size && waiting) Atomics.notify(bell.board, slot); };
    // Remote ports by their pair's id, for a thread's exit fences (the realm messages it sent before it ended); by the
    // end (endKey), for relays.
    const byId = new Map(), ends = new Map();
    const unend = (p) => { const s = S.get(p); if (s.id && s.inbox) { const k = endKey(s.id, s.inbox.sab); if (ends.get(k) === p) ends.delete(k); } };
    // The node port here that sends to a port leaving in a mark (its peer), by mark.
    const carriedBy = new WeakMap();
    // Realm messages held for the end of the turn: { port, msg, transfer, carriers, posted } (carriers: the ports here
    // whose sends go inside it meanwhile).
    const batch = [];
    let batchQueued = false;
    const flushBatch = () => {
      batchQueued = false;
      while (batch.length) {
        const e = batch.shift();
        e.posted = true;
        for (const c of e.carriers) { const x = S.get(c); if (x.carrier?.entry === e) x.carrier = null; }
        post(e.from, e.msg, e.transfer, e.relayable);
      }
    };
    const flushFor = (realmPort) => { if (batch.some((e) => e.port === realmPort)) flushBatch(); };
    // Before an Atomics.wait (worker.js): the thread may wait for what these bring.
    ctx.host.beforeWait = () => { if (batch.length) flushBatch(); };
    const dataCloneError = (m) => new (ctx.perContextExports.DOMException ?? Error)(m, "DataCloneError");
    // Mailbox records: [u32 seq][v8.serialize of the message, ArrayBufferViews as structured clone has them].
    let codec = null;
    const NOT_CLONEABLE = new Error("not cloneable");
    const getCodec = () => {
      if (codec) return codec;
      const v8 = ctx.requireBuiltin("v8");
      const VIEWS = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, DataView, null, BigInt64Array, BigUint64Array];
      class Ser extends v8.Serializer {
        constructor() { super(); this._setTreatArrayBufferViewsAsHostObjects(true); }
        _writeHostObject(view) {
          // A view of shared memory shares it, as the realm's clone does: on the realm port (a copy here did not).
          if (Object.prototype.toString.call(view.buffer) === "[object SharedArrayBuffer]") throw NOT_CLONEABLE;
          let i = VIEWS.findIndex((C) => C && (C === DataView ? view instanceof DataView : Object.prototype.toString.call(view) === "[object " + C.name + "]"));
          if (i < 0) throw NOT_CLONEABLE;
          this.writeUint32(i);
          this.writeUint32(view.byteLength);
          this.writeRawBytes(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
        }
        // Thrown for each message with a SharedArrayBuffer (it goes on the realm port): one error, no stack each time.
        _getSharedArrayBufferId() { throw NOT_CLONEABLE; }
      }
      class Des extends v8.Deserializer {
        _readHostObject() {
          const C = VIEWS[this.readUint32()];
          const n = this.readUint32();
          const off = this._readRawBytes(n);
          const bytes = new Uint8Array(this.buffer.buffer, this.buffer.byteOffset + off, n).slice();
          return C === DataView ? new DataView(bytes.buffer) : new C(bytes.buffer, 0, n / C.BYTES_PER_ELEMENT);
        }
      }
      codec = {
        encode(seq, value) {
          const ser = new Ser();
          ser.writeUint32(seq);
          ser.writeHeader();
          ser.writeValue(value);
          return ser.releaseBuffer();
        },
        decode(bytes) {
          const des = new Des(bytes);
          const seq = des.readUint32();
          des.readHeader();
          return { seq, value: des.readValue() };
        },
      };
      return codec;
    };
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
    // Its peer closed: what it received and nobody took yet comes first (once it is started, or taken), then its
    // 'close', as node's.
    const peerGone = (p) => { const s = S.get(p); if (s.queue.length) { s.peerClosed = true; flush(p); } else closeOne(p); };
    const closeOne = (p) => {
      const s = S.get(p);
      if (s.closed) return;
      s.closed = true;
      s.queue.length = 0;
      if (s.inbox) setWhose(s.inbox, CLOSED);
      unend(p);
      unlisten(p);
      if (s.remote) { flushFor(s.remote); s.remote.onmessage = null; try { s.remote.close(); } catch {} }
      if (s.id && !s.webSent) byId.delete(s.id);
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
      unend(p);
      if (s.id) byId.delete(s.id);
      unlisten(p);
      live(p);
    };
    function MessagePort() { throw new TypeError("Illegal constructor"); }
    const make = () => {
      const p = Object.create(MessagePort.prototype);
      S.set(p, { peer: null, remote: null, broadcast: false, inbox: null, outbox: null, sseq: 0, rseq: 0, web: new Map(), queue: [], started: false, closed: false, refd: true, counted: false, posted: false, peerClosed: false, closeAt: -1 });
      p[syms().oninit]?.();
      return p;
    };
    /** What arrived for remote port `p`, in sequence order, from its realm port and its mailbox, into its queue. */
    const pump = (p) => {
      const s = S.get(p);
      for (;;) {
        if (s.closed) return;
        if (s.closeAt === s.rseq) { s.closeAt = -1; peerGone(p); return; }
        const w = s.web.get(s.rseq);
        if (w) { s.web.delete(s.rseq); s.rseq++; s.queue.push(w); continue; }
        if (!s.inbox || s.inbox.empty()) return;
        const rec = s.inbox.pop();
        if (!rec) return;
        let m;
        try { m = getCodec().decode(rec); } catch { return; }
        // A record ahead of a realm message still on its way waits for it (kept in order).
        if (m.seq !== s.rseq) { s.web.set(m.seq, { data: m.value, ports: [] }); continue; }
        s.rseq++;
        s.queue.push({ data: m.value, ports: [] });
      }
    };
    /** A realm port (or BroadcastChannel) as this thread's end of a node port, with its mailboxes. */
    const attach = (p, w, boxes) => {
      const s = S.get(p);
      s.remote = w;
      if (boxes) {
        s.id = boxes.id ?? null;
        if (s.id) byId.set(s.id, p);
        s.inbox = new Mailbox(boxes.inbox);
        s.outbox = new Mailbox(boxes.outbox);
        if (s.id) ends.set(endKey(s.id, s.inbox.sab), p);
        s.sseq = boxes.sseq ?? 0;
        s.rseq = boxes.rseq ?? 0;
      }
      if (s.inbox && claim(s.inbox)) listen(p);
      // (its peer closed, the { k: 1 } maybe lost on the way here)
      const c = s.inbox && s.closeAt < 0 ? Atomics.load(s.inbox.w, 6) : 0;
      if (c > 0) { s.closeAt = c - 1; ctx.host.defer(() => { pump(p); flush(p); }); }
      w.onmessage = (e) => {
        if (s.closed) return;
        const d = e.data;
        if (s.broadcast) { const { data, ports } = incoming(d?.v); s.queue.push({ data, ports }); return flush(p); }
        if (d?.k === 2) { if (s.inbox) Atomics.store(s.inbox.w, 4, 0); }
        else if (d?.k === 1) s.closeAt = d.s;
        else if (d?.k === 0) {
          const refs = s.portRefs && d.s < s.portRefs.count ? s.portRefs : null;
          s.web.set(d.s, incoming(refs ? withPorts(d.v, refs.ports) : d.v));
          if (refs && d.s === refs.count - 1) s.portRefs = null;
        }
        pump(p);
        flush(p);
      };
    };
    const remotePort = (w, boxes) => { const p = make(); attach(p, w, boxes); return p; };
    /** A channel to another thread: this thread's node port, and what goes to the other end. */
    // hold: what is sent goes nowhere until sendHeld or takeHeld (a thread's environment port, until the thread's start).
    // far: the thread that gets the other end (a thread's environment port), see portsEndedWith.
    const newRemote = ({ hold = false, far } = {}) => {
      const ch = new RealmChannel();
      const a = Mailbox.create(), b = Mailbox.create(), id = crypto.randomUUID();
      const local = remotePort(ch.port1, { id, inbox: a, outbox: b });
      if (far !== undefined) Object.assign(S.get(local), { far, env: true });
      if (hold) S.get(local).held = [];
      return { local, remote: { port: ch.port2, id, inbox: b, outbox: a } };
    };
    /** The messages held on `p` (as the realm would carry them) and their transfer list; later ones are sent. */
    const takeHeld = (p) => {
      const s = S.get(p);
      const held = s.held ?? [];
      s.held = null;
      for (const e of s.heldEntries ?? []) { e.posted = true; for (const c of e.carriers) { const x = S.get(c); if (x.carrier?.entry === e) x.carrier = null; } }
      s.heldEntries = null;
      s.sseq += held.length;
      return { messages: held.map(([v]) => v), transfer: held.flatMap(([, t]) => t) };
    };
    /** The messages held on `p` sent on its realm port (sequence 0, 1, ...), each realm port in them as its number in
     * the list returned (for the start): { messages: [{ __webpodHeld: count, ports }], transfer: ports }. */
    const sendHeld = (p) => {
      const s = S.get(p), held = s.held ?? [];
      takeHeld(p);
      // (a mark once: a port twice in a message is one port in the thread, as the realm's clone keeps it)
      const ports = [], refd = new Map();
      const refs = (v) => replaceIn(v, (x) => {
        if (!isMark(x)) return undefined;
        if (!refd.has(x)) {
          ports.push(x.__webpodPort);
          refd.set(x, { ...x, __webpodPort: null, __webpodPortRef: ports.length - 1, later: (x.later ?? []).map((l) => ({ ...l, v: refs(l.v) })) });
        }
        return refd.get(x);
      });
      held.forEach(([v, t], i) => s.remote.postMessage({ k: 0, s: i, v: refs(v) }, t.filter((x) => !(x instanceof RealmPort))));
      return { messages: [{ __webpodHeld: held.length, ports }], transfer: ports };
    };
    /** A thread's end of its environment port: what its parent held comes first (sequence 0, 1, ...), on the port with
     * its realm ports in initial (sendHeld's), or (an older parent's) all in initial. */
    const envPort = (w, boxes, initial = []) => {
      const sent = initial.length === 1 && initial[0]?.__webpodHeld !== undefined ? initial[0] : null;
      const p = remotePort(w, { ...boxes, rseq: sent ? 0 : initial.length });
      const s = S.get(p);
      if (sent) s.portRefs = { ports: sent.ports, count: sent.__webpodHeld };
      else for (const v of initial) s.queue.push(incoming(v));
      return p;
    };
    /** v with the realm ports sendHeld numbered (its marks' and their later messages'), each mark once. */
    const withPorts = (v, ports, done = new Map()) => replaceIn(v, (x) => {
      if (!x || typeof x !== "object" || typeof x.__webpodPortRef !== "number") return undefined;
      if (!done.has(x)) done.set(x, { ...x, __webpodPort: ports[x.__webpodPortRef], __webpodPortRef: undefined, later: (x.later ?? []).map((l) => ({ ...l, v: withPorts(l.v, ports, done) })) });
      return done.get(x);
    });
    const isMark = (x) => x && typeof x === "object" && RealmPort && x.__webpodPort instanceof RealmPort;
    // Ports in a received message become node ports (one each).
    const incoming = (v) => {
      const ports = [];
      const map = new Map();
      const data = replaceIn(v, (x) => {
        if (!isMark(x)) return undefined;
        if (!map.has(x)) {
          const p = remotePort(x.__webpodPort, x);
          for (const q of x.queued ?? []) S.get(p).queue.push(incoming(q));
          for (const l of x.later ?? []) S.get(p).web.set(l.s, incoming(l.v));
          map.set(x, p);
          ports.push(p);
        }
        return map.get(x);
      });
      return { data, ports };
    };
    /** The ports in a message that goes nowhere closed, as node closes them: their peers get their 'close'. */
    const dropPorts = (v) => void replaceIn(v, (x) => {
      if (!isMark(x)) return undefined;
      for (const l of x.later ?? []) dropPorts(l.v);
      if (x.inbox instanceof SharedArrayBuffer) setWhose({ w: new Int32Array(x.inbox, 0, 6) }, CLOSED);
      if (x.outbox instanceof SharedArrayBuffer) Atomics.store(new Int32Array(x.outbox, 0, 7), 6, x.sseq + 1);
      try { x.__webpodPort.postMessage({ k: 1, s: x.sseq }); x.__webpodPort.close(); } catch {}
      return null;
    });
    /** The realm ports in a message as it goes (its ports' marks, and those in their later messages). */
    const portsIn = (v, out = []) => {
      replaceIn(v, (x) => { if (!isMark(x)) return undefined; out.push(x.__webpodPort); for (const l of x.later ?? []) portsIn(l.v, out); return null; });
      return out;
    };
    // What the controller relayed (post): a { k: 0 } for the end here whose inbox msg.box is, into its sequence. One for
    // an end that is not here: closed (its inbox's header says), nowhere (its ports closed, as node's); gone on to another
    // thread, back to the controller, which finds that one. One that came back (relay-bounced: no thread had the end in
    // time, or one without a doorbell has it): on to the end's thread where one has it now, else on the realm port of
    // the sending end (msg.back's) if it is here; else (the end closed, its thread ended) nowhere.
    ctx.host.onRelay?.(({ type, msg }) => {
      const head = msg.box instanceof SharedArrayBuffer ? new Int32Array(msg.box, 0, 6) : null;
      if (type === "relay") {
        const p = head ? ends.get(endKey(msg.id, msg.box)) : null, x = p && S.get(p);
        if (x && !x.closed && x.remote) {
          x.web.set(msg.s, incoming(msg.v));
          pump(p);
          flush(p);
          return;
        }
        if (head && !x && Atomics.load(head, 3) !== CLOSED) return void ctx.host.relay(-1, { ...msg, hops: (msg.hops ?? 0) + 1 }, portsIn(msg.v));
        return dropPorts(msg.v);
      }
      const whose = head ? Atomics.load(head, 3) : CLOSED, t = whose > 0 ? owner({ w: head }) : -1;
      if (t >= 0 && (msg.hops ?? 0) <= 16) return void ctx.host.relay(t, { ...msg, hops: (msg.hops ?? 0) + 1 }, portsIn(msg.v));
      const p = (whose === 0 || whose === NO_BELL) && msg.back instanceof SharedArrayBuffer ? ends.get(endKey(msg.id, msg.back)) : null, x = p && S.get(p);
      if (x && !x.closed && x.remote) return void x.remote.postMessage({ k: 0, s: msg.s, v: msg.v }, portsIn(msg.v));
      dropPorts(msg.v);
    });
    /** Node port `t`, leaving for another thread: what to send in its place (its realm port in the transfer list). */
    // far: the thread it goes to, when known (that of the port it is sent on).
    const exportPort = (t, far) => {
      const st = S.get(t);
      if (st.closed) throw dataCloneError("A MessagePort was closed or transferred already");
      if (st.broadcast) throw dataCloneError("A BroadcastChannel cannot be transferred");
      if (st.remote) pump(t);
      unclaim(st.inbox);
      if (st.remote && !st.peerClosed && !st.web.size && st.closeAt < 0 && st.queue.every((m) => !m.ports.length)) {
        // As it is: its realm port takes its undelivered realm messages along, its mailboxes the rest, and what it
        // received and nobody took goes in the mark (without ports in it: no relay here, which would need this thread
        // to live on). A relay on its way here goes on from here to where the end is (onRelay).
        flushFor(st.remote);
        const mark = { __webpodPort: st.remote, id: st.id, inbox: st.inbox.sab, outbox: st.outbox.sab, sseq: st.sseq, rseq: st.rseq, queued: st.queue.map((m) => m.data) };
        st.remote.onmessage = null;
        neuter(t);
        return mark;
      }
      const { local, remote } = newRemote();
      const queued = st.queue.splice(0);
      // What it received and nobody took yet goes with it, as node moves a port's queue: the other thread can take it
      // at once (sync-message-port's counters, read with receiveMessageOnPort as the thread starts). From the first
      // message that carries ports on, they go through the new channel instead.
      let n = queued.findIndex((m) => m.ports.length);
      if (n < 0) n = queued.length;
      const carried = queued.slice(0, n).map((m) => m.data);
      S.get(local).sseq = n;
      // The port here that sends to it from now on.
      let sender = null;
      // (one whose peer closed: what it received, then its close, through the new channel)
      if (st.remote && st.peerClosed) { st.remote.onmessage = null; try { st.remote.close(); } catch {} }
      if (st.remote && !st.peerClosed) {
        // What it already received goes first, then this thread relays both ways.
        sender = local;
        for (const m of queued.slice(n)) send(local, m.data, []);
        const peer = S.get(t);
        const old = make();
        attach(old, peer.remote, { id: peer.id, inbox: peer.inbox.sab, outbox: peer.outbox.sab, sseq: peer.sseq, rseq: peer.rseq });
        S.get(old).web = peer.web;
        S.get(old).closeAt = peer.closeAt;
        neuter(t);
        // (neuter took the pair's id off: it is old's now, for the relays on their way to it)
        byId.set(S.get(old).id, old);
        relay(old, local);
        relay(local, old);
        pump(old);
      } else {
        const u = st.peer;
        neuter(t);
        for (const m of queued.slice(n)) send(local, m.data, []);
        // The peer stays here: it becomes the local end of the new channel.
        if (u && !S.get(u).closed) {
          const su = S.get(u), sl = S.get(local);
          su.peer = null;
          su.remote = sl.remote; su.inbox = sl.inbox; su.outbox = sl.outbox; su.sseq = sl.sseq; su.rseq = sl.rseq; su.web = sl.web; su.id = sl.id;
          attach(u, sl.remote);
          sl.remote = null;
          neuter(local);
          byId.set(su.id, u);
          ends.set(endKey(su.id, su.inbox.sab), u);
          if (far !== undefined) su.far = far;
          sender = u;
        } else {
          Atomics.store(S.get(local).outbox.w, 6, S.get(local).sseq + 1);
          S.get(local).remote.postMessage({ k: 1, s: S.get(local).sseq });
          setWhose(S.get(local).inbox, CLOSED);
          neuter(local);
        }
      }
      const mark = { __webpodPort: remote.port, id: remote.id, inbox: remote.inbox, outbox: remote.outbox, sseq: 0, rseq: n, queued: carried, later: [] };
      if (sender) carriedBy.set(mark, sender);
      return mark;
    };
    /** Messages `from` gets go on to `to` (a port this thread no longer owns, relayed). */
    const relay = (from, to) => {
      const s = S.get(from);
      s.started = true;
      s.refd = false;
      s.relay = to;
      const deliver = () => { while (s.queue.length) { const m = s.queue.shift(); try { send(to, m.data, []); } catch {} } };
      const orig = s.queue.push.bind(s.queue);
      s.queue.push = (...items) => { const n = orig(...items); deliver(); return n; };
      deliver();
    };
    /** Sends on remote port `p`: the mailbox when v8 can write it (no transfers), else the realm port. */
    // marks: the ports it carries (postMessage's), whose peers' sends go inside it until it is sent.
    const send = (p, value, transfer, marks) => {
      const s = S.get(p);
      const peers = marks ? [...marks.values()].map((x) => carriedBy.get(x)).filter((x) => x && !S.get(x).closed) : [];
      if (s.held) {
        const held = [value, transfer];
        s.held.push(held);
        if (peers.length) { const entry = { transfer, carriers: peers, posted: false }; (s.heldEntries ??= []).push(entry); carry(peers, marks, entry); }
        return;
      }
      const seq = s.sseq++;
      // (one with a SharedArrayBuffer: v8.serialize refused it, or a port's mark)
      let relayable = !!marks?.size;
      // Transferred ArrayBuffers are copied into the mailbox, then detached here: a receiver blocked in Atomics.wait
      // takes them too (sync-child-process's output chunks).
      if (s.outbox && transfer.every((t) => t instanceof ArrayBuffer)) {
        let bytes = null;
        try { bytes = getCodec().encode(seq, value); } catch { relayable = true; }
        if (bytes && s.outbox.push(bytes)) {
          if (transfer.length) try { nativeClone(transfer, { transfer }); } catch {}
          if (!ring(s.outbox) || (WEBKIT && Atomics.compareExchange(s.outbox.w, 4, 0, 1) === 0)) s.remote.postMessage({ k: 2 });
          return;
        }
      }
      s.webSent = true;
      // Its other end is in a message that has not gone yet: this goes inside it.
      const carrier = s.carrier && !s.carrier.entry.posted ? s.carrier : null;
      if (!carrier && !peers.length) return void post(s, { k: 0, s: seq, v: value }, transfer, relayable);
      // Thrown here, as postMessage throws, not when it goes.
      nativeClone(replaceIn(value, (x) => (isMark(x) ? null : undefined)));
      if (carrier) {
        carrier.mark.later.push({ s: seq, v: value });
        carrier.entry.transfer.push(...transfer);
        if (peers.length) carry(peers, marks, carrier.entry);
        return;
      }
      const entry = { port: s.remote, from: s, relayable, msg: { k: 0, s: seq, v: value }, transfer: [...transfer], carriers: peers, posted: false };
      batch.push(entry);
      carry(peers, marks, entry);
      if (!batchQueued) { batchQueued = true; queueMicrotask(flushBatch); }
    };
    /** The peers of the ports in marks send into entry (inside their mark) until it goes. */
    const carry = (peers, marks, entry) => {
      for (const x of marks.values()) { const peer = carriedBy.get(x); if (peer && peers.includes(peer)) { S.get(peer).carrier = { entry, mark: x }; carriedBy.delete(x); } }
    };
    const transferList = (transfer) => (Array.isArray(transfer) ? transfer : transfer?.transfer ?? []);
    Object.assign(MessagePort.prototype, {
      postMessage(value, transfer) {
        const s = S.get(this);
        const list = transferList(transfer);
        const ports = list.filter((t) => S.has(t));
        const rest = list.filter((t) => !S.has(t));
        if (ports.includes(this)) throw dataCloneError("Transfer list contains the source port");
        // To a closed port: nowhere, and the ports it would take are closed (node's: their peers get their 'close'), the
        // ArrayBuffers detached.
        const nowhere = () => { for (const t of ports) if (!S.get(t).closed) t.close(); detach(rest); return true; };
        if (s.remote) {
          if (s.closed) return nowhere();
          if (s.broadcast) {
            if (ports.length) throw dataCloneError("A BroadcastChannel message cannot transfer ports");
            try { s.remote.postMessage({ k: 0, v: value }); } catch (e) { throw dataCloneError(e?.message ?? String(e)); }
            return true;
          }
          const marks = new Map(ports.map((t) => [t, exportPort(t, s.far)]));
          const v = marks.size ? replaceIn(value, (x) => marks.get(x)) : value;
          try {
            send(this, v, [...rest, ...[...marks.values()].map((m) => m.__webpodPort)], marks);
          } catch (e) {
            throw dataCloneError(e?.message ?? String(e));
          }
          return true;
        }
        // In this thread: ports stay the same objects (placeholders through the clone).
        const marks = new Map(ports.map((t, i) => [t, { __webpodLocal: i }]));
        const marked = marks.size ? replaceIn(value, (x) => marks.get(x)) : value;
        let data = nativeClone(marked, { transfer: rest });
        if (marks.size) data = replaceIn(data, (x) => (x && typeof x === "object" && typeof x.__webpodLocal === "number" && Object.keys(x).length === 1 ? ports[x.__webpodLocal] : undefined));
        if (s.closed || !s.peer || S.get(s.peer).closed) return nowhere();
        const peer = S.get(s.peer);
        if (peer.tap) peer.tap(data, ports);
        else { peer.queue.push({ data, ports }); flush(s.peer); }
        return true;
      },
      start() { const s = S.get(this); s.started = true; live(this); if (s.remote) pump(this); flush(this); },
      close() {
        const s = S.get(this);
        if (s.remote && !s.closed && !s.broadcast && !s.held) {
          s.webSent = true;
          if (s.outbox) Atomics.store(s.outbox.w, 6, s.sseq + 1);
          try { s.remote.postMessage({ k: 1, s: s.sseq }); } catch {}
        }
        const peer = s.peer;
        closeOne(this);
        if (peer) peerGone(peer);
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
    // For impl-worker.js: a thread's environment channel (the parent's end, what goes to the thread), the thread's end.
    ctx.newRemoteChannel = newRemote;
    // A light thread's ports (impl-worker.js): what its local peer sends goes to f at once, in the sender's call (f(data,
    // ports), what it had received first), not through this thread's event loop, which a parent blocked right after it
    // posted does not run.
    ctx.tapPort = (p, f) => { const s = S.get(p); s.tap = f; for (const m of s.queue.splice(0)) f(m.data, m.ports); };
    // A light thread's message to its Worker (impl-worker.js): a copy of its own already (the browser's clone of
    // it), so to the peer of p as it is, without another clone; in this callback when nothing waits before it there nor
    // at the peers of `after` (the thread's other ports: what they got first comes first, as it did through the loop).
    const waits = (x) => { const o = S.get(x)?.peer; return !!o && (S.get(o).posted || S.get(o).queue.length > 0); };
    ctx.passLocal = (p, data, after = []) => {
      const s = S.get(p);
      if (s.closed || !s.peer || S.get(s.peer).closed) return;
      const peer = S.get(s.peer);
      if (peer.tap) return peer.tap(data, []);
      if (peer.started && !peer.posted && !peer.queue.length && !after.some(waits)) return void emit.call(s.peer, data, [], "message");
      peer.queue.push({ data, ports: [] });
      flush(s.peer);
    };
    ctx.remotePort = remotePort;
    ctx.takeHeld = takeHeld;
    ctx.sendHeld = sendHeld;
    ctx.envPort = envPort;
    // A thread's realm messages are on other channels than its exit: the exit says how many each port sent
    // (fences), and the parent's ends are caught up when they got that many (or closed) or are not here.
    ctx.host.fences = () => {
      flushBatch();
      return [...byId.values()].map((p) => S.get(p)).filter((x) => x.webSent).map((x) => ({ id: x.id, s: x.sseq }));
    };
    ctx.fencesMet = (fences) => (fences ?? []).every((f) => { const p = byId.get(f.id); if (!p) return true; const x = S.get(p); if (x.remote) pump(p); return x.closed || x.rseq >= f.s; });
    // A thread's ports close as it ends (node closes the ports of a thread's environment): its exit lists those it
    // still had (held, ids; null: terminated, so all those that went to it). Their ends here get their 'close', once
    // what they received is delivered, and no longer keep this thread alive.
    ctx.portsEndedWith = (tid, held) => {
      const ids = held ? new Set(held) : null;
      for (const [id, p] of byId) {
        const x = S.get(p);
        if (x.far !== tid || x.env || x.closed || (ids && !ids.has(id))) continue;
        pump(p);
        if (!x.closed) peerGone(p);
      }
    };
    // The ids of this thread's ports to another thread (for its exit).
    ctx.host.heldPorts = () => [...byId].filter(([, p]) => !S.get(p).closed).map(([id]) => id);
    const take = (p) => {
      const s = S.get(p);
      if (s.remote && !s.broadcast) pump(p);
      const m = s.queue.length ? s.queue.shift() : null;
      if (s.peerClosed && !s.queue.length) closeOne(p);
      return m;
    };
    return {
      MessagePort, MessageChannel,
      // The realm's DOMException is the global one user code sees (and the realm's own APIs throw): node's errors
      // (lazyDOMException: AbortError, TimeoutError, ...) are that class too, so instanceof DOMException holds.
      DOMException: globalThis.DOMException ?? ctx.perContextExports.DOMException,
      exposeLazyDOMExceptionProperty: (target) => { if (!("DOMException" in target)) Object.defineProperty(target, "DOMException", { value: ctx.perContextExports.DOMException, writable: true, configurable: true }); },
      structuredClone: (value, options) => nativeClone(value, options),
      checkMessagePort: (p) => S.has(p),
      drainMessagePort: (p) => { for (let m; (m = take(p)); ) emit.call(p, m.data, m.ports, "message"); },
      receiveMessageOnPort: (p) => { const m = take(p); return m ? m.data : syms().no_message_symbol; },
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
