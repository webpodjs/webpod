/**
 * What host processes need from the browser (design §11.2): cross-origin isolation and shared memory
 * (a host process blocks in `Atomics.wait` on its 9P replies, which dedicated Workers may always do).
 * Resolves with the reason they cannot run here, or null.
 */
export async function hostPreflight(): Promise<string | null> {
  if (globalThis.crossOriginIsolated !== true) return "not cross-origin isolated";
  if (typeof SharedArrayBuffer !== "function") return "no SharedArrayBuffer";
  if (typeof Worker !== "function") return "no Workers";
  return null;
}
