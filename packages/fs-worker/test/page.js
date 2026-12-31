// The page plays the engine: it formats rings in a SharedArrayBuffer, attaches the FS Worker's
// three devices, drives them with block requests and 9P messages, and uses the PodFs port.
import { RingConsumer, RingProducer, initRing, waitReadable } from "/dist/abi/index.js";
import { createWorkspaceFs } from "/sdk/index.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const checks = [];
const check = (name, ok, detail) => checks.push(detail === undefined ? { name, ok: !!ok } : { name, ok: !!ok, detail });

function startWorker(url = "/dist/worker.js") {
  const w = new Worker(url, { type: "module" });
  const waiters = [];
  const logs = [];
  w.onmessage = ({ data }) => {
    if (data.type === "log") logs.push(data);
    if (data.type === "error") logs.push(data);
    for (const x of [...waiters]) if (x.match(data)) { waiters.splice(waiters.indexOf(x), 1); x.resolve(data); }
  };
  const request = (msg, match, transfer = []) => new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`no reply to ${msg.type}: ${JSON.stringify(logs)}`)), 20000);
    waiters.push({ match, resolve: (m) => { clearTimeout(t); resolve(m); } });
    w.postMessage(msg, transfer);
  });
  // A message the Worker posts by itself (null after `ms`).
  const wait = (match, ms = 20000) => new Promise((resolve) => {
    const t = setTimeout(() => resolve(null), ms);
    waiters.push({ match, resolve: (m) => { clearTimeout(t); resolve(m); } });
  });
  return { w, request, wait, logs };
}

const CAP = 256 * 1024;
const slot = (i) => i * (256 + CAP);
// Six rings, then 4 MiB of "guest RAM" for indirect block requests.
const GUEST = 4 << 20;
function rings() {
  const memory = new SharedArrayBuffer(slot(6) + GUEST);
  for (let i = 0; i < 6; i++) initRing(memory, slot(i), CAP);
  return { memory, guest: slot(6), dev: (n) => ({ memory, fromEngine: slot(2 * n), toEngine: slot(2 * n + 1) }) };
}

async function exchange(r, msgs) {
  const tx = new RingProducer(r.memory, r.fromEngine);
  const rx = new RingConsumer(r.memory, r.toEngine);
  for (const m of msgs) await tx.pushAsync(m);
  const out = [];
  const deadline = performance.now() + 10000;
  while (out.length < msgs.length && performance.now() < deadline) {
    const m = rx.tryPop();
    if (m) out.push(m);
    else await waitReadable(rx);
  }
  return out;
}

function blk(id, op, sector, len, data) {
  const m = new Uint8Array(24 + (data?.length ?? 0));
  const v = new DataView(m.buffer);
  v.setUint32(0, id, true); v.setUint8(4, op); v.setBigUint64(8, BigInt(sector), true); v.setUint32(16, len, true);
  if (data) m.set(data, 24);
  return m;
}
// An indirect request: data in the engine memory at segments [[addr, len], ...].
function blkIndirect(id, op, sector, segs) {
  const m = new Uint8Array(32 + 16 * segs.length);
  const v = new DataView(m.buffer);
  v.setUint32(0, id, true); v.setUint8(4, op); v.setUint8(5, 1); v.setBigUint64(8, BigInt(sector), true);
  v.setUint32(16, segs.reduce((a, [, n]) => a + n, 0), true);
  v.setUint32(24, segs.length, true);
  segs.forEach(([addr, n], i) => { v.setBigUint64(32 + 16 * i, BigInt(addr), true); v.setUint32(40 + 16 * i, n, true); });
  return m;
}
const completion = (m) => { const v = new DataView(m.buffer, m.byteOffset); return { id: v.getUint32(0, true), status: m[4], data: m.subarray(12) }; };

function p9(type, tag, ...fields) {
  const parts = fields.map((f) => {
    if (typeof f === "string") { const b = enc.encode(f); const o = new Uint8Array(2 + b.length); new DataView(o.buffer).setUint16(0, b.length, true); o.set(b, 2); return o; }
    if (f instanceof Uint8Array) return f;
    const [k, val] = f; const o = new Uint8Array(k); const v = new DataView(o.buffer);
    if (k === 2) v.setUint16(0, val, true); else if (k === 4) v.setUint32(0, val, true); else v.setBigUint64(0, BigInt(val), true);
    return o;
  });
  const len = 7 + parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(len); const v = new DataView(out.buffer);
  v.setUint32(0, len, true); out[4] = type; v.setUint16(5, tag, true);
  let off = 7; for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}
const u16 = (v) => [2, v], u32 = (v) => [4, v], u64 = (v) => [8, v];

async function boot(image, extra = {}, workerUrl) {
  const wk = startWorker(workerUrl);
  // (a file an object: small files go into packs by default, but in WebKit with a small quota, which packs() checks)
  const init = { type: "init", podId: "e2e", imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { uid: 1000, gid: 1000, msize: 65536, packs: false }, ...extra };
  const vol = await wk.request(init, (m) => m.type === "volumes" || m.type === "error");
  const r = rings();
  for (const [n, d] of [[0, { serial: "webpod-root" }], [1, { serial: "webpod-data" }], [2, { id: "webpod-ws" }]]) {
    // (the engine's memory with the first attach only, as the SDK sends it: the Worker keeps it)
    const { memory, ...at } = r.dev(n);
    await wk.request({ type: "attach", ...d, ...at, ...(n === 0 ? { memory } : {}) }, (m) => m.type === "ready" || m.type === "error");
  }
  return { wk, vol, r };
}

const timings = {};

