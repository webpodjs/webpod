// I3 (impl-acf.js): the async context frame, a variable, and what carries it into promise reactions. Installed first
// of all in a realm (boot.js), before node's primordials take Promise.prototype.then.
//   Promise.prototype.then binds its callbacks to the frame then() was called in (thenables, .then chains,
//     events.once, node's PromisePrototypeThen, ...); not when off (WEBPOD_ACF=0);
//   __wp_acf is what rewritten sources call (acf-rewrite.js): c() takes the frame, k(f) sets it again unless f is n
//     (none) and returns n, v(x) is x, t(x) is what an await awaits: a thenable that is not a promise has its then()
//     called in the frame of the await (V8's PromiseResolveThenableJob carries it), as a thenable again (no tick
//     more). Always there: node's lib is rewritten at build time.
// The state is made before the process starts (a pre-warmed Worker); start() says whether it is on (WEBPOD_ACF=0: off).
export function installAcfFrame() {
  let frame;
  const state = { enabled: true, current: () => frame, set: (f) => { frame = f; }, bind: null };
  const bind = (fn, f) => (typeof fn !== "function" ? fn : function (...args) {
    const prior = frame;
    frame = f;
    try { return Reflect.apply(fn, this, args); } finally { frame = prior; }
  });
  state.bind = bind;
  const NativePromise = Promise;
  const thenable = (x) => {
    if (x === null || (typeof x !== "object" && typeof x !== "function") || x instanceof NativePromise || !state.enabled) return x;
    const then = x.then;
    if (typeof then !== "function") return x;
    const f = frame;
    return { then: (resolve, reject) => bind(then, f).call(x, resolve, reject) };
  };
  const none = Object.freeze({});
  Object.defineProperty(globalThis, "__wp_acf", { value: Object.freeze({ c: () => frame, k: (f) => { if (f !== none) frame = f; return none; }, v: (x) => x, t: thenable, n: none }), configurable: true });
  const then = Promise.prototype.then;
  Object.defineProperty(Promise.prototype, "then", {
    value: { then(onFulfilled, onRejected) { if (!state.enabled) return Reflect.apply(then, this, [onFulfilled, onRejected]); const f = frame; return Reflect.apply(then, this, [bind(onFulfilled, f), bind(onRejected, f)]); } }.then,
    writable: true, configurable: true, enumerable: false,
  });
  return state;
}
