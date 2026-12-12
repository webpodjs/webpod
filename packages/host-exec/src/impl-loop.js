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
// The realm timer of scheduleTimer, to be set in the next turn (a realm timer's id is a positive number).
const ARMING = -1;
// call()'s arguments when there are none, and a callback that does nothing.
const NO_ARGS = Object.freeze([]), NOOP = () => {};
export class Loop {
  constructor(ctx) {
    this.ctx = ctx; this.start = hostNow(); this.refs = 0; this.timerRef = false; this.timer = null; this.timerDue = 0;
    this.immediatePosted = false; this.exiting = false; this.checkPosted = false;
    // The round of timers or immediates running (phase), one that goes on in the next turn (resume), the timers' time.
    this.phase = null; this.resume = null; this.timersNow = 0; this.timersDue = false;
    // A callback from the host ran since the last round of immediates (node's poll phase: its check phase is next).
    this.polled = false;
    const ch = new MessageChannel(); this.port = ch.port2; ch.port1.onmessage = () => this.turn(); this.post = () => ch.port2.postMessage(0);
    // Each MessageChannel task is one loop iteration (a round of timers that goes on, immediates, then the idle check).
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
  callback(fn) { return this.call(fn, arguments.length > 1 ? Array.prototype.slice.call(arguments, 1) : NO_ARGS); }
  /**
   * callback(fn, ...args); when fn threw (an uncaught exception, handled) and again() says so, fn again at once, before
   * the tick queue: node's RunTimers and CheckImmediate go on with the round so.
   */
  call(fn, args, again) {
    let r;
    const outer = this.inCallback;
    this.inCallback = true;
    const t0 = outer ? 0 : hostNow();
    // A callback from the host starts in the root async context frame and leaves it so (impl-acf.js), as
    // InternalCallbackScope; a binding's request or handle sets its own around its callback.
    if (!outer) this.ctx.acfFrame?.set(undefined);
    if (!outer && this.phase === null) this.polled = true;
    // (the inspector's shadow stack: nothing of the program's is below this callback)
    if (!outer) this.ctx.inspector?.unwind();
    for (;;) {
      try { r = args.length ? Reflect.apply(fn, undefined, args) : fn(); break; } catch (e) { this.ctx.fatal(e, false); }
      if (this.exiting || !again?.()) break;
      if (!outer) this.ctx.acfFrame?.set(undefined);
    }
    if (!outer) try { this.tick(); } catch (e) { this.ctx.fatal(e, false); }
    if (!outer) this.ctx.acfFrame?.set(undefined);
    this.inCallback = outer;
    if (!outer && this.ctx.host?.stats) { this.ctx.host.stats.busyMs += hostNow() - t0; this.ctx.host.stats.callbacks++; }
    this.schedule();
    return r;
  }
  schedule() { if (!this.checkPosted) { this.checkPosted = true; this.post(); } }
  // A loop iteration: the rest of a round of timers, then the immediates (node's check phase).
  turn() {
    this.checkPosted = false;
    if (this.exiting) return;
    if (this.timer === ARMING) this.timer = this.ctx.host.setTimeout(() => this.fire(), Math.max(0, this.timerDue - this.now()));
    // Between two callbacks of a round, the ticks the microtasks queued run after all of them, then their own
    // microtasks, before the round goes on (node's processTicksAndRejections).
    if (this.resume !== null && (this.ctx.tickInfo?.[0] || this.ctx.tickInfo?.[1])) { this.call(NOOP, NO_ARGS); return; }
    if (this.resume === "timers") {
      this.resume = null;
      this.runTimers(this.timersNow);
      if (this.resume !== null || this.exiting) return;
    }
    const info = this.ctx.immediateInfo, resumed = this.resume === "check";
    if (info && (info[0] > 0 || resumed) && this.ctx.processImmediate) {
      this.resume = null;
      this.polled = false;
      this.phase = "check";
      this.call(this.ctx.processImmediate, NO_ARGS, () => info[2] === 1);
      this.phase = null;
      if (this.resume !== null) return;
    }
    if (this.timersDue && !this.exiting) { this.timersDue = false; this.runTimers(this.now()); }
    if (this.exiting || this.resume !== null) return;
    if (!this.alive()) this.settle();
  }
  /**
   * The timers binding's, between two timers or two immediates of a round: node runs the tick queue and the microtasks
   * there (runNextTicks), the realm runs its microtasks once this task ends. So the round goes on in a turn of its own
   * (MessageChannel: no 4 ms clamp), the timers with the same time; no timer fires meanwhile. After an exit: none.
   */
  yieldTurn() {
    if (this.exiting) return true;
    if (this.phase === null) return false;
    this.resume = this.phase;
    // The timers' round schedules the next one at its end; a timer due meanwhile in a round of immediates runs after it.
    if (this.phase === "timers" && this.timer !== null) { this.ctx.host.clearTimeout(this.timer); this.timer = null; }
    this.schedule();
    return true;
  }
  // The realm reports an unhandled rejection in a task of its own, after the one that rejected: one more turn
  // of the realm's loop before deciding the process is idle, so it is seen (and exits 1) as in node.
  settle() {
    if (this.settling) return;
    this.settling = true;
    this.ctx.host.setTimeout(() => { this.settling = false; if (!this.exiting && !this.alive()) this.idle(); }, 0);
  }
  alive() { return this.resume !== null || this.refs > 0 || (this.timer !== null && this.timerRef) || (this.ctx.immediateInfo?.[1] ?? 0) > 0 || (this.ctx.immediateInfo?.[0] ?? 0) > 0; }
  ref() { this.refs++; }
  unref() { this.refs--; this.schedule(); }
  scheduleTimer(ms) {
    if (this.timer !== null) { this.ctx.host.clearTimeout(this.timer); this.timer = null; }
    // A round of timers that goes on: its end schedules the next one.
    if (this.resume === "timers") return;
    this.timerDue = this.now() + Math.max(1, ms);
    // From the realm's timer (fire), the next one is set in a turn of its own: the realm clamps a timer set by a
    // chain of timers to 4 ms (HTML's timer nesting), node's next one is set so every time, and a setTimeout(f, 0) in a
    // chain of them came after 4 ms, not 1.
    if (this.inTimer && ms < 4) { this.timer = ARMING; this.schedule(); return; }
    this.timer = this.ctx.host.setTimeout(() => this.fire(), Math.max(1, ms));
  }
  fire() {
    this.timer = null;
    // Not between two immediates of a round: after them (node's next iteration). Nor before the immediates a host
    // callback queued (an I/O completion's setImmediate runs before its setTimeout(0), node's check phase before the next
    // timers), whose turn is posted: the realm's timer can come first, when the callback took longer than the timer.
    if (this.resume === "check" || (this.polled && this.checkPosted && (this.ctx.immediateInfo?.[0] ?? 0) > 0)) { this.timersDue = true; return; }
    this.inTimer = true;
    try { this.runTimers(this.now()); } finally { this.inTimer = false; }
    this.schedule();
  }
  // node's RunTimers: processTimers with the loop's time, again after an uncaught exception that was handled; its
  // result the next expiry (negative: unref'd), when the round did not yield.
  runTimers(now) {
    this.phase = "timers";
    this.timersNow = now;
    const next = this.call(this.ctx.processTimers, [now], () => true);
    this.phase = null;
    if (this.resume === "timers" || this.exiting) return;
    if (next) { this.timerRef = next > 0; this.scheduleTimer(Math.abs(next) - this.now()); }
  }
  /** Nothing keeps the loop alive: beforeExit, then exit (node's SpinEventLoop / EmitProcessExit). */
  idle() {
    const process = this.ctx.process;
    this.ctx.trace("idle", "refs=" + this.refs + " timer=" + (this.timer !== null) + " timerRef=" + this.timerRef + " imm=" + Array.from(this.ctx.immediateInfo ?? []));
    const code = () => (this.ctx.exitInfo[2] ? this.ctx.exitInfo[1] : 0);
    if (!this.beforeExitDone) {
      this.callback(() => process.emit("beforeExit", code()));
      if (this.alive()) return;
      // What its handlers started in promises runs first (node's test runner writes its summary so, through its
      // reporter's streams): node drains the microtask queue before it looks at the loop again.
      this.ctx.host.setTimeout(() => { if (!this.exiting && !this.alive()) this.exit(code()); }, 0);
      return;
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
// HdrHistogram_c (node's deps/histogram) as node_histogram.cc uses it: buckets of sub_bucket_count values each, a
// value's precision 10^-figures. Values are integers up to 2^53 (Numbers): no 32-bit shifts here.
const P2 = (n) => 2 ** n;
const bitLength = (x) => { const hi = Math.floor(x / 2 ** 32); return hi ? 64 - Math.clz32(hi) : 32 - Math.clz32(x >>> 0); };
const INT64_MAX = 9223372036854775807n;
class HdrHistogram {
  constructor(lowest, highest, figures) {
    const subMag = Math.ceil(Math.log2(2 * 10 ** figures));
    this.halfMag = Math.max(subMag, 1) - 1;
    this.unit = bitLength(lowest) - 1;
    this.subCount = P2(this.halfMag + 1);
    this.half = this.subCount / 2;
    this.maskBits = bitLength((this.subCount - 1) * P2(this.unit));
    let untrackable = this.subCount * P2(this.unit), buckets = 1;
    while (untrackable <= highest) { untrackable *= 2; buckets++; }
    this.counts = new Float64Array((buckets + 1) * this.half);
    this.highest = highest;
    this.reset();
  }
  reset() { this.counts.fill(0); this.total = 0; this.minV = Infinity; this.maxV = 0; }
  bucketOf(v) { return Math.max(bitLength(v), this.maskBits) - this.unit - (this.halfMag + 1); }
  subOf(v, b) { return Math.floor(v / P2(b + this.unit)); }
  indexOf(v) { const b = this.bucketOf(v); return (b + 1) * P2(this.halfMag) + this.subOf(v, b) - this.half; }
  valueAt(i) { let b = Math.floor(i / P2(this.halfMag)) - 1, s = (i % this.half) + this.half; if (b < 0) { s -= this.half; b = 0; } return s * P2(b + this.unit); }
  lowestEq(v) { const b = this.bucketOf(v); return this.subOf(v, b) * P2(b + this.unit); }
  sizeEq(v) { const b = this.bucketOf(v); return P2(this.unit + (this.subOf(v, b) >= this.subCount ? b + 1 : b)); }
  highestEq(v) { return this.lowestEq(v) + this.sizeEq(v) - 1; }
  medianEq(v) { return this.lowestEq(v) + Math.floor(this.sizeEq(v) / 2); }
  record(v, n = 1) {
    if (v < 0 || v > this.highest) return false;
    const i = this.indexOf(v);
    if (i < 0 || i >= this.counts.length) return false;
    this.counts[i] += n; this.total += n;
    if (v < this.minV && v !== 0) this.minV = v;
    if (v > this.maxV) this.maxV = v;
    return true;
  }
  min() { return this.counts[0] > 0 ? 0 : this.minV === Infinity ? INT64_MAX : this.lowestEq(this.minV); }
  max() { return this.maxV === 0 ? 0 : this.highestEq(this.maxV); }
  each(f) { for (let i = 0; i < this.counts.length; i++) if (this.counts[i]) f(this.valueAt(i), this.counts[i]); }
  mean() { let t = 0; this.each((v, n) => { t += n * this.medianEq(v); }); return t / this.total; }
  stddev() { const m = this.mean(); let t = 0; this.each((v, n) => { const d = this.medianEq(v) - m; t += d * d * n; }); return Math.sqrt(t / this.total); }
  percentile(p) {
    const want = Math.max(Math.floor((Math.min(p, 100) / 100) * this.total + 0.5), 1);
    let v = 0;
    for (let i = 0, seen = 0; i < this.counts.length; i++) { seen += this.counts[i]; if (seen >= want) { v = this.valueAt(i); break; } }
    return p === 0 ? this.lowestEq(v) : this.highestEq(v);
  }
  // hdr_iter_percentile_init(h, 1) as node's Percentiles walks it: [percentile, the value of its bucket] while the
  // counts reach each next percentile (halving the distance to 100 each time), then once more with 100.
  percentiles(f) {
    let i = -1, count = 0, cum = 0, value = 0, to = 0, pct = 0, last = false;
    const basic = () => { if (cum >= this.total || i + 1 >= this.counts.length) return false; i++; count = this.counts[i]; cum += count; value = this.valueAt(i); return true; };
    const step = () => {
      if (cum >= this.total) { if (last) return false; last = true; pct = 100; return true; }
      if (i === -1 && !basic()) return false;
      do {
        if (count !== 0 && to <= (100 * cum) / this.total) {
          pct = to;
          to += 100 / P2(Math.trunc(Math.log(100 / (100 - to)) / Math.log(2)) + 1);
          return true;
        }
      } while (basic());
      return true;
    };
    while (step()) f(pct, value);
  }
}
// performance.Histogram's handle (node_histogram.cc): count and exceeds besides the HDR's, recordDelta from the previous call.
class HistogramHandle {
  constructor(lowest = 1, highest = Number.MAX_SAFE_INTEGER, figures = 3) { this.h = new HdrHistogram(Number(lowest), Number(highest), figures); this.n = 0; this.over = 0; this.prev = 0; }
  record(v) { if (this.h.record(Number(v))) this.n++; else this.over++; }
  recordDelta() { const t = Number(process_hrtime()); if (this.prev > 0) this.record(t - this.prev); this.prev = t; }
  add(o) { this.n += o.n; this.over += o.over; if (o.prev > this.prev) this.prev = o.prev; o.h.each((v, k) => this.h.record(v, k)); }
  reset() { this.h.reset(); this.n = 0; this.over = 0; this.prev = 0; }
  count() { return this.n; } countBigInt() { return BigInt(this.n); }
  exceeds() { return this.over; } exceedsBigInt() { return BigInt(this.over); }
  min() { return Number(this.h.min()); } minBigInt() { return BigInt(this.h.min()); }
  max() { return this.h.max(); } maxBigInt() { return BigInt(this.h.max()); }
  mean() { return this.h.mean(); } stddev() { return this.h.stddev(); }
  percentile(p) { return this.h.percentile(p); } percentileBigInt(p) { return BigInt(this.h.percentile(p)); }
  percentiles(map) { this.h.percentiles((k, v) => map.set(k, v)); }
  percentilesBigInt(map) { this.h.percentiles((k, v) => map.set(k, BigInt(v))); }
}
const hostPerfNow = performance.now.bind(performance), hostPerfOrigin = performance.timeOrigin;
const process_hrtime = () => Math.round((hostPerfOrigin + hostPerfNow()) * 1e6);

Object.assign(impls, {
  task_queue: (ctx, b) => {
    // runMicrotasks() cannot drain the realm's microtask queue, so a nextTick scheduled from a
    // microtask (after a callback's tick already ran) would wait for the next callback. Node runs
    // it in the same callback scope; here a microtask runs the tick queue as soon as one is scheduled
    // (between two callbacks of a round of timers or immediates, the next turn does: Loop.turn).
    const raw = b.tickInfo;
    let posted = false;
    const tickInfo = new Proxy(raw, {
      get: (t, k) => t[k],
      set: (t, k, v) => {
        t[k] = v;
        if (k === "0" && v === 1 && !ctx.loop.inCallback && !posted && ctx.loop.resume === null) {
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
  // The milestones' constants are not enumerable in node's binding (so not in node-ref): lib/internal/perf/utils.js
  // reads performance.timeOrigin from milestones[TIME_ORIGIN_TIMESTAMP] (µs since the epoch), NaN without them
  // (emscripten's clock_time_get then throws: @img/sharp-wasm32). Times are on now()'s clock (ms since the loop
  // started): the origin is 0, the milestones node does not have here -1.
  performance: (ctx, b) => ({
    Histogram: HistogramHandle,
    // monitorEventLoopDelay: a timer every resolution ms that does not keep the loop alive, each tick a recordDelta.
    createELDHistogram: (resolution) => {
      const handle = new HistogramHandle(1, Number.MAX_SAFE_INTEGER, 3);
      let timer = null;
      return Object.assign(handle, {
        start: () => { if (timer) return false; handle.prev = 0; timer = ctx.requireBuiltin("timers").setInterval(() => handle.recordDelta(), resolution); timer.unref(); return true; },
        stop: () => { if (!timer) return false; ctx.requireBuiltin("timers").clearInterval(timer); timer = null; return true; },
      });
    },
    constants: { ...b.constants, NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN_TIMESTAMP: 0, NODE_PERFORMANCE_MILESTONE_TIME_ORIGIN: 1, NODE_PERFORMANCE_MILESTONE_ENVIRONMENT: 2, NODE_PERFORMANCE_MILESTONE_NODE_START: 3, NODE_PERFORMANCE_MILESTONE_V8_START: 4, NODE_PERFORMANCE_MILESTONE_LOOP_START: 5, NODE_PERFORMANCE_MILESTONE_LOOP_EXIT: 6, NODE_PERFORMANCE_MILESTONE_BOOTSTRAP_COMPLETE: 7 },
    milestones: Float64Array.of((hostOrigin + ctx.loop.start) * 1000, 0, -1, -1, -1, -1, -1, -1),
    now: () => ctx.loop.now(),
    getTimeOrigin: () => 0, getTimeOriginTimestamp: () => (hostOrigin + ctx.loop.start) * 1000,
    loopIdleTime: () => 0, markBootstrapComplete: () => ctx.host.mark?.("bootstrapped"), setupObservers: () => {}, installGarbageCollectionTracking: () => {}, removeGarbageCollectionTracking: () => {}, notify: () => {}, markMilestone: () => {},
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
      yieldTurn: () => ctx.loop.yieldTurn(),
    };
  },
});