async function run() {
  const only = new URLSearchParams(location.search).get("only");
  if (only === "packs") {
    await packs(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "lazyram") {
    await lazyRam();
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "prefetchram") {
    // The read back of a boot snapshot's RAM (BOOT_DIR: a published one): imported, stored once restored
    // (persistRam), then read by fresh Workers as a warm boot does (prefetch-memory), and copied.
    const hdr = await (await fetch("/fixture/boot/boot.json")).json();
    const podId = "bench";
    let b = await boot(null, { podId });
    let t = performance.now();
    const imp = await b.wk.request({ type: "fetch-boot-snapshot", url: "/fixture/boot/", name: "boot1", key: "k1" }, (m) => m.type === "boot-snapshot" || m.type === "error");
    timings.importMs = Math.round(performance.now() - t);
    check("imported", imp.type === "boot-snapshot", imp);
    const mem = new SharedArrayBuffer(hdr.ram.size);
    const meta = { ...hdr.binding };
    t = performance.now();
    const r0 = await b.wk.request({ type: "restore-memory", name: "boot1", memory: mem, ramOffset: 0, ramSize: hdr.ram.size, meta, force: true }, (m) => m.type === "memory-restored" || m.type === "error");
    timings.firstRestoreMs = Math.round(performance.now() - t);
    check("restored", r0.type === "memory-restored", r0);
    t = performance.now();
    let ready = false;
    for (let i = 0; i < 240 && !ready; i++) {
      await new Promise((res) => setTimeout(res, 500));
      ready = (await b.wk.request({ type: "boot-snapshot-ready", name: "boot1", key: "k1" }, (m) => m.type === "boot-snapshot-ready")).ready;
    }
    timings.persistWaitMs = Math.round(performance.now() - t);
    check("persisted", ready);
    // (its RAM pack, written after the chunks: PACK=0 deletes it, to time the reads chunk by chunk)
    const packs = async () => {
      try {
        const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-snapshot-chunks")).getDirectoryHandle("packs");
        const out = [];
        for await (const k of d.keys()) out.push(k);
        return out;
      } catch {
        return [];
      }
    };
    t = performance.now();
    for (let i = 0; i < 100 && !(await packs()).length; i++) await new Promise((res) => setTimeout(res, 300));
    timings.packWaitMs = Math.round(performance.now() - t);
    await b.wk.request({ type: "stop" }, (m) => m.type === "stopped");
    b.wk.w.terminate();
    if (new URLSearchParams(location.search).get("pack") === "0") {
      const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-snapshot-chunks")).getDirectoryHandle("packs");
      for (const k of await packs()) await d.removeEntry(k);
    }
    timings.runs = [];
    const runs = Number(new URLSearchParams(location.search).get("runs") ?? 3);
    for (let k = 0; k < runs; k++) {
      t = performance.now();
      b = await boot(null, { podId });
      const bootMs = performance.now() - t;
      t = performance.now();
      const pf = await b.wk.request({ type: "prefetch-memory", name: "boot1" }, (m) => m.type === "memory-prefetched" || m.type === "error");
      const prefetchMs = performance.now() - t;
      check("prefetched " + k, pf.type === "memory-prefetched", pf);
      t = performance.now();
      const rr = await b.wk.request({ type: "restore-memory", name: "boot1", memory: mem, ramOffset: 0, ramSize: hdr.ram.size, meta, force: true }, (m) => m.type === "memory-restored" || m.type === "error");
      const copyMs = performance.now() - t;
      check("copied " + k, rr.type === "memory-restored", rr);
      timings.runs.push({ bootMs: Math.round(bootMs), prefetchMs: Math.round(prefetchMs), copyMs: Math.round(copyMs), bytesMiB: +(pf.bytes / 1048576).toFixed(1), packed: pf.packed });
      await b.wk.request({ type: "stop" }, (m) => m.type === "stopped");
      b.wk.w.terminate();
    }
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "lastpack") {
    await lastPack(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "fullshare") {
    await fullShare(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "fulllog") {
    await fullLog(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "crashnpm") {
    await crashNpm(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "quietcrash") {
    await quietCrash(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "wholeorabsent") {
    await wholeOrAbsent(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "syncfscrash") {
    await syncfsCrash(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "renamedtree") {
    await renamedTree(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "removals") {
    await removals(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "lostlog") {
    await lostLog(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  if (only === "pagecached") {
    await pageCached(await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  const image = new Uint8Array(await (await fetch("/fixture/root.img")).arrayBuffer());
  if (only === "bigquota") {
    await bigQuota(image, await navigator.storage.getDirectory().then(() => true, () => false));
    return { ok: checks.every((x) => x.ok), checks, timings };
  }
  let { wk, vol, r } = await boot(image);
  // Without working OPFS (WebKit temporary profiles) the data disk uses IndexedDB (still
  // persistent) and the workspace runs in memory.
  const wsPersistent = vol.ephemeral.workspace === "";
  check("volumes", vol.type === "volumes" && vol.devices.length === 3 && vol.devices[0].sizeBytes === image.length &&
    vol.devices[2].class === "9p" && vol.ephemeral.data === "" && ["", "no-opfs"].includes(vol.ephemeral.workspace), vol);
  check("a new pod's data disk is fresh", vol.dataFresh === true, vol);
  check("a new pod: every store it opened from storage is new (fresh)", vol.ephemeral.fresh === true, vol.ephemeral);

  // The prefetch list (chunks 60, 61 of 64 KiB) is fetched in the background after init.
  const prefetched = 2 * 65536;
  let st0;
  for (let i = 0; i < 50; i++) {
    st0 = (await wk.request({ type: "stats" }, (m) => m.type === "stats")).root;
    if (st0.fetchedBytes >= prefetched) break;
    await new Promise((res) => setTimeout(res, 50));
  }
  check("prefetch list loaded in the background", st0.fetchedBytes === prefetched, st0);
  // Through the packed image (root.img.wpz): those two chunks are text and come deflated.
  check("root read through the packed image", st0.packed === true && st0.transferredBytes > 0 && st0.transferredBytes < st0.fetchedBytes / 4, st0);

  // Block devices.
  let c = (await exchange(r.dev(0), [blk(1, 8, 0, 0), blk(2, 0, 8, 4096)])).map(completion);
  check("root GET_ID", c[0].status === 0 && dec.decode(c[0].data).startsWith("webpod-root"));
  check("root read matches image", c[1].status === 0 && c[1].data.every((b, i) => b === image[4096 + i]));
  c = (await exchange(r.dev(0), [blk(3, 1, 0, 512, new Uint8Array(512))])).map(completion);
  check("root is read-only", c[0].status === 1);

  // The data disk takes quota for what is written, not its size (OPFS: one file per 4 MiB chunk;
  // a sparse single file would count all 64 MiB once its end is written, as mkfs does).
  const usage0 = (await navigator.storage.estimate()).usage;
  c = (await exchange(r.dev(1), [blk(60, 1, (64 << 20) / 512 - 8, 4096, new Uint8Array(4096).fill(0xee)), blk(61, 4, 0, 0)])).map(completion);
  const grown = (await navigator.storage.estimate()).usage - usage0;
  // Its chunk's 4 MiB, not the 8 MiB WebKit gave a sync access handle's file written to its 4 MiB end.
  check("writing the last block of the data disk costs little quota", c[0].status === 0 && grown <= (4 << 20) + (64 << 10), { grown });
  c = (await exchange(r.dev(1), [blk(62, 0, (64 << 20) / 512 - 8, 4096)])).map(completion);
  check("last block reads back", c[0].status === 0 && c[0].data.every((b) => b === 0xee));

  // Indirect requests (docs/design/blk-indirect.md): 1 MiB written from three uneven pieces of
  // "guest RAM", read back into two others, larger than the ring could carry inline.
  check("volumes offer indirect requests", vol.devices[0].indirect === true && vol.devices[1].indirect === true, vol.devices);
  const g = r.guest;
  const gram = new Uint8Array(r.memory, g, GUEST);
  for (let i = 0; i < 1 << 20; i++) gram[i] = (i * 7 + 3) & 0xff;
  c = (await exchange(r.dev(1), [blkIndirect(30, 1, 2048, [[g, 300000], [g + 300000, 400000], [g + 700000, 348576]])])).map(completion);
  check("indirect write", c[0].status === 0 && c[0].data.length === 0, c[0]);
  c = (await exchange(r.dev(1), [blkIndirect(31, 0, 2048, [[g + (1 << 20), 600000], [g + (2 << 20), 448576]])])).map(completion);
  const back = new Uint8Array(1 << 20);
  back.set(gram.subarray(1 << 20, (1 << 20) + 600000), 0);
  back.set(gram.subarray(2 << 20, (2 << 20) + 448576), 600000);
  check("indirect read into guest RAM", c[0].status === 0 && c[0].data.length === 0 && back.every((b, i) => b === gram[i]), c[0]);
  // Chunk 0 only (already read above), so the boot trace checked below does not change.
  c = (await exchange(r.dev(0), [blkIndirect(32, 0, 0, [[g + (3 << 20), 40960], [g + (3 << 20) + 50000, 24576]])])).map(completion);
  check("indirect read of the root image", c[0].status === 0 && gram.subarray(3 << 20, (3 << 20) + 40960).every((b, i) => b === image[i]) &&
    gram.subarray((3 << 20) + 50000, (3 << 20) + 50000 + 24576).every((b, i) => b === image[40960 + i]));
  c = (await exchange(r.dev(1), [blkIndirect(33, 0, 0, [[r.memory.byteLength - 512, 1024]])])).map(completion);
  check("indirect segment past the engine memory is refused", c[0].status === 1, c[0]);
  const before = (await wk.request({ type: "stats" }, (m) => m.type === "stats")).root.fetchedBytes;
  c = (await exchange(r.dev(0), [blk(30, 0, 60 * 128, 4096)])).map(completion);
  const after = (await wk.request({ type: "stats" }, (m) => m.type === "stats")).root.fetchedBytes;
  check("prefetched chunk read without a fetch", c[0].status === 0 && after === before && c[0].data.every((b, i) => b === image[60 * 65536 + i]), [before, after]);
  const trace = await wk.request({ type: "trace" }, (m) => m.type === "trace");
  check("boot trace has the chunks reads touched, in order", JSON.stringify(trace.chunks) === "[0,60]" && trace.manifest.length === 64, trace);
  const block = new Uint8Array(4096).map((_, i) => (i * 7) & 255);
  c = (await exchange(r.dev(1), [blk(4, 1, 16, 4096, block), blk(5, 4, 0, 0), blk(6, 0, 16, 4096)])).map(completion);
  check("data write/flush/read", c.every((x) => x.status === 0) && c[2].data.every((b, i) => b === block[i]));

  // Guest side of the workspace over 9P.
  const ws = r.dev(2);
  let rep = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "u", "", u32(1000)),
    p9(110, 2, u32(0), u32(1), u16(0)), p9(14, 3, u32(1), "g.txt", u32(0o102), u32(0o644), u32(1000)),
    p9(118, 4, u32(1), u64(0), u32(5), enc.encode("guest")), p9(120, 5, u32(1))]);
  check("9p session", rep.length === 6 && rep.map((m) => m[4]).join() === "101,105,111,15,119,121", rep.map((m) => m[4]));
  // A local path (default node_modules): the guest's bind mount point, hidden from the page.
  check("volumes list the local paths", JSON.stringify(vol.devices[2].localPaths) === '["node_modules"]', vol.devices[2]);
  rep = await exchange(ws, [p9(72, 40, u32(0), "node_modules", u32(0o755), u32(0))]);
  check("guest makes the local path's mount point", rep[0][4] === 73, rep.map((m) => m[4]));

  // Page side over the PodFs port. Its changes are replayed by the "agent" (as FsNotify does: a
  // create is renamed away and back), through the same 9P session. Writes do not wait for that;
  // settle (the SDK's, before it starts a guest process) does, and requests on a path wait while
  // its replay hides it. 9P exchanges are serialized (one reply queue).
  let p9q = Promise.resolve();
  const p9x = (msgs) => (p9q = p9q.then(() => exchange(ws, msgs)));
  let p9tag = 500;
  const replayed = [];
  let slowAway;
  const slowAwayAt = new Promise((res) => (slowAway = res));
  // One at a time, in order, as the agent does; none starts while replayHold has not settled.
  let replayQ = Promise.resolve();
  let replayHold = Promise.resolve();
  // Called with an rw* path once its replay has renamed it away.
  let onAway = null;
  const replay = (path) => (replayQ = replayQ.then(() => replayHold).then(async () => {
    const parts = path.replace(/^\/workspace\/?/, "").split("/");
    const name = parts.pop();
    const walk = p9(110, p9tag++, u32(0), u32(900), u16(parts.length), ...parts);
    const away = p9(74, p9tag++, u32(900), name, u32(900), name + ".~wp");
    const back = [p9(74, p9tag++, u32(900), name + ".~wp", u32(900), name), p9(120, p9tag++, u32(900))];
    let out = await p9x([walk, away]);
    // A path that changed since (a host renamed or removed it first) is skipped, as the agent does.
    if (out.some((m) => m[4] === 7 && new DataView(m.buffer, m.byteOffset).getUint32(7, true) === 2)) {
      replayed.push({ path, backAt: performance.now(), ok: true, skipped: true });
      await p9x([p9(120, p9tag++, u32(900))]);
      return;
    }
    // slow.txt: the guest takes 300 ms between renaming it away and back (rw*: 20 ms).
    if (name === "slow.txt") {
      slowAway(performance.now());
      await new Promise((res) => setTimeout(res, 300));
    }
    if (name.startsWith("rw")) {
      onAway?.(path);
      await new Promise((res) => setTimeout(res, 20));
    }
    const r = { path, backAt: performance.now() };
    replayed.push(r);
    out = out.concat(await p9x(back));
    r.ok = out.every((m) => m[4] !== 7);
  }));
  // A delete, as the agent replays it (fs.rs replay_delete), while deleteHold is set ({ ms, onMade }): the path made
  // again (O_EXCL) for that long, then unlinked; skipped when it cannot be made (its directory gone, say).
  let deleteHold = null;
  const replayDelete = (path) => (replayQ = replayQ.then(async () => {
    const parts = path.replace(/^\/workspace\/?/, "").split("/");
    const name = parts.pop();
    const hold = deleteHold;
    // hold.slow: n writes of 32 KiB to a file of the guest's own first, in the same batch, which keeps it on its way
    // for a while (hold.onSend: called as it is sent).
    const slow = [];
    if (hold?.slow) {
      slow.push(p9(110, p9tag++, u32(0), u32(912), u16(parts.length), ...parts), p9(14, p9tag++, u32(912), `slow${p9tag}`, u32(0o102), u32(0o644), u32(1000)));
      for (let k = 0; k < hold.slow; k++) slow.push(p9(118, p9tag++, u32(912), u64(k * 32768), u32(32768), new Uint8Array(32768).fill(k)));
      slow.push(p9(120, p9tag++, u32(912)));
    }
    const msgs = [...slow, p9(110, p9tag++, u32(0), u32(910), u16(parts.length), ...parts), p9(110, p9tag++, u32(0), u32(911), u16(parts.length), ...parts),
      p9(14, p9tag++, u32(911), name, u32(0o301), u32(0o644), u32(1000))];
    // onSend a moment after the batch is in the ring: the FS Worker is answering it then.
    const made = (p9q = p9q.then(() => { const x = exchange(ws, msgs); if (hold?.onSend) setTimeout(() => hold.onSend(path), 2); return x; }));
    let out = (await made).slice(slow.length);
    const r = { path, deleted: true, made: out.every((m) => m[4] !== 7) };
    replayed.push(r);
    if (r.made) {
      hold?.onMade?.(path);
      await new Promise((res) => setTimeout(res, hold?.ms ?? 0));
      out = await p9x([p9(76, p9tag++, u32(910), name, u32(0))]);
      r.ok = out.every((m) => m[4] !== 7);
    }
    await p9x([p9(120, p9tag++, u32(911)), p9(120, p9tag++, u32(910))]);
  }));
  const { port1, port2 } = new MessageChannel();
  wk.w.postMessage({ type: "fs-port", port: port2 }, [port2]);
  const pageChanges = [];
  // watching = false: nothing watches in the guest, so the agent answers at once without renaming anything.
  let watching = true;
  const fs = createWorkspaceFs(port1, { onPageChanges: (e) => {
    pageChanges.push(...e);
    if (!watching) return new Promise((res) => setTimeout(() => res(true), 20));
    for (const c of e) {
      if (c.type === "create") replay(c.path);
      else if (c.type === "delete" && deleteHold) replayDelete(c.path);
    }
  } });
  const watched = [];
  await fs.watch("/workspace", (e) => watched.push(...e), { recursive: true });
  check("page reads guest file", (await fs.readFile("/workspace/g.txt", "utf8")) === "guest");
  await fs.mkdir("/workspace/src/deep", { recursive: true });
  let t0 = performance.now();
  await fs.writeFile("/workspace/src/p.txt", "from page");
  const createMs = performance.now() - t0;
  await fs.settle();
  const settled = performance.now();
  const pr = replayed.find((x) => x.path === "/workspace/src/p.txt");
  check("settle resolves after the guest replayed the page's creates", pr !== undefined && pr.backAt <= settled && settled - pr.backAt < 1000, { replayed, settled });
  rep = await p9x([p9(110, 6, u32(0), u32(2), u16(2), "src", "p.txt"), p9(12, 7, u32(2), u32(0)), p9(116, 8, u32(2), u64(0), u32(100))]);
  const rd = rep[2];
  check("guest reads page file", dec.decode(rd.subarray(11, 11 + new DataView(rd.buffer, rd.byteOffset).getUint32(7, true))) === "from page");
  rep = await p9x([p9(110, 9, u32(0), u32(3), u16(0)), p9(14, 10, u32(3), "later.txt", u32(0o102), u32(0o600), u32(1000)), p9(120, 11, u32(3))]);
  t0 = performance.now();
  await fs.chmod("/workspace/src/p.txt", 0o644);
  const modifyMs = performance.now() - t0;
  // A write to a file while the guest's replay has it renamed away waits for the replay, which
  // would otherwise rename the old file back over it.
  await fs.writeFile("/workspace/src/slow.txt", "v1");
  const awayAt = await slowAwayAt;
  // A listing of its directory does not wait, and shows it under its own name.
  const during = (await fs.readdir("/workspace/src")).map((e) => e.name).sort().join();
  const listedAt = performance.now();
  await fs.writeFile("/workspace/src/slow.txt", "v2");
  const v2At = performance.now();
  const sr = replayed.find((x) => x.path === "/workspace/src/slow.txt");
  check("a request on a path being replayed waits for it", sr !== undefined && sr.backAt <= v2At && v2At - awayAt >= 250 &&
    (await fs.readFile("/workspace/src/slow.txt", "utf8")) === "v2", { sr, awayAt, v2At });
  await new Promise((res) => setTimeout(res, 150));
  await replayQ;
  check("the guest's replays succeeded", replayed.length === 4 && replayed.every((x) => x.ok), replayed);
  check("a listing during a replay does not wait and shows the page's names", during === "deep,p.txt,slow.txt" && listedAt - awayAt < 250, { during, awayAt, listedAt });
  check("onPageChanges gets page changes", pageChanges.some((e) => e.type === "create" && e.path === "/workspace/src/p.txt"), pageChanges);
  check("watch gets guest changes", watched.some((e) => e.type === "create" && e.path === "/workspace/later.txt"), watched);
  check("local paths are hidden from the page", !(await fs.readdir("/workspace")).some((e) => e.name === "node_modules") &&
    !watched.some((e) => e.path.startsWith("/workspace/node_modules")), watched);
  const st = await fs.stat("/workspace/later.txt");
  check("guest file mode visible to page", (st.mode & 0o777) === 0o600 && st.type === "file", st);
  check("ENOENT", await fs.readFile("/workspace/none").then(() => false, (e) => e.code === "ENOENT"));

  // Host sessions: a host process's own 9P session,
  // on its own rings, checked against its identity; a generation word; an event stream.
  const hostRings = () => {
    const memory = new SharedArrayBuffer(slot(2) + 64);
    initRing(memory, slot(0), CAP);
    initRing(memory, slot(1), CAP);
    return { memory, fromEngine: slot(0), toEngine: slot(1), gen: slot(2), word: new Int32Array(memory, slot(2), 1), seqWord: new Int32Array(memory, slot(2) + 4, 1) };
  };
  const hostEvents = [];
  const hostSeqs = [];
  const hev = new MessageChannel();
  hev.port1.onmessage = ({ data }) => data.type === "events" && (hostEvents.push(...data.events), hostSeqs.push(data.seq));
  const h1 = hostRings();
  const ready = await wk.request({ type: "attach", id: "webpod-ws", client: "h1", memory: h1.memory, fromEngine: h1.fromEngine, toEngine: h1.toEngine,
    gen: h1.gen, eventSeq: h1.gen + 4, uid: 1000, gid: 1000, groups: [50], events: hev.port2 }, (m) => (m.type === "ready" && m.client === "h1") || m.type === "error", [hev.port2]);
  check("host session attached", ready.type === "ready" && ready.client === "h1" && ready.id === "webpod-ws", ready);
  const hd = hostRings();
  const dup = await wk.request({ type: "attach", id: "webpod-ws", client: "h1", memory: hd.memory, fromEngine: hd.fromEngine, toEngine: hd.toEngine }, (m) => m.client === "h1");
  check("a second attach of the same host session is refused", dup.type === "error" && /already open/.test(dup.message), dup);
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const rtext = (m) => (m[4] === 117 ? dec.decode(m.subarray(11, 11 + new DataView(m.buffer, m.byteOffset).getUint32(7, true))) : `Rlerror ${ecode(m)}`);
  const hx = (r, msgs) => exchange(r, msgs);
  // The workspace's root is root's (0755): the guest gives it to the user, as an image would.
  rep = await p9x([p9(26, p9tag++, u32(0), u32(0x6), u32(0), u32(1000), u32(1000), u64(0), u64(0), u64(0), u64(0), u64(0))]);
  // (a change of owner: the host's generation moved)
  const gOwn = Atomics.load(h1.word, 0);
  // Claims root in Tattach: the session stays uid 1000. Its create is replayed for the guest (renames, the guest's
  // changes: they move the host's generation), held until its generation is checked.
  let releaseReplays;
  replayHold = new Promise((res) => (releaseReplays = res));
  rep = await hx(h1, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0)),
    p9(110, 2, u32(0), u32(1), u16(0)), p9(14, 3, u32(1), "h.txt", u32(0o102), u32(0o644), u32(0xffffffff)),
    p9(118, 4, u32(1), u64(0), u32(4), enc.encode("host")), p9(120, 5, u32(1))]);
  check("host session creates and writes", rep.length === 6 && rep.map((m) => m[4]).join() === "101,105,111,15,119,121", rep.map((m) => [m[4], ecode(m)]));
  check("its own change leaves its generation alone", gOwn > 0 && Atomics.load(h1.word, 0) === gOwn, [gOwn, Atomics.load(h1.word, 0)]);
  releaseReplays();
  replayHold = Promise.resolve();
  check("the page reads the host's file", (await fs.readFile("/workspace/h.txt", "utf8")) === "host");
  // To the guest, the host's changes are the page's: replayed (FsNotify) like them.
  await fs.settle();
  await replayQ;
  check("the guest replays the host's changes", pageChanges.some((e) => e.type === "create" && e.path === "/workspace/h.txt") &&
    replayed.some((x) => x.path === "/workspace/h.txt" && x.ok), { pageChanges: pageChanges.slice(-4), replayed: replayed.slice(-2) });
  const ga = (await p9x([p9(110, p9tag++, u32(0), u32(799), u16(1), "h.txt"), p9(24, p9tag++, u32(799), u64(0x7ff)), p9(120, p9tag++, u32(799))]))[1];
  const gav = new DataView(ga.buffer, ga.byteOffset);
  const hst = ga[4] === 25 ? { mode: gav.getUint32(28, true), uid: gav.getUint32(32, true), gid: gav.getUint32(36, true) } : ecode(ga);
  check("the host's file is owned by its identity, not by what Tattach claimed", hst.uid === 1000 && hst.gid === 1000, hst);
  rep = await p9x([p9(110, p9tag++, u32(0), u32(800), u16(1), "h.txt"), p9(12, p9tag++, u32(800), u32(0)), p9(116, p9tag++, u32(800), u64(0), u32(100)), p9(120, p9tag++, u32(800))]);
  check("the guest reads the host's file", rtext(rep[2]) === "host", rep.map((m) => [m[4], ecode(m)]));
  // The guest's and the page's changes bump the generation before they are answered.
  let g0 = Atomics.load(h1.word, 0);
  rep = await p9x([p9(110, p9tag++, u32(0), u32(801), u16(0)), p9(14, p9tag++, u32(801), "fromguest.txt", u32(0o102), u32(0o644), u32(1000)),
    p9(118, p9tag++, u32(801), u64(0), u32(5), enc.encode("guest")), p9(120, p9tag++, u32(801))]);
  const g1 = Atomics.load(h1.word, 0);
  await fs.writeFile("/workspace/frompage.txt", "page");
  const g2 = Atomics.load(h1.word, 0);
  check("guest and page changes bump the host's generation before their answer", g1 > g0 && g2 > g1, { g0, g1, g2 });
  // A second host session: the first one's changes are another origin to it.
  const h2 = hostRings();
  await wk.request({ type: "attach", id: "webpod-ws", client: "h2", memory: h2.memory, fromEngine: h2.fromEngine, toEngine: h2.toEngine, gen: h2.gen, uid: 2000, gid: 2000 }, (m) => m.client === "h2");
  rep = await hx(h2, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "u", "", u32(2000))]);
  // (the replays of the changes above settled first: the guest's touch of a replay is a change, which bumps h1's too)
  await fs.settle();
  await replayQ;
  g0 = Atomics.load(h2.word, 0);
  const g1own = Atomics.load(h1.word, 0);
  rep = await hx(h1, [p9(110, 10, u32(0), u32(2), u16(1), "h.txt"), p9(12, 11, u32(2), u32(2)), p9(118, 12, u32(2), u64(4), u32(5), enc.encode(" more")), p9(120, 13, u32(2))]);
  check("one host session's change bumps the others' generation only", Atomics.load(h2.word, 0) > g0 && Atomics.load(h1.word, 0) === g1own,
    [g0, Atomics.load(h2.word, 0), g1own, Atomics.load(h1.word, 0)]);
  // A mode alone is a change too: host processes drop what they cached of the file by it (a guest's chmod +x, then a
  // host process's spawn of the script). The guest's chmod bumps both host sessions' generations, a host's the other's.
  // (the replays of earlier changes settled first: the guest's touch of a replay is a change too)
  await fs.settle();
  await replayQ;
  let gm = [Atomics.load(h1.word, 0), Atomics.load(h2.word, 0)];
  const chmod = (fid, mode) => p9(26, p9tag++, u32(fid), u32(0x1), u32(mode), u32(0), u32(0), u64(0), u64(0), u64(0), u64(0), u64(0));
  rep = await p9x([p9(110, p9tag++, u32(0), u32(830), u16(1), "fromguest.txt"), chmod(830, 0o755), p9(120, p9tag++, u32(830))]);
  check("a guest's chmod alone bumps the host sessions' generations before its answer", rep[1][4] === 27 && Atomics.load(h1.word, 0) > gm[0] && Atomics.load(h2.word, 0) > gm[1],
    { rep: rep.map((m) => [m[4], ecode(m)]), gm, now: [Atomics.load(h1.word, 0), Atomics.load(h2.word, 0)] });
  gm = [Atomics.load(h1.word, 0), Atomics.load(h2.word, 0)];
  rep = await hx(h1, [p9(110, 40, u32(0), u32(40), u16(1), "h.txt"), p9(26, 41, u32(40), u32(0x1), u32(0o664), u32(0), u32(0), u64(0), u64(0), u64(0), u64(0), u64(0)), p9(120, 42, u32(40))]);
  check("a host session's chmod alone bumps the other's generation only", rep[1][4] === 27 && Atomics.load(h2.word, 0) > gm[1] && Atomics.load(h1.word, 0) === gm[0],
    { rep: rep.map((m) => [m[4], ecode(m)]), gm, now: [Atomics.load(h1.word, 0), Atomics.load(h2.word, 0)] });
  // Permissions: uid 2000 may read h.txt (0644), not write it; root's 0600 file not at all.
  rep = await hx(h2, [p9(110, 2, u32(0), u32(1), u16(1), "h.txt"), p9(12, 3, u32(1), u32(2)), p9(12, 4, u32(1), u32(0)), p9(116, 5, u32(1), u64(0), u32(100)), p9(120, 6, u32(1))]);
  check("host sessions are checked against their identity: read yes, write no", ecode(rep[1]) === 13 && rtext(rep[3]) === "host more", rep.map((m) => [m[4], ecode(m)]));
  rep = await p9x([p9(110, p9tag++, u32(0), u32(802), u16(0)), p9(14, p9tag++, u32(802), "rootonly.txt", u32(0o102), u32(0o600), u32(0)),
    p9(26, p9tag++, u32(802), u32(0x2), u32(0), u32(0), u32(0), u64(0), u64(0), u64(0), u64(0), u64(0)), p9(120, p9tag++, u32(802))]);
  rep = await hx(h1, [p9(110, 20, u32(0), u32(3), u16(1), "rootonly.txt"), p9(12, 21, u32(3), u32(0)), p9(120, 22, u32(3))]);
  check("a root file of mode 0600 is EACCES to a host session", ecode(rep[1]) === 13, rep.map((m) => [m[4], ecode(m)]));
  // Concurrent reads and writes from the guest and a host on the same file and on others.
  await fs.settle();
  await replayQ;
  const N = 40;
  const guestW = [p9(110, p9tag++, u32(0), u32(803), u16(1), "h.txt"), p9(12, p9tag++, u32(803), u32(2))];
  const hostW = [p9(110, 30, u32(0), u32(4), u16(1), "h.txt"), p9(12, 31, u32(4), u32(2))];
  for (let i = 0; i < N; i++) {
    guestW.push(p9(118, p9tag++, u32(803), u64(100 + 2 * i), u32(1), enc.encode("g")));
    hostW.push(p9(118, 40 + i, u32(4), u64(101 + 2 * i), u32(1), enc.encode("h")));
  }
  for (let i = 0; i < 10; i++) {
    guestW.push(p9(110, p9tag++, u32(0), u32(810 + i), u16(0)), p9(14, p9tag++, u32(810 + i), `gc${i}`, u32(0o102), u32(0o644), u32(1000)), p9(120, p9tag++, u32(810 + i)));
    hostW.push(p9(110, 100 + 3 * i, u32(0), u32(10 + i), u16(0)), p9(14, 101 + 3 * i, u32(10 + i), `hc${i}`, u32(0o102), u32(0o644), u32(0xffffffff)), p9(120, 102 + 3 * i, u32(10 + i)));
  }
  guestW.push(p9(120, p9tag++, u32(803)));
  hostW.push(p9(120, 200, u32(4)));
  const [gr, hr] = await Promise.all([p9x(guestW), hx(h1, hostW)]);
  const interleaved = "g" + "hg".repeat(N - 1) + "h";
  const fromHost = await hx(h1, [p9(110, 201, u32(0), u32(5), u16(1), "h.txt"), p9(12, 202, u32(5), u32(0)), p9(116, 203, u32(5), u64(100), u32(2 * N)), p9(120, 204, u32(5))]);
  const fromPage = (await fs.readFile("/workspace/h.txt", "utf8")).slice(100);
  const names = (await fs.readdir("/workspace")).map((e) => e.name);
  check("concurrent guest and host writes: both sides see all of them", gr.every((m) => m[4] !== 7) && hr.every((m) => m[4] !== 7) &&
    rtext(fromHost[2]) === interleaved && fromPage === interleaved && [...Array(10).keys()].every((i) => names.includes(`gc${i}`) && names.includes(`hc${i}`)),
  { guest: gr.filter((m) => m[4] === 7).map(ecode), host: hr.filter((m) => m[4] === 7).map(ecode), fromHost: rtext(fromHost[2]), fromPage });
  // rename and unlink: both sides agree right after.
  rep = await p9x([p9(74, p9tag++, u32(0), "h.txt", u32(0), "h2.txt")]);
  rep = await hx(h1, [p9(110, 210, u32(0), u32(6), u16(1), "h.txt"), p9(110, 211, u32(0), u32(6), u16(1), "h2.txt"), p9(12, 212, u32(6), u32(0)), p9(116, 213, u32(6), u64(0), u32(9)), p9(120, 214, u32(6))]);
  check("after the guest's rename the host sees the new name only", ecode(rep[0]) === 2 && rtext(rep[3]) === "host more", rep.map((m) => [m[4], ecode(m)]));
  rep = await hx(h1, [p9(76, 220, u32(0), "h2.txt", u32(0)), p9(74, 221, u32(0), "fromguest.txt", u32(0), "moved.txt")]);
  const gsee = await p9x([p9(110, p9tag++, u32(0), u32(804), u16(1), "h2.txt"), p9(110, p9tag++, u32(0), u32(804), u16(1), "fromguest.txt"),
    p9(110, p9tag++, u32(0), u32(804), u16(1), "moved.txt"), p9(120, p9tag++, u32(804))]);
  check("after the host's unlink and rename the guest and the page agree", rep.every((m) => m[4] !== 7) && ecode(gsee[0]) === 2 && ecode(gsee[1]) === 2 && gsee[2][4] === 111 &&
    (await fs.stat("/workspace/h2.txt").then(() => false, (e) => e.code === "ENOENT")) && (await fs.readFile("/workspace/moved.txt", "utf8")) === "guest",
  [rep.map((m) => [m[4], ecode(m)]), gsee.map((m) => [m[4], ecode(m)])]);
  // While the guest replays a host change (the file away under <path>.~wp for a moment), the
  // host's requests that reach the path by name wait for it, as the page's do: no ENOENT.
  await fs.settle();
  await replayQ;
  const RW = 20;
  const rwErrors = [];
  for (let i = 0; i < RW; i++) {
    const n = `rw${i}`;
    // The next requests go once the guest's replay of the create has the file away (the page gets the create within
    // 30 ms).
    const away = new Promise((res) => (onAway = (p) => p === `/workspace/${n}` && res()));
    let rr = await hx(h1, [p9(110, 300, u32(0), u32(50), u16(0)), p9(14, 301, u32(50), n, u32(0o102), u32(0o644), u32(0xffffffff)),
      p9(118, 302, u32(50), u64(0), u32(2), enc.encode("rw")), p9(120, 303, u32(50))]);
    await Promise.race([away, new Promise((res) => setTimeout(res, 1000))]);
    rr = rr.concat(await hx(h1, [p9(110, 304, u32(0), u32(51), u16(1), n), p9(24, 305, u32(51), u64(0x7ff)), p9(120, 306, u32(51)),
      p9(74, 307, u32(0), n, u32(0), `${n}.r`), p9(110, 308, u32(0), u32(52), u16(1), `${n}.r`), p9(120, 309, u32(52))]));
    rwErrors.push(...rr.filter((m) => m[4] === 7).map((m) => [n, m[6] << 8 | m[5], ecode(m)]));
  }
  const rwDone = () => replayed.filter((x) => /^\/workspace\/rw\d+(\.r)?$/.test(x.path));
  for (let i = 0; i < 100 && rwDone().length < 2 * RW; i++) await new Promise((res) => setTimeout(res, 30));
  await replayQ;
  const rwReplayed = rwDone();
  check("host requests on paths being replayed wait for the replay (no ENOENT), and the guest replays them all", rwErrors.length === 0 &&
    rwReplayed.length === 2 * RW && rwReplayed.every((x) => x.ok), { rwErrors, replayed: rwReplayed.length, missing: [...Array(RW).keys()].flatMap((i) => [`rw${i}`, `rw${i}.r`]).filter((n) => !rwReplayed.some((x) => x.path === `/workspace/${n}`)) });
  for (let i = 0; i < RW; i++) await fs.rm(`/workspace/rw${i}.r`);
  // A host's delete in a directory, then the directory's removal (npm ci's of node_modules) while a guest process
  // watches the project: the guest replays the delete by making the path again for a moment. The rmdir waits for that
  // replay instead of failing with ENOTEMPTY; a rename over the directory goes again after its ENOTEMPTY; and a failed
  // by-name request whose fid a later one in the batch clunked has no paths to wait for (it failed the session).
  await fs.settle();
  await replayQ;
  const within = (p, ms) => Promise.race([p, new Promise((res) => setTimeout(() => res("timeout"), ms))]);
  // The guest's replays of what a host just made, done: their events come in their own time (on WebKit often after
  // the settle and the queue awaited above them), and a delete under a directory whose replay has it renamed away is
  // reported at that name (te.~wp/f), its own replay then failing to make the path again.
  const replaysDone = async (paths) => {
    for (let i = 0; i < 200 && !paths.every((p) => replayed.some((x) => x.path === p && !x.deleted)); i++) await new Promise((res) => setTimeout(res, 15));
    await replayQ;
  };
  const holdFor = (path) => {
    let made;
    const at = new Promise((res) => (made = res));
    deleteHold = { ms: 300, onMade: (p) => p === path && made(performance.now()) };
    return at;
  };
  for (const d of ["td1", "td2"]) {
    await hx(h1, [p9(72, 500, u32(0), d, u32(0o755), u32(0xffffffff)), p9(110, 501, u32(0), u32(70), u16(1), d),
      p9(14, 502, u32(70), "f", u32(0o102), u32(0o644), u32(0xffffffff)), p9(120, 503, u32(70))]);
  }
  await hx(h1, [p9(72, 504, u32(0), "td3", u32(0o755), u32(0xffffffff))]);
  await fs.settle();
  await replaysDone(["/workspace/td1", "/workspace/td1/f", "/workspace/td2", "/workspace/td2/f", "/workspace/td3"]);
  let madeAt = holdFor("/workspace/td1/f");
  rep = await hx(h1, [p9(110, 510, u32(0), u32(71), u16(1), "td1"), p9(76, 511, u32(71), "f", u32(0)), p9(120, 512, u32(71))]);
  let tMade = await within(madeAt, 3000);
  const gone = await within(hx(h1, [p9(110, 513, u32(0), u32(73), u16(1), "td1"), p9(110, 514, u32(73), u32(74), u16(1), "none"), p9(120, 515, u32(73))]), 3000);
  const rmdir = await within(hx(h1, [p9(76, 516, u32(0), "td1", u32(0x200))]), 3000);
  const rmdirMs = performance.now() - tMade;
  check("a failed request whose fid the batch clunked does not fail the host session", gone !== "timeout" && gone.map((m) => ecode(m)).join() === "0,2,0",
    gone === "timeout" ? gone : gone.map((m) => [m[4], ecode(m)]));
  check("the host's rmdir waits for the guest's replay of a delete in it (no ENOTEMPTY)", typeof tMade === "number" && rmdir !== "timeout" &&
    rmdir[0][4] === 77 && rmdirMs >= 200, { tMade, rmdir: rmdir === "timeout" ? rmdir : rmdir.map((m) => [m[4], ecode(m)]), rmdirMs });
  await replayQ;
  madeAt = holdFor("/workspace/td2/f");
  rep = await hx(h1, [p9(110, 520, u32(0), u32(75), u16(1), "td2"), p9(76, 521, u32(75), "f", u32(0)), p9(120, 522, u32(75))]);
  tMade = await within(madeAt, 3000);
  const over = await within(hx(h1, [p9(74, 523, u32(0), "td3", u32(0), "td2")]), 3000);
  const overMs = performance.now() - tMade;
  check("the host's rename over a directory goes again after the replay that made it ENOTEMPTY", typeof tMade === "number" && over !== "timeout" &&
    over[0][4] === 75 && overMs >= 200, { tMade, over: over === "timeout" ? over : over.map((m) => [m[4], ecode(m)]), overMs });
  await replayQ;
  // A host process writing a path again whose delete the guest is replaying (npm ci extracting what it removed):
  // its create waits for the replay instead of EEXIST, and its open of the path finds no file of the replay's, which
  // the agent would remove with what the host wrote into it.
  await hx(h1, [p9(72, 540, u32(0), "te", u32(0o755), u32(0xffffffff)), p9(110, 541, u32(0), u32(80), u16(1), "te"),
    p9(14, 542, u32(80), "f", u32(0o102), u32(0o644), u32(0xffffffff)), p9(120, 543, u32(80)), p9(110, 544, u32(0), u32(81), u16(1), "te"),
    p9(14, 545, u32(81), "g", u32(0o102), u32(0o644), u32(0xffffffff)), p9(120, 546, u32(81))]);
  await fs.settle();
  await replaysDone(["/workspace/te", "/workspace/te/f", "/workspace/te/g"]);
  madeAt = holdFor("/workspace/te/f");
  rep = await hx(h1, [p9(110, 550, u32(0), u32(82), u16(1), "te"), p9(76, 551, u32(82), "f", u32(0)), p9(120, 552, u32(82))]);
  tMade = await within(madeAt, 3000);
  const made = await within(hx(h1, [p9(110, 553, u32(0), u32(83), u16(1), "te"), p9(14, 554, u32(83), "f", u32(0o102), u32(0o644), u32(0xffffffff)),
    p9(118, 555, u32(83), u64(0), u32(4), enc.encode("new1")), p9(120, 556, u32(83))]), 3000);
  const madeMs = performance.now() - tMade;
  check("the host's create of a path whose delete is being replayed waits for it (no EEXIST)", typeof tMade === "number" && made !== "timeout" &&
    made.every((m) => m[4] !== 7) && madeMs >= 200 && (await fs.readFile("/workspace/te/f", "utf8")) === "new1",
  { tMade, made: made === "timeout" ? made : made.map((m) => [m[4], ecode(m)]), madeMs });
  await replayQ;
  madeAt = holdFor("/workspace/te/g");
  rep = await hx(h1, [p9(110, 560, u32(0), u32(84), u16(1), "te"), p9(76, 561, u32(84), "g", u32(0)), p9(120, 562, u32(84))]);
  tMade = await within(madeAt, 3000);
  // As host-exec opens a file to write it: a walk to it first, then Tlopen with O_TRUNC; Tlcreate when it is not there.
  let opened = await within(hx(h1, [p9(110, 563, u32(0), u32(85), u16(2), "te", "g"), p9(12, 564, u32(85), u32(0o1001)),
    p9(118, 565, u32(85), u64(0), u32(4), enc.encode("new2")), p9(120, 566, u32(85))]), 3000);
  // A walk that stops short (Rwalk with fewer qids, its fid not made): not there.
  const walked = (m, n) => m[4] === 111 && new DataView(m.buffer, m.byteOffset).getUint16(7, true) === n;
  if (opened !== "timeout" && !walked(opened[0], 2)) {
    opened = await within(hx(h1, [p9(110, 567, u32(0), u32(86), u16(1), "te"), p9(14, 568, u32(86), "g", u32(0o102), u32(0o644), u32(0xffffffff)),
      p9(118, 569, u32(86), u64(0), u32(4), enc.encode("new2")), p9(120, 570, u32(86))]), 3000);
  }
  await replayQ;
  const kept = await fs.readFile("/workspace/te/g", "utf8").catch((e) => e.code);
  check("the host's open of a path whose delete is being replayed does not write into the replay's file", opened !== "timeout" && kept === "new2",
    { opened: opened === "timeout" ? opened : opened.map((m) => [m[4], ecode(m)]), kept });
  // The same while the guest's batch that makes the path again is still on its way (an OPFS write ahead of it): the
  // host's open, sent meanwhile, must not go to the file it makes.
  await replayQ;
  let sent;
  const sentAt = new Promise((res) => (sent = res));
  deleteHold = { ms: 300, slow: 48, onSend: (p) => p === "/workspace/te/h" && sent() };
  await hx(h1, [p9(110, 580, u32(0), u32(87), u16(1), "te"), p9(14, 581, u32(87), "h", u32(0o102), u32(0o644), u32(0xffffffff)), p9(120, 582, u32(87))]);
  await fs.settle();
  await replaysDone(["/workspace/te/h"]);
  rep = await hx(h1, [p9(110, 583, u32(0), u32(88), u16(1), "te"), p9(76, 584, u32(88), "h", u32(0)), p9(120, 585, u32(88))]);
  await within(sentAt, 3000);
  let raced = await within(hx(h1, [p9(110, 586, u32(0), u32(89), u16(2), "te", "h"), p9(12, 587, u32(89), u32(0o1001)),
    p9(118, 588, u32(89), u64(0), u32(4), enc.encode("new3")), p9(120, 589, u32(89))]), 3000);
  const racedFirst = raced === "timeout" ? raced : raced.map((m) => [m[4], ecode(m)]);
  if (raced !== "timeout" && !walked(raced[0], 2)) {
    raced = await within(hx(h1, [p9(110, 590, u32(0), u32(90), u16(1), "te"), p9(14, 591, u32(90), "h", u32(0o102), u32(0o644), u32(0xffffffff)),
      p9(118, 592, u32(90), u64(0), u32(4), enc.encode("new3")), p9(120, 593, u32(90))]), 3000);
  }
  await replayQ;
  const keptRaced = await fs.readFile("/workspace/te/h", "utf8").catch((e) => e.code);
  check("a host open sent while the guest's batch making the path again is on its way does not write into that file", raced !== "timeout" && keptRaced === "new3",
    { racedFirst, kept: keptRaced });
  deleteHold = null;
  await replayQ;
  await hx(h1, [p9(76, 571, u32(0), "td2", u32(0x200))]);
  await fs.rm("/workspace/te", { recursive: true });
  await fs.settle();
  await replayQ;
  // Nothing watches in the guest (the agent skips the replays, answering after a guest round trip): the host does
  // not wait for that answer. 1000 files as npm writes them: a temporary file created and written, then renamed
  // into place (a by-name change of a path that was just created) and looked up, one batch each.
  await fs.settle();
  await replayQ;
  watching = false;
  const NW = 1000;
  const nwErrors = [];
  // The page's watchers get the host's changes a batch at a time (every 30 ms), not one call per request.
  let nwCalls = 0, nwEvents = 0;
  const nwWatch = await fs.watch("/workspace", (e) => {
    const mine = e.filter((x) => /^\/workspace\/nw\d+/.test(x.path)).length;
    if (mine) (nwCalls++, nwEvents += mine);
  }, { recursive: true });
  const nw0 = performance.now();
  for (let i = 0; i < NW; i++) {
    const n = `nw${i}`;
    const rr = await hx(h1, [p9(110, 400, u32(0), u32(60), u16(0)), p9(14, 401, u32(60), n, u32(0o102), u32(0o644), u32(0xffffffff)),
      p9(118, 402, u32(60), u64(0), u32(2), enc.encode("nw")), p9(120, 403, u32(60)), p9(74, 406, u32(0), n, u32(0), `${n}.f`),
      p9(110, 404, u32(0), u32(61), u16(1), `${n}.f`), p9(120, 405, u32(61))]);
    nwErrors.push(...rr.filter((m) => m[4] === 7).map((m) => [n, ecode(m)]));
  }
  const nwMs = (performance.now() - nw0) / NW;
  timings.hostNoWatcherMsPerFile = Math.round(nwMs * 100) / 100;
  check("without a guest watcher, host creates do not wait for the replay's answer (< 5 ms a file)", nwErrors.length === 0 && nwMs < 5, { nwErrors: nwErrors.slice(0, 5), msPerFile: nwMs });
  await new Promise((res) => setTimeout(res, 100));
  await nwWatch.close();
  // One or two calls per 30 ms of the loop and of the 100 ms after it, whose batches still come; a call per request was
  // more than 1000 (create, modify, delete and create of each).
  check("a page watcher gets a host process's changes in batches", nwEvents >= 3 * NW && nwCalls <= Math.max(10, (nwMs * NW + 100) / 15),
    { calls: nwCalls, events: nwEvents, loopMs: Math.round(nwMs * NW) });
  timings.hostEventsPerCall = Math.round(nwEvents / Math.max(1, nwCalls));
  watching = true;
  await hx(h1, [...Array(NW).keys()].map((i) => p9(76, 410 + (i % 1000), u32(0), `nw${i}.f`, u32(0))));
  // The event stream: every origin, the session's own changes included.
  await new Promise((res) => setTimeout(res, 50));
  const origins = new Set(hostEvents.map((e) => e.origin));
  check("the host's event stream has every origin's changes, its own too", ["guest", "page", "host:h1"].every((o) => origins.has(o)) &&
    hostEvents.some((e) => e.origin === "host:h1" && e.type === "create" && e.path === "/workspace/h.txt") &&
    hostEvents.some((e) => e.origin === "guest" && e.type === "create" && e.path === "/workspace/fromguest.txt") &&
    hostEvents.some((e) => e.origin === "page" && e.path === "/workspace/frompage.txt") &&
    hostEvents.some((e) => e.origin === "host:h1" && e.type === "delete" && e.path === "/workspace/h2.txt"), [...origins]);
  check("each events message carries the eventSeq word's new value", hostSeqs.length > 0 && hostSeqs.every((s, i) => s === i + 1) &&
    Atomics.load(h1.seqWord, 0) >= hostSeqs.length, { seqs: hostSeqs.slice(-3), n: hostSeqs.length, word: Atomics.load(h1.seqWord, 0) });
  // detach: the session's fids are dropped, its pump stops; the name can be attached again.
  const det = await wk.request({ type: "detach", client: "h1" }, (m) => m.client === "h1");
  const det2 = await wk.request({ type: "detach", client: "h1" }, (m) => m.client === "h1");
  check("detach ends a host session (once)", det.type === "detached" && det2.type === "error", [det, det2]);
  const h1b = hostRings();
  await wk.request({ type: "attach", id: "webpod-ws", client: "h1", memory: h1b.memory, fromEngine: h1b.fromEngine, toEngine: h1b.toEngine, uid: 1000, gid: 1000 }, (m) => m.client === "h1");
  rep = await hx(h1b, [p9(110, 1, u32(0), u32(1), u16(0))]);
  check("a session attached again under the same name starts empty", ecode(rep[0]) === 9, rep.map((m) => [m[4], ecode(m)]));
  await wk.request({ type: "detach", client: "h1" }, (m) => m.client === "h1");
  await wk.request({ type: "detach", client: "h2" }, (m) => m.client === "h2");
  // Host sessions one after another (a host process's each): what their pumps waited on goes with them. A wait
  // left pending kept each session's rings while the Worker lived, and Chromium had no room for an ArrayBuffer after
  // about 2700 of the SDK's 4 MiB ones.
  {
    const RING = 2 << 20;
    let made = 0, failed = null;
    for (let i = 0; i < 3000; i++) {
      let memory;
      try { memory = new SharedArrayBuffer(2 * (256 + RING) + 64); } catch (e) { failed = i + ": " + e; break; }
      initRing(memory, 0, RING);
      initRing(memory, 256 + RING, RING);
      const a = await wk.request({ type: "attach", id: "webpod-ws", client: "hs", memory, fromEngine: 0, toEngine: 256 + RING }, (m) => m.client === "hs");
      const d = await wk.request({ type: "detach", client: "hs" }, (m) => m.client === "hs");
      if (a.type !== "ready" || d.type !== "detached") { failed = i + ": " + JSON.stringify([a, d]); break; }
      made++;
    }
    check("host sessions attached and detached 3000 times: their rings are not kept", made === 3000 && !failed, { made, failed });
  }
  await fs.settle();
  await replayQ;
  for (const n of ["moved.txt", "frompage.txt", "rootonly.txt", ...[...Array(10).keys()].flatMap((i) => [`gc${i}`, `hc${i}`])]) await fs.rm(`/workspace/${n}`);
  const stats = await wk.request({ type: "stats" }, (m) => m.type === "stats");
  check("lazy root fetched little", stats.root.fetchedBytes > 0 && stats.root.fetchedBytes < image.length, stats.root);
  fs.close();
  // With nobody replaying (the replaying client is closed), settle waits 2 s at most.
  const sc = new MessageChannel();
  wk.w.postMessage({ type: "fs-port", port: sc.port2 }, [sc.port2]);
  const silent = createWorkspaceFs(sc.port1, { onPageChanges: () => {} });
  await silent.writeFile("/workspace/src/deep/unreplayed.txt", "x");
  t0 = performance.now();
  await silent.settle();
  const unreplayedMs = performance.now() - t0;
  silent.close();
  check("writes do not wait; settle does, and not forever", createMs < 500 && modifyMs < 500 && unreplayedMs > 1500 && unreplayedMs < 4000,
    { createMs, modifyMs, unreplayedMs });

  // Files past the inline limit get their OPFS object in the background, their bytes held in
  // memory meanwhile: reading them, removing them and stopping right after the writes must not
  // notice (the restart below checks what persisted). Not durable writes: a durable one waits for
  // the object (its sync does).
  const bigc = new MessageChannel();
  wk.w.postMessage({ type: "fs-port", port: bigc.port2 }, [bigc.port2]);
  const bfs = createWorkspaceFs(bigc.port1, { onPageChanges: () => {} });
  const pattern = (n, seed) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);
  const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  await bfs.mkdir("/workspace/big");
  const nd = { durable: false };
  await bfs.writeFile("/workspace/big/a.bin", pattern(300000, 1), nd);
  check("a large file reads back before its object exists", sameBytes(await bfs.readFile("/workspace/big/a.bin"), pattern(300000, 1)));
  await bfs.writeFile("/workspace/big/gone.bin", pattern(200000, 2), nd);
  await bfs.rm("/workspace/big/gone.bin");
  await Promise.all(Array.from({ length: 40 }, (_, i) => bfs.writeFile(`/workspace/big/m${i}.bin`, pattern(20000 + i, i), nd)));
  await bfs.rename("/workspace/big/m0.bin", "/workspace/big/renamed.bin");
  check("large files written in parallel read back", sameBytes(await bfs.readFile("/workspace/big/m39.bin"), pattern(20039, 39)) &&
    sameBytes(await bfs.readFile("/workspace/big/renamed.bin"), pattern(20000, 0)));
  const held = await workspaceStats(wk);
  check("the worker reports what it holds for objects being created, and failed OPFS calls", !wsPersistent ||
    (held?.bufferedPeak > 0 && held.bufferedMax >= 32 << 20 && held.failures?.remove >= 0 && typeof held.failures.openLast === "string"), held);
  bfs.close();

  // Unlinking files whose OPFS object has an open sync access handle (in the handle pool after a
  // clunk; held by a fid that stays open) must not fail: WebKit refuses removeEntry on a file with
  // an open handle, and an object left behind is collected on the next open.
  const chunk = pattern(40000, 9);
  rep = await p9x([
    p9(110, 960, u32(0), u32(950), u16(0)),
    p9(14, 961, u32(950), "ul-pool.bin", u32(0o102), u32(0o644), u32(1000)),
    p9(118, 962, u32(950), u64(0), u32(chunk.length), chunk),
    p9(120, 963, u32(950)),
    p9(110, 964, u32(0), u32(951), u16(0)),
    p9(14, 965, u32(951), "ul-open.bin", u32(0o102), u32(0o644), u32(1000)),
    p9(118, 966, u32(951), u64(0), u32(chunk.length), chunk),
  ]);
  await new Promise((res) => setTimeout(res, 300)); // their objects exist by now
  rep = rep.concat(await p9x([
    p9(76, 967, u32(0), "ul-pool.bin", u32(0)),
    p9(76, 968, u32(0), "ul-open.bin", u32(0)),
    p9(116, 969, u32(951), u64(39990), u32(100)),
    p9(120, 970, u32(951)),
  ]));
  const tail = rep[9];
  check("unlink of files whose OPFS handle is open succeeds", rep.length === 11 && rep.every((m) => m[4] !== 7) &&
    sameBytes(tail.subarray(11, 11 + new DataView(tail.buffer, tail.byteOffset).getUint32(7, true)), chunk.subarray(39990)), rep.map((m) => m[4]));

  // WebKit counts each OPFS file a sync access handle wrote as at least 1 MiB while the page lives
  //. Where it has createWritable (Safari 27, iOS 26; not iOS 18), a new object waits for its
  // file's close and is written whole with it, in one write() (WebKit charges a stream
  // the file's size after each write), past 16 MiB in a few (its network process holds a
  // write's Blob whole); a later change goes through a sync access handle.
  // Other browsers (and WebKit without createWritable) create objects with sync access handles.
  const wcUa = navigator.userAgent;
  const wcWritable = wsPersistent && /AppleWebKit/.test(wcUa) && !/Chrome\/|Chromium\//.test(wcUa) && typeof FileSystemFileHandle.prototype.createWritable === "function";
  const wcStats = () => workspaceStats(wk);
  const wcUsage = async () => (await navigator.storage.estimate()).usage;
  // The usage once it stopped moving: read at once, a new file of 16 MiB + 4 KiB showed 33.6 MiB in a gate run (rc.3's,
  // WebKit with a profile), 16 in every other; why is not known yet.
  const wcSettled = async () => {
    let last = await wcUsage();
    for (let i = 0; i < 20; i++) {
      await new Promise((res) => setTimeout(res, 150));
      const u = await wcUsage();
      if (u === last) return u;
      last = u;
    }
    return last;
  };
  const NWC = 20, wbytes = 40000, wcBig = (4 << 20) + 300 * 1024;
  const wcFs = createWorkspaceFs((() => { const ch = new MessageChannel(); wk.w.postMessage({ type: "fs-port", port: ch.port2 }, [ch.port2]); return ch.port1; })(), { onPageChanges: () => {} });
  await wcFs.mkdir("/workspace/wc");
  const wcBefore = await wcStats(), wcUsage0 = await wcUsage();
  const wcWrites = [];
  for (let i = 0; i < NWC; i++) {
    const fid = 980 + i, data = pattern(wbytes, 50 + i);
    wcWrites.push(
      p9(110, 1000 + 4 * i, u32(0), u32(fid), u16(1), "wc"),
      p9(14, 1001 + 4 * i, u32(fid), `wc${i}.bin`, u32(0o102), u32(0o644), u32(1000)),
      // two writes, as a tar extraction makes them
      p9(118, 1002 + 4 * i, u32(fid), u64(0), u32(wbytes / 2), data.subarray(0, wbytes / 2)),
      p9(118, 1003 + 4 * i, u32(fid), u64(wbytes / 2), u32(wbytes / 2), data.subarray(wbytes / 2)),
      p9(120, 1080 + i, u32(fid)),
    );
  }
  // and one of 4 MiB + 300 KiB (copied in 4 pieces of 1 MiB and 4 smaller ones: 0.3.0-rc.1 wrote each, which WebKit
  // charged 27 MiB for), in writes of 60000 bytes
  const bigData = pattern(wcBig, 70);
  wcWrites.push(p9(110, 1900, u32(0), u32(1500), u16(1), "wc"), p9(14, 1901, u32(1500), "big.bin", u32(0o102), u32(0o644), u32(1000)));
  for (let off = 0, t = 1902; off < wcBig; off += 60000, t++) {
    const n = Math.min(60000, wcBig - off);
    wcWrites.push(p9(118, t, u32(1500), u64(off), u32(n), bigData.subarray(off, off + n)));
  }
  wcWrites.push(p9(120, 1999, u32(1500)));
  rep = await p9x(wcWrites);
  let wcAfter;
  for (let t = 0; t < 100; t++) {
    wcAfter = await wcStats();
    if (!(wcAfter?.creating > 0)) break;
    await new Promise((res) => setTimeout(res, 20));
  }
  const wcGrownMiB = ((await wcUsage()) - wcUsage0) / (1 << 20);
  const wcMade = { writable: wcAfter.writable - wcBefore.writable, syncCreated: wcAfter.syncCreated - wcBefore.syncCreated, again: wcAfter.writableAgain - wcBefore.writableAgain, gaveUp: wcAfter.writableGaveUp - wcBefore.writableGaveUp, writes: wcAfter.writableWrites - wcBefore.writableWrites, grownMiB: +wcGrownMiB.toFixed(2) };
  // A workspace in memory (no OPFS here: Playwright's WebKit without a persistent profile) makes no objects at all.
  const wcName = !wsPersistent ? "new files of a workspace in memory: written, no OPFS objects"
    : wcWritable ? "WebKit: new files are written with createWritable once closed, at their size in quota" : "new files get their objects through sync access handles";
  const wcOk = !wsPersistent ? !(wcMade.writable > 0) && !(wcMade.syncCreated > 0)
    : wcWritable ? wcMade.writable === NWC + 1 && wcMade.syncCreated === 0 && wcMade.writes === NWC + 1 + wcMade.again && wcGrownMiB < 1.25 * (NWC * wbytes + wcBig) / (1 << 20) + 2
    : wcMade.writable === 0 && wcMade.syncCreated >= NWC + 1;
  check(wcName, rep.every((m) => m[4] !== 7) && wcOk, wcMade);
  // A later change (another open) goes through a sync access handle; reads see it.
  rep = await p9x([
    p9(110, 1100, u32(0), u32(990), u16(2), "wc", "wc3.bin"),
    p9(12, 1101, u32(990), u32(2)),
    p9(118, 1102, u32(990), u64(wbytes - 4), u32(8), enc.encode("changed!")),
    p9(120, 1103, u32(990)),
  ]);
  const wcChanged = Uint8Array.from([...pattern(wbytes, 53).subarray(0, wbytes - 4), ...enc.encode("changed!")]);
  check("a file created that way changes and reads back", rep.every((m) => m[4] !== 7) && sameBytes(await wcFs.readFile("/workspace/wc/wc3.bin"), wcChanged) &&
    sameBytes(await wcFs.readFile("/workspace/wc/wc7.bin"), pattern(wbytes, 57)), rep.map((m) => [m[4], ecode(m)]));
  // A new file of 16 MiB or more closed in one go is written with createWritable too, at its size in quota: a sync
  // access handle costs the next power of two (16 MiB + 4 KiB: 32 MiB; electron's 180 MB binary: 256, past WebKit's
  // 1 GB in install). Past 16 MiB in writes of a quarter of it (16 to 64 MiB), the rest first: the
  // 4 KiB, then 16 MiB, which WebKit counts 16 MiB + 8 KiB (16 MiB first: 32).
  const wcHuge = (16 << 20) + 4096, hugeData = pattern(wcHuge, 71);
  // name through 9P (fid, its tags from tag0), then its counters' and the usage's change once it is created
  const newHuge = async (name, fid, tag0) => {
    const before = await wcStats(), usage0 = await wcSettled();
    const writes = [p9(110, tag0, u32(0), u32(fid), u16(1), "wc"), p9(14, tag0 + 1, u32(fid), name, u32(0o102), u32(0o644), u32(1000))];
    for (let off = 0, t = tag0 + 2; off < wcHuge; off += 60000, t++) {
      const n = Math.min(60000, wcHuge - off);
      writes.push(p9(118, t, u32(fid), u64(off), u32(n), hugeData.subarray(off, off + n)));
    }
    writes.push(p9(120, tag0 + 999, u32(fid)));
    const r = await p9x(writes);
    let after;
    for (let t = 0; t < 200; t++) {
      after = await wcStats();
      if (!(after?.creating > 0)) break;
      await new Promise((res) => setTimeout(res, 20));
    }
    return { rep: r, made: { writable: after?.writable - before?.writable, syncCreated: after?.syncCreated - before?.syncCreated, again: after?.writableAgain - before?.writableAgain, gaveUp: after?.writableGaveUp - before?.writableGaveUp, writes: after?.writableWrites - before?.writableWrites, MiB: +(((await wcSettled()) - usage0) / (1 << 20)).toFixed(2) } };
  };
  let huge = await newHuge("huge.bin", 1501, 2000);
  rep = huge.rep;
  const hugeMade = huge.made;
  // WebKit's estimate counts the space its quota manager granted until it measures the disk again, and under load it
  // granted some that never reached it: a new file is
  // measured once more then. A sync access handle's next power of two would show again.
  if (wcWritable && hugeMade.writable === 1 && hugeMade.syncCreated === 0 && hugeMade.MiB >= 20) {
    huge = await newHuge("huge-again.bin", 1503, 5000);
    hugeMade.again2 = huge.made;
    await wcFs.rm("/workspace/wc/huge-again.bin");
  }
  const hugeOk = (m) => m.writable === 1 && m.syncCreated === 0 && m.writes === 2 * (1 + m.again) && m.MiB < 20;
  check(wcWritable ? "WebKit: a new file of 16 MiB + 4 KiB is written with createWritable once closed, in two writes, at its size in quota" : wsPersistent ? "a new file of 16 MiB or more gets its object through a sync access handle" : "a large new file of a workspace in memory reads back",
    rep.every((m) => m[4] !== 7) && sameBytes(await wcFs.readFile("/workspace/wc/huge.bin"), hugeData) &&
    (wcWritable ? hugeOk(hugeMade) || (hugeMade.again2 !== undefined && hugeOk(hugeMade.again2) && huge.rep.every((m) => m[4] !== 7)) : wsPersistent ? hugeMade.writable === 0 && hugeMade.syncCreated === 1 : !(hugeMade.writable > 0) && !(hugeMade.syncCreated > 0)), hugeMade);
  // One of exactly 16 MiB: truncated to a byte less before its write, WebKit charges it 16 MiB, not 32 (the next power
  // of two above its last byte).
  const pow2 = 16 << 20, pow2Data = pattern(pow2, 72), pow2Before = await wcStats(), pow2Usage0 = await wcSettled();
  const pow2Writes = [p9(110, 3000, u32(0), u32(1502), u16(1), "wc"), p9(14, 3001, u32(1502), "pow2.bin", u32(0o102), u32(0o644), u32(1000))];
  for (let off = 0, t = 3002; off < pow2; off += 60000, t++) {
    const n = Math.min(60000, pow2 - off);
    pow2Writes.push(p9(118, t, u32(1502), u64(off), u32(n), pow2Data.subarray(off, off + n)));
  }
  pow2Writes.push(p9(120, 3999, u32(1502)));
  rep = await p9x(pow2Writes);
  let pow2After;
  for (let t = 0; t < 200; t++) {
    pow2After = await wcStats();
    if (!(pow2After?.creating > 0)) break;
    await new Promise((res) => setTimeout(res, 20));
  }
  const pow2MiB = +(((await wcSettled()) - pow2Usage0) / (1 << 20)).toFixed(2);
  const pow2Made = { writes: pow2After?.writableWrites - pow2Before?.writableWrites, again: pow2After?.writableAgain - pow2Before?.writableAgain };
  check(wcWritable ? "WebKit: a new file of exactly 16 MiB costs 16 MiB of quota, not 32, in one write" : "a new file of exactly 16 MiB reads back",
    rep.every((m) => m[4] !== 7) && sameBytes(await wcFs.readFile("/workspace/wc/pow2.bin"), pow2Data) && (!wcWritable || (pow2MiB < 24 && pow2Made.writes === 1 + pow2Made.again)), { pow2MiB, ...pow2Made });

  // A new file that the FS Worker's sync (every second) meets still open, and open for 5 s (until then its creation
  // waits for its close: docs/design/workspace-fs.md, "New files whole or absent"), gets its object then, with
  // createWritable, and its bytes stay for a write whole at its close: it was given a sync access handle for its later
  // bytes, which WebKit charged the next power of two.
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const settledStats = async () => {
    let s;
    for (let t = 0; t < 200; t++) {
      s = await wcStats();
      if (!(s?.creating > 0)) break;
      await sleep(20);
    }
    return s;
  };
  const delta = (a, b) => ({ writable: b?.writable - a?.writable, kept: b?.writableKept - a?.writableKept, again: b?.writableAgain - a?.writableAgain,
    gaveUp: b?.writableGaveUp - a?.writableGaveUp, syncCreated: b?.syncCreated - a?.syncCreated, writes: b?.writableWrites - a?.writableWrites });
  const openData = pattern(wcHuge, 73), half = 8 << 20;
  const openWrites = (from, to, t0) => {
    const w = [];
    for (let off = from, t = t0; off < to; off += 60000, t++) {
      const n = Math.min(60000, to - off);
      w.push(p9(118, t, u32(1504), u64(off), u32(n), openData.subarray(off, off + n)));
    }
    return w;
  };
  const openBefore = await wcStats(), openUsage0 = await wcSettled();
  const openRep = await p9x([p9(110, 6000, u32(0), u32(1504), u16(1), "wc"), p9(14, 6001, u32(1504), "open.bin", u32(0o102), u32(0o644), u32(1000)), ...openWrites(0, half, 6002)]);
  await sleep(6500);
  const openMid = await wcStats();
  openRep.push(...(await p9x([...openWrites(half, wcHuge, 6400), p9(120, 6999, u32(1504))])));
  const openAfter = await settledStats();
  const openMade = { ...delta(openBefore, openAfter), keptAtSync: openMid?.writableKept - openBefore?.writableKept, MiB: +(((await wcSettled()) - openUsage0) / (1 << 20)).toFixed(2) };
  check(wcWritable ? "WebKit: a new file a sync meets open is written with createWritable then, and again whole at its close" : "a new file written across a sync reads back",
    openRep.every((m) => m[4] !== 7) && sameBytes(await wcFs.readFile("/workspace/wc/open.bin"), openData) &&
    (!wcWritable || (openMade.keptAtSync === 1 && openMade.writable === 1 && openMade.again >= 1 && openMade.syncCreated === 0 && openMade.gaveUp === 0 && openMade.MiB < 32)), openMade);
  // The SDK says which write is a file's last: the page's new file is then taken as closed and gets its object
  // at once, written whole.
  const pageData = pattern(20 << 20, 74), pageBefore = await wcStats();
  await wcFs.writeFile("/workspace/wc/page.bin", pageData, { durable: false });
  const pageAfter = await settledStats();
  const pageMade = { ...delta(pageBefore, pageAfter), keptNow: pageAfter?.kept };
  check(wcWritable ? "WebKit: the page's new file is written with createWritable at its last write" : "a page's new file reads back",
    sameBytes(await wcFs.readFile("/workspace/wc/page.bin"), pageData) &&
    (!wcWritable || (pageMade.writable === 1 && pageMade.syncCreated === 0 && pageMade.gaveUp === 0 && pageMade.keptNow === 0)), pageMade);
  // An SDK before does not say: such a file gets its object at the next sync, which keeps its bytes, and later
  // syncs write nothing while it does not change.
  const oldCh = new MessageChannel();
  wk.w.postMessage({ type: "fs-port", port: oldCh.port2 }, [oldCh.port2]);
  let oldId = 1;
  const oldWaits = new Map();
  oldCh.port1.onmessage = ({ data }) => {
    const w = oldWaits.get(data?.id);
    if (w) (oldWaits.delete(data.id), data.ok ? w.resolve(data.value) : w.reject(data.error));
  };
  const oldCall = (op, ...args) => new Promise((resolve, reject) => {
    const id = oldId++;
    oldWaits.set(id, { resolve, reject });
    oldCh.port1.postMessage({ id, op, args });
  });
  const oldData = pattern((2 << 20) + 5000, 75), oldBefore = await wcStats();
  await oldCall("write", "/workspace/wc/old-sdk.bin", 0, oldData.slice(0, 1 << 20), true, true, 0o644);
  await oldCall("write", "/workspace/wc/old-sdk.bin", 1 << 20, oldData.slice(1 << 20), true, false, 0o644);
  await oldCall("sync");
  const oldSynced = await settledStats();
  await oldCall("sync");
  const oldAgain = await settledStats();
  const oldMade = { ...delta(oldBefore, oldSynced), keptNow: oldSynced?.kept, writesLater: oldAgain?.writableWrites - oldSynced?.writableWrites };
  check(wcWritable ? "WebKit: an SDK from an older build: the page's new file is written with createWritable at a sync, once" : "a page's new file from an SDK from an older build reads back",
    sameBytes(await wcFs.readFile("/workspace/wc/old-sdk.bin"), oldData) &&
    (!wcWritable || (oldMade.writable === 1 && oldMade.keptNow >= 1 && oldMade.syncCreated === 0 && oldMade.writesLater === 0)), oldMade);
  oldCh.port1.close();
  wcFs.close();

  // Stop, restart: everything persists.
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
  ({ wk, vol, r } = await boot(image));
  c = (await exchange(r.dev(1), [blk(7, 0, 16, 4096)])).map(completion);
  check("data disk persists", c[0].status === 0 && c[0].data.every((b, i) => b === block[i]));
  check("a written data disk is not fresh", vol.dataFresh === false, vol);
  check("a pod opened again: its stores are not new", vol.ephemeral.fresh === false, vol.ephemeral);
  const ch = new MessageChannel();
  wk.w.postMessage({ type: "fs-port", port: ch.port2 }, [ch.port2]);
  const fs2 = createWorkspaceFs(ch.port1);
  if (wsPersistent) {
    check("workspace persists", (await fs2.readFile("/workspace/src/p.txt", "utf8")) === "from page" &&
      (await fs2.readdir("/workspace")).map((e) => e.name).sort().join() === "big,g.txt,later.txt,src,wc");
    const names = (await fs2.readdir("/workspace/big")).map((e) => e.name);
    check("large files written just before the stop persist", sameBytes(await fs2.readFile("/workspace/big/a.bin"), pattern(300000, 1)) &&
      sameBytes(await fs2.readFile("/workspace/big/m17.bin"), pattern(20017, 17)) && sameBytes(await fs2.readFile("/workspace/big/renamed.bin"), pattern(20000, 0)) &&
      names.length === 41 && !names.includes("gone.bin") && !names.includes("m0.bin"), names);
    check("files created with createWritable (or not) and changed after persist", sameBytes(await fs2.readFile("/workspace/wc/wc3.bin"), wcChanged) &&
      sameBytes(await fs2.readFile("/workspace/wc/wc19.bin"), pattern(wbytes, 69)) && sameBytes(await fs2.readFile("/workspace/wc/big.bin"), pattern(wcBig, 70)) &&
      sameBytes(await fs2.readFile("/workspace/wc/huge.bin"), hugeData) && sameBytes(await fs2.readFile("/workspace/wc/pow2.bin"), pow2Data) &&
      sameBytes(await fs2.readFile("/workspace/wc/open.bin"), openData) && sameBytes(await fs2.readFile("/workspace/wc/page.bin"), pageData) &&
      sameBytes(await fs2.readFile("/workspace/wc/old-sdk.bin"), oldData) && (await fs2.readdir("/workspace/wc")).length === NWC + 6);
  }
  const stats2 = await wk.request({ type: "stats" }, (m) => m.type === "stats");
  c = (await exchange(r.dev(0), [blk(8, 0, 8, 4096)])).map(completion);
  const stats3 = await wk.request({ type: "stats" }, (m) => m.type === "stats");
  // The persistent chunk cache needs OPFS; without it the second boot refetches.
  check(wsPersistent ? "second boot reads root from cache" : "second boot refetches root (no OPFS cache)",
    c[0].status === 0 && (stats3.root.fetchedBytes === stats2.root.fetchedBytes) === wsPersistent, [stats2.root, stats3.root]);

  // Snapshots (OPFS, or IndexedDB where OPFS does not work): take one, change both volumes,
  // export / import / delete, then restore on boot.
  await fs2.writeFile("/workspace/snap.txt", "v1");
  const snap = await wk.request({ type: "snapshot", name: "s1", meta: { note: "e2e" } }, (m) => m.type === "snapshot" || m.type === "error");
  check("snapshot taken", snap.type === "snapshot" && snap.info.volumes.data && snap.info.volumes.workspace && snap.info.meta.note === "e2e" && snap.info.meta.image === trace.manifest, snap);
  const block2 = new Uint8Array(4096).fill(0x5a);
  c = (await exchange(r.dev(1), [blk(40, 1, 16, 4096, block2), blk(44, 1, 8192, 4096, block2), blk(41, 4, 0, 0)])).map(completion);
  await fs2.writeFile("/workspace/snap.txt", "v2");
  await fs2.writeFile("/workspace/after.txt", "after");
  const exp = await wk.request({ type: "export-snapshot", name: "s1" }, (m) => m.type === "exported" || m.type === "error");
  check("export gives a Blob", exp.type === "exported" && exp.file instanceof Blob && exp.file.size > 8192, exp.file?.size ?? exp);
  const imp = await wk.request({ type: "import-snapshot", file: exp.file, name: "s1-copy" }, (m) => m.type === "imported" || m.type === "error");
  check("import verifies and renames", imp.type === "imported" && imp.info.name === "s1-copy" && imp.info.volumes.data === snap.info.volumes.data, imp);
  const list = await wk.request({ type: "snapshots" }, (m) => m.type === "snapshots");
  check("list", list.list.map((s) => s.name).sort().join() === "s1,s1-copy", list.list);
  const del = await wk.request({ type: "delete-snapshot", name: "s1-copy" }, (m) => m.type === "snapshot-deleted");
  check("delete", del.deleted === true);
  const early = await wk.request({ type: "restore", name: "s1" }, (m) => m.type === "restored" || m.type === "error");
  check("restore refused while attached", early.type === "error" && /stopped/.test(early.message), early);
  fs2.close();
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();

  ({ wk, vol, r } = await boot(image, { restore: "s1" }));
  check("boot with restore", vol.type === "volumes" && vol.dataFresh === false && vol.ephemeral.fresh === false, vol);
  c = (await exchange(r.dev(1), [blk(42, 0, 16, 4096), blk(45, 0, 8192, 4096)])).map(completion);
  check("data disk restored", c[0].status === 0 && c[0].data.every((b, i) => b === block[i]));
  check("blocks written after the snapshot read as zeros", c[1].status === 0 && c[1].data.every((b) => b === 0));
  const ch3 = new MessageChannel();
  wk.w.postMessage({ type: "fs-port", port: ch3.port2 }, [ch3.port2]);
  const fs3 = createWorkspaceFs(ch3.port1);
  check("workspace restored", (await fs3.readFile("/workspace/snap.txt", "utf8")) === "v1" &&
    (await fs3.stat("/workspace/after.txt").then(() => false, (e) => e.code === "ENOENT")));
  fs3.close();

  // Snapshot chunks are the origin's, shared by its pods (OPFS webpod-snapshot-chunks): a second pod
  // importing s1 stores no chunk of its own; deleting one pod's snapshot keeps what the other's refers to; the
  // sweep frees the chunks no snapshot refers to.
  if (wsPersistent) {
    const opfs = await navigator.storage.getDirectory();
    // A pod's sweep may delete chunks while this lists them (the third pod's, below): an entry gone meanwhile is not
    // there (Firefox's iteration hands out entries a removeEntry took since; their getFile is a NotFoundError).
    const gone = (e) => (e?.name === "NotFoundError" ? null : Promise.reject(e));
    const sharedChunks = async () => {
      const out = [];
      const d = await opfs.getDirectoryHandle("webpod-snapshot-chunks").catch(() => null);
      for await (const [, sh] of d?.entries() ?? []) {
        if (sh.kind !== "directory") continue;
        try {
          for await (const [n, f] of sh.entries()) if (f.kind === "file" && ((await f.getFile().catch(gone))?.size ?? 0) > 0) out.push(n);
        } catch (e) {
          await gone(e);
        }
      }
      return out.sort();
    };
    const podChunks = async (pod) => {
      const d = await opfs.getDirectoryHandle("webpod-snapshots").then((s) => s.getDirectoryHandle(pod)).then((p) => p.getDirectoryHandle("chunks")).catch(() => null);
      let n = 0;
      for await (const _ of d?.keys() ?? []) n++;
      return n;
    };
    const shared = await sharedChunks();
    check("snapshot chunks are the origin's, not the pod's", shared.length > 0 && (await podChunks("e2e")) === 0, { shared: shared.length, pod: await podChunks("e2e") });
    const exp2 = await wk.request({ type: "export-snapshot", name: "s1" }, (m) => m.type === "exported" || m.type === "error");
    const other = await boot(image, { podId: "e2e-other", sweepChunksMs: 1e9 });
    const imp2 = await other.wk.request({ type: "import-snapshot", file: exp2.file, name: "s1" }, (m) => m.type === "imported" || m.type === "error");
    const afterImport = await sharedChunks();
    check("another pod's import stores no new chunk", imp2.type === "imported" && afterImport.join() === shared.join() && (await podChunks("e2e-other")) === 0,
      imp2.type === "error" ? imp2 : { shared: afterImport.length, pod: await podChunks("e2e-other") });
    const sweep = () => wk.request({ type: "sweep-snapshot-chunks" }, (m) => m.type === "snapshot-chunks-swept").then((m) => m.result);
    await wk.request({ type: "delete-snapshot", name: "s1" }, (m) => m.type === "snapshot-deleted");
    const s1 = await sweep();
    check("a pod's snapshot deleted: the chunks another pod's refers to stay", s1?.deleted === 0 && s1.kept === shared.length && (await sharedChunks()).length === shared.length, s1);
    // The other pod's delete sweeps in the background, but not while something else holds the lock (an import).
    let release;
    await new Promise((held) => navigator.locks.request("webpod:snapshot-chunks", { mode: "shared" }, () => new Promise((r) => ((release = r), held()))));
    await other.wk.request({ type: "delete-snapshot", name: "s1" }, (m) => m.type === "snapshot-deleted");
    await new Promise((r) => setTimeout(r, 300));
    const whileHeld = (await sharedChunks()).length;
    release();
    check("the background sweep leaves the lock to an import", whileHeld === shared.length, { whileHeld, shared: shared.length });
    await other.wk.request({ type: "stop" }, (m) => m.type === "stopped");
    other.wk.w.terminate();
    // The next pod's init sweeps them (init.sweepChunksMs), once its devices are quiet.
    const third = await boot(image, { podId: "e2e-third", sweepChunksMs: 0 });
    let left = shared.length;
    for (let i = 0; i < 150 && left > 0; i++) {
      await new Promise((r) => setTimeout(r, 100));
      left = (await sharedChunks()).length;
    }
    const s2 = await sweep();
    check("no snapshot refers to them: the sweep after init frees them", left === 0 && s2?.kept === 0 && s2.deleted === 0, { left, s2 });
    await third.wk.request({ type: "stop" }, (m) => m.type === "stopped");
    third.wk.w.terminate();
  }

  // Memory snapshot (route (c)): guest RAM lives in the engine's SharedArrayBuffer. Use the real
  // RAM image of a booted guest when the server has one, else a synthetic one.
  const ramOffset = 1 << 20;
  let ramImage = null;
  const real = await fetch("/fixture/ram.img");
  if (real.ok) ramImage = new Uint8Array(await real.arrayBuffer());
  const ramSize = ramImage ? ramImage.length : 8 << 20;
  const engineMemory = new SharedArrayBuffer(ramOffset + ramSize);
  const ram = new Uint8Array(engineMemory, ramOffset, ramSize);
  if (ramImage) ram.set(ramImage);
  else for (let i = 0; i < ramSize; i += 4096) if ((i >> 12) % 5 === 0) ram.fill((i >> 12) & 255, i, i + 2048);
  const expected = ram.slice();
  const deviceState = new Uint8Array(300 * 1024).map((_, i) => (i * 31) & 255);
  const meta = { engine: "e2e-engine", machine: "pc", cpus: "1", ram: String(ramSize), devices: "d1", kernel: "k1", cmdline: "console=hvc0 quiet" }; // spaces: stored as "+"
  // The guest's 9P session at the snapshot: a file open for writing, another open and unlinked.
  rep = await exchange(r.dev(2), [
    p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "u", "", u32(1000)),
    p9(110, 2, u32(0), u32(1), u16(0)), p9(14, 3, u32(1), "live.txt", u32(0o102), u32(0o644), u32(1000)),
    p9(118, 4, u32(1), u64(0), u32(4), enc.encode("live")),
    p9(110, 5, u32(0), u32(2), u16(0)), p9(14, 6, u32(2), "orphan.txt", u32(0o102), u32(0o644), u32(1000)),
    p9(118, 7, u32(2), u64(0), u32(6), enc.encode("orphan")), p9(76, 8, u32(0), "orphan.txt", u32(0)),
  ]);
  check("9P session before the memory snapshot", rep.length === 9 && rep.every((m) => m[4] !== 7), rep.map((m) => m[4]));
  let t = performance.now();
  const ms = await wk.request({ type: "snapshot-memory", name: "m1", memory: engineMemory, ramOffset, ramSize, deviceState, meta }, (m) => m.type === "snapshot-memory" || m.type === "error");
  const saveMs = performance.now() - t;
  check("memory snapshot taken", ms.type === "snapshot-memory" && ms.info.volumes.ram && ms.info.volumes.devstate && ms.info.volumes.data && ms.info.meta.kind === "memory", ms);
  const ok = await wk.request({ type: "memory-snapshot-check", name: "m1", meta }, (m) => m.type === "memory-snapshot-check");
  const bad = await wk.request({ type: "memory-snapshot-check", name: "m1", meta: { ...meta, engine: "other" } }, (m) => m.type === "memory-snapshot-check");
  check("binding check", ok.ok && !bad.ok && bad.mismatches.length === 1 && bad.mismatches[0].startsWith("engine"), [ok, bad]);
  const refused = await wk.request({ type: "restore-memory", name: "m1", memory: engineMemory, ramOffset, ramSize, meta: { ...meta, ram: "1" } }, (m) => m.type === "memory-restored" || m.type === "error");
  check("restore refused on another machine", refused.type === "error" && /does not match/.test(refused.message), refused);
  ram.fill(0);
  t = performance.now();
  const mr = await wk.request({ type: "restore-memory", name: "m1", memory: engineMemory, ramOffset, ramSize, meta }, (m) => m.type === "memory-restored" || m.type === "error");
  const restoreMs = performance.now() - t;
  let same = mr.type === "memory-restored";
  for (let i = 0; same && i < ramSize; i++) if (ram[i] !== expected[i]) same = false;
  check("RAM and device state restored", same && mr.deviceState.length === deviceState.length && mr.deviceState.every((b, i) => b === deviceState[i]), mr.type === "error" ? mr : { bytes: mr.bytes });
  // prefetch-memory reads ahead (while the engine would start); restore-memory then only copies.
  ram.fill(0);
  t = performance.now();
  const pf = await wk.request({ type: "prefetch-memory", name: "m1" }, (m) => m.type === "memory-prefetched" || m.type === "error");
  const prefetchMs = performance.now() - t;
  t = performance.now();
  // (without the memory: the last one the Worker got, restore-memory's above)
  const mr2 = await wk.request({ type: "restore-memory", name: "m1", ramOffset, ramSize, meta }, (m) => m.type === "memory-restored" || m.type === "error");
  const copyMs = performance.now() - t;
  let same2 = mr2.type === "memory-restored" && pf.type === "memory-prefetched" && pf.bytes === mr.bytes;
  for (let i = 0; same2 && i < ramSize; i++) if (ram[i] !== expected[i]) same2 = false;
  check("prefetched RAM restores the same", same2 && mr2.deviceState.every((b, i) => b === deviceState[i]), pf.type === "error" ? pf : { prefetchMs, copyMs });
  const none = await wk.request({ type: "prefetch-memory", name: "nope" }, (m) => m.type === "memory-prefetched" || m.type === "error");
  check("prefetch of an unknown snapshot fails", none.type === "error" && /prefetch-memory/.test(none.message), none);
  check("no 9P session to continue without init.restore", mr.workspaceSession === false && ms.info.volumes.p9, mr.workspaceSession);
  // A new FS Worker resumes the snapshot (disks and workspace at init, then RAM): the guest's fids
  // read on, the unlinked file's included.
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
  ({ wk, vol, r } = await boot(image, { restore: "m1" }));
  const mr3 = await wk.request({ type: "restore-memory", name: "m1", memory: engineMemory, ramOffset, ramSize, meta }, (m) => m.type === "memory-restored" || m.type === "error");
  rep = await exchange(r.dev(2), [p9(116, 20, u32(1), u64(0), u32(100)), p9(116, 21, u32(2), u64(0), u32(100))]);
  const rread = (m) => (m[4] === 117 ? dec.decode(m.subarray(11, 11 + new DataView(m.buffer, m.byteOffset).getUint32(7, true))) : `Rlerror ${m[4]}`);
  check("9P session restored with the memory snapshot", mr3.workspaceSession === true && rep.length === 2 && rread(rep[0]) === "live" && rread(rep[1]) === "orphan",
    [mr3.type === "error" ? mr3 : mr3.workspaceSession, ...rep.map(rread)]);
  timings.memory = { ramMiB: ramSize >> 20, real: !!ramImage, nonZeroMiB: +(mr.bytes / 1048576).toFixed(1), saveMs: Math.round(saveMs), restoreMs: Math.round(restoreMs), prefetchMs: Math.round(prefetchMs), copyMs: Math.round(copyMs) };
  // A RAM chunk whose stored bytes changed (they still decode, to other bytes): the read back's hash (WebCrypto's)
  // finds it, and it is discarded, nothing resumed from it.
  if (wsPersistent && expected.subarray(0, 256 * 1024).some((b) => b !== 0)) {
    const hex = [...new Uint8Array(await crypto.subtle.digest("SHA-256", expected.subarray(0, 256 * 1024)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const chunks = async () => (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-snapshot-chunks");
    // (its last byte: a literal of an lz4 block, or data of a raw one)
    const flipped = await new Promise((resolve) => {
      const w = new Worker(URL.createObjectURL(new Blob([`onmessage = async ({ data: hex }) => {
        try {
          const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-snapshot-chunks")).getDirectoryHandle(hex.slice(0, 2));
          const h = await (await d.getFileHandle(hex)).createSyncAccessHandle();
          const b = new Uint8Array(1), at = h.getSize() - 1;
          h.read(b, { at });
          b[0] ^= 0x5a;
          h.write(b, { at });
          h.flush();
          h.close();
          postMessage(at + 1);
        } catch (e) { postMessage(String(e)); }
      };`], { type: "text/javascript" })));
      w.onmessage = ({ data }) => (w.terminate(), resolve(data));
      w.postMessage(hex);
    });
    const changed = await wk.request({ type: "prefetch-memory", name: "m1" }, (m) => m.type === "memory-prefetched" || m.type === "error");
    const left = await (await chunks()).getDirectoryHandle(hex.slice(0, 2)).then((d) => d.getFileHandle(hex)).then(() => true, () => false);
    check("a RAM chunk changed in the store is found by its hash and discarded", typeof flipped === "number" && changed.type === "error" && /corrupt/.test(changed.message) && !left, { flipped, changed, left });
  }

  // A published boot snapshot (webpod-build snapshot output), when the server has one.
  const bootHdr = await fetch("/fixture/boot/boot.json");
  if (bootHdr.ok) {
    const hdr = await bootHdr.json();
    t = performance.now();
    const imp = await wk.request({ type: "fetch-boot-snapshot", url: "/fixture/boot/", name: "boot1" }, (m) => m.type === "boot-snapshot" || m.type === "error");
    const importMs = performance.now() - t;
    check("boot snapshot imported", imp.type === "boot-snapshot" && imp.info.meta.kind === "boot" && imp.fetchedBytes > 0, imp.type === "error" ? imp : { fetched: imp.fetchedBytes });
    const again = await wk.request({ type: "fetch-boot-snapshot", url: "/fixture/boot/", name: "boot1" }, (m) => m.type === "boot-snapshot" || m.type === "error");
    check("re-import only refetches the device state", again.type === "boot-snapshot" && again.fetchedBytes === hdr.devstate.size, again.type === "boot-snapshot" ? { fetched: again.fetchedBytes, devstate: hdr.devstate.size } : again);
    const bmeta = { ...hdr.binding };
    delete bmeta.image; // the worker adds the root image it serves
    const bcheck = await wk.request({ type: "memory-snapshot-check", name: "boot1", meta: bmeta }, (m) => m.type === "memory-snapshot-check");
    // The fixture root image differs from the snapshot's, so only "image" may mismatch.
    check("boot snapshot binding: only the image differs here", bcheck.mismatches.length === 1 && bcheck.mismatches[0].startsWith("image"), bcheck);
    const bootMem = new SharedArrayBuffer(ramOffset + hdr.ram.size);
    const bootRam = new Uint8Array(bootMem, ramOffset, hdr.ram.size);
    t = performance.now();
    const br = await wk.request({ type: "restore-memory", name: "boot1", memory: bootMem, ramOffset, ramSize: hdr.ram.size, meta: bmeta, force: true }, (m) => m.type === "memory-restored" || m.type === "error");
    const bootRestoreMs = performance.now() - t;
    const published = new Uint8Array(await (await fetch("/fixture/boot/ram.img")).arrayBuffer());
    let eq = br.type === "memory-restored" && br.deviceState.length === hdr.devstate.size;
    for (let i = 0; eq && i < published.length; i++) if (bootRam[i] !== published[i]) eq = false;
    check("boot snapshot RAM restored", eq, br.type === "error" ? br : { bytes: br.bytes });
    timings.boot = { importMs: Math.round(importMs), fetchedMiB: +(imp.fetchedBytes / 1048576).toFixed(1), restoreMs: Math.round(bootRestoreMs) };
    // The resume path's other half: the pod booting with init.restore = the boot snapshot gets its
    // data disk (ext4 formatted during the snapshot boot), at the snapshot's size.
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
    t = performance.now();
    ({ wk, vol, r } = await boot(image, { dataSize: hdr.data.size, restore: "boot1", force: true }));
    timings.boot.dataRestoreMs = Math.round(performance.now() - t);
    const head = new Uint8Array(await (await fetch("/fixture/boot/data.img", { headers: { range: "bytes=0-4095" } })).arrayBuffer());
    c = (await exchange(r.dev(1), [blk(50, 0, 0, 4096)])).map(completion);
    check("boot snapshot data disk restored", vol.type === "volumes" && c[0].status === 0 && head[1080] === 0x53 && head[1081] === 0xef && c[0].data.every((b, i) => b === head[i]), vol);
    // An ephemeral pod (init.ephemeral): the boot snapshot imported into its in-memory store (the chunks into the
    // origin's shared one, or with cache: false into memory too), its data disk and RAM restored from there, as the SDK
    // resumes one; nothing of the pod in OPFS, no key of a complete import kept.
    for (const eph of [true, { cache: false }]) {
      const podId = `eph-${eph === true ? "cache" : "nocache"}`;
      const ew = startWorker();
      const ev = await ew.request({ type: "init", podId, imageUrl: "/fixture/root.img", dataSize: hdr.data.size, workspace: { uid: 1000, gid: 1000, msize: 65536 }, shares: ["webpod-home"], ephemeral: eph }, (m) => m.type === "volumes" || m.type === "error");
      check(`ephemeral pod (${podId}): in memory`, ev.type === "volumes" && ev.ephemeral.pod === true && ev.ephemeral.data === "memory" && ev.ephemeral.workspace === "memory" && !("fresh" in ev.ephemeral), ev);
      const ei = await ew.request({ type: "fetch-boot-snapshot", url: "/fixture/boot/", name: "boot", key: "ek" }, (m) => m.type === "boot-snapshot" || m.type === "error");
      const erst = await ew.request({ type: "restore", name: "boot", force: true }, (m) => m.type === "restored" || m.type === "error");
      const er = rings();
      for (const [n, d] of [[0, { serial: "webpod-root" }], [1, { serial: "webpod-data" }], [2, { id: "webpod-ws" }]]) {
        const { memory, ...at } = er.dev(n);
        await ew.request({ type: "attach", ...d, ...at, ...(n === 0 ? { memory } : {}) }, (m) => m.type === "ready" || m.type === "error");
      }
      const ec = (await exchange(er.dev(1), [blk(51, 0, 0, 4096)])).map(completion);
      const eMem = new SharedArrayBuffer(ramOffset + hdr.ram.size);
      const em = await ew.request({ type: "restore-memory", name: "boot", memory: eMem, ramOffset, ramSize: hdr.ram.size, meta: bmeta, force: true }, (m) => m.type === "memory-restored" || m.type === "error");
      const eRam = new Uint8Array(eMem, ramOffset, hdr.ram.size);
      let eEq = em.type === "memory-restored";
      for (let i = 0; eEq && i < published.length; i++) if (eRam[i] !== published[i]) eEq = false;
      const ready = await ew.request({ type: "boot-snapshot-ready", name: "boot", key: "ek" }, (m) => m.type === "boot-snapshot-ready");
      const root = await navigator.storage.getDirectory().catch(() => null);
      const kept = [];
      for (const dir of ["webpod-pods", "webpod-snapshots", "webpod-ws", "webpod-home"]) {
        const d = await root?.getDirectoryHandle(dir).catch(() => null);
        if (d && (await d.getDirectoryHandle(podId).then(() => true, () => false))) kept.push(dir);
      }
      check(`ephemeral pod (${podId}): the boot snapshot imported and restored from memory, nothing of it in OPFS`, ei.type === "boot-snapshot" && erst.type === "restored" &&
        ec[0].status === 0 && ec[0].data.every((v, i) => v === head[i]) && eEq && !ready.ready && kept.length === 0,
      { imp: ei.type === "error" ? ei : ei.fetchedBytes, erst: erst.type, data: ec[0].status, ram: em.type === "error" ? em : eEq, ready, kept });
      await ew.request({ type: "stop" }, (m) => m.type === "stopped");
      ew.w.terminate();
    }
    // A stop of a pod resumed from a boot snapshot before its RAM was stored (a dispose soon after the boot; boot-stop/:
    // nothing of its RAM in the store before): it stores the RAM, saying so first (storing), and the snapshot is complete
    // for the next boot. With another FS Worker waiting for the pod's lock (a boot of the pod, here or in another tab,
    // which waits 3 s for it), 1 s more at most: then it stops storing and lets go of the pod, the snapshot not complete
    // (STOP_BOOT_DIR: a published one, whose RAM takes longer to store).
    const stopHdr = await fetch("/fixture/boot-stop/boot.json");
    if (wsPersistent && stopHdr.ok) {
      const sh = await stopHdr.json();
      const smeta = { ...sh.binding };
      delete smeta.image;
      const said = (w) => {
        const seen = [];
        w.wait((m) => (m.type === "storing" && seen.push(m.what), false), 60000);
        return seen;
      };
      const open = async (podId) => {
        const w = startWorker();
        const v = await w.request({ type: "init", podId, imageUrl: "/fixture/root.img", dataSize: sh.data.size }, (m) => m.type === "volumes" || m.type === "error");
        return { w, v };
      };
      const resumed = async (podId) => {
        const { w, v } = await open(podId);
        const i = await w.request({ type: "fetch-boot-snapshot", url: "/fixture/boot-stop/", name: "boot", key: "sk" }, (m) => m.type === "boot-snapshot" || m.type === "error");
        const mem = new SharedArrayBuffer(ramOffset + sh.ram.size);
        const rm = await w.request({ type: "restore-memory", name: "boot", memory: mem, ramOffset, ramSize: sh.ram.size, meta: smeta, force: true }, (m) => m.type === "memory-restored" || m.type === "error");
        const bad = [v, i, rm].filter((x) => x.type === "error");
        return { w, up: bad.length ? bad : i.fetchedBytes > 0 };
      };
      const ready = async (w) => (await w.request({ type: "boot-snapshot-ready", name: "boot", key: "sk" }, (m) => m.type === "boot-snapshot-ready")).ready;
      const stopped = async (w) => {
        await w.request({ type: "stop" }, (m) => m.type === "stopped");
        w.w.terminate();
      };
      const a = await resumed("wanted-at-stop");
      const aSaid = said(a.w);
      t = performance.now();
      const next = startWorker();
      const nextVol = next.request({ type: "init", podId: "wanted-at-stop", imageUrl: "/fixture/root.img", dataSize: sh.data.size }, (m) => m.type === "volumes" || m.type === "error");
      for (let i = 0; i < 100 && !(await navigator.locks.query()).pending?.some((l) => l.name === "webpod:pod:wanted-at-stop"); i++) await new Promise((res) => setTimeout(res, 20));
      await stopped(a.w);
      const nv = await nextVol;
      const openMs = Math.round(performance.now() - t);
      const nextReady = nv.type === "volumes" && (await ready(next));
      await stopped(next);
      const cut = a.w.logs.some((l) => /its RAM not all stored at stop/.test(l.text ?? ""));
      check("a stop right after the resume from a boot snapshot, another FS Worker waiting for the pod's lock (a boot of it): the pod let go of within that wait, its RAM stored (the snapshot complete for that boot) or the store cut (not)",
        a.up === true && aSaid.join() === "the boot snapshot's RAM" && nv.type === "volumes" && openMs < 3000 && nextReady === !cut,
        { up: a.up, said: aSaid, next: nv.type === "error" ? nv : nv.type, openMs, nextReady, cut, logs: a.w.logs.map((l) => l.text ?? l.message).filter((x) => /boot snapshot/.test(x)) });
      const b = await resumed("store-at-stop");
      const bSaid = said(b.w);
      await stopped(b.w);
      const after = await open("store-at-stop");
      const afterReady = after.v.type === "volumes" && (await ready(after.w));
      await stopped(after.w);
      check("... none waiting: it stores the RAM, saying so first (storing), and the snapshot is complete for the next boot",
        b.up === true && bSaid.join() === "the boot snapshot's RAM" && afterReady, { up: b.up, said: bSaid, afterReady });
      timings.storeAtStop = { openMs, cut };
    }
    // A warm boot's RAM read chunk by chunk: once the pod is up, its pack is written (one file of its chunks), which
    // the next warm boot reads in one, to the same RAM.
    if (wsPersistent) {
      const packs = async () => {
        try {
          const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-snapshot-chunks")).getDirectoryHandle("packs");
          const out = [];
          for await (const k of d.keys()) out.push(k);
          return out;
        } catch {
          return [];
        }
      };
      const ramOf = async (w) => {
        const mem = new SharedArrayBuffer(ramOffset + hdr.ram.size);
        const pf = await w.request({ type: "prefetch-memory", name: "boot1" }, (m) => m.type === "memory-prefetched" || m.type === "error");
        const rm = await w.request({ type: "restore-memory", name: "boot1", memory: mem, ramOffset, ramSize: hdr.ram.size, meta: bmeta, force: true }, (m) => m.type === "memory-restored" || m.type === "error");
        const back = new Uint8Array(mem, ramOffset, hdr.ram.size);
        let same = rm.type === "memory-restored";
        for (let i = 0; same && i < published.length; i++) if (back[i] !== published[i]) same = false;
        return { packed: pf.packed, same, error: pf.type === "error" ? pf : rm.type === "error" ? rm : undefined };
      };
      const loose = await ramOf(wk);
      // (written through a stream: its swap file, `<id>.crswap` in Chromium, in place at its close)
      let made = [];
      for (let i = 0; i < 50 && !(made.length === 1 && !made[0].includes(".")); i++) {
        await new Promise((res) => setTimeout(res, 300));
        made = await packs();
      }
      await wk.request({ type: "stop" }, (m) => m.type === "stopped");
      wk.w.terminate();
      ({ wk, vol, r } = await boot(image, { dataSize: hdr.data.size, restore: "boot1", force: true }));
      const fromPack = await ramOf(wk);
      check("boot snapshot RAM: its pack written after a read chunk by chunk, read in one to the same RAM",
        loose.same && fromPack.same && loose.packed === false && fromPack.packed === true && made.length === 1, { loose, fromPack, made });
    }
    // A cold boot's fetch for the pod's next boot (background; boot-bg, a snapshot of its own: nothing of it in the
    // store before): every range stored as it comes, its key kept once it is in, its RAM's pack written; the pod's next
    // Worker finds it complete and restores its RAM.
    {
      const bgHdr = await (await fetch("/fixture/boot-bg/boot.json")).json();
      const init = { type: "init", podId: "bg-next", imageUrl: "/fixture/root.img", dataSize: bgHdr.data.size };
      const bw = startWorker();
      const bv = await bw.request(init, (m) => m.type === "volumes" || m.type === "error");
      const bi = await bw.request({ type: "fetch-boot-snapshot", url: "/fixture/boot-bg/", name: "boot", key: "bk", background: true }, (m) => m.type === "boot-snapshot" || m.type === "error");
      const bready = await bw.request({ type: "boot-snapshot-ready", name: "boot", key: "bk" }, (m) => m.type === "boot-snapshot-ready");
      // (removed again below)
      const packDir = () => navigator.storage.getDirectory().then((d) => d.getDirectoryHandle("webpod-snapshot-chunks")).then((d) => d.getDirectoryHandle("packs"));
      const packList = async () => {
        const out = [];
        try {
          for await (const k of (await packDir()).keys()) out.push(k);
        } catch {}
        return out;
      };
      let bpacks = [];
      for (let i = 0; wsPersistent && i < 50 && !bpacks.includes(bgHdr.ram.manifest); i++) {
        await new Promise((res) => setTimeout(res, 300));
        bpacks = await packList();
      }
      await bw.request({ type: "stop" }, (m) => m.type === "stopped");
      bw.w.terminate();
      const nw = startWorker();
      await nw.request(init, (m) => m.type === "volumes" || m.type === "error");
      const nready = await nw.request({ type: "boot-snapshot-ready", name: "boot", key: "bk" }, (m) => m.type === "boot-snapshot-ready");
      const nmeta = { ...bgHdr.binding };
      delete nmeta.image;
      const nMem = new SharedArrayBuffer(ramOffset + bgHdr.ram.size);
      const nr = await nw.request({ type: "restore-memory", name: "boot", memory: nMem, ramOffset, ramSize: bgHdr.ram.size, meta: nmeta, force: true }, (m) => m.type === "memory-restored" || m.type === "error");
      const want = new Uint8Array(await (await fetch("/fixture/boot-bg/ram.img")).arrayBuffer());
      const nRam = new Uint8Array(nMem, ramOffset, bgHdr.ram.size);
      let same = nr.type === "memory-restored";
      for (let i = 0; same && i < want.length; i++) if (nRam[i] !== want[i]) same = false;
      // Without OPFS (Playwright's WebKit in its default, ephemeral context: getDirectory fails, as in Safari's Private
      // Browsing) the snapshot goes to the IndexedDB fallback, the next Worker restores its RAM from there, and its key,
      // which OPFS cannot hold, is in that store: the next boot finds it complete.
      const noOpfs = bv.ephemeral?.workspace === "no-opfs";
      check(noOpfs ? "a background fetch for the next boot, without OPFS: stored (IndexedDB), complete (its key in the store too), the next boot's RAM from the store"
          : "a background fetch for the next boot: stored as it comes, complete, its RAM's pack written, the next boot's RAM from the store",
        bv.type === "volumes" && bi.type === "boot-snapshot" && bi.fetchedBytes > 0 && same && bready.ready && nready.ready && (noOpfs || !wsPersistent || bpacks.includes(bgHdr.ram.manifest)),
        { bi: bi.type === "error" ? bi : bi.fetchedBytes, bready, nready, bpacks, nr: nr.type === "error" ? nr : same, ephemeral: bv.ephemeral });
      await nw.request({ type: "stop" }, (m) => m.type === "stopped");
      nw.w.terminate();
      for (let i = 0; bpacks.includes(bgHdr.ram.manifest) && i < 30 && !(await (await packDir()).removeEntry(bgHdr.ram.manifest).then(() => true, () => false)); i++) await new Promise((res) => setTimeout(res, 100));
    }
    // Chunks cut short (without createWritable, iOS 18, the shared chunks are written through sync access handles: a
    // page that goes away mid-write leaves part of one): another pod's import reads back what the store has, downloads
    // them again and resumes from them.
    if (wsPersistent && hdr.ram.chunkSize) {
      const hexOf = async (bytes) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
      const chunkFile = async (hex) => (await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-snapshot-chunks")).getDirectoryHandle(hex.slice(0, 2))).getFileHandle(hex);
      const cutShort = (hex) => new Promise((resolve) => {
        const src = `onmessage = async ({ data: hex }) => {
          try {
            const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-snapshot-chunks")).getDirectoryHandle(hex.slice(0, 2));
            const h = await (await d.getFileHandle(hex)).createSyncAccessHandle();
            const size = h.getSize();
            h.truncate(size >> 1);
            h.flush();
            h.close();
            postMessage(size);
          } catch (e) { postMessage(String(e)); }
        };`;
        const w = new Worker(URL.createObjectURL(new Blob([src], { type: "text/javascript" })));
        w.onmessage = ({ data }) => (w.terminate(), resolve(data));
        w.postMessage(hex);
      });
      const dataHead = new Uint8Array(await (await fetch("/fixture/boot/data.img", { headers: { range: `bytes=0-${hdr.data.chunkSize - 1}` } })).arrayBuffer());
      const keys = [await hexOf(published.subarray(0, hdr.ram.chunkSize)), await hexOf(dataHead)];
      const sizes = [];
      for (const k of keys) sizes.push(await cutShort(k));
      const other = await boot(image, { podId: "e2e-boot2", dataSize: hdr.data.size, sweepChunksMs: 1e9 });
      const imp2 = await other.wk.request({ type: "fetch-boot-snapshot", url: "/fixture/boot/", name: "boot1" }, (m) => m.type === "boot-snapshot" || m.type === "error");
      const mem2 = new SharedArrayBuffer(ramOffset + hdr.ram.size);
      const br2 = await other.wk.request({ type: "restore-memory", name: "boot1", memory: mem2, ramOffset, ramSize: hdr.ram.size, meta: bmeta, force: true }, (m) => m.type === "memory-restored" || m.type === "error");
      const ram2 = new Uint8Array(mem2, ramOffset, hdr.ram.size);
      let eq2 = br2.type === "memory-restored";
      for (let i = 0; eq2 && i < published.length; i++) if (ram2[i] !== published[i]) eq2 = false;
      // The RAM chunk downloaded again is stored once the pod is up (or stops), as an import's.
      await other.wk.request({ type: "stop" }, (m) => m.type === "stopped");
      other.wk.w.terminate();
      const after = await Promise.all(keys.map((k) => chunkFile(k).then((fh) => fh.getFile()).then((f) => f.size, () => 0)));
      check("chunks cut short: the next import downloads them again and resumes from them",
        imp2.type === "boot-snapshot" && imp2.fetchedBytes > hdr.devstate.size && eq2 && sizes.every((n, i) => typeof n === "number" && after[i] === n),
        { imported: imp2.type === "error" ? imp2 : imp2.fetchedBytes, restored: br2.type === "error" ? br2 : br2.bytes, sizes, after });
      const again2 = await boot(image, { podId: "e2e-boot2", dataSize: hdr.data.size, restore: "boot1", force: true, sweepChunksMs: 1e9 });
      const c2 = (await exchange(again2.r.dev(1), [blk(51, 0, 0, 4096)])).map(completion);
      check("... and its data disk", again2.vol.type === "volumes" && c2[0].status === 0 && c2[0].data.every((b, i) => b === dataHead[i]), again2.vol);
      await again2.wk.request({ type: "stop" }, (m) => m.type === "stopped");
      again2.wk.w.terminate();
    }
  }
  // A crash while objects are still being created: the worker is terminated right after large
  // writes, without stop or sync. After reopening, every file reads without error and is in a state
  // it had: synced.bin its synced content, empty (writeFile's truncation is logged at once) or the
  // later content; each u<i>.bin missing, empty or whole.
  if (wsPersistent) {
    const cc = new MessageChannel();
    wk.w.postMessage({ type: "fs-port", port: cc.port2 }, [cc.port2]);
    const cfs = createWorkspaceFs(cc.port1, { onPageChanges: () => {} });
    await cfs.mkdir("/workspace/crash");
    await cfs.writeFile("/workspace/crash/synced.bin", pattern(100000, 3));
    await cfs.writeFile("/workspace/crash/synced.bin", pattern(100000, 4), { durable: false });
    await Promise.all(Array.from({ length: 20 }, (_, i) => cfs.writeFile(`/workspace/crash/u${i}.bin`, pattern(50000 + i, i), { durable: false })));
    wk.w.terminate();
    ({ wk, vol, r } = await boot(image));
    const rc = new MessageChannel();
    wk.w.postMessage({ type: "fs-port", port: rc.port2 }, [rc.port2]);
    const rfs = createWorkspaceFs(rc.port1);
    const errors = [];
    const get = (p) => rfs.readFile(p).catch((e) => (errors.push(`${p}: ${e.code ?? e}`), null));
    const sy = await get("/workspace/crash/synced.bin");
    const names = new Set((await rfs.readdir("/workspace/crash").catch(() => [])).map((e) => e.name));
    const states = { missing: 0, empty: 0, whole: 0, other: 0 };
    for (let i = 0; i < 20; i++) {
      if (!names.has(`u${i}.bin`)) { states.missing++; continue; }
      const d = await get(`/workspace/crash/u${i}.bin`);
      if (d === null) continue;
      if (d.length === 0) states.empty++;
      else if (sameBytes(d, pattern(50000 + i, i))) states.whole++;
      else states.other++;
    }
    const syState = sy === null ? "error" : sameBytes(sy, pattern(100000, 3)) ? "synced" : sy.length === 0 ? "empty" :
      sameBytes(sy, pattern(100000, 4)) ? "later" : `other (${sy.length} bytes)`;
    check("after a crash during creations, files read without error and in a state they had", errors.length === 0 && states.other === 0 &&
      ["synced", "empty", "later"].includes(syState), { errors, states, synced: syState });
    timings.crash = { ...states, synced: syState };
    rfs.close();
  }

  // Out of storage: OPFS writes failing with QuotaExceededError (a full origin, or the tenth of the
  // quota WebKit gives a cross-origin frame) reach the guest as ENOSPC, not EIO (here at the
  // create, whose metadata record cannot be written); once there is room again, creating, writing
  // and syncing work again.
  if (wsPersistent) {
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
    ({ wk, vol, r } = await boot(image, {}, "/test/quota-worker.js"));
    const qs = r.dev(2);
    await exchange(qs, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "u", "", u32(1000))]);
    const quota = (armed) => wk.request({ type: "test-quota", armed }, (m) => m.type === "test-quota");
    const big = pattern(40000, 7);
    await quota(true);
    const create = (tag, name) => [p9(110, tag, u32(0), u32(990), u16(0)), p9(14, tag + 1, u32(990), name, u32(0o102), u32(0o644), u32(1000)),
      p9(118, tag + 2, u32(990), u64(0), u32(big.length), big), p9(50, tag + 3, u32(990), u32(0))];
    const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
    rep = await exchange(qs, create(2, "q.bin"));
    check("out of quota: the guest gets ENOSPC", rep.length === 4 && rep.some((m) => ecode(m) === 28) && !rep.some((m) => ecode(m) === 5), rep.map((m) => [m[4], ecode(m)]));
    await quota(false);
    rep = await exchange(qs, [p9(120, 10, u32(990)), ...create(11, "q2.bin"), p9(116, 15, u32(990), u64(39990), u32(100))]);
    const rd = rep[5];
    check("with room again, a create, write and fsync succeed and the file reads back", rep.map((m) => m[4]).join() === "121,111,15,119,51,117" &&
      sameBytes(rd.subarray(11, 11 + new DataView(rd.buffer, rd.byteOffset).getUint32(7, true)), big.subarray(39990)), rep.map((m) => [m[4], ecode(m)]));

    // WebKit's full origin: writes through open handles go on, new sync access handles are
    // refused with InvalidStateError. Files past the inline limit, one after another as a guest
    // writes them: every request is answered at once, ENOSPC as soon as an object cannot be made
    // (not seconds of retries, nor bytes held without end); the periodic sync does not pile up ahead
    // of the guest; with room again, the file written before is made and reads back. Each file is
    // fsynced: where new objects wait for their file's close or fsync (WebKit with createWritable,
    //), that is where the first ENOSPC comes; the creates after it get theirs at once.
    await wk.request({ type: "test-quota", armed: true, webkit: true }, (m) => m.type === "test-quota");
    const slow = [];
    let full = null;
    for (let i = 0; i < 20 && !full; i++) {
      const t = performance.now();
      rep = await exchange(qs, [p9(110, 20, u32(0), u32(1000 + i), u16(0)), p9(14, 21, u32(1000 + i), `wk${i}.bin`, u32(0o102), u32(0o644), u32(1000)),
        p9(118, 22, u32(1000 + i), u64(0), u32(big.length), big), p9(50, 23, u32(1000 + i), u32(0))]);
      const ms = Math.round(performance.now() - t);
      if (ms > 1000) slow.push([i, ms]);
      if (rep.some((m) => ecode(m) !== 0)) full = { i, ms, rep: rep.map((m) => [m[4], ecode(m)]) };
    }
    // (A few may be accepted, held for creations already under way when the first one failed.)
    check("WebKit's full origin: a write past the inline limit gets ENOSPC, at once", full?.rep.at(-1)?.[1] === 28 && full.i < 16 && slow.length === 0, { full, slow });
    await new Promise((res) => setTimeout(res, 3000));
    let t = performance.now();
    rep = await exchange(qs, [p9(24, 30, u32(1000), u64(0x7ff)), p9(50, 31, u32(1000), u32(0))]);
    const waited = Math.round(performance.now() - t);
    check("WebKit's full origin: 3 s later requests are not behind piled-up syncs, an fsync of a file that could not be made is ENOSPC",
      waited < 1000 && rep[0][4] === 25 && ecode(rep[1]) === 28, { waited, rep: rep.map((m) => [m[4], ecode(m)]) });
    await wk.request({ type: "test-quota", armed: false }, (m) => m.type === "test-quota");
    rep = await exchange(qs, [p9(50, 32, u32(1000), u32(0)), p9(116, 33, u32(1000), u64(0), u32(big.length))]);
    const back = rep[1];
    check("with room again, the file accepted before is made, synced and reads back",
      ecode(rep[0]) === 0 && rep[0][4] === 51 && back[4] === 117 && sameBytes(back.subarray(11, 11 + new DataView(back.buffer, back.byteOffset).getUint32(7, true)), big), rep.map((m) => [m[4], ecode(m)]));
    for (let i = 0; i <= (full?.i ?? 19); i++) await exchange(qs, [p9(120, 40, u32(1000 + i))]);

    // A full disk (Chromium): no new directory or file is made (NotFoundError). The root image's chunk cache
    // cannot keep what it downloads: those reads are served all the same (the FS Worker panicked, unreachable, and
    // answered nothing more). What has to be kept fails instead: a data disk write that needs a new chunk file (EIO
    // to the guest's block device), a new workspace file past the inline limit (EIO or ENOSPC). Then, with room
    // again, both work.
    await wk.request({ type: "test-quota", armed: true, disk: true }, (m) => m.type === "test-quota");
    const st1 = (await wk.request({ type: "stats" }, (m) => m.type === "stats")).root;
    // Chunks of the image's pseudo-random half, read nowhere else (the text half repeats every 7 chunks).
    c = (await exchange(r.dev(0), [blk(70, 0, 13 * 128, 4096), blk(71, 0, 21 * 128 + 8, 4096)])).map(completion);
    const st2 = (await wk.request({ type: "stats" }, (m) => m.type === "stats")).root;
    // (Not cached either way: they fail to be, or the cache keeps no new chunk for a while after an ENOSPC.)
    check("a full disk: root image reads are served though its chunk cache cannot keep them", c.every((x) => x.status === 0) &&
      c[0].data.every((b, i) => b === image[13 * 65536 + i]) && c[1].data.every((b, i) => b === image[21 * 65536 + 4096 + i]) &&
      st2.cacheFailures + st2.cacheSkipped >= st1.cacheFailures + st1.cacheSkipped + 2 && st2.fetchedBytes > st1.fetchedBytes, { status: c.map((x) => x.status), st1, st2 });
    const dataBlock = new Uint8Array(4096).fill(0x5a);
    c = (await exchange(r.dev(1), [blk(72, 1, (40 << 20) / 512, 4096, dataBlock), blk(73, 0, 16, 4096)])).map(completion);
    check("a full disk: a data disk write needing a new chunk fails, the device answers on", c.length === 2 && c[0].status === 1 && c[1].status === 0, c.map((x) => x.status));
    rep = (await exchange(qs, [p9(120, 49, u32(990)), ...create(50, "disk.bin")])).slice(1);
    check("a full disk: a workspace file that cannot be made is EIO or ENOSPC", rep.length === 4 && rep.some((m) => [5, 28].includes(ecode(m))), rep.map((m) => [m[4], ecode(m)]));
    await wk.request({ type: "test-quota", armed: false }, (m) => m.type === "test-quota");
    c = (await exchange(r.dev(1), [blk(74, 1, (40 << 20) / 512, 4096, dataBlock), blk(75, 0, (40 << 20) / 512, 4096)])).map(completion);
    rep = await exchange(qs, [p9(120, 54, u32(990)), ...create(55, "disk2.bin")]);
    check("a full disk, then room again: the data disk write and a workspace file work", c.every((x) => x.status === 0) && c[1].data.every((b) => b === 0x5a) &&
      rep.slice(1).every((m) => ecode(m) === 0), { blk: c.map((x) => x.status), p9: rep.map((m) => [m[4], ecode(m)]) });

    // The image chunk cache gives way to the pods' files. Chunks of another image (made here, as an older
    // release's would be) go first when a write finds the origin full; with untilRemoved the first removal frees the
    // room, and the write, tried again, succeeds. For a while after any ENOSPC no new chunk is cached.
    const t390Hex = async (bytes) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const chunksDir = await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-chunks");
    const cacheHas = (hex) => chunksDir.getDirectoryHandle(hex.slice(0, 2)).then((d) => d.getFileHandle(hex)).then(() => true, () => false);
    const otherImage = async (n, seed) => {
      const out = [];
      for (let i = 0; i < n; i++) {
        const bytes = pattern(65536, seed + i);
        const hex = await t390Hex(bytes);
        const w = await (await (await chunksDir.getDirectoryHandle(hex.slice(0, 2), { create: true })).getFileHandle(hex, { create: true })).createWritable();
        await w.write(bytes);
        await w.close();
        out.push(hex);
      }
      return out;
    };
    const rootStats = async () => (await wk.request({ type: "stats" }, (m) => m.type === "stats")).root;
    // (5 s after the ENOSPCs above: a removal that found nothing more to remove is not run again sooner, unless a chunk
    // was cached since.)
    await new Promise((res) => setTimeout(res, 5500));
    const others = await otherImage(12, 200);
    const ro0 = await rootStats();
    await wk.request({ type: "test-quota", armed: true, untilRemoved: true }, (m) => m.type === "test-quota");
    const roomBlock = new Uint8Array(4096).fill(0x6b);
    c = (await exchange(r.dev(1), [blk(76, 1, (48 << 20) / 512, 4096, roomBlock), blk(77, 0, (48 << 20) / 512, 4096)])).map(completion);
    const ro1 = await rootStats();
    const othersLeft = (await Promise.all(others.map(cacheHas))).filter(Boolean).length;
    check("a full origin: the chunk cache gives way, another image's chunks first, and the data disk's write succeeds when tried again",
      c.every((x) => x.status === 0) && c[1].data.every((b) => b === 0x6b) && othersLeft === 0 && ro1.cacheFull > ro0.cacheFull &&
      ro1.cacheEvicted >= ro0.cacheEvicted + others.length, { blk: c.map((x) => x.status), othersLeft, ro0, ro1 });
    // A chunk of the image's pseudo-random half read nowhere before (out of the cache first: an earlier pod may have
    // put it there) is served, not cached.
    const k = 27, kBytes = image.subarray(k * 65536, (k + 1) * 65536), kHex = await t390Hex(kBytes);
    await chunksDir.getDirectoryHandle(kHex.slice(0, 2)).then((d) => d.removeEntry(kHex)).catch(() => {});
    c = (await exchange(r.dev(0), [blk(78, 0, k * 128, 4096)])).map(completion);
    const ro2 = await rootStats();
    check("after an ENOSPC the chunk cache keeps no new chunk for a while: a read is served, its chunk not cached",
      c[0].status === 0 && c[0].data.every((b, i) => b === kBytes[i]) && !(await cacheHas(kHex)) && ro2.cacheSkipped > ro1.cacheSkipped, { status: c[0].status, ro1, ro2 });
    // A workspace file past the inline limit: its object made once the cache has given way (after 5 s: a removal that
    // found nothing more to remove is not run again sooner, unless a chunk was cached since).
    await new Promise((res) => setTimeout(res, 5500));
    const others2 = await otherImage(4, 300);
    await wk.request({ type: "test-quota", armed: true, untilRemoved: true }, (m) => m.type === "test-quota");
    rep = await exchange(qs, [p9(120, 60, u32(990)), ...create(61, "room.bin"), p9(116, 65, u32(990), u64(39990), u32(100))]);
    const ro3 = await rootStats();
    const left2 = (await Promise.all(others2.map(cacheHas))).filter(Boolean).length;
    await wk.request({ type: "test-quota", armed: false }, (m) => m.type === "test-quota");
    const rd3 = rep.at(-1);
    check("a full origin: a workspace file's object is made once the chunk cache has given way",
      rep.slice(1).every((m) => ecode(m) === 0) && rd3[4] === 117 && sameBytes(rd3.subarray(11, 11 + new DataView(rd3.buffer, rd3.byteOffset).getUint32(7, true)), big.subarray(39990)) &&
      left2 === 0 && ro3.cacheEvicted >= ro2.cacheEvicted + others2.length, { p9: rep.map((m) => [m[4], ecode(m)]), left2, ro2, ro3 });
  }
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
  await hostShares(image, wsPersistent);
  await imageShares();
  await hostOnly(wsPersistent);
  await volumesLater();
  await fullShare(wsPersistent);
  await fullLog(wsPersistent);
  await storageStalls(image, wsPersistent);
  await lazyRam();
  await packs(wsPersistent);
  await lastPack(wsPersistent);
  await lostLog(wsPersistent);
  await refusedHandles(wsPersistent);
  await closedLogHandles(wsPersistent);
  await pageCached(wsPersistent);
  await idbThenOpfs(wsPersistent);
  await removals(wsPersistent);
  await crashNpm(wsPersistent);
  await quietCrash(wsPersistent);
  await wholeOrAbsent(wsPersistent);
  await syncfsCrash(wsPersistent);
  await renamedTree(wsPersistent);
  await bigQuota(image, wsPersistent);
  return { ok: checks.every((x) => x.ok), crossOriginIsolated, workspace: wsPersistent ? "opfs" : "memory", timings, checks, logs: wk.logs };
}

// Lazy RAM restore (an engine with lazy-ram, docs/design/snapshot.md "Lazy RAM restore"): the page plays the engine,
// its lazy state (src/include/qemu/webpod-lazy-ram.h) next to its RAM. A boot snapshot whose pack has what a resume
// touches first (ram.hot) is imported without its RAM, which comes in from the data disk's restore on: once
// restore-memory gave its place, into the RAM, a chunk the guest waits for ahead of the rest, never one written over
// once in; the pod's end when it cannot come in; a full restore where the engine's lazy state does not fit, or the
// image has no such pack.
async function lazyRam() {
  const hdr = await (await fetch("/fixture/lazy/boot.json")).json();
  const published = new Uint8Array(await (await fetch("/fixture/lazy/ram.img")).arrayBuffer());
  const cs = hdr.ram.chunkSize, chunks = hdr.ram.size / cs, words = Math.ceil(chunks / 32);
  const LZ_OFF = 4096, RAM_OFF = 1 << 16, POISON = 0x9b5a3c71;
  const meta = { ...hdr.binding };
  delete meta.image;
  const engine = (lazy = true) => {
    const memory = new SharedArrayBuffer(RAM_OFF + hdr.ram.size);
    const lz = new Int32Array(memory, LZ_OFF, 8 + 2 * words);
    if (lazy) lz.set([0x524c5057, Math.log2(cs), chunks]);
    const ram = new Uint8Array(memory, RAM_OFF, hdr.ram.size);
    const resident = (c) => (Atomics.load(lz, 8 + (c >> 5)) & (1 << (c & 31))) !== 0;
    // The guest needs chunk c: wanted, the demand bumped (as webpod-ram.c's waits), until it is resident.
    const need = async (c, ms = 10000) => {
      Atomics.or(lz, 8 + words + (c >> 5), 1 << (c & 31));
      Atomics.add(lz, 4, 1);
      Atomics.notify(lz, 4);
      for (const t = performance.now(); !resident(c) && performance.now() - t < ms; ) await new Promise((r) => setTimeout(r, 5));
      return resident(c);
    };
    const same = () => ram.every((b, i) => b === published[i]);
    const poisoned = (c) => new Uint32Array(memory, RAM_OFF + c * cs, cs / 4).every((x) => x === POISON);
    return { memory, lz, ram, resident, need, same, poisoned };
  };
  // A pod resuming as the SDK does: its import, its data disk's restore, its devices, then its RAM.
  const resume = async (podId, dir, e, extra = {}) => {
    const wk = startWorker();
    const vol = await wk.request({ type: "init", podId, imageUrl: "/fixture/root.img", dataSize: hdr.data.size, workspace: { uid: 1000, gid: 1000, msize: 65536 }, sweepChunksMs: 1e9, ...extra }, (m) => m.type === "volumes" || m.type === "error");
    const imp = await wk.request({ type: "fetch-boot-snapshot", url: dir, name: "boot", key: `k-${podId}`, lazy: true }, (m) => m.type === "boot-snapshot" || m.type === "error");
    const rst = await wk.request({ type: "restore", name: "boot", force: true }, (m) => m.type === "restored" || m.type === "error");
    const r = rings();
    for (const [n, d] of [[0, { serial: "webpod-root" }], [1, { serial: "webpod-data" }], [2, { id: "webpod-ws" }]]) {
      const { memory, ...at } = r.dev(n);
      await wk.request({ type: "attach", ...d, ...at, ...(n === 0 ? { memory } : {}) }, (m) => m.type === "ready" || m.type === "error");
    }
    const rm = e ? await wk.request({ type: "restore-memory", name: "boot", memory: e.memory, ramOffset: RAM_OFF, ramSize: hdr.ram.size, meta, force: true, lazyOffset: LZ_OFF }, (m) => m.type === "memory-restored" || m.type === "error") : null;
    return { wk, vol, imp, rst, rm };
  };
  const end = async (p) => {
    await p.wk.request({ type: "stop" }, (m) => m.type === "stopped");
    p.wk.w.terminate();
  };
  const err = (m) => (m?.type === "error" ? m.message : undefined);

  // Its RAM's ranges fail (but the index): the pod ends, saying why; the engine's waits end (failed).
  const ef = engine();
  const pf = await resume("e2e-lazy-fail", "/fixture/lazy-fail/", ef);
  const failed = await pf.wk.wait((m) => m.type === "ram-failed", 15000);
  check("lazy RAM: its ranges failing end the pod with why (ram-failed), the engine's waits too",
    pf.imp.lazy === true && pf.rst.type === "restored" && pf.rm?.lazy?.missing > 0 && /guest RAM: .*HTTP 500/.test(failed?.message) && Atomics.load(ef.lz, 5) === 5,
    { imp: err(pf.imp) ?? pf.imp.lazy, rm: err(pf.rm) ?? pf.rm?.lazy, failed, state: Array.from(ef.lz.subarray(0, 8)) });
  await end(pf);
  // (what came in is stored at the stop, but the snapshot is not complete in the store: the next boot imports the rest)
  const pn = { wk: startWorker() };
  await pn.wk.request({ type: "init", podId: "e2e-lazy-fail", imageUrl: "/fixture/root.img", dataSize: hdr.data.size, workspace: { uid: 1000, gid: 1000, msize: 65536 }, sweepChunksMs: 1e9 }, (m) => m.type === "volumes" || m.type === "error");
  const after = await pn.wk.request({ type: "boot-snapshot-ready", name: "boot", key: "k-e2e-lazy-fail" }, (m) => m.type === "boot-snapshot-ready");
  check("lazy RAM: one that did not all come in is not complete in the store after the pod's stop", after.ready === false, { ready: after.ready });
  await end(pn);

  // Slowly (each range LAZY_DELAY_MS), with poison: the chunks not in yet hold its pattern; the last chunk, asked for,
  // comes in before the second half of the pack; a write to a chunk not in yet is said, and the chunk is the
  // snapshot's in the end; the whole RAM is the snapshot's once ram-loaded, the waits disarmed.
  const es = engine();
  const ps = await resume("e2e-lazy", "/fixture/lazy-slow/", es, { lazyRamPoison: true });
  const t0 = performance.now();
  const zeroIn = [32, 33, 39].every((c) => es.resident(c)) && es.ram.subarray(32 * cs, 40 * cs).every((b) => b === 0);
  const poisonAt50 = !es.resident(50) && es.poisoned(50);
  const armed = Atomics.load(es.lz, 3);
  const lastIn = await es.need(63);
  const lastMs = Math.round(performance.now() - t0);
  const secondHalfOut = !es.resident(48) && !es.resident(55);
  if (!es.resident(50)) new Uint32Array(es.memory, RAM_OFF + 50 * cs, 1)[0] = 7;
  const loaded = await ps.wk.wait((m) => m.type === "ram-loaded", 20000);
  check("lazy RAM: restored before its RAM is in, zero chunks resident, the others poisoned, the waits armed",
    ps.imp.lazy === true && ps.rm?.lazy?.missing > 0 && zeroIn && poisonAt50 && armed === 1, { imp: err(ps.imp) ?? ps.imp.lazy, rm: err(ps.rm) ?? ps.rm?.lazy, zeroIn, poisonAt50, armed });
  check("lazy RAM: a chunk the guest waits for comes in ahead of the pack's order",
    lastIn && secondHalfOut && loaded?.urgent >= 1, { lastIn, lastMs, secondHalfOut, urgent: loaded?.urgent });
  check("lazy RAM: all of it the snapshot's once loaded, the waits disarmed; a write before a chunk was in is said",
    loaded !== null && es.same() && Atomics.load(es.lz, 3) === 0 && loaded.poisonViolations === 1 && loaded.chunks > 0,
    { loaded, same: es.same(), armed: Atomics.load(es.lz, 3), said: ps.wk.logs.filter((l) => /before it was in/.test(l.text)).map((l) => l.text) });
  timings.lazyRam = { lastMs, loadedMs: loaded?.ms };
  // (stored, its key written once all of it is: the next pod finds its chunks in the store)
  for (let i = 0; i < 100; i++) {
    const ready = await ps.wk.request({ type: "boot-snapshot-ready", name: "boot", key: "k-e2e-lazy" }, (m) => m.type === "boot-snapshot-ready");
    if (ready.ready) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  await end(ps);

  // Its chunks in the store (stored at the end of the load; the same pod's, which an origin without OPFS keeps too):
  // restored at once, nothing armed.
  const el = engine();
  const pl = await resume("e2e-lazy", "/fixture/lazy/", el);
  check("lazy RAM: from the store, all in at the restore", pl.imp.lazy === true && pl.rm?.lazy?.missing === 0 && el.same() && Atomics.load(el.lz, 3) === 0,
    { imp: err(pl.imp) ?? pl.imp.lazy, rm: err(pl.rm) ?? pl.rm?.lazy, same: el.same() });
  await end(pl);

  // A page gone as its RAM comes in (its Worker ended, no stop): a load past init.lazyRamStoreMs stores what comes in as
  // it comes, and once its hot set is stored, the next boot of the same key may resume it (boot-snapshot-ready's hot),
  // the rest of its RAM coming in as it runs; another key's (an image updated meanwhile) may not. Where OPFS cannot hold
  // the pod's keys (Playwright's WebKit: its snapshot store is IndexedDB's), they are in the snapshot store.
  const hdr2 = await (await fetch("/fixture/lazy2/boot.json")).json();
  const published2 = new Uint8Array(await (await fetch("/fixture/lazy2/ram.img")).arrayBuffer());
  const same2 = (e) => e.ram.every((b, i) => b === published2[i]);
  const eh = engine();
  const ph = await resume("e2e-lazy-hot", "/fixture/lazy2-slow/", eh, { lazyRamStoreMs: 300 });
  let hotSeen = null;
  for (let i = 0; i < 100 && !hotSeen?.hot; i++) {
    hotSeen = await ph.wk.request({ type: "boot-snapshot-ready", name: "boot", key: "k-e2e-lazy-hot" }, (m) => m.type === "boot-snapshot-ready");
    if (!hotSeen.hot) await new Promise((r) => setTimeout(r, 100));
  }
  const notAllIn = Atomics.load(eh.lz, 3) === 1;
  ph.wk.w.terminate();
  const pg = { wk: startWorker() };
  await pg.wk.request({ type: "init", podId: "e2e-lazy-hot", imageUrl: "/fixture/root.img", dataSize: hdr2.data.size, workspace: { uid: 1000, gid: 1000, msize: 65536 }, sweepChunksMs: 1e9 }, (m) => m.type === "volumes" || m.type === "error");
  const later = await pg.wk.request({ type: "boot-snapshot-ready", name: "boot", key: "k-e2e-lazy-hot" }, (m) => m.type === "boot-snapshot-ready");
  const updated = await pg.wk.request({ type: "boot-snapshot-ready", name: "boot", key: "k-e2e-lazy-hot-2" }, (m) => m.type === "boot-snapshot-ready");
  check("lazy RAM: a page gone as its RAM came in leaves its hot set stored, for a next boot of its key (hot), not another's",
    hotSeen?.hot === true && hotSeen.ready === false && notAllIn && later.hot === true && later.ready === false && updated.hot === false && updated.ready === false,
    { hotSeen, notAllIn, later, updated, opfs: ph.vol.ephemeral?.workspace === "" });
  await end(pg);
  // That next boot: resumed with the chunks its store has in place, the rest as it runs; complete once all of it is in.
  const er = engine();
  const pr = await resume("e2e-lazy-hot", "/fixture/lazy2-slow/", er, { lazyRamStoreMs: 300 });
  const reloaded = await pr.wk.wait((m) => m.type === "ram-loaded", 20000);
  let complete = null;
  for (let i = 0; i < 100 && !complete?.ready; i++) {
    complete = await pr.wk.request({ type: "boot-snapshot-ready", name: "boot", key: "k-e2e-lazy-hot" }, (m) => m.type === "boot-snapshot-ready");
    if (!complete.ready) await new Promise((r) => setTimeout(r, 100));
  }
  // (the key in OPFS where OPFS holds it, as before)
  const opfs = ph.vol.ephemeral?.workspace === "";
  const opfsKey = await (async () => {
    try {
      const pods = await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-pods");
      return await (await (await (await pods.getDirectoryHandle("e2e-lazy-hot")).getFileHandle("boot-snapshot.key")).getFile()).text();
    } catch {
      return null;
    }
  })();
  check("lazy RAM: that next boot resumes with the stored chunks in place, the rest as it runs, and completes the store",
    ph.rm?.lazy?.missing > 0 && pr.rm?.lazy?.missing > 0 && pr.rm.lazy.missing < ph.rm.lazy.missing && reloaded !== null && same2(er) && complete?.ready === true && (!opfs || opfsKey === "k-e2e-lazy-hot"),
    { first: err(ph.rm) ?? ph.rm?.lazy, next: err(pr.rm) ?? pr.rm?.lazy, reloaded: reloaded !== null, same: same2(er), complete, opfs, opfsKey });
  await end(pr);

  // An engine whose lazy state does not fit (no magic): the full restore.
  const eo = engine(false);
  const po = await resume("e2e-lazy-full", "/fixture/lazy/", eo);
  check("lazy RAM: an engine's lazy state that does not fit gets the full restore", po.imp.lazy === true && po.rm?.type === "memory-restored" && !po.rm.lazy && eo.same(),
    { imp: err(po.imp) ?? po.imp.lazy, rm: err(po.rm) ?? po.rm?.lazy, same: eo.same() });
  await end(po);

  // An image whose pack is in chunk order (no ram.hot): imported whole, as before.
  const oh = await (await fetch("/fixture/boot/boot.json")).json();
  const pi = { wk: startWorker() };
  await pi.wk.request({ type: "init", podId: "e2e-lazy-old", imageUrl: "/fixture/root.img", dataSize: oh.data.size, workspace: { uid: 1000, gid: 1000, msize: 65536 } }, (m) => m.type === "volumes" || m.type === "error");
  const oi = await pi.wk.request({ type: "fetch-boot-snapshot", url: "/fixture/boot/", name: "boot", lazy: true }, (m) => m.type === "boot-snapshot" || m.type === "error");
  check("lazy RAM: a boot snapshot without ram.hot is imported whole", oi.type === "boot-snapshot" && oi.lazy === false, { imp: err(oi) ?? oi.lazy });
  await end(pi);
  // The network gone (its RAM's connections cut for browser.mjs's LAZY_DOWN_MS, longer than the 30 s without progress
  // that fail a server's errors): waited for, said (ram-offline: its log), the engine's waits with no deadline (armed
  // 2) while the guest waits for a chunk; then ram-online, and all of it in, the snapshot's, the waits disarmed.
  if (new URLSearchParams(location.search).get("lazydown") !== "0") {
    // (lazy3/: a snapshot whose chunks no pod before had, from the server, as a first boot's)
    const pub3 = new Uint8Array(await (await fetch("/fixture/lazy3/ram.img")).arrayBuffer());
    const ed = engine();
    const pd = await resume("e2e-lazy-down", "/fixture/lazy3-down/", ed);
    const t0 = performance.now();
    const saidOff = () => pd.wk.logs.some((l) => /lazy RAM: the network is gone/.test(l.text ?? ""));
    for (let i = 0; i < 300 && !saidOff(); i++) await new Promise((r) => setTimeout(r, 50));
    const armedOff = Atomics.load(ed.lz, 3);
    const waited = ed.need(63, 90000);
    const online = await pd.wk.wait((m) => m.type === "ram-online" || m.type === "ram-failed", 90000);
    const loadedD = await pd.wk.wait((m) => m.type === "ram-loaded" || m.type === "ram-failed", 60000);
    const gotIt = await waited;
    check("lazy RAM: a network gone for longer than 30 s is waited for (armed 2, no ram-failed), then all of it comes in",
      saidOff() && armedOff === 2 && online?.type === "ram-online" && online.ms > 30000 && loadedD?.type === "ram-loaded" && gotIt && ed.ram.every((b, i) => b === pub3[i]) && Atomics.load(ed.lz, 3) === 0 && Atomics.load(ed.lz, 5) === 0,
      { rm: err(pd.rm) ?? pd.rm?.lazy, saidOff: saidOff(), armedOff, online, loaded: loadedD?.type, gotIt, same: ed.ram.every((b, i) => b === pub3[i]), ms: Math.round(performance.now() - t0) });
    await end(pd);
  }
}

// WebKit's quota: with Playwright's (1000 MiB) new files go through createWritable, each stream leaving a copy of
// the file in the browser's temporary directory (browser.mjs's /tmp-copies counts those of the WebKit it runs); with a
// large one (Safari, iOS: test/big-quota-worker.js) through sync access handles, which leave none. The workspace's
// files, the image's chunk cache and a snapshot's blobs; every file reads back.
async function bigQuota(image, opfs) {
  const ua = navigator.userAgent;
  if (!opfs || !/AppleWebKit/.test(ua) || /Chrome\/|Chromium\//.test(ua)) return;
  const copies = async () => (await (await fetch("/tmp-copies")).json()).n;
  const root = await navigator.storage.getDirectory();
  const chunkFiles = async () => {
    const d = await root.getDirectoryHandle("webpod-chunks").catch(() => null);
    let n = 0;
    if (d) for await (const s of d.values()) if (s.kind === "directory") for await (const _ of s.keys()) n++;
    return n;
  };
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const N = 20, size = 40000;
  // (each run's own bytes: its snapshot's chunks are new, the origin's being shared by its pods)
  const run = async (url, podId, salt) => {
    const data = (i) => Uint8Array.from({ length: size }, (_, k) => (k * 7 + i * 31 + salt) & 255);
    // (the image's chunks were cached by the checks before: read again from the server, cached again)
    await root.removeEntry("webpod-chunks", { recursive: true }).catch(() => {});
    const before = await copies();
    const { wk, vol, r } = await boot(image, { podId }, url);
    const ws = r.dev(2);
    const hello = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
    const codes = [];
    for (let i = 0; i < N; i++) {
      codes.push(...(await exchange(ws, [p9(110, 10, u32(0), u32(20), u16(0)), p9(14, 11, u32(20), `q${i}`, u32(0o102), u32(0o644), u32(0)),
        p9(118, 12, u32(20), u64(0), u32(size), data(i)), p9(120, 13, u32(20))])).map(ecode));
    }
    const c = (await exchange(r.dev(0), [30, 31, 32, 33].map((k) => blk(k, 0, k * 128, 4096)))).map(completion);
    for (let i = 0; i < 30 && (await chunkFiles()) < 4; i++) await new Promise((res) => setTimeout(res, 100));
    const snap = await wk.request({ type: "snapshot", name: "bq" }, (m) => m.type === "snapshot" || m.type === "error");
    const st = await workspaceStats(wk);
    let bad = -1;
    for (let i = 0; i < N && bad < 0; i++) {
      const rep = await exchange(ws, [p9(110, 2, u32(0), u32(50), u16(1), `q${i}`), p9(12, 3, u32(50), u32(0)), p9(116, 4, u32(50), u64(0), u32(size + 100)), p9(120, 5, u32(50))]);
      const got = rep[2][4] === 117 ? rep[2].subarray(11, 11 + new DataView(rep[2].buffer, rep[2].byteOffset).getUint32(7, true)) : new Uint8Array(0);
      const want = data(i);
      if (got.length !== size || !got.every((b, k) => b === want[k])) bad = i;
    }
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
    const said = wk.logs.find((l) => /WebKit's quota/.test(l.text))?.text.replace(/^.*; WebKit's quota/, "WebKit's quota");
    return { ok: vol.type === "volumes" && hello.map((m) => m[4]).join() === "101,105" && codes.every((x) => x === 0) && c.every((x) => x.status === 0) && snap.type === "snapshot",
      bad, copies: (await copies()) - before, chunks: await chunkFiles(), writable: st?.writable, syncCreated: st?.syncCreated, said };
  };
  const small = await run(undefined, `e2e-bq-small-${Date.now()}`, 1);
  const big = await run("/test/big-quota-worker.js", `e2e-bq-big-${Date.now()}`, 2);
  check("WebKit with Playwright's quota (1000 MiB): new files with createWritable, each stream leaving a copy in the temporary directory",
    small.ok && small.bad === -1 && small.writable >= N && small.chunks >= 4 && small.copies >= N + 4 && / with createWritable$/.test(small.said), small);
  check("WebKit with a large quota (Safari, iOS): the workspace's new files, the chunk cache's and a snapshot's through sync access handles, no copy left",
    big.ok && big.bad === -1 && big.writable === 0 && big.syncCreated >= N && big.chunks >= 4 && big.copies === 0 && /^WebKit's quota 8192 MiB \(\d+ ms after start\): new files through sync access handles$/.test(big.said), big);
  timings.bigQuota = { small, big };
}

// The image's declared shares (its build.json's, next to init.imageUrl): first, in their order, the app's others after
// them; an app's 0.4 list for node-fast (webpod-home, webpod-tmp) gets webpod-trees, none all three. A build.json that
// does not come within the FS Worker's wait (1.5 s past the volumes) leaves the app's list as it is.
async function imageShares() {
  const nines = (vol) => (vol.devices ?? []).filter((d) => d.class === "9p").map((d) => `${d.id}:${d.mountPoint ?? (d.trees ? "trees" : "")}`).join();
  const all = "webpod-ws:,webpod-home:/root,webpod-tmp:/tmp,webpod-trees:trees";
  const one = async (pod, at, shares) => {
    const wk = startWorker();
    const t = performance.now();
    const vol = await wk.request({ type: "init", podId: pod, imageUrl: `/fixture/${at}/root.img`, dataSize: 64 << 20, workspace: { msize: 65536 }, ...(shares ? { shares } : {}) }, (m) => m.type === "volumes" || m.type === "error");
    const ms = performance.now() - t;
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
    return { vol, ms, logs: wk.logs.map((l) => l.text ?? l.message).filter((x) => /shares|build\.json/.test(x ?? "")) };
  };
  let r = await one("e2e-is1", "shares", ["webpod-home", "webpod-tmp"]);
  check("image shares: an app's webpod-home and webpod-tmp get the image's webpod-trees after them, saying so", r.vol.type === "volumes" && nines(r.vol) === all && r.logs.some((l) => /webpod-trees added, as the image's build\.json declares/.test(l)), { ids: nines(r.vol), logs: r.logs });
  r = await one("e2e-is2", "shares", undefined);
  check("image shares: an app that passes none gets the image's (/root, /tmp and the trees)", r.vol.type === "volumes" && nines(r.vol) === all && r.logs.some((l) => /webpod-home, webpod-tmp, webpod-trees added/.test(l)), { ids: nines(r.vol), logs: r.logs });
  r = await one("e2e-is3", "shares", ["webpod-tmp", "webpod-home"]);
  check("image shares: in the image's order, which its boot snapshot's devices have", r.vol.type === "volumes" && nines(r.vol) === all, { ids: nines(r.vol) });
  r = await one("e2e-is4", "shares-slow", ["webpod-home", "webpod-tmp"]);
  check("image shares: a build.json that does not come in time leaves the app's list, saying so, without holding init up long", r.vol.type === "volumes" && nines(r.vol) === "webpod-ws:,webpod-home:/root,webpod-tmp:/tmp" && r.ms < 4000 && r.logs.some((l) => /did not answer within 1\.5 s/.test(l)), { ids: nines(r.vol), ms: Math.round(r.ms), logs: r.logs });
  r = await one("e2e-is5", ".", ["webpod-home"]);
  check("image shares: an image without a build.json: the app's list", r.vol.type === "volumes" && nines(r.vol) === "webpod-ws:,webpod-home:/root", { ids: nines(r.vol), logs: r.logs });
}

// Host shares (init.shares, e4-integration.md §2.3): webpod-home (OPFS, opened at first use) and webpod-tmp
// (memory, 1777) as more 9P devices after the workspace, served to the guest and to host sessions.
async function hostShares(image, opfs) {
  // Without OPFS (Playwright's WebKit without a persistent profile) getDirectory() itself fails: nothing is there.
  const opfsDirs = async () => { if (!opfs) return []; const names = []; for await (const k of (await navigator.storage.getDirectory()).keys()) names.push(k); return names; };
  const bad = startWorker();
  const refused = await bad.request({ type: "init", podId: "e2e-sh", imageUrl: "/fixture/root.img", dataSize: 64 << 20, shares: ["webpod-etc"] }, (m) => m.type === "volumes" || m.type === "error");
  check("shares: an unknown share is refused at init", refused.type === "error" && /unknown share webpod-etc/.test(refused.message), refused);
  bad.w.terminate();
  const start = async () => {
    const wk = startWorker();
    const vol = await wk.request({ type: "init", podId: "e2e-sh", imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536 }, shares: ["webpod-home", "webpod-tmp"] }, (m) => m.type === "volumes" || m.type === "error");
    const r = rings();
    // Rings 0-1: the workspace; 2-3: home and tmp (rings() has three devices' worth).
    const devs = { "webpod-ws": r.dev(0), "webpod-home": r.dev(1), "webpod-tmp": r.dev(2) };
    const ready = [];
    for (const [id, d] of Object.entries(devs)) ready.push(await wk.request({ type: "attach", id, ...d }, (m) => (m.type === "ready" && m.id === id) || m.type === "error"));
    return { wk, vol, devs, ready };
  };
  let { wk, vol, devs, ready } = await start();
  const ids = vol.devices.filter((d) => d.class === "9p").map((d) => `${d.id}:${d.mountPoint ?? ""}`);
  check("shares: their devices come after the workspace's, with their mount points", vol.type === "volumes" && ids.join() === "webpod-ws:,webpod-home:/root,webpod-tmp:/tmp" && ready.every((m) => m.type === "ready"), { ids, ready });
  check("shares: webpod-home's store is not created before its first use", !(await opfsDirs()).includes("webpod-home"), await opfsDirs());
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const rtext = (m) => (m[4] === 117 ? dec.decode(m.subarray(11, 11 + new DataView(m.buffer, m.byteOffset).getUint32(7, true))) : `Rlerror ${ecode(m)}`);
  // Rgetattr: size[4] tag[2] valid[8] qid[13] mode[4]
  const mode = (m) => (m[4] === 25 ? new DataView(m.buffer, m.byteOffset).getUint32(7 + 8 + 13, true) : -ecode(m));
  const hello = [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0)), p9(24, 2, u32(0), u64(0x7ff))];
  let rep = await exchange(devs["webpod-tmp"], hello);
  check("shares: the guest mounts webpod-tmp, whose root is 1777", rep.map((m) => m[4]).join() === "101,105,25" && mode(rep[2]) === 0o41777, rep.map((m) => [m[4], mode(m)]));
  rep = await exchange(devs["webpod-home"], hello);
  check("shares: webpod-home's root is root's 0700, its store created at the first request", mode(rep[2]) === 0o40700 && (!opfs || (await opfsDirs()).includes("webpod-home")), { mode: mode(rep[2]), dirs: await opfsDirs() });
  // A host session on webpod-tmp: own rings, generation word, events.
  const hostRings = () => {
    const memory = new SharedArrayBuffer(slot(2) + 64);
    initRing(memory, slot(0), CAP);
    initRing(memory, slot(1), CAP);
    return { memory, fromEngine: slot(0), toEngine: slot(1), gen: slot(2), word: new Int32Array(memory, slot(2), 1) };
  };
  const events = [];
  const ev = new MessageChannel();
  ev.port1.onmessage = ({ data }) => data.type === "events" && events.push(...data.events);
  const ht = hostRings();
  const ok = await wk.request({ type: "attach", id: "webpod-tmp", client: "h1@tmp", memory: ht.memory, fromEngine: ht.fromEngine, toEngine: ht.toEngine, gen: ht.gen, uid: 1000, gid: 1000, events: ev.port2 },
    (m) => m.client === "h1@tmp", [ev.port2]);
  check("shares: a host session attaches to webpod-tmp", ok.type === "ready" && ok.id === "webpod-tmp", ok);
  // The guest (root) writes /tmp/g.txt: the host's generation moves before the guest's answer.
  const g0 = Atomics.load(ht.word, 0);
  rep = await exchange(devs["webpod-tmp"], [p9(110, 3, u32(0), u32(1), u16(0)), p9(14, 4, u32(1), "g.txt", u32(0o102), u32(0o644), u32(0)),
    p9(118, 5, u32(1), u64(0), u32(5), enc.encode("guest")), p9(120, 6, u32(1))]);
  const g1 = Atomics.load(ht.word, 0);
  check("shares: the guest's change on webpod-tmp bumps the host session's generation", rep.map((m) => m[4]).join() === "111,15,119,121" && g1 > g0, { g0, g1, rep: rep.map((m) => [m[4], ecode(m)]) });
  // The host (uid 1000, the sticky 1777 root) reads it, creates its own and cannot remove root's.
  rep = await exchange(ht, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "u", "", u32(1000)),
    p9(110, 2, u32(0), u32(1), u16(1), "g.txt"), p9(12, 3, u32(1), u32(0)), p9(116, 4, u32(1), u64(0), u32(100)),
    p9(110, 5, u32(0), u32(2), u16(0)), p9(14, 6, u32(2), "h.txt", u32(0o102), u32(0o644), u32(1000)), p9(118, 7, u32(2), u64(0), u32(4), enc.encode("host")), p9(120, 8, u32(2)),
    p9(76, 9, u32(0), "g.txt", u32(0))]);
  check("shares: the host reads the guest's /tmp file, writes its own, and the sticky bit keeps root's", rtext(rep[4]) === "guest" && rep[8][4] === 121 && ecode(rep[9]) === 1,
    rep.map((m) => [m[4], ecode(m)]));
  rep = await exchange(devs["webpod-tmp"], [p9(110, 7, u32(0), u32(2), u16(1), "h.txt"), p9(12, 8, u32(2), u32(0)), p9(116, 9, u32(2), u64(0), u32(100)), p9(24, 10, u32(2), u64(0x7ff))]);
  const owner = rep[3][4] === 25 ? new DataView(rep[3].buffer, rep[3].byteOffset).getUint32(7 + 8 + 13 + 4, true) : -1;
  check("shares: the guest reads the host's file, owned by the host's identity", rtext(rep[2]) === "host" && owner === 1000, { text: rtext(rep[2]), owner });
  await new Promise((res) => setTimeout(res, 100));
  check("shares: the host session's events have /tmp paths of every origin", events.some((e) => e.origin === "guest" && e.path === "/tmp/g.txt") && events.some((e) => e.origin === "host:h1@tmp" && e.path === "/tmp/h.txt"),
    events.slice(0, 6));
  // webpod-home: a host session writes ~/.npm/x; it persists (OPFS), /tmp does not.
  const hh = hostRings();
  await wk.request({ type: "attach", id: "webpod-home", client: "h1@home", memory: hh.memory, fromEngine: hh.fromEngine, toEngine: hh.toEngine }, (m) => m.client === "h1@home");
  rep = await exchange(hh, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0)),
    p9(72, 2, u32(0), ".npm", u32(0o755), u32(0)), p9(110, 3, u32(0), u32(1), u16(1), ".npm"), p9(14, 4, u32(1), "x", u32(0o102), u32(0o644), u32(0)),
    p9(118, 5, u32(1), u64(0), u32(5), enc.encode("cache")), p9(120, 6, u32(1))]);
  check("shares: a host session writes in webpod-home", rep.map((m) => m[4]).join() === "101,105,73,111,15,119,121", rep.map((m) => [m[4], ecode(m)]));
  const det = await wk.request({ type: "detach", id: "webpod-tmp", client: "h1@tmp" }, (m) => m.client === "h1@tmp");
  const det2 = await wk.request({ type: "detach", id: "webpod-tmp", client: "h1@tmp" }, (m) => m.client === "h1@tmp");
  check("shares: detach ends a share's host session (once)", det.type === "detached" && det.id === "webpod-tmp" && det2.type === "error", [det, det2]);
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
  ({ wk, vol, devs } = await start());
  const look = (d) => exchange(d, [...hello.slice(0, 2), p9(110, 3, u32(0), u32(1), u16(2), ".npm", "x"), p9(12, 4, u32(1), u32(0)), p9(116, 5, u32(1), u64(0), u32(100))]);
  rep = await look(devs["webpod-home"]);
  check("shares: webpod-home persists across FS Workers (OPFS)", !opfs || rtext(rep[4]) === "cache", rep.map((m) => [m[4], ecode(m)]));
  rep = await exchange(devs["webpod-tmp"], [...hello.slice(0, 2), p9(110, 3, u32(0), u32(1), u16(1), "h.txt")]);
  check("shares: webpod-tmp starts empty in a new FS Worker", ecode(rep[2]) === 2, rep.map((m) => [m[4], ecode(m)]));
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
  // webpod-tmp holds at most maxBytes (default 512 MiB): past it, ENOSPC, and statfs says its size.
  const lw = startWorker();
  await lw.request({ type: "init", podId: "e2e-sh2", imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: false, shares: [{ id: "webpod-tmp", maxBytes: 256 << 10 }] }, (m) => m.type === "volumes" || m.type === "error");
  const lr = rings();
  await lw.request({ type: "attach", id: "webpod-tmp", ...lr.dev(0) }, (m) => m.type === "ready" || m.type === "error");
  const chunk = new Uint8Array(60000).fill(7);
  const writes = [0, 1, 2, 3, 4].map((i) => p9(118, 10 + i, u32(1), u64(i * chunk.length), u32(chunk.length), chunk));
  rep = await exchange(lr.dev(0), [...hello.slice(0, 2), p9(110, 3, u32(0), u32(1), u16(0)), p9(14, 4, u32(1), "big", u32(0o102), u32(0o644), u32(0)), ...writes, p9(8, 20, u32(0))]);
  const codes = rep.slice(4, 9).map((m) => (m[4] === 119 ? "ok" : ecode(m)));
  const blocks = rep[9][4] === 9 ? Number(new DataView(rep[9].buffer, rep[9].byteOffset).getBigUint64(15, true)) : -1;
  check("shares: past webpod-tmp's maxBytes a write is ENOSPC; statfs reports its size", codes.join() === "ok,ok,ok,ok,28" && blocks === 64, { codes, blocks });
  await lw.request({ type: "stop" }, (m) => m.type === "stopped");
  lw.w.terminate();
}

// A pod whose guest is attached later (docs/design/attach-guest.md): init with volumes "later" serves the 9P devices
// only; open-volumes opens the image's then, in the device layout a full pod's init has.
async function volumesLater() {
  const ids = (v) => v.devices.map((d) => d.id ?? d.serial).join();
  const init = { type: "init", podId: "e2e-later", imageUrl: "/fixture/root.img", dataSize: 64 << 20, volumes: "later", workspace: { msize: 65536, localPaths: [] }, shares: ["webpod-home", "webpod-tmp"], prefetch: false };
  const refused = startWorker();
  const restore = await refused.request({ ...init, restore: "s1" }, (m) => m.type === "volumes" || m.type === "error");
  check("volumes later: not with a restore at init", restore.type === "error" && /restore needs/.test(restore.message), restore);
  refused.w.terminate();
  const wk = startWorker();
  const vol = await wk.request(init, (m) => m.type === "volumes" || m.type === "error");
  check("volumes later: init lists the 9P devices only", vol.type === "volumes" && ids(vol) === "webpod-ws,webpod-home,webpod-tmp" && vol.dataFresh === false, vol);
  const r = rings();
  const before = await wk.request({ type: "attach", serial: "webpod-data", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
  check("volumes later: no disk before open-volumes", before.type === "error" && /no disks/.test(before.message), before);
  const opened = await wk.request({ type: "open-volumes" }, (m) => m.type === "volumes" || m.type === "error");
  check("volumes later: open-volumes lists the disks, then the 9P devices", opened.type === "volumes" && ids(opened) === "webpod-root,webpod-data,webpod-ws,webpod-home,webpod-tmp" && typeof opened.dataFresh === "boolean", opened);
  const disk = await wk.request({ type: "attach", serial: "webpod-data", ...r.dev(0) }, (m) => (m.type === "ready" && m.serial === "webpod-data") || m.type === "error");
  check("volumes later: a disk attaches once open", disk.type === "ready", disk);
  const again = await wk.request({ type: "open-volumes" }, (m) => m.type === "volumes" || m.type === "error");
  check("volumes later: open-volumes again answers the same", again.type === "volumes" && ids(again) === ids(opened), again);
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
  const none = startWorker();
  await none.request({ type: "init", podId: "e2e-later-none", imageUrl: null, workspace: { msize: 65536, localPaths: [] } }, (m) => m.type === "volumes" || m.type === "error");
  const nothing = await none.request({ type: "open-volumes" }, (m) => m.type === "volumes" || m.type === "error");
  check("volumes later: open-volumes without an image is refused", nothing.type === "error" && /no image to open/.test(nothing.message), nothing);
  none.w.terminate();
}

// A host-only pod (docs/design/host-only.md): init without an image serves the workspace and the shares only, with
// the page side of each share on a port of its own; its snapshots have no data disk.
async function hostOnly(opfs) {
  const wk = startWorker();
  const vol = await wk.request({ type: "init", podId: "e2e-ho", imageUrl: null, workspace: { msize: 65536, localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] }, (m) => m.type === "volumes" || m.type === "error");
  check("host-only: init without an image lists the 9P devices only", vol.type === "volumes" && vol.devices.map((d) => d.id ?? d.serial).join() === "webpod-ws,webpod-home,webpod-tmp" && vol.ephemeral.data === "" && vol.dataFresh === false, vol);
  // (its workspace alone tells: in memory without OPFS)
  check("host-only: a new pod's workspace is new (fresh)", vol.ephemeral.fresh === (opfs ? true : undefined), vol.ephemeral);
  const r = rings();
  const disk = await wk.request({ type: "attach", serial: "webpod-data", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
  check("host-only: a disk cannot be attached", disk.type === "error" && /no disks/.test(disk.message), disk);
  const port = (share) => {
    const { port1, port2 } = new MessageChannel();
    wk.w.postMessage({ type: "fs-port", port: port2, ...(share ? { share } : {}) }, [port2]);
    return createWorkspaceFs(port1, {});
  };
  const ws = port();
  await ws.writeFile("/workspace/a.txt", "ws");
  check("host-only: the workspace's page side", (await ws.readFile("/workspace/a.txt", "utf8")) === "ws");
  const tmp = port("webpod-tmp");
  const seen = [];
  await tmp.watch("/tmp", (evs) => seen.push(...evs), { recursive: true });
  await tmp.mkdir("/tmp/d");
  await tmp.writeFile("/tmp/d/t.txt", "tmp");
  const st = await tmp.stat("/tmp");
  await new Promise((res) => setTimeout(res, 200));
  check("host-only: a share's page side reads and writes it, root 1777", (await tmp.readFile("/tmp/d/t.txt", "utf8")) === "tmp" && (st.mode & 0o7777) === 0o1777, st);
  check("host-only: a share's page side watches it", seen.some((e) => e.type === "create" && e.path === "/tmp/d/t.txt"), seen);
  const home = port("webpod-home");
  await home.writeFile("/root/.npmrc", "x=1");
  check("host-only: webpod-home's page side", (await home.readFile("/root/.npmrc", "utf8")) === "x=1");
  const stray = new MessageChannel();
  const none = await wk.request({ type: "fs-port", port: stray.port2, share: "webpod-etc" }, (m) => m.type === "error", [stray.port2]);
  check("host-only: fs-port of a share init did not name is refused", /no share webpod-etc/.test(none.message), none);
  if (opfs) {
    const snap = await wk.request({ type: "snapshot", name: "s1" }, (m) => m.type === "snapshot" || m.type === "error");
    check("host-only: a snapshot without a data disk", snap.type === "snapshot" && snap.info?.meta?.image === "none", snap);
    await ws.writeFile("/workspace/a.txt", "changed");
    const mem = await wk.request({ type: "memory-snapshot-check", name: "s1", meta: {} }, (m) => m.type === "memory-snapshot-check" || m.type === "error");
    check("host-only: memory snapshots need the disks", mem.type === "error" && /no disks/.test(mem.message), mem);
  }
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
  if (opfs) {
    // Restored at init (as a pod restores one before it attaches), the workspace as it was.
    const again = startWorker();
    const v2 = await again.request({ type: "init", podId: "e2e-ho", imageUrl: null, workspace: { msize: 65536, localPaths: [] }, restore: "s1" }, (m) => m.type === "volumes" || m.type === "error");
    const { port1, port2 } = new MessageChannel();
    again.w.postMessage({ type: "fs-port", port: port2 }, [port2]);
    const back = await createWorkspaceFs(port1, {}).readFile("/workspace/a.txt", "utf8");
    check("host-only: its snapshot restores the workspace", v2.type === "volumes" && back === "ws", { v2, back });
    check("host-only: a workspace opened again is not new", v2.ephemeral?.fresh === false, v2.ephemeral);
    await again.request({ type: "stop" }, (m) => m.type === "stopped");
    again.w.terminate();
    // A pod with disks refuses it unless forced.
    const disks = startWorker();
    const refused = await disks.request({ type: "init", podId: "e2e-ho", imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536 }, restore: "s1" }, (m) => m.type === "volumes" || m.type === "error");
    check("host-only: a pod with disks refuses its snapshot", refused.type === "error" && /without disks/.test(refused.message), refused);
    disks.w.terminate();
  }
}

// A full origin and webpod-home: files a host process wrote past the inline limit whose objects cannot be made
// fail the share's periodic sync. It is warned about once and tried again less and less often (each try makes an object
// again: a whole file's createWritable in WebKit; it was every second, and so was its warning); with room again it
// succeeds within 10 s and says so, and the files are kept.
async function fullShare(opfs) {
  if (!opfs) return;
  const pod = `e2e-fullsh-${Date.now()}`;
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const pattern = (n, seed) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);
  const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const rdata = (m) => (m[4] === 117 ? m.subarray(11, 11 + new DataView(m.buffer, m.byteOffset).getUint32(7, true)) : new Uint8Array(0));
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const start = async (url) => {
    const wk = startWorker(url);
    await wk.request({ type: "init", podId: pod, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: false, shares: ["webpod-home"] }, (m) => m.type === "volumes" || m.type === "error");
    const memory = new SharedArrayBuffer(slot(2));
    initRing(memory, slot(0), CAP);
    initRing(memory, slot(1), CAP);
    const hs = { memory, fromEngine: slot(0), toEngine: slot(1) };
    await wk.request({ type: "attach", id: "webpod-home", client: "h@full", ...hs }, (m) => m.client === "h@full");
    await exchange(hs, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
    return { wk, hs };
  };
  const quota = (wk, armed) => wk.request({ type: "test-quota", armed, webkit: true }, (m) => m.type === "test-quota");
  const big = pattern(40000, 11);
  let { wk, hs } = await start("/test/quota-worker.js");
  await quota(wk, true);
  // One after another until one is ENOSPC: those accepted before wait for their objects (WebKit: their close).
  let accepted = 0, failed = null;
  for (let i = 0; i < 20 && !failed; i++) {
    const rep = await exchange(hs, [p9(110, 2, u32(0), u32(10 + i), u16(0)), p9(14, 3, u32(10 + i), `f${i}.bin`, u32(0o102), u32(0o644), u32(0)),
      p9(118, 4, u32(10 + i), u64(0), u32(big.length), big), p9(120, 5, u32(10 + i))]);
    if (rep.some((m) => ecode(m) !== 0)) failed = { i, rep: rep.map((m) => [m[4], ecode(m)]) };
    else accepted++;
  }
  // Once the creations under way have failed (refused at the sync's pace only, at most once a second; they take seconds
  // when the chunk cache has much to look through), the sync's tries are counted: each makes an object again.
  for (let calm = 0, n = 0; calm < 2 && n < 30; n++) {
    await sleep(1000);
    calm = (await quota(wk, true)).refused <= 1 ? calm + 1 : 0;
  }
  await sleep(8000);
  const during = await quota(wk, false);
  const tRoom = performance.now();
  const warnings = wk.logs.filter((l) => l.level === "warn" && /^webpod-home sync: /.test(l.text)).map((l) => l.text);
  check("webpod-home on a full origin: its periodic sync fails, is warned about once, tried again less often",
    warnings.length >= 1 && warnings.length <= 2 && during.refused >= 1 && during.refused <= 4, { accepted, failed, warnings, refused: during.refused });
  let again = null;
  for (let i = 0; i < 150 && !again; i++) {
    again = wk.logs.find((l) => l.level === "info" && l.text === "webpod-home sync: ok again");
    if (!again) await sleep(100);
  }
  const waited = Math.round(performance.now() - tRoom);
  check("webpod-home with room again: its sync succeeds within 10 s and says so", again && waited <= 12000, { waited });
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
  ({ wk, hs } = await start());
  const back = [];
  for (let i = 0; i < accepted; i++) {
    const rep = await exchange(hs, [p9(110, 2, u32(0), u32(10 + i), u16(1), `f${i}.bin`), p9(12, 3, u32(10 + i), u32(0)), p9(116, 4, u32(10 + i), u64(0), u32(big.length)), p9(120, 5, u32(10 + i))]);
    back.push(sameBytes(rdata(rep[2]), big));
  }
  check("webpod-home: the files accepted while the origin was full are kept once it synced", accepted >= 1 && back.every(Boolean), { accepted, back });
  timings.fullShare = { accepted, warnings: warnings.length, refused: during.refused, okAgainMs: waited };
  await exchange(hs, Array.from({ length: accepted + 1 }, (_, i) => p9(76, 6 + i, u32(0), `f${i}.bin`, u32(0))));
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
}

// A full origin and a metadata log past a power of two: WebKit charges a sync access handle's file the power of
// two above its last byte (test/quota-worker.js's capacity), so on a full origin the record that needed the next one
// failed, an unlink's too: nothing could be removed, also after a reload. With setLogReserve (WebKit's, set here in any
// browser) the log keeps room after its records while the origin has room: a host process's files, kept in the log
// until its records end just below a power of two, are all removed on a full origin, and in a new FS Worker (what a
// reload makes, the capacity its files' sizes) they stay removed and more changes are logged.
async function fullLog(opfs) {
  if (!opfs) return;
  const pod = `e2e-fulllog-${Date.now()}`;
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const quota = (wk, armed) => wk.request({ type: "test-quota", armed, webkit: true, capacity: true, logReserve: true }, (m) => m.type === "test-quota");
  // (capacity and the reserve before the share's log is opened: at its first host session)
  const start = async (armed) => {
    const wk = startWorker("/test/quota-worker.js");
    await wk.request({ type: "init", podId: pod, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: false, shares: ["webpod-home"] }, (m) => m.type === "volumes" || m.type === "error");
    await quota(wk, armed);
    const memory = new SharedArrayBuffer(slot(2));
    initRing(memory, slot(0), CAP);
    initRing(memory, slot(1), CAP);
    const hs = { memory, fromEngine: slot(0), toEngine: slot(1) };
    await wk.request({ type: "attach", id: "webpod-home", client: "h@log", ...hs }, (m) => m.client === "h@log");
    await exchange(hs, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
    return { wk, hs };
  };
  const MIB = 1 << 20;
  const small = new Uint8Array(4096).fill(0x4c);
  const records = async (wk, armed) => Math.max(0, ...(await quota(wk, armed)).logs.map((l) => l.records));
  const create = (name, data) => [p9(110, 2, u32(0), u32(10), u16(0)), p9(14, 3, u32(10), name, u32(0o102), u32(0o644), u32(0)),
    ...(data ? [p9(118, 4, u32(10), u64(0), u32(data.length), data)] : []), p9(120, 5, u32(10))];
  let { wk, hs } = await start(false);
  await exchange(hs, create("kept", small));
  // Files of 4 KiB until the records end within 24 KiB below a power of two (2 MiB at least; each file's contents are
  // logged at the next sync): their unlinks' records then pass it.
  let n = 0, end = await records(wk, false), edge = 0;
  for (let round = 0; round < 40; round++) {
    let p = 2 * MIB;
    while (p <= end) p *= 2;
    const gap = p - end;
    if (gap <= 24 << 10) { edge = p; break; }
    const k = Math.max(1, Math.floor((gap - (16 << 10)) / 4700));
    for (let i = 0; i < k; i++) await exchange(hs, create(`f${n++}`, small));
    await sleep(1300);
    end = await records(wk, false);
  }
  // A full origin: no file grows past what it holds, no new one is made.
  const before = await records(wk, true);
  const failed = [];
  for (let i = 0; i < n; i += 50) {
    const rep = await exchange(hs, Array.from({ length: Math.min(50, n - i) }, (_, j) => p9(76, 6 + j, u32(0), `f${i + j}`, u32(0))));
    rep.forEach((m, j) => ecode(m) && failed.push([i + j, ecode(m)]));
  }
  const rep = await exchange(hs, [...create("empty"), p9(76, 9, u32(0), "empty", u32(0))]);
  const after = await records(wk, true);
  check("a full origin: a host process's rm of its files works when the log's records pass a power of two",
    edge > 0 && failed.length === 0 && after > edge && rep.every((m) => ecode(m) === 0), { files: n, edge, before, after, failed: failed.slice(0, 5), failures: failed.length, rep: rep.map((m) => [m[4], ecode(m)]) });
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
  // A new FS Worker on the full origin (a reload: its log files, open, charged their sizes).
  ({ wk, hs } = await start(false));
  await quota(wk, true);
  const look = await exchange(hs, [p9(110, 2, u32(0), u32(11), u16(1), "kept"), p9(110, 3, u32(0), u32(12), u16(1), "f0"), p9(110, 4, u32(0), u32(13), u16(1), `f${n - 1}`)]);
  const more = [];
  for (let i = 0; i < 100; i++) more.push(...(await exchange(hs, [...create(`g${i}`), p9(76, 9, u32(0), `g${i}`, u32(0))])));
  check("a full origin, then a new FS Worker: the files stay removed, and creates and unlinks are logged",
    look[0][4] === 111 && ecode(look[1]) === 2 && ecode(look[2]) === 2 && more.every((m) => ecode(m) === 0), { look: look.map((m) => [m[4], ecode(m)]), failed: more.filter((m) => ecode(m)).length });
  timings.fullLog = { files: n, edge, before, after };
  await quota(wk, false);
  await wk.request({ type: "stop" }, (m) => m.type === "stopped");
  wk.w.terminate();
}

// Packs (workspace.packs, docs/design/workspace-packs.md): closed small files go into packs, by default in Chromium,
// Firefox and in WebKit through sync access handles, with packs: true in every browser. Without createWritable (iOS 18:
// test/ios18-worker.js) WebKit charges each object at least 1 MiB of the quota, a pack its bytes at most twice; files
// written again move out of the pack and back in; every file reads back, after a restart and after packs: false took
// the store back to version 1.
async function packs(opfs) {
  let pod = `e2e-packs-${Date.now()}`;
  const ua = navigator.userAgent;
  const webkit = /AppleWebKit/.test(ua) && !/Chrome\/|Chromium\//.test(ua);
  const start = async (packs, url) => {
    const wk = startWorker(url);
    const vol = await wk.request({ type: "init", podId: pod, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536, packs } }, (m) => m.type === "volumes" || m.type === "error");
    const r = rings();
    const ready = await wk.request({ type: "attach", id: "webpod-ws", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
    const ws = r.dev(0);
    const hello = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
    return { wk, ws, ok: vol.type === "volumes" && ready.type === "ready" && hello.map((m) => m[4]).join() === "101,105" };
  };
  const stop = async (wk) => {
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
  };
  const usage = async () => (await navigator.storage.estimate()).usage;
  const N = 40, size = 40000, tail = enc.encode("rewrite!");
  const data = (i) => Uint8Array.from({ length: size }, (_, k) => (k * 13 + i) & 255);
  const want = (i) => Uint8Array.from([...data(i).subarray(0, size - tail.length), ...tail]);
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const readAll = async (ws, i) => {
    const rep = await exchange(ws, [p9(110, 2, u32(0), u32(50), u16(1), `p${i}`), p9(12, 3, u32(50), u32(0)), p9(116, 4, u32(50), u64(0), u32(size + 100)), p9(120, 5, u32(50))]);
    return rep[2][4] === 117 ? rep[2].subarray(11, 11 + new DataView(rep[2].buffer, rep[2].byteOffset).getUint32(7, true)) : new Uint8Array(0);
  };
  const allBack = async (ws, f) => {
    for (let i = 0; i < N; i++) if (!sameBytes(await readAll(ws, i), f(i))) return i;
    return -1;
  };
  const podDir = async () => {
    if (!opfs) return {};
    const d = await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-ws")).getDirectoryHandle(pod);
    const names = {};
    for await (const [k, h] of d.entries()) {
      if (h.kind === "file") names[k] = (await h.getFile()).size;
      else { let n = 0; for await (const _ of h.keys()) n++; names[k + "/"] = n; }
    }
    return names;
  };
  // One request at a time, 5 ms apart, as a guest's come (in one exchange the close came before a
  // background creation began).
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const each = async (ws, msgs) => {
    const codes = [];
    for (const m of msgs) {
      codes.push(...(await exchange(ws, [m])).map(ecode));
      await sleep(5);
    }
    return codes;
  };
  const writeAll = async (ws) => {
    const codes = [];
    for (let i = 0; i < N; i++) {
      const d = data(i);
      codes.push(...(await each(ws, [p9(110, 10, u32(0), u32(20), u16(0)), p9(14, 11, u32(20), `p${i}`, u32(0o102), u32(0o644), u32(0)),
        p9(118, 12, u32(20), u64(0), u32(size / 2), d.subarray(0, size / 2)), p9(118, 13, u32(20), u64(size / 2), u32(size / 2), d.subarray(size / 2)), p9(120, 14, u32(20))])));
    }
    return codes;
  };
  const rewriteAll = async (ws) => {
    const codes = [];
    for (let i = 0; i < N; i++) {
      codes.push(...(await each(ws, [p9(110, 20, u32(0), u32(21), u16(1), `p${i}`), p9(12, 21, u32(21), u32(1)), p9(118, 22, u32(21), u64(size - tail.length), u32(tail.length), tail), p9(120, 23, u32(21))])));
    }
    return codes;
  };
  const packed = opfs;
  // As on iOS 18: 40 files of 40000 bytes as objects, then into a pack, then each written again in place.
  const ios18 = {};
  for (const p of [false, true]) {
    const s = await start(p, "/test/ios18-worker.js");
    const u = await usage();
    const codes = await writeAll(s.ws);
    const written = await usage();
    if (p) codes.push(...(await rewriteAll(s.ws)));
    await stop(s.wk);
    ios18[p ? "packs" : "objects"] = { writtenMiB: +((written - u) / (1 << 20)).toFixed(2), grownMiB: +(((await usage()) - u) / (1 << 20)).toFixed(2), ok: s.ok && codes.every((c) => c === 0) };
    pod += "-b";
  }
  check(packed && webkit ? "packs: without createWritable (iOS 18), 40 small files in a pack, written again too, cost far less quota than as objects (at least 1 MiB each)" : "packs: without createWritable, small files",
    ios18.objects.ok && ios18.packs.ok && (!packed || !webkit || (ios18.objects.grownMiB >= 30 && ios18.packs.grownMiB < 10)), ios18);
  let { wk, ws, ok } = await start(true);
  check("packs: a pod with workspace.packs boots", ok);
  let codes = await writeAll(ws);
  // (the object the switch to version 2 made of the first one goes after the next sync, at most 1 s on)
  await sleep(1500);
  const dir1 = await podDir();
  check(packed ? "packs: packs: true puts closed small files into a pack, which takes the store to version 2" : "packs: no pack without OPFS",
    codes.every((c) => c === 0) && (packed ? dir1["packs/"] === 1 && dir1["blobs/"] === 0 && dir1["meta2.a"] > 0 : !dir1["packs/"]), { dir1, codes: codes.filter(Boolean) });
  // Each written again in place: out of its pack while open, back in at its close.
  const u0 = await usage();
  codes = await rewriteAll(ws);
  const grownMiB = +(((await usage()) - u0) / (1 << 20)).toFixed(2);
  check(packed ? "packs: 40 files written again move out of the pack and back in, at most twice their bytes of the quota" : "packs: files written again",
    codes.every((c) => c === 0) && (!packed || grownMiB < 4), { grownMiB, codes: codes.filter(Boolean) });
  timings.packs = { ios18, rewriteMiB: grownMiB };
  let bad = await allBack(ws, want);
  check("packs: every file reads back", bad === -1, { bad });
  await stop(wk);
  // (a workspace in memory, without OPFS, is gone with its FS Worker)
  if (!opfs) return;
  ({ wk, ws } = await start(true));
  bad = await allBack(ws, want);
  check("packs: every file reads back in a new FS Worker", bad === -1, { bad });
  await stop(wk);
  // packs: false: back to version 1, which releases without packs read.
  ({ wk, ws } = await start(false));
  bad = await allBack(ws, want);
  const dir2 = await podDir();
  check("packs: packs: false takes the store back to version 1, every file there", bad === -1 && !dir2["packs/"] && !dir2["meta2.a"] && !dir2["meta2.b"],
    { bad, dir2 });
  await stop(wk);
  // Unset (outside WebKit; in WebKit packs: true, Linux's default being off): those files, objects of their own again,
  // move into packs in the background once the devices are quiet (a second without a request), each logged at a sync
  // and its object removed at the next. WebKit: a page's share at a time, all of these 40 in one.
  {
    ({ wk, ws } = await start(webkit ? true : undefined));
    let stats, dir3;
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      stats = await wk.request({ type: "stats" }, (m) => m.type === "stats");
      dir3 = await podDir();
      if (stats.migrated?.workspace === N && dir3["blobs/"] === 0) break;
    }
    bad = await allBack(ws, want);
    check(webkit ? "packs: in WebKit with packs on, small files with objects of their own move into packs while the devices are quiet" : "packs: by default outside WebKit, small files with objects of their own move into packs while the devices are quiet",
      bad === -1 && stats.migrated?.workspace === N && dir3["packs/"] === 1 && dir3["blobs/"] === 0, { bad, migrated: stats.migrated, dir3 });
    await stop(wk);
  }
  // workspace.packs unset: packs where WebKit writes new files through sync access handles (a large quota, as
  // Safari's and iOS's: test/big-quota-worker.js; iOS 18), in Chromium and in Firefox; none in WebKit with a small
  // quota (Linux's). A pack no file is left in goes at the next sync, the one appended to too, and the next files
  // packed start a new one: its bytes stayed until the pod's next open (148 MiB after a guest's rm -rf of nuxt's
  // node_modules).
  const defaults = webkit ? [["/dist/worker.js", false], ["/test/big-quota-worker.js", true], ["/test/ios18-worker.js", true]] : [["/dist/worker.js", true]];
  for (const [url, on] of defaults) {
    pod += "-d";
    const dflt = opfs && on;
    ({ wk, ws } = await start(undefined, url));
    codes = await writeAll(ws);
    await sleep(1500);
    const dirA = await podDir();
    codes.push(...(await each(ws, Array.from({ length: N }, (_, i) => p9(76, 30, u32(0), `p${i}`, u32(0))))));
    await sleep(1500);
    const dirB = await podDir();
    codes.push(...(await writeAll(ws)));
    await sleep(1500);
    const dirC = await podDir();
    await stop(wk);
    ({ wk, ws } = await start(undefined, url));
    bad = await allBack(ws, data);
    check(dflt ? `packs: by default here (${url}), and a pack whose files were all unlinked goes at the next sync, new files starting a new one` : `packs: none by default here (${url})`,
      codes.every((c) => c === 0) && bad === -1 &&
        (dflt ? dirA["packs/"] === 1 && dirB["packs/"] === 0 && dirC["packs/"] === 1 : !dirA["packs/"] && !dirC["packs/"]),
      { dirA, dirB, dirC, bad, codes: codes.filter(Boolean) });
    await stop(wk);
  }
}

// A pod whose data disk and snapshots went to IndexedDB at a boot where OPFS refused its sync access handles finds
// them at a later boot where OPFS works: not a blank disk in OPFS (which a boot snapshot would be restored into), nor
// no snapshots. (Where the browser lists IndexedDB's databases.)
async function idbThenOpfs(opfs) {
  if (!opfs || typeof indexedDB.databases !== "function") return;
  const podId = `e2e-idbfirst-${Date.now()}`;
  const init = { type: "init", podId, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536, localPaths: [], packs: false } };
  const start = async (url) => {
    const wk = startWorker(url);
    return { wk, vol: await wk.request(init, (m) => m.type === "volumes" || m.type === "error") };
  };
  const attachData = async (wk) => {
    const r = rings();
    await wk.request({ type: "attach", serial: "webpod-data", ...r.dev(1) }, (m) => m.type === "ready" || m.type === "error");
    return r;
  };
  const stop = async (wk) => {
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
  };
  const block = new Uint8Array(4096).fill(0x5d);
  // OPFS refused the whole boot: the disk and the snapshots in IndexedDB.
  let { wk, vol } = await start("/test/refuse-worker.js?refuseMs=600000");
  const first = vol;
  let r = await attachData(wk);
  const wrote = (await exchange(r.dev(1), [blk(1, 1, 64, 4096, block)])).map(completion)[0];
  const snap = await wk.request({ type: "snapshot", name: "in-idb" }, (m) => m.type === "snapshot" || m.type === "error");
  await stop(wk);
  const dbs = (await indexedDB.databases()).map((d) => d.name);
  // OPFS works now.
  ({ wk, vol } = await start());
  r = await attachData(wk);
  const back = (await exchange(r.dev(1), [blk(2, 0, 64, 4096)])).map(completion)[0];
  const list = await wk.request({ type: "snapshots" }, (m) => m.type === "snapshots" || m.type === "error");
  await stop(wk);
  let opfsDisk = false;
  try {
    const d = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-pods")).getDirectoryHandle(podId)).getDirectoryHandle("data");
    for await (const _ of d.keys()) opfsDisk = true;
  } catch {}
  check("a pod whose data disk and snapshots went to IndexedDB (OPFS refused) finds them once OPFS works, not a blank disk in OPFS",
    first.type === "volumes" && wrote?.status === 0 && snap.type === "snapshot" && dbs.includes(`webpod-pod-${podId}`) && dbs.includes(`webpod-snapshots-${podId}`) &&
    vol.type === "volumes" && vol.dataFresh === false && back?.status === 0 && back.data.every((b) => b === 0x5d) &&
    list.list?.some((s) => s.name === "in-idb") && !opfsDisk, { first, snap: snap.type === "error" ? snap.message : snap.type, dbs: dbs.filter((n) => n.includes(podId)), vol, back: back?.status, list: list.list, opfsDisk });
}

// The workspace's metadata log unreadable at an open (docs/design/workspace-fs.md, "A store whose log cannot be read"):
// both files of a pair reading as nothing (removed, emptied, junk, or their first record failing its CRC). A packed
// store (version 2) whose guard files (meta.a, meta.b) read so opens from its version 2 log, with a warning, every file
// there, the guard written again. A store with files in it and no log that reads (version 1's pair so, or all four files
// of a packed one) is refused (EUCLEAN), nothing in it made, changed or deleted, and opens with every file once its log
// files are back; so is one whose files are all in its log, its log's bytes gone but not its size. 0.4.3-rc.2 and before
// took each for a fresh store, deleting every object and pack in it. ?only=lostlog: this part.
async function lostLog(opfs) {
  if (!opfs) return;
  let pod;
  const start = async (packs) => {
    const wk = startWorker();
    const vol = await wk.request({ type: "init", podId: pod, imageUrl: null, workspace: { msize: 65536, localPaths: [], packs } }, (m) => m.type === "volumes" || m.type === "error");
    return { wk, vol };
  };
  // (a refused init has nothing to stop)
  const stop = async ({ wk, vol }) => {
    if (vol.type === "volumes") await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
  };
  const pageFs = (wk) => {
    const { port1, port2 } = new MessageChannel();
    wk.w.postMessage({ type: "fs-port", port: port2 }, [port2]);
    return createWorkspaceFs(port1, {});
  };
  const dir = async () => (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-ws")).getDirectoryHandle(pod);
  // Every entry in the store: a file with its size (meta.a, blobs/<n>, packs/<n>), a directory ("blobs/": 0).
  const listing = async (d, at = "") => {
    const out = {};
    for await (const [k, h] of (d ?? (await dir())).entries()) {
      if (h.kind === "file") out[at + k] = (await h.getFile()).size;
      else Object.assign(out, { [`${at}${k}/`]: 0 }, await listing(h, `${at}${k}/`));
    }
    return out;
  };
  const same = (x, y) => JSON.stringify(Object.entries(x).sort()) === JSON.stringify(Object.entries(y).sort());
  const euclean = (vol) => vol.type === "error" && /EUCLEAN: .*its metadata log cannot be read, but there is data in it/.test(vol.message);
  const bytes = async (name) => new Uint8Array(await (await (await (await dir()).getFileHandle(name)).getFile()).arrayBuffer());
  const put = async (name, data) => {
    const w = await (await (await dir()).getFileHandle(name, { create: true })).createWritable();
    await w.write(data);
    await w.close();
  };
  // How a log file comes to read as nothing.
  const lose = {
    removed: (n) => dir().then((d) => d.removeEntry(n)).catch(() => {}),
    emptied: (n) => put(n, new Uint8Array(0)),
    junk: (n) => put(n, Uint8Array.from({ length: 4096 }, (_, i) => (i * 2654435761) >>> 24)),
    "a bad CRC": async (n) => {
      const b = await bytes(n).catch(() => new Uint8Array(0));
      // (the 32-byte header, then the first record's length and CRC)
      if (b.length < 40) return;
      b[36] ^= 0xff;
      await put(n, b);
    },
  };
  // Inline (in the log), past 16 KiB (in a pack, or with packs: false an object of its own) and past 256 KiB (an object).
  const files = { "/workspace/d/inline.txt": "inline\n".repeat(100), "/workspace/big.txt": "b".repeat(300000) };
  for (let i = 0; i < 5; i++) files[`/workspace/d/small${i}.txt`] = `small ${i} `.repeat(4000);
  const write = async (wk) => {
    const fs = pageFs(wk);
    await fs.mkdir("/workspace/d");
    for (const [p, s] of Object.entries(files)) await fs.writeFile(p, s);
    await fs.sync();
  };
  // The files that do not read back as written.
  const lost = async (wk) => {
    const fs = pageFs(wk);
    const out = [];
    for (const [p, s] of Object.entries(files)) if ((await fs.readFile(p, "utf8").catch((e) => e.code)) !== s) out.push(p);
    return out;
  };
  const warned = (wk) => wk.logs.some((l) => /could not be read: opened from its version 2 log/.test(l.text ?? ""));
  // `names` lost one way (`how`): the open is refused and changes nothing in the store; with them put back it opens, every
  // file there.
  const refused = async (what, packs, names, how) => {
    const saved = {};
    for (const n of names) saved[n] = await bytes(n).catch(() => null);
    for (const n of names) await lose[how](n);
    const before = await listing();
    const s = await start(packs);
    const after = await listing();
    await stop(s);
    for (const [n, b] of Object.entries(saved)) if (b) await put(n, b);
    const t = await start(packs);
    const gone = t.vol.type === "volumes" ? await lost(t.wk) : null;
    await stop(t);
    const changed = Object.keys({ ...before, ...after }).filter((k) => before[k] !== after[k]);
    check(`${what} read as nothing (${how}): refused (EUCLEAN), nothing in the store made, changed or deleted; every file there once they are back`,
      Object.keys(before).some((k) => /^(blobs|packs)\/./.test(k)) && euclean(s.vol) && changed.length === 0 && gone?.length === 0,
      { vol: s.vol, changed: Object.fromEntries(changed.map((k) => [k, [before[k], after[k]]])), gone, back: t.vol.type === "volumes" ? "" : t.vol, before });
  };

  // A new store with the files: packed (version 2: the small files in a pack, the big one an object), or version 1
  // (packs: false: each file past 16 KiB an object of its own).
  let made = 0;
  const make = async (packs) => {
    pod = `e2e-lostlog-${packs ? "v2" : "v1"}-${Date.now()}-${made++}`;
    const s = await start(packs);
    await write(s.wk);
    await stop(s);
    return listing();
  };

  for (const how of Object.keys(lose)) {
    const written = await make(true);
    const packed = written["meta2.a"] > 0 && Object.keys(written).some((k) => /^packs\/./.test(k));
    for (const n of ["meta.a", "meta.b"]) await lose[how](n);
    const s = await start(true);
    const gone = s.vol.type === "volumes" ? await lost(s.wk) : null;
    const said = warned(s.wk);
    await stop(s);
    // (the guard written again: the next open is a packed store's, as before)
    const t = await start(true);
    const again = t.vol.type === "volumes" ? await lost(t.wk) : null;
    const saidAgain = warned(t.wk);
    await stop(t);
    check(`a packed store whose guard files (meta.a, meta.b) read as nothing (${how}) opens from its version 2 log, with a warning, every file there, the guard written again`,
      packed && gone?.length === 0 && said && again?.length === 0 && !saidAgain,
      { vol: s.vol.type === "volumes" ? "" : s.vol, gone, said, again, saidAgain, written, after: await listing() });
  }
  for (const how of Object.keys(lose)) {
    await make(true);
    await refused("a packed store whose four log files (meta.a, meta.b, meta2.a, meta2.b)", true, ["meta.a", "meta.b", "meta2.a", "meta2.b"], how);
  }
  for (const how of Object.keys(lose)) {
    await make(false);
    await refused("a version 1 store (packs: false) whose log files (meta.a, meta.b)", false, ["meta.a", "meta.b"], how);
  }
  // A store whose files are all in its log (small files: no object, no pack), its log's bytes gone but not its size:
  // refused the same, and without its blobs/ too, nothing made in it.
  if (typeof FileSystemFileHandle.prototype.createWritable !== "function") return;
  pod = `e2e-lostlog-inline-${Date.now()}`;
  let t = await start(false);
  const tfs = pageFs(t.wk);
  for (let i = 0; i < 3; i++) await tfs.writeFile(`/workspace/t${i}.txt`, `inline ${i}`);
  await tfs.sync();
  await stop(t);
  const sizeOf = async (n) => (await (await (await dir()).getFileHandle(n)).getFile()).size;
  const active = (await sizeOf("meta.a")) > 0 ? "meta.a" : "meta.b";
  const size = await sizeOf(active);
  const zero = await (await (await dir()).getFileHandle(active)).createWritable({ keepExistingData: true });
  await zero.write({ type: "write", position: 0, data: new Uint8Array(Math.min(size, 65536)) });
  await zero.close();
  const zeroed = await listing();
  t = await start(false);
  const left = await listing();
  await stop(t);
  check("a store whose files are all in its log, its log's bytes gone but not its size, is refused (EUCLEAN), its directory as it was", euclean(t.vol) && same(zeroed, left) && left[active] === size, { vol: t.vol, active, size, zeroed, left });
  await (await dir()).removeEntry("blobs", { recursive: true });
  const bare = await listing();
  t = await start(false);
  const still = await listing();
  await stop(t);
  check("... and without its blobs/, refused the same, nothing made in it", euclean(t.vol) && same(bare, still) && !("blobs/" in still), { vol: t.vol, bare, still });
}

// Sync access handles refused for a while from the FS Worker's start (Safari under load, or while the page that held
// the pod's files goes): a pod whose data disk and workspace are in OPFS is not taken for a new one. Its probe is tried
// again; a refusal that lasts fails init, saying so, rather than a fresh disk in IndexedDB.
async function refusedHandles(opfs) {
  if (!opfs) return;
  const podId = `e2e-refused-${Date.now()}`;
  const init = { type: "init", podId, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536, localPaths: [], packs: false } };
  const start = async (url) => {
    const wk = startWorker(url);
    const t0 = performance.now();
    const vol = await wk.request(init, (m) => m.type === "volumes" || m.type === "error");
    return { wk, vol, ms: Math.round(performance.now() - t0) };
  };
  const attachData = async (wk) => {
    const r = rings();
    await wk.request({ type: "attach", serial: "webpod-data", ...r.dev(1) }, (m) => m.type === "ready" || m.type === "error");
    return r;
  };
  const pageFs = (wk) => {
    const { port1, port2 } = new MessageChannel();
    wk.w.postMessage({ type: "fs-port", port: port2 }, [port2]);
    return createWorkspaceFs(port1, {});
  };
  const stop = async (wk) => {
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
  };
  const block = new Uint8Array(4096).fill(0x3c);
  let { wk } = await start();
  let r = await attachData(wk);
  const wrote = (await exchange(r.dev(1), [blk(1, 1, 64, 4096, block)])).map(completion);
  await pageFs(wk).writeFile("/workspace/kept.txt", "kept");
  await stop(wk);
  // Refused for a second: the probe is tried again, and the pod opens with its disk and its workspace.
  let vol, ms, back = null, file = null;
  ({ wk, vol, ms } = await start("/test/refuse-worker.js?refuseMs=1000"));
  if (vol.type === "volumes") {
    r = await attachData(wk);
    back = (await exchange(r.dev(1), [blk(2, 0, 64, 4096)])).map(completion)[0];
    file = await pageFs(wk).readFile("/workspace/kept.txt", "utf8").catch((e) => e.code);
    await stop(wk);
  } else wk.w.terminate();
  check("sync access handles refused for a second: the pod's data disk and workspace in OPFS open, not new ones",
    wrote[0]?.status === 0 && vol.type === "volumes" && vol.dataFresh === false && vol.ephemeral?.data === "" && vol.ephemeral?.workspace === "" &&
    back?.status === 0 && back.data.every((b) => b === 0x3c) && file === "kept", { vol, ms, back: back?.status, file });
  // Refused for longer: init fails, saying why, and no disk was made in IndexedDB.
  ({ wk, vol, ms } = await start("/test/refuse-worker.js?refuseMs=60000"));
  wk.w.terminate();
  const idb = typeof indexedDB.databases === "function" && (await indexedDB.databases()).some((d) => d.name === `webpod-pod-${podId}`);
  check("sync access handles refused for good: init fails, saying the data disk is in OPFS (no fresh disk in IndexedDB)",
    vol.type === "error" && /its data disk is in OPFS, which refused its sync access handles/.test(vol.message) && !idb, { vol, ms, idb });
}

// The metadata logs' sync access handles closed under the FS Worker (as WebKit closes a handle it invalidates): the
// next change opens its log file again and goes through. A file gone meanwhile (the site's data deleted) is not made
// again: the change is refused (EIO), and what failed is logged once.
async function closedLogHandles(opfs) {
  if (!opfs) return;
  const id = `e2e-closedlog-${Date.now()}`;
  const start = async (url) => {
    const w = startWorker(url);
    return { wk: w, vol: await w.request({ type: "init", podId: id, imageUrl: null, workspace: { msize: 65536, localPaths: [], packs: false } }, (m) => m.type === "volumes" || m.type === "error") };
  };
  const pageFs = (wk) => {
    const { port1, port2 } = new MessageChannel();
    wk.w.postMessage({ type: "fs-port", port: port2 }, [port2]);
    return createWorkspaceFs(port1, {});
  };
  const stop = async (wk) => {
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
  };
  const closeLogs = (wk) => wk.request({ type: "t79-close-logs" }, (m) => m.type === "t79-closed");
  let { wk } = await start("/test/close-worker.js");
  let fs = pageFs(wk);
  await fs.writeFile("/workspace/a.txt", "a");
  await fs.sync();
  const closed = (await closeLogs(wk)).closed;
  const made = await fs.mkdir("/workspace/d").then(() => "ok", (e) => e.code);
  await fs.writeFile("/workspace/d/b.txt", "b");
  await fs.sync();
  await stop(wk);
  ({ wk } = await start());
  fs = pageFs(wk);
  const back = [await fs.readFile("/workspace/a.txt", "utf8").catch((e) => e.code), await fs.readFile("/workspace/d/b.txt", "utf8").catch((e) => e.code)];
  await stop(wk);
  check("a metadata log's sync access handle closed under the FS Worker: the next change opens the file again and goes through",
    closed > 0 && made === "ok" && back.join() === "a,b", { closed, made, back });
  // Closed, and the log files gone too.
  ({ wk } = await start("/test/close-worker.js"));
  fs = pageFs(wk);
  await fs.writeFile("/workspace/c.txt", "c");
  await fs.sync();
  await closeLogs(wk);
  const dir = await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-ws")).getDirectoryHandle(id);
  for (const f of ["meta.a", "meta.b"]) await dir.removeEntry(f).catch(() => {});
  const refused = [];
  for (const p of ["/workspace/e", "/workspace/f"]) refused.push(await fs.mkdir(p).then(() => "ok", (e) => e.code));
  const names = [];
  for await (const k of dir.keys()) names.push(k);
  const failed = () => wk.logs.filter((l) => l.level === "warn" && /a metadata log write failed \(.*\): the change was refused \(EIO\)/.test(l.text ?? ""));
  for (let i = 0; i < 30 && !failed().length; i++) await new Promise((res) => setTimeout(res, 100));
  await new Promise((res) => setTimeout(res, 1200));
  const texts = failed().map((l) => l.text);
  wk.w.terminate();
  check("... and its files gone too: the changes are refused (EIO), the files are not made again, and what failed is logged once a text",
    refused.join() === "EIO,EIO" && !names.includes("meta.a") && !names.includes("meta.b") && texts.length >= 1 && new Set(texts).size === texts.length, { refused, names, texts });
}

// A pod's page going into the back/forward cache: its FS Worker stops at once (a quick stop, whose done word the page
// spins on, as the SDK's DeviceWorker.stopNow) and lets go of the pod's lock and stores, so another page's FS Worker
// that asked for them meanwhile opens them (an open waits a while for a held lock: HELD_WAIT_MS). One that holds them
// and answers is already open; one that holds them and does not answer (a frozen page's) is said to be so.
async function pageCached(opfs) {
  if (!opfs) return;
  const podId = `e2e-bfcache-${Date.now()}`;
  const init = { type: "init", podId, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536, localPaths: [], packs: false } };
  const start = () => {
    const wk = startWorker();
    const t0 = performance.now();
    return { wk, vol: wk.request(init, (m) => m.type === "volumes" || m.type === "error").then((v) => ({ ...v, ms: Math.round(performance.now() - t0) })) };
  };
  const pageFs = (wk) => {
    const { port1, port2 } = new MessageChannel();
    wk.w.postMessage({ type: "fs-port", port: port2 }, [port2]);
    return createWorkspaceFs(port1, {});
  };
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const a = start();
  const va = await a.vol;
  await pageFs(a.wk).writeFile("/workspace/kept.txt", "kept");
  // B asks for the pod while A holds it; A's page goes into the back/forward cache half a second later.
  const b = start();
  await sleep(500);
  // As the SDK's DeviceWorker.stopNow: spinning (the page's event loop does not run again before it is frozen) until
  // its ring waits are settled, then a little more for its stop (which WebKit does not get to: part of it is done on
  // the page's thread there), then terminated.
  const word = new Int32Array(new SharedArrayBuffer(8));
  const spin = (i, ms) => {
    for (const end = performance.now() + ms; Atomics.load(word, i) === 0 && performance.now() < end; );
    return Atomics.load(word, i);
  };
  const t0 = performance.now();
  a.wk.w.postMessage({ type: "stop", quick: true, done: word.buffer });
  const settled = spin(0, 1000), stopped = spin(1, 150);
  const stopMs = Math.round(performance.now() - t0);
  a.wk.w.terminate();
  const vb = await b.vol;
  const kept = vb.type === "volumes" ? await pageFs(b.wk).readFile("/workspace/kept.txt", "utf8").catch((e) => e.code) : null;
  check("a page going into the back/forward cache: its FS Worker's ring waits are settled at once, it is terminated, and another page's that waited for the pod's lock opens the pod with what was written",
    va.type === "volumes" && settled === 1 && vb.type === "volumes" && vb.ephemeral?.data === "" && vb.ephemeral?.workspace === "" && kept === "kept", { va: va.type, settled, stopped, stopMs, vb, kept });
  timings.pageCached = { settled, stopped, stopMs, openMs: vb.ms };
  // C while B holds the pod and answers: after the wait, already open.
  const c = start();
  const vc = await c.vol;
  c.wk.w.terminate();
  check("... a third while that one holds it (and answers on the pod's channel): after the wait, already open",
    vc.type === "error" && /is already open in another tab or worker/.test(vc.message) && !/does not answer/.test(vc.message) && vc.ms >= 2900, vc);
  await b.wk.request({ type: "stop" }, (m) => m.type === "stopped");
  b.wk.w.terminate();
  // Held by one that does not answer (a frozen page's): here this page holds the pod's lock, and no FS Worker answers.
  let release;
  await new Promise((granted) => navigator.locks.request(`webpod:pod:${podId}`, () => (granted(), new Promise((r) => (release = r)))));
  const d = start();
  const vd = await d.vol;
  d.wk.w.terminate();
  release();
  check("... held by one that does not answer: the error says a page in the back/forward cache or a frozen tab may hold it",
    vd.type === "error" && /is already open in another tab or worker, which does not answer: a page in the back\/forward cache or a frozen tab may hold it/.test(vd.message), vd);
}

// A pack mostly garbage is compacted in the session, the one appended to too: A's files, then B's, go into
// one pack; once A's are unlinked, B's move into a new one at the periodic syncs after (4 MiB at most at each), and
// the old one goes once the log has them there. Until then a pack with a file left in it kept all its garbage: after a
// guest's rm -rf of nuxt's node_modules, a 64 MiB pack whose last files were another project's.
async function lastPack(opfs) {
  if (!opfs) return;
  const pod = `e2e-lastpack-${Date.now()}`;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const start = async () => {
    const wk = startWorker();
    const vol = await wk.request({ type: "init", podId: pod, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536, packs: true } }, (m) => m.type === "volumes" || m.type === "error");
    const r = rings();
    const ready = await wk.request({ type: "attach", id: "webpod-ws", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
    const ws = r.dev(0);
    const hello = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
    return { wk, ws, ok: vol.type === "volumes" && ready.type === "ready" && hello.map((m) => m[4]).join() === "101,105" };
  };
  const stop = async (wk) => {
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
  };
  const A = Number(new URLSearchParams(location.search).get("a") ?? 200), B = Number(new URLSearchParams(location.search).get("b") ?? 50), size = 40000;
  const data = (name) => Uint8Array.from({ length: size }, (_, k) => (k * 7 + name.length * 13 + name.charCodeAt(name.length - 1)) & 255);
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const names = (p, n) => Array.from({ length: n }, (_, i) => p + i);
  // Ten files at a time, each walked, created, written whole and closed.
  const writeFiles = async (ws, list) => {
    const codes = [];
    for (let i = 0; i < list.length; i += 10) {
      const msgs = list.slice(i, i + 10).flatMap((name, k) => [p9(110, 40 * k + 1, u32(0), u32(100 + k), u16(0)),
        p9(14, 40 * k + 2, u32(100 + k), name, u32(0o102), u32(0o644), u32(0)), p9(118, 40 * k + 3, u32(100 + k), u64(0), u32(size), data(name)), p9(120, 40 * k + 4, u32(100 + k))]);
      codes.push(...(await exchange(ws, msgs)).map(ecode));
    }
    return codes;
  };
  const unlinkFiles = async (ws, list) => {
    const codes = [];
    for (let i = 0; i < list.length; i += 20) codes.push(...(await exchange(ws, list.slice(i, i + 20).map((name, k) => p9(76, 200 + k, u32(0), name, u32(0))))).map(ecode));
    return codes;
  };
  const readFile = async (ws, name) => {
    const rep = await exchange(ws, [p9(110, 2, u32(0), u32(50), u16(1), name), p9(12, 3, u32(50), u32(0)), p9(116, 4, u32(50), u64(0), u32(size + 100)), p9(120, 5, u32(50))]);
    return rep[2][4] === 117 ? rep[2].subarray(11, 11 + new DataView(rep[2].buffer, rep[2].byteOffset).getUint32(7, true)) : new Uint8Array(0);
  };
  const packFiles = async () => {
    const d = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-ws")).getDirectoryHandle(pod)).getDirectoryHandle("packs");
    const out = {};
    // (a pack removed while listed: gone)
    for await (const [k, h] of d.entries()) out[k] = await h.getFile().then((f) => f.size, (e) => (e.name === "NotFoundError" ? undefined : Promise.reject(e)));
    for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
    return out;
  };
  const mib = (n) => +(n / (1 << 20)).toFixed(2);
  let { wk, ws, ok } = await start();
  const a = names("a", A), b = names("b", B);
  let codes = [...(await writeFiles(ws, a)), ...(await writeFiles(ws, b))];
  await sleep(1500);
  const before = await packFiles();
  codes.push(...(await unlinkFiles(ws, a)));
  // Until a single pack is left, not pack 1: a getattr of one of B's files every 10 ms meanwhile, how long each took.
  const t0 = performance.now();
  let after = before, slowest = 0, n = 0;
  for (let i = 0; i < 1500; i++) {
    const t = performance.now();
    await exchange(ws, [p9(110, 6, u32(0), u32(60), u16(1), b[i % B]), p9(24, 7, u32(60), u64(0x7ff)), p9(120, 8, u32(60))]);
    slowest = Math.max(slowest, performance.now() - t);
    n++;
    if (i % 10 === 9) {
      after = await packFiles();
      if (Object.keys(after).length === 1 && !("1" in after)) break;
    }
    await sleep(10);
  }
  const compactedMs = Math.round(performance.now() - t0);
  // A new file goes into the new pack.
  codes.push(...(await writeFiles(ws, ["c0"])));
  await sleep(1500);
  const last = await packFiles();
  await stop(wk);
  ({ wk, ws } = await start());
  let bad = -1;
  for (const [i, name] of [...b, "c0"].entries()) if (!sameBytes(await readFile(ws, name), data(name))) { bad = i; break; }
  await stop(wk);
  const total = (o) => Object.values(o).reduce((x, y) => x + y, 0);
  timings.lastPack = { files: [A, B], beforeMiB: mib(total(before)), afterMiB: mib(total(after)), compactedMs, getattrs: n, slowestGetattrMs: Math.round(slowest) };
  const one = Object.keys(last).length === 1 && !("1" in last);
  check("packs: a pack mostly garbage, the one appended to, is compacted in the session: its files move into a new one, which new files go into, and it goes",
    ok && codes.every((c) => c === 0) && bad === -1 && Object.keys(before).length === 1 && one && total(last) < total(before) / 2,
    { before, after, last, bad, codes: codes.filter(Boolean), ...timings.lastPack });
}

// A page gone at once 250 ms after npm's last files were written and closed, before the FS Worker's first sync of
// every second (1 s after its start): the sync of the closed files shortly after the changes stop logged them, and each
// is there with its bytes after the reload. Before it such a file read back as its creation logged it, empty (a
// pkill -9 of the browser: files written up to 0.8 s before). With objects (packs: false) and with packs.
// ?only=quietcrash&rounds=<n>: more rounds; &after=<ms>: the page gone that long after the writes instead.
async function quietCrash(opfs) {
  if (!opfs) return;
  const q = new URLSearchParams(location.search);
  const rounds = Number(q.get("rounds") ?? 3), after = Number(q.get("after") ?? 250);
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  let tag = 1000;
  const T = () => (tag = ((tag + 1) & 0x3fff) + 1000);
  const bytes = (name, n) => Uint8Array.from({ length: n }, (_, k) => (k * 11 + name.length * 5 + name.charCodeAt(name.length - 1)) & 255);
  // inline, past the inline limit (an object, or a pack), and larger
  const size = (k) => [1500 + k * 100, 20000 + k * 300, 60000][k % 3];
  for (const packs of [false, true]) {
    const pod = `e2e-quietcrash-${packs ? "packs" : "objects"}-${Date.now()}`;
    const start = async () => {
      const wk = startWorker();
      const vol = await wk.request({ type: "init", podId: pod, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536, packs } }, (m) => m.type === "volumes" || m.type === "error");
      const r = rings();
      const ready = await wk.request({ type: "attach", id: "webpod-ws", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
      const ws = r.dev(0);
      const hello = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
      return { wk, ws, ok: vol.type === "volumes" && ready.type === "ready" && hello.map((m) => m[4]).join() === "101,105" };
    };
    const ok = (rep) => rep.every((m) => ecode(m) === 0);
    const bad = [];
    const timed = [];
    for (let round = 0; round < rounds; round++) {
      const dir = `r${round}`, names = Array.from({ length: 30 }, (_, k) => `f${k}.js`);
      let { wk, ws, ok: s1 } = await start();
      const t0 = performance.now();
      let steps = s1 && ok(await exchange(ws, [p9(72, T(), u32(0), dir, u32(0o755), u32(0))]));
      // each file walked to, created, written whole and closed, as npm extracts a package
      for (const [k, name] of names.entries()) {
        const data = bytes(name, size(k));
        steps &&= ok(await exchange(ws, [p9(110, T(), u32(0), u32(41), u16(1), dir), p9(14, T(), u32(41), name, u32(0o1102), u32(0o644), u32(0)), p9(118, T(), u32(41), u64(0), u32(data.length), data), p9(120, T(), u32(41))]));
      }
      timed.push(Math.round(performance.now() - t0));
      await sleep(after);
      wk.w.terminate();
      await sleep(50);
      let s2;
      ({ wk, ws, ok: s2 } = await start());
      const got = [];
      for (const [k, name] of names.entries()) {
        const rep = await exchange(ws, [p9(110, T(), u32(0), u32(45), u16(2), dir, name), p9(24, T(), u32(45), u64(0x7ff)), p9(12, T(), u32(45), u32(0)), p9(116, T(), u32(45), u64(0), u32(65000)), p9(120, T(), u32(45))]);
        const [ga, rd] = [rep[1], rep[3]];
        const n = ga?.[4] === 25 ? Number(new DataView(ga.buffer, ga.byteOffset).getBigUint64(56, true)) : -1;
        const data = rd?.[4] === 117 ? rd.subarray(11, 11 + new DataView(rd.buffer, rd.byteOffset).getUint32(7, true)) : null;
        const want = bytes(name, size(k));
        if (n !== want.length || !data || data.length !== want.length || !data.every((x, j) => x === want[j])) got.push({ name, size: n, want: want.length });
      }
      await wk.request({ type: "stop" }, (m) => m.type === "stopped");
      wk.w.terminate();
      if (!steps || !s2 || got.length) bad.push({ round, steps, s2, wrong: got.length, first: got.slice(0, 3) });
    }
    check(`a page gone at once ${after} ms after npm's files were written and closed: each one is there with its bytes (${packs ? "packs" : "objects"})`, bad.length === 0, { rounds, writeMs: timed, bad });
  }
}

// A page gone at once 0 and 50 ms after npm's files were written and closed (before the sync of the closed files,
// 100 ms after the changes stop), one more file half written and still open: every file is whole or not there, none
// empty or partial (a new file's creation is logged with its bytes: docs/design/workspace-fs.md, "New files whole or
// absent"). Before 0.5 each was there as its creation logged it, empty. With objects (packs: false) and with packs.
// ?only=wholeorabsent&rounds=<n>: more rounds.
async function wholeOrAbsent(opfs) {
  if (!opfs) return;
  const rounds = Number(new URLSearchParams(location.search).get("rounds") ?? 2);
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const ok = (rep) => rep.length > 0 && rep.every((m) => ecode(m) === 0);
  let tag = 5000;
  const T = () => (tag = ((tag + 1) & 0x3fff) + 5000);
  const bytes = (name, n) => Uint8Array.from({ length: n }, (_, k) => (k * 17 + name.length * 3 + name.charCodeAt(name.length - 1)) & 255);
  // inline, past the inline limit (an object, or a pack), past a pack's limit (an object)
  const size = (k) => [1500 + k * 100, 20000 + k * 300, 300000][k % 3];
  const write = async (ws, fid, data) => {
    let done = true;
    for (let off = 0; off < data.length; off += 60000) {
      const chunk = data.subarray(off, Math.min(data.length, off + 60000));
      done &&= ok(await exchange(ws, [p9(118, T(), u32(fid), u64(off), u32(chunk.length), chunk)]));
    }
    return done;
  };
  const read = async (ws, fid, n) => {
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const [rd] = await exchange(ws, [p9(116, T(), u32(fid), u64(off), u32(Math.min(65000, n - off)))]);
      const len = rd?.[4] === 117 ? new DataView(rd.buffer, rd.byteOffset).getUint32(7, true) : 0;
      if (!len) break;
      out.set(rd.subarray(11, 11 + len), off);
      off += len;
    }
    return out.subarray(0, off);
  };
  for (const packs of [false, true]) {
    const pod = `e2e-wholeorabsent-${packs ? "packs" : "objects"}-${Date.now()}`;
    const start = async () => {
      const wk = startWorker();
      const vol = await wk.request({ type: "init", podId: pod, imageUrl: null, workspace: { msize: 65536, localPaths: [], packs } }, (m) => m.type === "volumes" || m.type === "error");
      const r = rings();
      const ready = await wk.request({ type: "attach", id: "webpod-ws", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
      const ws = r.dev(0);
      const hello = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
      return { wk, ws, ok: vol.type === "volumes" && ready.type === "ready" && hello.map((m) => m[4]).join() === "101,105" };
    };
    const bad = [], there = [];
    for (let round = 0; round < rounds; round++) {
      for (const after of [0, 50]) {
        const dir = `r${round}-${after}`, names = Array.from({ length: 24 }, (_, k) => `f${k}.js`);
        let { wk, ws, ok: s1 } = await start();
        let steps = s1 && ok(await exchange(ws, [p9(72, T(), u32(0), dir, u32(0o755), u32(0))]));
        // each file walked to, created (O_RDWR | O_CREAT | O_TRUNC), written whole and closed, as npm extracts a package
        for (const [k, name] of names.entries()) {
          steps &&= ok(await exchange(ws, [p9(110, T(), u32(0), u32(41), u16(1), dir), p9(14, T(), u32(41), name, u32(0o1102), u32(0o644), u32(0))]));
          steps &&= await write(ws, 41, bytes(name, size(k)));
          steps &&= ok(await exchange(ws, [p9(120, T(), u32(41))]));
        }
        // one more, half written, open
        steps &&= ok(await exchange(ws, [p9(110, T(), u32(0), u32(42), u16(1), dir), p9(14, T(), u32(42), "open.log", u32(0o1102), u32(0o644), u32(0))]));
        steps &&= await write(ws, 42, bytes("open.log", 300000).subarray(0, 120000));
        await sleep(after);
        wk.w.terminate();
        await sleep(50);
        let s2;
        ({ wk, ws, ok: s2 } = await start());
        const wrong = [];
        let present = 0;
        for (const [k, name] of [...names.entries(), [-1, "open.log"]]) {
          const [walk] = await exchange(ws, [p9(110, T(), u32(0), u32(45), u16(2), dir, name)]);
          if (walk?.[4] !== 111 || new DataView(walk.buffer, walk.byteOffset).getUint16(7, true) !== 2) continue;
          present++;
          const [ga, lo] = await exchange(ws, [p9(24, T(), u32(45), u64(0x7ff)), p9(12, T(), u32(45), u32(0))]);
          const n = ga?.[4] === 25 ? Number(new DataView(ga.buffer, ga.byteOffset).getBigUint64(56, true)) : -1;
          const got = lo?.[4] === 13 && n >= 0 ? await read(ws, 45, n) : null;
          await exchange(ws, [p9(120, T(), u32(45))]);
          const want = k < 0 ? null : bytes(name, size(k));
          if (!want || !got || n !== want.length || got.length !== want.length || !got.every((x, j) => x === want[j])) wrong.push({ name, size: n, want: want?.length ?? "absent" });
        }
        await wk.request({ type: "stop" }, (m) => m.type === "stopped");
        wk.w.terminate();
        there.push(`${after} ms: ${present}/${names.length + 1}`);
        if (!steps || !s2 || wrong.length) bad.push({ round, after, steps, s2, wrong: wrong.length, first: wrong.slice(0, 3) });
      }
    }
    check(`a page gone at once 0 and 50 ms after npm's files were written and closed, one more half written and open: each file whole or not there, none empty or partial (${packs ? "packs" : "objects"})`, bad.length === 0, { rounds, there, bad });
  }
}

// The guest's sync(2) or syncfs(2) (a Tfsync on the root's fid with bit 0x2 in its datasync word, as the guest kernel's
// v9fs sends it: docs/design/workspace-fs.md), the page gone at once after its reply: every file there and whole, the
// closed ones and one still open, with objects (packs: false) and with packs. Before, a guest's sync sent nothing, and
// such files were there only after the FS Worker's own next sync. ?only=syncfscrash&rounds=<n>: this part.
async function syncfsCrash(opfs) {
  if (!opfs) return;
  const rounds = Number(new URLSearchParams(location.search).get("rounds") ?? 2);
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const ok = (rep) => rep.length > 0 && rep.every((m) => ecode(m) === 0);
  let tag = 7000;
  const T = () => (tag = ((tag + 1) & 0x3fff) + 7000);
  const bytes = (name, n) => Uint8Array.from({ length: n }, (_, k) => (k * 13 + name.length * 7 + name.charCodeAt(name.length - 1)) & 255);
  // inline, past the inline limit (an object, or a pack), past a pack's limit (an object)
  const size = (k) => [1500 + k * 100, 20000 + k * 300, 300000][k % 3];
  const write = async (ws, fid, data) => {
    let done = true;
    for (let off = 0; off < data.length; off += 60000) {
      const chunk = data.subarray(off, Math.min(data.length, off + 60000));
      done &&= ok(await exchange(ws, [p9(118, T(), u32(fid), u64(off), u32(chunk.length), chunk)]));
    }
    return done;
  };
  const read = async (ws, fid, n) => {
    const out = new Uint8Array(n);
    let off = 0;
    while (off < n) {
      const [rd] = await exchange(ws, [p9(116, T(), u32(fid), u64(off), u32(Math.min(65000, n - off)))]);
      const len = rd?.[4] === 117 ? new DataView(rd.buffer, rd.byteOffset).getUint32(7, true) : 0;
      if (!len) break;
      out.set(rd.subarray(11, 11 + len), off);
      off += len;
    }
    return out.subarray(0, off);
  };
  for (const packs of [false, true]) {
    const pod = `e2e-syncfscrash-${packs ? "packs" : "objects"}-${Date.now()}`;
    const start = async () => {
      const wk = startWorker();
      const vol = await wk.request({ type: "init", podId: pod, imageUrl: null, workspace: { msize: 65536, localPaths: [], packs } }, (m) => m.type === "volumes" || m.type === "error");
      const r = rings();
      const ready = await wk.request({ type: "attach", id: "webpod-ws", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
      const ws = r.dev(0);
      const hello = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
      return { wk, ws, ok: vol.type === "volumes" && ready.type === "ready" && hello.map((m) => m[4]).join() === "101,105" };
    };
    const bad = [], syncMs = [], idleMs = [];
    for (let round = 0; round < rounds; round++) {
      const dir = `r${round}`, names = Array.from({ length: 24 }, (_, k) => `f${k}.js`);
      const open = bytes("open.log", 120000);
      let { wk, ws, ok: s1 } = await start();
      let steps = s1 && ok(await exchange(ws, [p9(72, T(), u32(0), dir, u32(0o755), u32(0))]));
      for (const [k, name] of names.entries()) {
        steps &&= ok(await exchange(ws, [p9(110, T(), u32(0), u32(41), u16(1), dir), p9(14, T(), u32(41), name, u32(0o1102), u32(0o644), u32(0))]));
        steps &&= await write(ws, 41, bytes(name, size(k)));
        steps &&= ok(await exchange(ws, [p9(120, T(), u32(41))]));
      }
      steps &&= ok(await exchange(ws, [p9(110, T(), u32(0), u32(42), u16(1), dir), p9(14, T(), u32(42), "open.log", u32(0o1102), u32(0o644), u32(0))]));
      steps &&= await write(ws, 42, open);
      const t0 = performance.now();
      const synced = ok(await exchange(ws, [p9(50, T(), u32(0), u32(2))]));
      syncMs.push(Math.round((performance.now() - t0) * 10) / 10);
      // and one with nothing left to sync
      const t1 = performance.now();
      const again = ok(await exchange(ws, [p9(50, T(), u32(0), u32(2))]));
      idleMs.push(Math.round((performance.now() - t1) * 10) / 10);
      wk.w.terminate();
      await sleep(50);
      let s2;
      ({ wk, ws, ok: s2 } = await start());
      const wrong = [];
      for (const [k, name] of [...names.entries(), [-1, "open.log"]]) {
        const want = k < 0 ? open : bytes(name, size(k));
        const [walk] = await exchange(ws, [p9(110, T(), u32(0), u32(45), u16(2), dir, name)]);
        if (walk?.[4] !== 111 || new DataView(walk.buffer, walk.byteOffset).getUint16(7, true) !== 2) {
          wrong.push({ name, size: "absent", want: want.length });
          continue;
        }
        const [ga, lo] = await exchange(ws, [p9(24, T(), u32(45), u64(0x7ff)), p9(12, T(), u32(45), u32(0))]);
        const n = ga?.[4] === 25 ? Number(new DataView(ga.buffer, ga.byteOffset).getBigUint64(56, true)) : -1;
        const got = lo?.[4] === 13 && n >= 0 ? await read(ws, 45, n) : null;
        await exchange(ws, [p9(120, T(), u32(45))]);
        if (!got || n !== want.length || got.length !== want.length || !got.every((x, j) => x === want[j])) wrong.push({ name, size: n, want: want.length });
      }
      await wk.request({ type: "stop" }, (m) => m.type === "stopped");
      wk.w.terminate();
      if (!steps || !synced || !again || !s2 || wrong.length) bad.push({ round, steps, synced, again, s2, wrong: wrong.length, first: wrong.slice(0, 3) });
    }
    timings[`syncfs ${packs ? "packs" : "objects"}`] = { syncMs, idleMs };
    check(`a page gone at once after the guest's syncfs: every file there and whole, 24 closed and one open (${packs ? "packs" : "objects"})`, bad.length === 0, { rounds, syncMs, bad });
  }
}

// A tree written in a temporary directory, then renamed into place (wpm installs a tool package so: pkgs/.tmp-<pid>,
// then its name), by 9P as a host process writes (files created, written and closed, no fsync), the page gone at once
// after the rename (its FS Worker terminated, before a sync): under the new name every file whole, inline, past 16 KiB
// (an object, or packed) and past 256 KiB, with objects and with packs. The rename was logged at once and its files at
// the next sync: they came back empty. ?only=renamedtree: this part.
async function renamedTree(opfs) {
  if (!opfs) return;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const ok = (rep) => rep.every((m) => ecode(m) === 0);
  let tag = 3000;
  const T = () => (tag = ((tag + 1) & 0x3fff) + 3000);
  const bytes = (name, n) => Uint8Array.from({ length: n }, (_, k) => (k * 7 + name.length * 3 + name.charCodeAt(0)) & 255);
  const files = [["bin", "tool.wasm", 400000], ["lib", "a.js", 30000], ["lib", "b.js", 2000], ["share", "data.bin", 70000], ["", "package.json", 300]];
  for (const packs of [false, true]) {
    const pod = `e2e-renamed-${packs ? "packs" : "objects"}-${Date.now()}`;
    const start = async () => {
      const wk = startWorker();
      const vol = await wk.request({ type: "init", podId: pod, imageUrl: null, workspace: { msize: 65536, localPaths: [], packs } }, (m) => m.type === "volumes" || m.type === "error");
      const r = rings();
      const ready = await wk.request({ type: "attach", id: "webpod-ws", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
      const ws = r.dev(0);
      const hello = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
      return { wk, ws, ok: vol.type === "volumes" && ready.type === "ready" && hello.map((m) => m[4]).join() === "101,105" };
    };
    let { wk, ws, ok: up } = await start();
    let steps = up && ok(await exchange(ws, [p9(72, T(), u32(0), ".tmp-1", u32(0o755), u32(0))]));
    for (const d of ["bin", "lib", "share"]) steps &&= ok(await exchange(ws, [p9(110, T(), u32(0), u32(60), u16(1), ".tmp-1"), p9(72, T(), u32(60), d, u32(0o755), u32(0)), p9(120, T(), u32(60))]));
    for (const [d, name, size] of files) {
      const data = bytes(name, size);
      // walked to its directory, created there (O_RDWR | O_CREAT | O_TRUNC), written in 60000-byte requests, closed
      const walk = d ? p9(110, T(), u32(0), u32(61), u16(2), ".tmp-1", d) : p9(110, T(), u32(0), u32(61), u16(1), ".tmp-1");
      steps &&= ok(await exchange(ws, [walk, p9(14, T(), u32(61), name, u32(0o1102), u32(0o644), u32(0))]));
      for (let off = 0; off < size; off += 60000) {
        const chunk = data.subarray(off, Math.min(size, off + 60000));
        steps &&= ok(await exchange(ws, [p9(118, T(), u32(61), u64(off), u32(chunk.length), chunk)]));
      }
      steps &&= ok(await exchange(ws, [p9(120, T(), u32(61))]));
    }
    steps &&= ok(await exchange(ws, [p9(74, T(), u32(0), ".tmp-1", u32(0), "pkg")]));
    wk.w.terminate();
    await sleep(50);
    ({ wk } = await start());
    const { port1, port2 } = new MessageChannel();
    wk.w.postMessage({ type: "fs-port", port: port2 }, [port2]);
    const fs = createWorkspaceFs(port1, {});
    const bad = [];
    for (const [d, name, size] of files) {
      const p = `/workspace/pkg/${d ? d + "/" : ""}${name}`;
      const got = await fs.readFile(p).catch((e) => e.code);
      const want = bytes(name, size);
      if (!(got instanceof Uint8Array) || got.length !== size || !got.every((x, i) => x === want[i])) bad.push({ p, size, got: got instanceof Uint8Array ? got.length : got });
    }
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
    check(`a tree written in a temporary directory and renamed into place, the page gone at once: every file whole under its new name (${packs ? "packs" : "objects"})`, steps && bad.length === 0, { steps, bad });
  }
}

// A page that went at once in the middle of npm's work (an FS Worker terminated: its unlinked files' objects left as
// orphans), then npm again after the reload: its last writes, package.json and the lockfiles rewritten (truncated and
// written) or replaced by a temp file renamed over them (write-file-atomic; the orphans' numbers given again), and their
// bytes after a clean open. The second page stopped, or gone at once right after those writes: the truncate was logged
// at once, the writes are at their close (Workspace::replaced) and the rename's source before it, else the files would
// be empty. With objects (packs: false) and with packs. ?only=crashnpm&rounds=<n>: more of them.
async function crashNpm(opfs) {
  if (!opfs) return;
  const rounds = Number(new URLSearchParams(location.search).get("rounds") ?? 2);
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  let tag = 1000;
  const T = () => (tag = ((tag + 1) & 0x3fff) + 1000);
  const bytes = (path, gen, n) => Uint8Array.from({ length: n }, (_, k) => (k * 13 + path.length * 7 + gen * 31) & 255);
  const parentOf = (path) => path.split("/").slice(0, -1);
  const nameOf = (path) => path.split("/").at(-1);
  const files = ["proj/package.json", "proj/package-lock.json", "proj/node_modules/.package-lock.json"];
  const sizes = [1800, 30000, 28000];
  for (const packs of [false, true]) {
    const pod = `e2e-crashnpm-${packs ? "packs" : "objects"}-${Date.now()}`;
    const start = async () => {
      const wk = startWorker();
      const vol = await wk.request({ type: "init", podId: pod, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536, packs } }, (m) => m.type === "volumes" || m.type === "error");
      const r = rings();
      const ready = await wk.request({ type: "attach", id: "webpod-ws", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
      const ws = r.dev(0);
      const hello = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
      return { wk, ws, ok: vol.type === "volumes" && ready.type === "ready" && hello.map((m) => m[4]).join() === "101,105" };
    };
    const ok = (rep) => rep.every((m) => ecode(m) === 0);
    // (walk to the parent, the call, clunk)
    const inDir = async (ws, path, calls) => {
      const d = parentOf(path);
      return ok(await exchange(ws, [p9(110, T(), u32(0), u32(41), u16(d.length), ...d), ...calls(41), p9(120, T(), u32(41))]));
    };
    const write = (ws, path, data) => inDir(ws, path, (f) => [p9(14, T(), u32(f), nameOf(path), u32(0o1102), u32(0o644), u32(0)), p9(118, T(), u32(f), u64(0), u32(data.length), data)]);
    const unlink = (ws, path) => inDir(ws, path, (f) => [p9(76, T(), u32(f), nameOf(path), u32(0))]);
    // npm's writeFile of a file that is there: open with O_TRUNC, write, close
    const rewrite = async (ws, path, data) => {
      const parts = path.split("/");
      return ok(await exchange(ws, [p9(110, T(), u32(0), u32(46), u16(parts.length), ...parts), p9(12, T(), u32(46), u32(0o1001)), p9(118, T(), u32(46), u64(0), u32(data.length), data), p9(120, T(), u32(46))]));
    };
    // write-file-atomic: a temp file next to the file, written and closed, renamed over it
    const atomic = async (ws, path, data, n) => {
      const tmp = `${path}.${n.toString(16)}`;
      return (await write(ws, tmp, data)) && (await inDir(ws, path, (f) => [p9(74, T(), u32(f), nameOf(tmp), u32(f), nameOf(path))]));
    };
    const readBack = async (ws, path) => {
      const parts = path.split("/");
      const rep = await exchange(ws, [p9(110, T(), u32(0), u32(45), u16(parts.length), ...parts), p9(24, T(), u32(45), u64(0x7ff)), p9(12, T(), u32(45), u32(0)), p9(116, T(), u32(45), u64(0), u32(60000)), p9(120, T(), u32(45))]);
      const [ga, rd] = [rep[1], rep[3]];
      return {
        size: ga?.[4] === 25 ? Number(new DataView(ga.buffer, ga.byteOffset).getBigUint64(56, true)) : -1,
        data: rd?.[4] === 117 ? rd.subarray(11, 11 + new DataView(rd.buffer, rd.byteOffset).getUint32(7, true)) : null,
      };
    };
    const bad = [];
    for (let round = 0; round < rounds; round++) {
      // The page goes in the middle of npm's work: files written, temp files written and unlinked, the lockfiles
      // written again, files unlinked.
      let { wk, ws, ok: s1 } = await start();
      let steps = s1;
      if (round === 0) {
        steps &&= ok(await exchange(ws, [p9(72, T(), u32(0), "proj", u32(0o755), u32(0))]));
        steps &&= await inDir(ws, "proj/node_modules", (f) => [p9(72, T(), u32(f), "node_modules", u32(0o755), u32(0))]);
        for (const [i, f] of files.entries()) steps &&= await atomic(ws, f, bytes(f, 1, sizes[i]), 1);
        // (a project's files from before: logged by the sync after their burst, a new file's creation being logged
        // with its bytes)
        await sleep(300);
      }
      for (let k = 0; k < 60; k++) steps &&= await write(ws, `proj/node_modules/p${round}-${k}.js`, bytes("p" + k, round, 1000 + ((k * 977) % 15000)));
      for (let k = 0; k < 120; k++) {
        const t = `proj/node_modules/.tmp-${round}-${k}`;
        steps &&= (await write(ws, t, bytes(t, round, 5000))) && (await unlink(ws, t));
      }
      for (const [i, f] of files.entries()) steps &&= await atomic(ws, f, bytes(f, 2 + round * 10, sizes[i] + 500), 100 + round);
      for (let k = 0; k < 60; k++) steps &&= await unlink(ws, `proj/node_modules/p${round}-${k}.js`);
      wk.w.terminate();
      await sleep(50);
      // npm after the reload: its packages, then its last writes, package.json and the lockfiles (truncated and
      // written, or written to a temp file renamed over them); that page goes at once after them every other round.
      let s2;
      ({ wk, ws, ok: s2 } = await start());
      const gen = 3 + round * 10, size = (i) => sizes[i] + 2000 + round;
      for (let k = 0; k < 40; k++) steps &&= await write(ws, `proj/node_modules/q${round}-${k}.js`, bytes("q" + k, round, 3000));
      for (const [i, f] of files.entries()) steps &&= i === 1 ? await atomic(ws, f, bytes(f, gen, size(i)), 200 + round) : await rewrite(ws, f, bytes(f, gen, size(i)));
      if (round % 2) wk.w.terminate();
      else {
        for (let i = 0; i < 1500; i++) {
          const s = await workspaceStats(wk);
          if (s && s.creating === 0 && s.removing === 0) break;
          await sleep(20);
        }
        await wk.request({ type: "stop" }, (m) => m.type === "stopped");
        wk.w.terminate();
      }
      await sleep(50);
      let s3;
      ({ wk, ws, ok: s3 } = await start());
      const got = [];
      for (const [i, f] of files.entries()) {
        const r = await readBack(ws, f), want = bytes(f, gen, size(i));
        got.push({ f, size: r.size, read: r.data?.length ?? -1, same: !!r.data && r.data.length === want.length && r.data.every((x, j) => x === want[j]) });
      }
      await wk.request({ type: "stop" }, (m) => m.type === "stopped");
      wk.w.terminate();
      if (!steps || !s2 || !s3 || got.some((g) => !g.same || g.size !== size(files.indexOf(g.f)))) bad.push({ round, steps, s2, s3, got });
    }
    check(`a page gone in npm's work, npm again after the reload: the files keep the bytes it wrote (${packs ? "packs" : "objects"})`, bad.length === 0, { rounds, bad });
  }
}

// Unlinked files' objects go in the background (removeEntry took 0.7 ms in Chromium and WebKit, 6.9 ms in
// Firefox, for each file a guest's rm -rf removes): the unlinks do not wait for them, and they go. Those an FS Worker
// stopped at once left are orphans, removed in the background by the next open, whose new files get the numbers above
// the highest inode left: such a file's object is its own, not removed (the orphans below go first, the others wait).
async function removals(opfs) {
  if (!opfs) return;
  const pod = `e2e-removals-${Date.now()}`;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const start = async () => {
    const wk = startWorker();
    // (objects: WebKit and Firefox pack small files by default)
    const vol = await wk.request({ type: "init", podId: pod, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536, packs: false } }, (m) => m.type === "volumes" || m.type === "error");
    const r = rings();
    const ready = await wk.request({ type: "attach", id: "webpod-ws", ...r.dev(0) }, (m) => m.type === "ready" || m.type === "error");
    const ws = r.dev(0);
    const hello = await exchange(ws, [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0))]);
    return { wk, ws, ok: vol.type === "volumes" && ready.type === "ready" && hello.map((m) => m[4]).join() === "101,105" };
  };
  const stop = async (wk) => {
    await wk.request({ type: "stop" }, (m) => m.type === "stopped");
    wk.w.terminate();
  };
  const until = async (wk, f) => {
    let s;
    for (let i = 0; i < 1500; i++) {
      s = await workspaceStats(wk);
      if (s && f(s)) return s;
      await sleep(20);
    }
    return s;
  };
  // Nothing created or removed in the background any more, waited for as long as that goes on: the next open's
  // removal of its 1600 or so orphans took 5-6 s in Firefox here (2 at a time, 7 ms each), 20 s with Firefox on one CPU
  // with two busy loops; the 30 s it had may be too little on a slower machine. 15 s without progress: given up.
  const settle = async (wk) => {
    let s, left = Infinity, at = performance.now();
    for (;;) {
      s = await workspaceStats(wk);
      if (s && s.creating === 0 && s.removing === 0) return s;
      const n = s ? s.creating + s.removing : Infinity;
      if (n < left) [left, at] = [n, performance.now()];
      else if (performance.now() - at > 15000) return s;
      await sleep(20);
    }
  };
  const blobs = async () => {
    const d = await (await (await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-ws")).getDirectoryHandle(pod)).getDirectoryHandle("blobs");
    const names = new Set();
    for await (const k of d.keys()) names.add(Number(k));
    return names;
  };
  const LOW = 1500, N = 100, size = 40000;
  const names = (p, n) => Array.from({ length: n }, (_, i) => `${p}${i}`);
  const data = (i, seed, n = size) => Uint8Array.from({ length: n }, (_, k) => (k * 7 + i * 3 + seed) & 255);
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const sameBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  // Each in one exchange (walk, create, write, clunk); their inodes: the qids' path.
  const writeAll = async (ws, files, seed, n = size) => {
    const inos = [], codes = [];
    for (const [i, name] of files.entries()) {
      const rep = await exchange(ws, [p9(110, 10, u32(0), u32(20), u16(0)), p9(14, 11, u32(20), name, u32(0o102), u32(0o644), u32(0)),
        p9(118, 12, u32(20), u64(0), u32(n), data(i, seed, n)), p9(120, 13, u32(20))]);
      codes.push(...rep.map(ecode));
      inos.push(rep[1]?.[4] === 15 ? Number(new DataView(rep[1].buffer, rep[1].byteOffset).getBigUint64(12, true)) : 0);
    }
    return { inos, ok: codes.length === 4 * files.length && codes.every((c) => c === 0) };
  };
  const unlinkAll = async (ws, files) => {
    const t0 = performance.now();
    const rep = await exchange(ws, files.map((name, i) => p9(76, 100 + i, u32(0), name, u32(0))));
    return { ms: +(performance.now() - t0).toFixed(1), ok: rep.length === files.length && rep.every((m) => m[4] === 77) };
  };
  const badRead = async (ws, files, seed) => {
    for (const [i, name] of files.entries()) {
      const rep = await exchange(ws, [p9(110, 2, u32(0), u32(50), u16(1), name), p9(12, 3, u32(50), u32(0)), p9(116, 4, u32(50), u64(0), u32(size + 100)), p9(120, 5, u32(50))]);
      const got = rep[2]?.[4] === 117 ? rep[2].subarray(11, 11 + new DataView(rep[2].buffer, rep[2].byteOffset).getUint32(7, true)) : new Uint8Array(0);
      if (!sameBytes(got, data(i, seed))) return i;
    }
    return -1;
  };
  // LOW files, a directory kept, N files above it: all unlinked, and the FS Worker terminated right after.
  let { wk, ws, ok } = await start();
  const low = await writeAll(ws, names("l", LOW), 1, 20000);
  const kept = await exchange(ws, [p9(72, 30, u32(0), "kept", u32(0o755), u32(0))]);
  const high = await writeAll(ws, names("r", N), 1);
  await until(wk, (s) => s.creating === 0);
  const u1 = await unlinkAll(ws, [...names("l", LOW), ...names("r", N)]);
  wk.w.terminate();
  await sleep(300);
  const left = await blobs();
  const orphans = high.inos.filter((i) => left.has(i));
  // A new FS Worker: the orphans go, the low ones first; new files get the high ones' numbers meanwhile.
  let s2;
  ({ wk, ws, ok: s2 } = await start());
  const t2 = performance.now();
  const again = await writeAll(ws, names("r", N), 2);
  const settled2 = await settle(wk);
  const settleMs = Math.round(performance.now() - t2);
  const blobs2 = await blobs();
  await stop(wk);
  let s3;
  ({ wk, ws, ok: s3 } = await start());
  const bad = await badRead(ws, names("r", N), 2);
  // (which of them failed, for a failure that comes now and then)
  const conditions = {
    started: ok && s2 && s3,
    written: low.ok && kept[0]?.[4] === 73 && high.ok && u1.ok && again.ok,
    settled: settled2?.removing === 0,
    newKept: again.inos.every((i) => blobs2.has(i)),
    orphansGone: low.inos.every((i) => !blobs2.has(i)),
    readBack: bad === -1,
  };
  const failed = Object.keys(conditions).filter((k) => !conditions[k]);
  check("removals: the orphans an FS Worker stopped at once left go at the next open; new files given their numbers keep their objects",
    failed.length === 0,
    { failed, orphans: orphans.length, lowLeft: low.inos.filter((i) => left.has(i)).length, reused: again.inos.filter((i) => orphans.includes(i)).length,
      newMissing: again.inos.filter((i) => !blobs2.has(i)).length, orphansLeft: low.inos.filter((i) => blobs2.has(i)).length, bad, settleMs, settled2 });
  // N files unlinked at once: the unlinks do not wait for their objects, which go in the background once the records
  // of their removal are flushed (the sync after the burst, 100 ms after the changes stop).
  const before = await blobs();
  const t0 = performance.now();
  const u3 = await unlinkAll(ws, names("r", N));
  const right = await workspaceStats(wk);
  let drained, after;
  const deadline = performance.now() + 10000;
  do {
    await sleep(20);
    drained = await until(wk, (s) => s.removing === 0);
    after = await blobs();
  } while (again.inos.some((i) => after.has(i)) && performance.now() < deadline);
  const drainMs = +(performance.now() - t0).toFixed(1);
  check("removals: files unlinked at once, their objects removed in the background once their removal is flushed, all gone",
    u3.ok && again.inos.every((i) => before.has(i)) && drained?.removing === 0 && again.inos.every((i) => !after.has(i)) && drained.failures.remove === 0,
    { u3, drained });
  timings.removals = { files: N, unlinkMs: u3.ms, drainMs, removingAfterUnlinks: right?.removing, orphans: orphans.length };
  await stop(wk);
}

// The site's storage not answering: test/stall-worker.js makes some of its calls never settle. Init opens
// in memory at once, says why and what to do; a call that stops answering later is reported.
async function storageStalls(image, opfs) {
  const start = async (hang, podId, storageTimeoutMs = 300) => {
    const wk = startWorker(`/test/stall-worker.js?hang=${hang}`);
    const seen = [];
    wk.w.addEventListener("message", ({ data }) => {
      if (data.type === "step" || data.type === "storage-stalled") seen.push(data);
    });
    const t0 = performance.now();
    const init = { type: "init", podId, imageUrl: "/fixture/root.img", dataSize: 64 << 20, workspace: { msize: 65536 }, storageTimeoutMs };
    const vol = await wk.request(init, (m) => m.type === "volumes" || m.type === "error");
    return { wk, vol, seen, ms: Math.round(performance.now() - t0) };
  };
  const warned = (wk, re) => wk.logs.some((l) => l.level === "warn" && re.test(l.text));
  const ecode = (m) => (m[4] === 7 ? new DataView(m.buffer, m.byteOffset).getUint32(7, true) : 0);
  const cases = [["getDirectory", /OPFS/], ["lock", /Web Locks \(the lock webpod:/]];
  // The chunk cache's directory: only where OPFS works (Playwright's WebKit without a profile has none).
  if (opfs) cases.push(["dir:webpod-chunks", /OPFS getDirectoryHandle\("webpod-chunks"\) did not answer/]);
  for (const [hang, what] of cases) {
    const { wk, vol, seen, ms } = await start(hang, `e2e-stall-${hang.replace(/\W/g, "")}`);
    check(`storage stalled (${hang}): init answers within a second or two, the disks and the workspace in memory`,
      vol.type === "volumes" && vol.ephemeral?.data === "stalled" && vol.ephemeral?.workspace === "stalled" && ms < 3000, { vol, ms });
    check(`storage stalled (${hang}): a warning names the call and says what to do`, warned(wk, what) && warned(wk, /clearing the site's data in the browser's settings fixes it/), wk.logs);
    check(`storage stalled (${hang}): init says its steps`, seen.some((m) => m.type === "step" && m.text === "init: volumes") && !seen.some((m) => m.type === "storage-stalled"), seen);
    if (vol.type !== "volumes") {
      wk.w.terminate();
      continue;
    }
    // The pod works, in this tab only: its image is read, its data disk and its workspace are served.
    const r = rings();
    for (const [n, d] of [[0, { serial: "webpod-root" }], [1, { serial: "webpod-data" }], [2, { id: "webpod-ws" }]]) {
      await wk.request({ type: "attach", ...d, ...r.dev(n) }, (m) => m.type === "ready" || m.type === "error");
    }
    const block = new Uint8Array(4096).fill(0x6b);
    const c = (await exchange(r.dev(0), [blk(1, 0, 8, 4096)])).concat(await exchange(r.dev(1), [blk(2, 1, 64, 4096, block), blk(3, 0, 64, 4096)])).map(completion);
    const rep = await exchange(r.dev(2), [p9(100, 0xffff, u32(65536), "9P2000.L"), p9(104, 1, u32(0), u32(0xffffffff), "root", "", u32(0)),
      p9(110, 2, u32(0), u32(1), u16(0)), p9(14, 3, u32(1), "f.txt", u32(0o102), u32(0o644), u32(0)), p9(118, 4, u32(1), u64(0), u32(2), enc.encode("ok"))]);
    check(`storage stalled (${hang}): the root disk, the data disk and the workspace work in memory`,
      c.every((x) => x.status === 0) && c[0].data.every((b, i) => b === image[4096 + i]) && c[2].data.every((b) => b === 0x6b) && rep.every((m) => ecode(m) === 0),
      { blk: c.map((x) => x.status), p9: rep.map((m) => [m[4], ecode(m)]) });
    const snap = await wk.request({ type: "snapshot", name: "s" }, (m) => m.type === "snapshot" || m.type === "error");
    check(`storage stalled (${hang}): snapshots are refused, saying why`, snap.type === "error" && /snapshots need the site's storage/.test(snap.message), snap);
    wk.w.terminate();
  }
  if (!opfs) return;
  // After init: a call that does not answer is reported once (a warning, storage-stalled), naming it.
  const { wk, vol, seen } = await start("", "e2e-stall-late", 500);
  check("storage stalled later: init itself is not", vol.type === "volumes" && vol.ephemeral?.data === "" && vol.ephemeral?.workspace === "", vol);
  wk.w.postMessage({ type: "t307-hang" });
  wk.w.postMessage({ type: "snapshot", name: "s" });
  for (let i = 0; i < 40 && !seen.some((m) => m.type === "storage-stalled"); i++) await new Promise((res) => setTimeout(res, 100));
  await new Promise((res) => setTimeout(res, 600));
  const stalled = seen.filter((m) => m.type === "storage-stalled");
  const warnings = wk.logs.filter((l) => l.level === "warn" && /^storage: /.test(l.text));
  check("storage stalled later: reported (the call, for how long, what to do), and warned of once", stalled.length >= 1 &&
    stalled.every((m) => /^OPFS /.test(m.what) && m.ms >= 1000 && /clearing the site's data/.test(m.advice)) && new Set(stalled.map((m) => m.what)).size === stalled.length &&
    warnings.length === 1 && /^storage: OPFS .* has not answered for \d/.test(warnings[0].text), { stalled, warnings });
  wk.w.terminate();
}

// JavaScriptCore's DOMExceptions have an empty stack: their message then.
window.result = run().catch((e) => ({ ok: false, error: String(e?.stack || e?.message || e), checks }));
window.result.then((r) => (document.getElementById("out").textContent = JSON.stringify(r, null, 2)));

// The FS Worker's workspace stats: undefined while a request holds the workspace (its content store's background
// work, WorkspaceFs.contentStats), so asked again until they come.
async function workspaceStats(wk) {
  for (let i = 0; i < 250; i++) {
    const s = (await wk.request({ type: "stats" }, (m) => m.type === "stats")).workspace;
    if (s) return s;
    await new Promise((r) => setTimeout(r, 20));
  }
  return undefined;
}
