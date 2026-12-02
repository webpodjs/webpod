// The event loop: what libuv and node's InternalCallbackScope do around every callback into JS.
// ctx.loop.callback(fn, ...args) runs fn, then the nextTick queue (task_queue's tick callback);
// timers and immediates as node's timers binding expects; liveness by refcount; exit when idle.
import { impls } from "./impls.js";
// The realm's own clock, taken before node replaces globalThis.performance with its own (which calls back into us).
const hostPerformance = globalThis.performance;
const hostNow = hostPerformance.now.bind(hostPerformance);
const hostOrigin = hostPerformance.timeOrigin;
// Node replaces globalThis.queueMicrotask with its own (which calls enqueueMicrotask below).
const hostQueueMicrotask = globalThis.queueMicrotask;
export class Loop {
  constructor(ctx) {
    this.ctx = ctx; this.start = hostNow(); this.refs = 0; this.timerRef = false; this.timer = null; this.timerDue = 0;
    this.immediatePosted = false; this.exiting = false; this.checkPosted = false;
    const ch = new MessageChannel(); this.port = ch.port2; ch.port1.onmessage = () => this.turn(); this.post = () => ch.port2.postMessage(0);
    // Each MessageChannel task is one loop iteration (immediates, then the idle check).
  }
  now() { return hostNow() - this.start; }
  tick() {
    const { tickInfo, tickCallback } = this.ctx;
    if (tickCallback && (tickInfo[0] || tickInfo[1])) tickCallback();
  }
  /**
   * Calls into JS from the host (a completion, a timer, data on a stream). As node's InternalCallbackScope, only
   * the outermost one runs the tick queue: one made while JS runs (a binding that calls back before it returns) must
   * not run nextTicks in the middle of that JS. JS in a microtask runs outside any callback, where such a call would
   * be the outermost: what a binding hands over there comes from a microtask of its own (net-client.js's resume()).
   */
  callback(fn, ...args) {
    let r;
    const outer = this.inCallback;
    this.inCallback = true;
    const t0 = outer ? 0 : hostNow();
    try { r = fn(...args); } catch (e) { this.ctx.fatal(e, false); }
    if (!outer) try { this.tick(); } catch (e) { this.ctx.fatal(e, false); }
    this.inCallback = outer;
    if (!outer && this.ctx.host?.stats) { this.ctx.host.stats.busyMs += hostNow() - t0; this.ctx.host.stats.callbacks++; }
    this.schedule();
    return r;
  }
  schedule() { if (!this.checkPosted) { this.checkPosted = true; this.post(); } }
  turn() {
    this.checkPosted = false;
    const info = this.ctx.immediateInfo;
    if (info && info[0] > 0 && this.ctx.processImmediate) this.callback(this.ctx.processImmediate);
    if (this.exiting) return;
    if (!this.alive()) this.settle();
  }
  // The realm reports an unhandled rejection in a task of its own, after the one that rejected: one more turn
  // of the realm's loop before deciding the process is idle, so it is seen (and exits 1) as in node.
  settle() {
    if (this.settling) return;
    this.settling = true;
    this.ctx.host.setTimeout(() => { this.settling = false; if (!this.exiting && !this.alive()) this.idle(); }, 0);
  }
  alive() { return this.refs > 0 || (this.timer !== null && this.timerRef) || (this.ctx.immediateInfo?.[1] ?? 0) > 0 || (this.ctx.immediateInfo?.[0] ?? 0) > 0; }
  ref() { this.refs++; }
  unref() { this.refs--; this.schedule(); }
  scheduleTimer(ms) {
    if (this.timer !== null) this.ctx.host.clearTimeout(this.timer);
    this.timerDue = this.now() + Math.max(1, ms);
    this.timer = this.ctx.host.setTimeout(() => this.fire(), Math.max(1, ms));
  }
  fire() {
    this.timer = null;
    const next = this.callback(this.ctx.processTimers, this.now());
    if (next) { this.timerRef = next > 0; this.scheduleTimer(Math.abs(next) - this.now()); }
    this.schedule();
  }
  /** Nothing keeps the loop alive: beforeExit, then exit (node's SpinEventLoop / EmitProcessExit). */
  idle() {
    const process = this.ctx.process;
    this.ctx.trace("idle", "refs=" + this.refs + " timer=" + (this.timer !== null) + " timerRef=" + this.timerRef + " imm=" + Array.from(this.ctx.immediateInfo ?? []));
    const code = () => (this.ctx.exitInfo[2] ? this.ctx.exitInfo[1] : 0);
    if (!this.beforeExitDone) {
      this.callback(() => process.emit("beforeExit", code()));
      if (this.alive()) return;
    }
    this.exit(code());
  }
  exit(code) {
    if (this.exiting) return;
    this.exiting = true;
    const process = this.ctx.process;
    try { process._exiting = true; process.emit("exit", code); } catch (e) { this.ctx.host.write(2, String(e?.stack ?? e) + "\n"); code = 7; }
    this.ctx.host.exit(this.ctx.exitInfo[2] ? this.ctx.exitInfo[1] : code);
  }
}
Object.assign(impls, {
  task_queue: (ctx, b) => {
    // runMicrotasks() cannot drain the realm's microtask queue, so a nextTick scheduled from a
    // microtask (after a callback's tick already ran) would wait for the next callback. Node runs
    // it in the same callback scope; here a microtask runs the tick queue as soon as one is scheduled.
    const raw = b.tickInfo;
    let posted = false;
    const tickInfo = new Proxy(raw, {
      get: (t, k) => t[k],
      set: (t, k, v) => {
        t[k] = v;
        if (k === "0" && v === 1 && !ctx.loop.inCallback && !posted) {
          posted = true;
          hostQueueMicrotask(() => { posted = false; if (raw[0]) ctx.loop.callback(() => {}); });
        }
        return true;
      },
    });
    ctx.tickInfo = tickInfo;
    ctx.host.onRejection?.((type, promise, reason) => ctx.loop.callback(() => ctx.promiseRejectCallback?.(type, promise, reason)));
    return {
      tickInfo,
      setTickCallback: (f) => { ctx.tickCallback = f; },
      runMicrotasks: () => {},
      enqueueMicrotask: (f) => hostQueueMicrotask(f),
      setPromiseRejectCallback: (f) => { ctx.promiseRejectCallback = f; },
    };
  },
  performance: (ctx, b) => ({
    now: () => ctx.loop.now(),
    getTimeOrigin: () => 0, getTimeOriginTimestamp: () => (hostOrigin + ctx.loop.start) * 1000,
    loopIdleTime: () => 0, markBootstrapComplete: () => {}, setupObservers: () => {}, installGarbageCollectionTracking: () => {}, removeGarbageCollectionTracking: () => {}, notify: () => {}, markMilestone: () => {},
  }),
  timers: (ctx, b) => {
    ctx.immediateInfo = b.immediateInfo;
    return {
      immediateInfo: b.immediateInfo, timeoutInfo: b.timeoutInfo,
      setupTimers: (pi, pt) => { ctx.processImmediate = pi; ctx.processTimers = pt; },
      getLibuvNow: () => ctx.loop.now(),
      scheduleTimer: (ms) => { ctx.trace("scheduleTimer", String(ms)); ctx.loop.scheduleTimer(ms); },
      toggleTimerRef: (v) => { ctx.loop.timerRef = v; ctx.loop.schedule(); },
      toggleImmediateRef: () => ctx.loop.schedule(),
    };
  },
});
