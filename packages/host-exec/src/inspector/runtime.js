// The host inspector's runtime (docs/design/host-inspector.md, section 3): what instrumented code calls
// (src/inspector/instrument.js). Without a debugger nothing pauses: the probes' breakpoint maps are 0 and the pause word
// is 0.
//   __wp_d.h(S, K, acc, blk, self)       a probe that fired: the debugger's hit()
//   __wp_d.th(S, K, acc, blk, self, x)   a throw statement's exception, before it is thrown (pause on exceptions); x
// The shadow stack (the full tier's frames: an outer frame's scopes), entries of (S, F, acc):
//   __wp_d.e(S, F, acc)                  entered
//   __wp_d.o(v) -> v                     left
//   __wp_d.y(v) -> v                     the top one suspends (an await, a yield)
//   __wp_d.r(S, F, acc, v) -> v          resumes after an await: a job of its own, alone on the stack
//   __wp_d.g(S, F, acc, v) -> v          resumes after a yield: on top of whoever resumed it
//   __wp_d.k(S, F, acc)                  a catch or finally block: entries above its own are gone (a throw went past
//                                        their o), and it is entered again if it was not on the stack
//   __wp_d.fa(iterable)                  a for await's iterable: each of its awaits suspends the frame
// Entries a throw left behind that no catch of the full tier cleared are found out when the stack is read
// (agent.js matches it with the engine's own).

export function createRuntime(globals = globalThis) {
  const scripts = new Map(); // sid -> script
  // The shadow stack: parallel arrays, n entries.
  let n = 0;
  const SS = [], FS = [], AS = [];
  let onHit = null, onThrow = null;
  const push = (s, f, a) => { SS[n] = s; FS[n] = f; AS[n] = a; n++; };
  const d = {
    h(s, k, a, b, self) { if (onHit !== null) onHit(s, k, a, b, self); },
    th(s, k, a, b, self, x) { if (onThrow !== null) onThrow(s, k, a, b, self, x); return x; },
    e: push,
    o(v) { if (n > 0) { n--; AS[n] = null; } return v; },
    y(v) { if (n > 0) { n--; AS[n] = null; } return v; },
    r(s, f, a, v) { for (let i = 0; i < n; i++) AS[i] = null; n = 0; push(s, f, a); return v; },
    g(s, f, a, v) { push(s, f, a); return v; },
    k(s, f, a) {
      for (let i = n - 1; i >= 0; i--) if (AS[i] === a) { for (let j = i + 1; j < n; j++) AS[j] = null; n = i + 1; return; }
      push(s, f, a);
    },
    fa(it) {
      const am = it?.[Symbol.asyncIterator];
      if (am != null) return { [Symbol.asyncIterator]() { return suspending(am.call(it)); } };
      const sm = it?.[Symbol.iterator];
      if (sm == null) return it; // the loop throws its TypeError
      return { [Symbol.iterator]() { return suspending(sm.call(it)); } };
    },
  };
  const suspending = (inner) => {
    const w = { next(...a) { d.y(); return inner.next(...a); } };
    if (typeof inner.return === "function") w.return = (...a) => { d.y(); return inner.return(...a); };
    if (typeof inner.throw === "function") w.throw = (...a) => { d.y(); return inner.throw(...a); };
    return w;
  };
  const define = (name, value) => Object.defineProperty(globals, name, { value, writable: false, enumerable: false, configurable: true });
  define("__wp_d", d);
  let P = new Int32Array(new SharedArrayBuffer(4));
  define("__wp_P", P);
  return {
    scripts,
    /** The pause word (index 0 of an Int32Array on a SharedArrayBuffer, the io's mailbox's when there is one). */
    get pauseWord() { return P; },
    setPauseWord(word) { P = word; define("__wp_P", word); },
    /** The shadow stack, from the top entry down: [{ sid, f, acc }]. */
    shadow() { const out = []; for (let i = n - 1; i >= 0; i--) out.push({ sid: SS[i], f: FS[i], acc: AS[i] }); return out; },
    /** An event loop's turn starts: nothing of the program runs below it. */
    unwind() { for (let i = 0; i < n; i++) AS[i] = null; n = 0; },
    /** A script about to be compiled, with instrument()'s result: its breakpoint map (__wp_b$<sid>) and record. */
    register(sid, info) {
      const b = new Uint8Array(info.locs.length / 6);
      define("__wp_b$" + sid, b);
      const s = { sid, b, ...info };
      scripts.set(sid, s);
      return s;
    },
    onHit(f) { onHit = f; },
    onThrow(f) { onThrow = f; },
  };
}
