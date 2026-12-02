// I3 (impl-acf.js): the async context frame, a variable, and what carries it into promise reactions. Installed first
// of all in a realm (boot.js), before node's primordials take Promise.prototype.then.
//   Promise.prototype.then binds its callbacks to the frame then() was called in (thenables, .then chains,
//     events.once, node's PromisePrototypeThen, ...); not when off (WEBPOD_ACF=0);
//   __wp_acf is what rewritten sources call (acf-rewrite.js): c() takes the frame, k(f) sets it again unless f is n
//     (none) and returns n, v(x) is x, t(x) is what an await awaits: a thenable that is not a promise has its then()
//     called in the frame of the await (V8's PromiseResolveThenableJob carries it), as a thenable again (no tick
//     more). Always there: node's lib is rewritten at build time.
// The state is made before the process starts (a pre-warmed Worker); start() says whether it is on (acfOn): not with
// WEBPOD_ACF=0, nor for a main script of ACF_SKIP unless WEBPOD_ACF=1.

// Main scripts (their real paths) whose processes run without it: package managers and TypeScript's compiler need no
// store across await, and pay for it most (npm 15-25 % slower, a first tsc 30 %). Each child decides for itself (npm
// run dev's next has it).
export const ACF_SKIP = [
  /\/node_modules\/npm\/bin\/np[mx]-cli\.js$/,
  /\/node_modules\/yarn\/bin\/yarn\.js$/,
  /\/\.yarn\/releases\/yarn-[^/]+\.c?js$/,
  // pnpm's bin (pnpm 11's is ESM; corepack's copy is in pnpm/<version>/)
  /\/(?:node_modules\/pnpm|pnpm\/\d[^/]*)\/bin\/pnp[mx]\.[cm]?js$/,
  /\/node_modules\/corepack\/dist\/(?:corepack|npm|npx|pnpm|pnpx|yarn|yarnpkg)\.js$/,
  /\/node_modules\/typescript\/bin\/(?:tsc|tsserver)$/,
];

/** Whether a process runs with AsyncLocalStorage across await: env's WEBPOD_ACF, else not for a script of ACF_SKIP. */
export function acfOn(env, script) {
  if (env?.WEBPOD_ACF === "1") return true;
  if (env?.WEBPOD_ACF === "0") return false;
  return !(script && ACF_SKIP.some((re) => re.test(script)));
}
export function installAcfFrame() {
  let frame;
  const state = { enabled: true, current: () => frame, set: (f) => { frame = f; }, bind: null };
  const bind = (fn, f) => (typeof fn !== "function" ? fn : function (...args) {
    const prior = frame;
    frame = f;
    try { return Reflect.apply(fn, this, args); } finally { frame = prior; }
  });
  state.bind = bind;
  // A promise reaction's: one argument, no this (the most frequent, so the cheapest).
  const reaction = (fn, f) => (typeof fn !== "function" ? fn : (v) => {
    const prior = frame;
    frame = f;
    try { return fn(v); } finally { frame = prior; }
  });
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
  const then = Function.prototype.call.bind(Promise.prototype.then);
  Object.defineProperty(Promise.prototype, "then", {
    value: { then(onFulfilled, onRejected) { if (!state.enabled) return then(this, onFulfilled, onRejected); const f = frame; return then(this, reaction(onFulfilled, f), reaction(onRejected, f)); } }.then,
    writable: true, configurable: true, enumerable: false,
  });
  return state;
}
