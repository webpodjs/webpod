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
  /** OPFS actually works: a probe file can be created (not just API presence). Cached. */
  opfs: boolean;
  /** OPFS SyncAccessHandle round trip works (probed in a dedicated worker). */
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

interface OpfsProbe {
  opfs: boolean;
  syncAccessHandle: boolean;
}

// Exercises OPFS for real: some browsers (e.g. WebKit with a temporary profile) expose the API but
// throw on every operation. Runs as a worker script (SyncAccessHandle only exists in workers) or
// inline when already in a worker.
async function opfsProbe(): Promise<OpfsProbe> {
  const result = { opfs: false, syncAccessHandle: false };
  let root: FileSystemDirectoryHandle | undefined;
  const name = `.webpod-probe-${Math.random().toString(36).slice(2)}`;
  try {
    root = await navigator.storage.getDirectory();
    const file = await root.getFileHandle(name, { create: true });
    result.opfs = true;
    const create = (file as unknown as { createSyncAccessHandle?: () => Promise<SyncHandle> }).createSyncAccessHandle;
    if (typeof create === "function") {
      const handle = await create.call(file);
      try {
        handle.write(new Uint8Array([42]), { at: 0 });
        const back = new Uint8Array(1);
        handle.read(back, { at: 0 });
        result.syncAccessHandle = back[0] === 42;
      } finally {
        handle.close();
      }
    }
  } catch {
    // Whatever worked before the failure stays reported.
  } finally {
    await root?.removeEntry(name).catch(() => {});
  }
  return result;
}

interface SyncHandle {
  write(data: Uint8Array, options: { at: number }): number;
  read(data: Uint8Array, options: { at: number }): number;
  close(): void;
}

function isWorkerScope(): boolean {
  return typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== "undefined";
}

async function probeOpfsInWorker(timeoutMs: number): Promise<OpfsProbe> {
  const none = { opfs: false, syncAccessHandle: false };
  if (typeof Worker === "undefined" || typeof Blob === "undefined" || typeof URL?.createObjectURL !== "function") return none;
  const src = `(${opfsProbe.toString()})().then((r) => postMessage(r), () => postMessage(null));`;
  let url: string | undefined;
  let worker: Worker | undefined;
  try {
    url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const w = new Worker(url);
    worker = w;
    return await new Promise<OpfsProbe>((resolve) => {
      const timer = setTimeout(() => resolve(none), timeoutMs);
      w.onmessage = (e) => {
        clearTimeout(timer);
        resolve(e.data ?? none);
      };
      w.onerror = () => {
        clearTimeout(timer);
        resolve(none);
      };
    });
  } catch {
    return none;
  } finally {
    worker?.terminate();
    if (url) URL.revokeObjectURL(url);
  }
}

let opfsResult: Promise<OpfsProbe> | undefined;

function probeOpfs(timeoutMs: number): Promise<OpfsProbe> {
  const nav = (typeof navigator === "undefined" ? undefined : navigator) as (Navigator & { storage?: { getDirectory?: unknown } }) | undefined;
  if (typeof nav?.storage?.getDirectory !== "function") return Promise.resolve({ opfs: false, syncAccessHandle: false });
  opfsResult ??= isWorkerScope() ? opfsProbe() : probeOpfsInWorker(timeoutMs);
  return opfsResult;
}

interface DeviceHints {
  userAgent?: string;
  maxTouchPoints?: number;
  /** GB, rounded down (Chromium only). */
  deviceMemory?: number;
  userAgentData?: { mobile?: boolean };
}

/**
 * Phones, tablets, and devices reporting at most 4 GB of memory: engines get smaller buffers there
 * (iOS refuses large wasm memories, and every engine commits its memory up front).
 */
export function constrainedDevice(nav: DeviceHints | undefined = globalThis.navigator as DeviceHints | undefined): boolean {
  if (!nav) return false;
  if (typeof nav.deviceMemory === "number" && nav.deviceMemory <= 4) return true;
  if (nav.userAgentData?.mobile === true) return true;
  const ua = nav.userAgent ?? "";
  // iPadOS reports a desktop Mac user agent; touch support tells them apart.
  return /iPhone|iPad|iPod|Android|Mobile/.test(ua) || (/Macintosh/.test(ua) && (nav.maxTouchPoints ?? 0) > 1);
}

/** Reports the browser capabilities WebPod depends on (acceptance case RT-004). */
export async function detectFeatures(options: { probeTimeoutMs?: number } = {}): Promise<Features> {
  const g = globalThis as typeof globalThis & { crossOriginIsolated?: boolean; isSecureContext?: boolean };
  const nav = (typeof navigator === "undefined" ? undefined : navigator) as
    | (Navigator & { storage?: { getDirectory?: unknown }; locks?: unknown })
    | undefined;
  const wasm = (typeof WebAssembly === "object" ? WebAssembly : {}) as Record<string, unknown>;
  const opfs = await probeOpfs(options.probeTimeoutMs ?? 2000);
  return {
    secureContext: g.isSecureContext === true,
    crossOriginIsolated: g.crossOriginIsolated === true,
    sharedArrayBuffer: typeof SharedArrayBuffer === "function",
    atomicsWaitAsync: typeof (Atomics as { waitAsync?: unknown }).waitAsync === "function",
    wasmThreads: validates(WASM_SHARED_MEMORY),
    memory64: validates(WASM_MEMORY64),
    jspi: typeof wasm.Suspending === "function" && typeof wasm.promising === "function",
    serviceWorker: !!nav && "serviceWorker" in nav,
    opfs: opfs.opfs,
    opfsSyncAccessHandle: opfs.syncAccessHandle,
    webLocks: !!nav?.locks,
    compressionStreams: typeof DecompressionStream === "function" && typeof CompressionStream === "function",
  };
}
