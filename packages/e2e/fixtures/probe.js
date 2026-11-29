// Feature probe for the capabilities WebPod depends on (acceptance RT-004).
// Independent of the SDK: each capability is exercised, not just looked up.
// When the SDK build is served (/sdk/), its detectFeatures() report is added
// under "sdk" so tests can check the two agree.
//
// Result: window.__webpodProbe (a Promise of a JSON object).
// With ?report=<id> the result is also POSTed to /__report?id=<id>,
// so drivers without a JS bridge (iOS Simulator) can read it back.

const wasm = (bytes) => {
  try {
    return WebAssembly.validate(new Uint8Array(bytes));
  } catch {
    return false;
  }
};
const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

function requestStreams() {
  try {
    let duplexAccessed = false;
    const hasContentType = new Request('https://example.invalid/', {
      body: new ReadableStream(),
      method: 'POST',
      get duplex() {
        duplexAccessed = true;
        return 'half';
      },
    }).headers.has('Content-Type');
    return duplexAccessed && !hasContentType;
  } catch {
    return false;
  }
}

function idbRoundTrip() {
  return new Promise((resolve) => {
    try {
      const name = 'webpod-probe-' + Math.random().toString(36).slice(2);
      const open = indexedDB.open(name, 1);
      open.onupgradeneeded = () => open.result.createObjectStore('s');
      open.onerror = () => resolve(false);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('s', 'readwrite');
        tx.objectStore('s').put(new Uint8Array([1, 2, 3]), 'k');
        tx.oncomplete = () => {
          db.close();
          indexedDB.deleteDatabase(name);
          resolve(true);
        };
        tx.onerror = () => resolve(false);
      };
    } catch {
      resolve(false);
    }
  });
}

async function sdkFeatures() {
  try {
    const sdk = await import(new URL('./sdk/index.js', import.meta.url).href);
    return await sdk.detectFeatures();
  } catch {
    return null;
  }
}

function fromWorker(timeoutMs = 10000) {
  return new Promise((resolve) => {
    let worker;
    const timer = setTimeout(() => {
      worker?.terminate();
      resolve({ workerError: 'timeout' });
    }, timeoutMs);
    try {
      worker = new Worker(new URL('./probe-worker.js', import.meta.url), { type: 'module' });
    } catch (err) {
      clearTimeout(timer);
      resolve({ workerError: String(err) });
      return;
    }
    worker.onmessage = (e) => {
      clearTimeout(timer);
      worker.terminate();
      resolve(e.data);
    };
    worker.onerror = (e) => {
      clearTimeout(timer);
      worker.terminate();
      resolve({ workerError: e.message || 'error' });
    };
    const sab = typeof SharedArrayBuffer === 'function' && self.crossOriginIsolated
      ? new SharedArrayBuffer(8)
      : null;
    worker.postMessage({ sab });
  });
}

// Same semantics as the SDK: OPFS counts only if a file can actually be created
// (WebKit temporary profiles expose the API but reject every operation).
async function opfsUsable() {
  if (typeof navigator.storage?.getDirectory !== 'function') return false;
  const name = `.probe-${Math.random().toString(36).slice(2)}`;
  try {
    const root = await navigator.storage.getDirectory();
    await root.getFileHandle(name, { create: true });
    await root.removeEntry(name).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

async function probe() {
  const r = {
    userAgent: navigator.userAgent,
    hardwareConcurrency: navigator.hardwareConcurrency ?? null,
    isSecureContext: self.isSecureContext,
    crossOriginIsolated: self.crossOriginIsolated === true,
    sharedArrayBuffer: typeof SharedArrayBuffer === 'function',
    atomicsWaitAsync: typeof Atomics === 'object' && typeof Atomics.waitAsync === 'function',
    wasmThreads: wasm([...HEADER, 0x05, 0x04, 0x01, 0x03, 0x01, 0x01]),
    wasmMemory64: wasm([...HEADER, 0x05, 0x03, 0x01, 0x04, 0x01]),
    wasmSimd: wasm([...HEADER, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11]),
    wasmExceptions: wasm([...HEADER, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 8, 1, 6, 0, 6, 64, 25, 11, 11]),
    wasmTailCall: wasm([...HEADER, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 18, 0, 11]),
    jspi: typeof WebAssembly.Suspending === 'function' && typeof WebAssembly.promising === 'function',
    opfs: await opfsUsable(),
    storagePersist: typeof navigator.storage?.persist === 'function',
    serviceWorker: 'serviceWorker' in navigator,
    responseBodyStream: typeof Response === 'function' && 'body' in Response.prototype,
    requestStreams: requestStreams(),
    webSocket: typeof WebSocket === 'function',
    webTransport: typeof WebTransport === 'function',
    compressionStream: typeof CompressionStream === 'function',
    broadcastChannel: typeof BroadcastChannel === 'function',
    webLocks: typeof navigator.locks?.request === 'function',
    indexedDB: typeof indexedDB === 'object' && indexedDB !== null,
  };
  if (r.webLocks) {
    try {
      r.webLocks = await navigator.locks.request('webpod-probe', { ifAvailable: true }, (lock) => lock !== null);
    } catch {
      r.webLocks = false;
    }
  }
  if (r.indexedDB) r.indexedDB = await idbRoundTrip();
  if (r.crossOriginIsolated) {
    try {
      r.wasmSharedMemory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }).buffer instanceof SharedArrayBuffer;
    } catch {
      r.wasmSharedMemory = false;
    }
  } else {
    r.wasmSharedMemory = false;
  }
  Object.assign(r, await fromWorker());
  r.sdk = await sdkFeatures();
  return r;
}

function render(result) {
  const table = document.getElementById('table');
  for (const [k, v] of Object.entries(result)) {
    if (k === 'sdk') continue;
    const tr = table.insertRow();
    tr.insertCell().textContent = k;
    const td = tr.insertCell();
    td.textContent = typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (typeof v === 'boolean') td.className = v ? 'ok' : 'no';
  }
}

window.__webpodProbe = probe().then(async (result) => {
  render(result);
  const id = new URLSearchParams(location.search).get('report');
  if (id) {
    await fetch('/__report?id=' + encodeURIComponent(id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(result),
    }).catch(() => {});
  }
  document.getElementById('status').textContent = 'done';
  return result;
});
