/**
 * What host processes need from the browser (design §11.2): cross-origin isolation, shared memory,
 * and `Atomics.wait` in a Worker (a host process blocks on its 9P replies). Resolves with the reason
 * they cannot run here, or null.
 */
export async function hostPreflight(timeoutMs = 2000): Promise<string | null> {
  if (globalThis.crossOriginIsolated !== true) return "not cross-origin isolated";
  if (typeof SharedArrayBuffer !== "function") return "no SharedArrayBuffer";
  if (typeof Worker !== "function" || typeof Blob !== "function" || typeof URL?.createObjectURL !== "function") return "no Workers";
  return (await probeWorkerWait(timeoutMs)) ? null : "Atomics.wait unavailable in Workers";
}

let probed: Promise<boolean> | undefined;

function probeWorkerWait(timeoutMs: number): Promise<boolean> {
  probed ??= new Promise<boolean>((resolve) => {
    const src = "onmessage=(e)=>{try{postMessage(Atomics.wait(new Int32Array(e.data),0,0,1)==='timed-out')}catch(x){postMessage(false)}}";
    let url: string | undefined;
    let w: Worker | undefined;
    const done = (ok: boolean) => {
      clearTimeout(timer);
      w?.terminate();
      if (url) URL.revokeObjectURL(url);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    try {
      url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
      w = new Worker(url);
      w.onmessage = (e) => done(e.data === true);
      w.onerror = () => done(false);
      w.postMessage(new SharedArrayBuffer(4));
    } catch {
      done(false);
    }
  });
  return probed;
}
