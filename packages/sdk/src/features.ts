export interface Features {
  secureContext: boolean;
  crossOriginIsolated: boolean;
  sharedArrayBuffer: boolean;
  atomicsWaitAsync: boolean;
  /** Shared memory + atomics in wasm. */
  wasmThreads: boolean;
  memory64: boolean;
  /** JS Promise Integration (WebAssembly.Suspending / promising). */
  jspi: boolean;
  serviceWorker: boolean;
  opfs: boolean;
  /** `createSyncAccessHandle`, probed in a dedicated worker when called from a window. */
  opfsSyncAccessHandle: boolean;
  webLocks: boolean;
  compressionStreams: boolean;
}

// (module (memory 1 1 shared))
const WASM_SHARED_MEMORY = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 4, 1, 3, 1, 1]);
// (module (memory i64 0))
const WASM_MEMORY64 = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 0]);

function validates(bytes: Uint8Array<ArrayBuffer>): boolean {
  try {
    return typeof WebAssembly === "object" && WebAssembly.validate(bytes);
  } catch {
    return false;
  }
}

function hasSyncAccessHandleHere(): boolean {
  const handle = (globalThis as { FileSystemFileHandle?: { prototype: object } }).FileSystemFileHandle;
  return !!handle && "createSyncAccessHandle" in handle.prototype;
}

function isWorkerScope(): boolean {
  return typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined";
}

// The method only exists in dedicated workers, so window callers ask one.
async function probeSyncAccessHandle(timeoutMs: number): Promise<boolean> {
  if (isWorkerScope()) return hasSyncAccessHandleHere();
  if (typeof Worker === "undefined" || typeof Blob === "undefined" || typeof URL?.createObjectURL !== "function") return false;
  const src =
    'postMessage(typeof FileSystemFileHandle!=="undefined"&&"createSyncAccessHandle" in FileSystemFileHandle.prototype)';
  let url: string | undefined;
  let worker: Worker | undefined;
  try {
    url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const w = new Worker(url);
    worker = w;
    return await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      w.onmessage = (e) => {
        clearTimeout(timer);
        resolve(e.data === true);
      };
      w.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
  } catch {
    return false;
  } finally {
    worker?.terminate();
    if (url) URL.revokeObjectURL(url);
  }
}

/** Reports the browser capabilities WebPod depends on (acceptance case RT-004). */
export async function detectFeatures(options: { probeTimeoutMs?: number } = {}): Promise<Features> {
  const g = globalThis as typeof globalThis & { crossOriginIsolated?: boolean; isSecureContext?: boolean };
  const nav = (typeof navigator === "undefined" ? undefined : navigator) as
    | (Navigator & { storage?: { getDirectory?: unknown }; locks?: unknown })
    | undefined;
  const wasm = (typeof WebAssembly === "object" ? WebAssembly : {}) as Record<string, unknown>;
  const opfs = typeof nav?.storage?.getDirectory === "function";
  return {
    secureContext: g.isSecureContext === true,
    crossOriginIsolated: g.crossOriginIsolated === true,
    sharedArrayBuffer: typeof SharedArrayBuffer === "function",
    atomicsWaitAsync: typeof (Atomics as { waitAsync?: unknown }).waitAsync === "function",
    wasmThreads: validates(WASM_SHARED_MEMORY),
    memory64: validates(WASM_MEMORY64),
    jspi: typeof wasm.Suspending === "function" && typeof wasm.promising === "function",
    serviceWorker: !!nav && "serviceWorker" in nav,
    opfs,
    opfsSyncAccessHandle: opfs && (await probeSyncAccessHandle(options.probeTimeoutMs ?? 2000)),
    webLocks: !!nav?.locks,
    compressionStreams: typeof DecompressionStream === "function" && typeof CompressionStream === "function",
  };
}
