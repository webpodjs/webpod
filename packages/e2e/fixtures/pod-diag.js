// Diagnostics for the real-engine fixtures: while a step takes longer than `everyMs`, logs the
// step and every device ring's state (head/tail and waiter flags of both directions, read from
// the engine memory), so a hang shows which side stopped consuming. Pass `diag.createWorker` as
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

/** The engine's JIT counters ({ type: "jit", offset }): tci/wasm executions show the vCPU runs. */
function jitState(memory, offset) {
  const v = new DataView(memory, offset, 48);
  return `jit tci=${v.getBigUint64(16, true)} wasm=${v.getBigUint64(24, true)} inst=${v.getBigUint64(32, true)}`;
}

/**
 * Wraps fixture steps: `await diag.step("exec cat", () => pod.exec(...))`. `extra()` adds context
 * to each report (e.g. the console tail).
 */
export function podDiag(log, extra = () => "", everyMs = 20000) {
  let rings = null;
  let jit = null;
  let current = null;
  const timer = setInterval(() => {
    if (!current || performance.now() - current.since < everyMs) return;
    log(`[diag] step "${current.name}" running for ${Math.round(performance.now() - current.since)} ms ${extra()}` + (jit !== null && rings ? ` ${jitState(rings.memory, jit)}` : "") + (rings ? `\n  ${ringStates(rings)}` : ""));
  }, everyMs);
  return {
    /** Engine Worker factory that records the rings from the engine's channels message. */
    createWorker(url, type) {
      const w = new Worker(url, { type });
      const wrapper = { postMessage: (m, t) => w.postMessage(m, t), terminate: () => w.terminate(), onmessage: null, onerror: null };
      w.onmessage = (e) => {
        if (e.data?.type === "channels") rings = { memory: e.data.memory, devices: e.data.devices };
        if (e.data?.type === "jit") jit = e.data.offset;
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
  };
}
