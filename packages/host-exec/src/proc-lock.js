// A host process's Web Lock: the Workers that run its program hold it (shared), and the one that reports its end
// by a kill takes it first (exclusive), so that the end is seen once nothing of the program runs any more.
// Worker.terminate() does not stop a Worker that does not return to its event loop at once: Chromium lets one run 2 s
// more (its forcible termination delay; a wait in Atomics.wait as well as a loop), Firefox some ms; WebKit stops a wait
// or a JS loop at once, a wasm loop without a call not at all (Safari, iOS and Playwright's WebKit: 10 s on, still
// running). The browser lets the lock go once the Worker no longer runs. A program stops at its next call or wait
// (wasi-worker.js's stop), on WebKit in its loops too (wasm-stop.js): one that computes without a call does
// nothing meanwhile, and its end is reported after PROC_STOP_MS. The SDK's controller names the lock the same
// (#procStopped).
const locks = globalThis.navigator?.locks ?? null;
// (the realm's: host node's bootstrap replaces the globals)
const realmSetTimeout = globalThis.setTimeout, realmClearTimeout = globalThis.clearTimeout;
/** How long the end of a killed process waits for its Workers at most. */
export const PROC_STOP_MS = 1000;
// How long it keeps the lock then: a Worker of the process that had not taken it yet was terminated with it meanwhile.
const PROC_HOLD_MS = 10_000;
/** Process pid's lock in the controller's session (host-lock.js's: BootMessage.pids[1] in hex), or null. */
export const procLock = (session, pid) => (locks && session && pid > 0 ? "webpod-proc:" + session + ":" + pid : null);
/** Resolves once this Worker holds name (shared), with the function that lets it go; at once without a name. */
export const holdProcLock = (name) => new Promise((held) => {
  if (!name) return held(() => {});
  locks.request(name, { mode: "shared" }, () => new Promise((release) => held(release))).catch(() => held(() => {}));
});
/**
 * Resolves once no Worker holds name, PROC_STOP_MS at most; keeps it PROC_HOLD_MS then, so that a Worker of the process
 * that did not take it yet does not run the program before it is gone.
 */
export const procStopped = (name) => new Promise((resolve) => {
  if (!name) return resolve();
  const cap = realmSetTimeout(resolve, PROC_STOP_MS);
  const done = () => { realmClearTimeout(cap); resolve(); };
  locks.request(name, () => { done(); return new Promise((r) => realmSetTimeout(r, PROC_HOLD_MS)); }).catch(done);
});
