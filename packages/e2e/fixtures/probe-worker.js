// Dedicated-worker half of the probe: things only available off the main thread.

async function opfsSync() {
  const out = { opfsSyncAccessHandle: false };
  try {
    const root = await navigator.storage.getDirectory();
    const name = 'webpod-probe-' + Math.random().toString(36).slice(2);
    const fh = await root.getFileHandle(name, { create: true });
    if (typeof fh.createSyncAccessHandle !== 'function') return out;
    const h = await fh.createSyncAccessHandle();
    try {
      const chunk = new Uint8Array(1 << 20).fill(7);
      const rounds = 16;
      const t0 = performance.now();
      for (let i = 0; i < rounds; i++) h.write(chunk, { at: i * chunk.length });
      h.flush();
      const t1 = performance.now();
      const back = new Uint8Array(chunk.length);
      for (let i = 0; i < rounds; i++) h.read(back, { at: i * chunk.length });
      const t2 = performance.now();
      out.opfsSyncAccessHandle = back[chunk.length - 1] === 7;
      out.opfsWriteMBps = Math.round(rounds / ((t1 - t0) / 1000));
      out.opfsReadMBps = Math.round(rounds / ((t2 - t1) / 1000));
    } finally {
      h.close();
      await root.removeEntry(name).catch(() => {});
    }
  } catch (err) {
    out.opfsSyncError = String(err?.name ?? err);
  }
  return out;
}

function atomicsWait(sab) {
  if (!sab) return { workerAtomicsWait: false };
  try {
    const view = new Int32Array(sab);
    return { workerAtomicsWait: Atomics.wait(view, 0, 1, 0) === 'not-equal', sabPostMessage: true };
  } catch (err) {
    return { workerAtomicsWait: false, sabPostMessage: true, atomicsError: String(err) };
  }
}

self.onmessage = async (e) => {
  self.postMessage({ ...atomicsWait(e.data?.sab), ...(await opfsSync()) });
};
