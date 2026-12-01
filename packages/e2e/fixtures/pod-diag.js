// Diagnostics for the real-engine fixtures: while a step takes longer than `everyMs`, logs the
// step and every device ring's state (head/tail and waiter flags of both directions, read from
// the engine memory) and the engine's counters, so a hang shows which side stopped consuming and
// whether the vCPU and the main loop still run. Pass `diag.createWorker` as
// `engine.createWorker` to see the rings during boot too.
const HEAD = 16, TAIL = 32, CONSUMER_WAITING = 48, PRODUCER_WAITING = 49;

function ring(memory, offset) {
  const w = new Int32Array(memory, offset, 64);
  const head = Atomics.load(w, HEAD) >>> 0;
  const tail = Atomics.load(w, TAIL) >>> 0;
  return `h=${head} t=${tail} cw=${Atomics.load(w, CONSUMER_WAITING)} pw=${Atomics.load(w, PRODUCER_WAITING)}${head !== tail ? " PENDING" : ""}`;
}

export function ringStates({ memory, devices }) {
  return devices
    .map((d) => `${d.class}:${d.serial ?? d.name ?? d.id} to[${ring(memory, d.toEngine)}] from[${ring(memory, d.fromEngine)}]`)
    .join("\n  ");
}

/**
 * The engine's statistics ({ type: "jit" | "stats", offset }, src/include/qemu/webpod-stats.h):
 * tci/wasm executions show whether the vCPU runs, v2 main loop iterations and BQL waits whether the
 * main loop does.
 */
export function engineStats(memory, offset) {
  const v = new DataView(memory, offset, 184);
  let s = `tci=${v.getBigUint64(16, true)} wasm=${v.getBigUint64(24, true)} inst=${v.getBigUint64(32, true)}`;
  if (v.getUint32(12, true) >= 2) {
    s += ` mainLoop=${v.getBigUint64(48, true)} bqlWaitMs=${Math.round(v.getFloat64(56, true))} bqlContended=${v.getBigUint64(64, true)}`;
  }
  // v3: where the main loop is (0 dispatching, 1 acquiring the glib context, 2 in poll, 3 retaking the BQL).
  if (v.getUint32(12, true) >= 3) s += ` mainLoopPhase=${v.getUint32(104, true)} pollTimeoutMs=${v.getInt32(108, true)}`;
  // v4: JIT module cap, the engine Worker's mailbox watchdog (still ticking: the Worker runs, a
  // notification was lost; frozen: the Worker itself is blocked), main loop sleeps, 9P in flight.
  if (v.getUint32(12, true) >= 4) {
    const w = new DataView(memory, offset, 144);
    s += ` jitLive=${w.getUint32(116, true)}/${w.getInt32(112, true)} jitFailures=${w.getUint32(120, true)}`;
    s += ` watchdogTicks=${w.getUint32(124, true)} pollSleeps=${w.getBigUint64(128, true)} p9Inflight=${w.getUint32(136, true)}`;
  }
  // v5: TB regions (several TBs per wasm module, engines/qemu-wasm/tb-regions.js).
  if (v.getUint32(12, true) >= 5) s += ` regions=${v.getBigUint64(152, true)} regionTbs=${v.getBigUint64(160, true)}`;
  return s;
}

/**
 * Wraps fixture steps: `await diag.step("exec cat", () => pod.exec(...))`. `extra()` adds context
 * to each report (e.g. the console tail).
 */
export function podDiag(log, extra = () => "", everyMs = 20000) {
  let rings = null;
  let stats = null;
  let current = null;
  const timer = setInterval(() => {
    if (!current || performance.now() - current.since < everyMs) return;
    log(`[diag] step "${current.name}" running for ${Math.round(performance.now() - current.since)} ms ${extra()}` + (stats !== null && rings ? ` ${engineStats(rings.memory, stats)}` : "") + (rings ? `\n  ${ringStates(rings)}` : ""));
  }, everyMs);
  return {
    /** Engine Worker factory that records the rings from the engine's channels message. */
    createWorker(url, type) {
      const w = new Worker(url, { type });
      const wrapper = { postMessage: (m, t) => w.postMessage(m, t), terminate: () => w.terminate(), onmessage: null, onerror: null };
      w.onmessage = (e) => {
        if (e.data?.type === "channels") rings = { memory: e.data.memory, devices: e.data.devices };
        if (e.data?.type === "jit" || e.data?.type === "stats") stats = e.data.offset;
        wrapper.onmessage?.(e);
      };
      w.onerror = (e) => wrapper.onerror?.(e);
      return wrapper;
    },
    async step(name, fn) {
      current = { name, since: performance.now() };
      try {
        return await fn();
      } finally {
        current = null;
      }
    },
    stop() {
      clearInterval(timer);
    },
    /** The JIT settings in effect (webpod-stats.h: threshold, jit_max_modules, region_max), or null. */
    jit() {
      if (stats === null || !rings) return null;
      const v = new DataView(rings.memory, stats, 148);
      return { threshold: v.getInt32(8, true), jitMaxModules: v.getInt32(112, true), regionMax: v.getInt32(144, true) };
    },
  };
}
