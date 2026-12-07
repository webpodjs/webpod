// Browser mock engine Worker (module) for docs/design/host-engine.md: rings in its own SharedArrayBuffer
// "wasm memory", console echo, and a tiny JS stand-in for webpod-agent (subset of
// docs/design/agent-protocol.md: hello, spawn echo / cat / yes-bytes, stdin, output credit, fs stat).
import { RingConsumer, RingProducer, initRing, waitReadable } from "/sdk/host/ring.js";

const post = (m) => self.postMessage(m);
const enc = new TextEncoder();
const dec = new TextDecoder();
let stopped = false;

async function push(tx, bytes) {
  for (let off = 0; off < bytes.length; off += tx.maxMessageLen) await tx.pushAsync(bytes.subarray(off, off + tx.maxMessageLen));
}

async function pump(rx, onMessage) {
  while (!stopped) {
    const batch = rx.drain();
    if (batch.length === 0) {
      await waitReadable(rx);
      continue;
    }
    for (const m of batch) await onMessage(m);
  }
}

// --- guest-side framing (little-endian, u32 length prefix + tag) ---
function frame(tag, build) {
  const parts = [];
  const w = {
    u8: (v) => (parts.push(Uint8Array.of(v)), w),
    u16: (v) => { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); parts.push(b); return w; },
    u32: (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); parts.push(b); return w; },
    i32: (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); parts.push(b); return w; },
    u64: (v) => w.u32(v % 2 ** 32).u32(Math.floor(v / 2 ** 32)),
    bytes: (v) => (w.u32(v.length), parts.push(v), w),
    str: (s) => w.bytes(enc.encode(s)),
  };
  w.u8(tag);
  build?.(w);
  const len = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(4 + len);
  new DataView(out.buffer).setUint32(0, len, true);
  let off = 4;
  for (const p of parts) (out.set(p, off), (off += p.length));
  return out;
}

function reader(body) {
  const dv = new DataView(body.buffer, body.byteOffset, body.byteLength);
  let pos = 0;
  const r = {
    u8: () => dv.getUint8(pos++),
    u16: () => ((pos += 2), dv.getUint16(pos - 2, true)),
    u32: () => ((pos += 4), dv.getUint32(pos - 4, true)),
    bytes: () => { const n = r.u32(); pos += n; return body.subarray(pos - n, pos); },
    str: () => dec.decode(r.bytes()),
  };
  return r;
}

function miniAgent(tx) {
  // Frames may span several ring messages: keep each frame's parts together.
  let chain = Promise.resolve();
  const send = (f) => (chain = chain.then(() => push(tx, f)));
  const procs = new Map();
  let buf = new Uint8Array(0);
  send(frame(0x81, (w) => w.u16(1).str("mock-agent 0.0.0")));
  const output = async (id, data) => {
    const p = procs.get(id);
    for (let off = 0; off < data.length; ) {
      while (p.credit === 0) await new Promise((r) => (p.wake = r));
      const n = Math.min(p.credit, 65536, data.length - off);
      p.credit -= n;
      await send(frame(0x84, (w) => w.u32(id).u8(1).bytes(data.subarray(off, off + n))));
      off += n;
    }
  };
  const exit = (id, code) => (procs.delete(id), send(frame(0x86, (w) => w.u32(id).u8(0).i32(code))));
  const handle = async (body) => {
    const r = reader(body);
    const tag = r.u8();
    if (tag === 0x01) return; // host hello
    if (tag === 0x02) {
      const id = r.u32();
      const cmd = r.str();
      const args = Array.from({ length: r.u32() }, () => r.str());
      const p = { credit: 256 * 1024, wake: null, cat: cmd === "cat" };
      procs.set(id, p);
      await send(frame(0x82, (w) => w.u32(id).u32(1000 + id)));
      if (cmd === "echo") {
        await output(id, enc.encode(args.join(" ") + "\n"));
        await exit(id, 0);
      } else if (cmd === "yes-bytes") {
        await output(id, new Uint8Array(Number(args[0])).fill(121));
        await exit(id, 0);
      } else if (cmd === "cat") {
        // Echoes stdin until CloseStdin.
      } else {
        procs.delete(id);
        await send(frame(0x83, (w) => w.u32(id).i32(2).str(`${cmd}: not found`)));
      }
    } else if (tag === 0x03) {
      const id = r.u32();
      const data = r.bytes().slice();
      const cat = procs.get(id);
      // Queue the echo before anything awaits, so a following CloseStdin waits for it.
      if (cat?.cat) cat.pending = (cat.pending ?? Promise.resolve()).then(() => output(id, data));
      await send(frame(0x85, (w) => w.u32(id).u32(data.length)));
      await cat?.pending;
    } else if (tag === 0x04) {
      const id = r.u32();
      const cat = procs.get(id);
      if (cat?.cat) await (cat.pending ?? Promise.resolve()).then(() => exit(id, 0));
    } else if (tag === 0x07) {
      const p = procs.get(r.u32());
      r.u8();
      if (p) {
        p.credit += r.u32();
        p.wake?.();
      }
    } else if (tag === 0x08) {
      const req = r.u32();
      const op = r.u8();
      const path = r.str();
      if (op === 0) await send(frame(0x88, (w) => w.u32(req).u8(2).u8(2).u32(0o755).u64(0).u64(0)));
      else await send(frame(0x88, (w) => w.u32(req).u8(0).i32(38).str(`op ${op} on ${path} not in mock`)));
    }
  };
  return async (chunk) => {
    const next = new Uint8Array(buf.length + chunk.length);
    next.set(buf);
    next.set(chunk, buf.length);
    buf = next;
    while (buf.length >= 4) {
      const len = new DataView(buf.buffer, buf.byteOffset).getUint32(0, true);
      if (buf.length < 4 + len) break;
      const body = buf.slice(4, 4 + len);
      buf = buf.subarray(4 + len);
      void handle(body);
    }
  };
}

self.onmessage = async ({ data: msg }) => {
  if (msg.type === "boot") {
    post({ type: "log", level: "info", text: `mock engine: ${msg.devices.map((d) => d.class).join(",")} memory=${msg.memory}` });
    let off = 1 << 16;
    const layout = msg.devices.map((d) => {
      const toEngine = off;
      off += 256 + d.capacity;
      const fromEngine = off;
      off += 256 + d.capacity;
      return { ...d, toEngine, fromEngine };
    });
    const memory = new SharedArrayBuffer(off);
    for (const d of layout) (initRing(memory, d.toEngine, d.capacity), initRing(memory, d.fromEngine, d.capacity));
    post({ type: "channels", memory, devices: layout.map(({ slot, class: c, id, toEngine, fromEngine, capacity }) => ({ slot, class: c, id, toEngine, fromEngine, capacity })) });
    for (const d of layout) {
      const rx = new RingConsumer(memory, d.toEngine);
      const tx = new RingProducer(memory, d.fromEngine);
      if (d.class === "console") {
        await push(tx, enc.encode("mock engine booted\r\n"));
        pump(rx, (m) => push(tx, m));
      } else if (d.class === "agent") {
        pump(rx, miniAgent(tx));
      }
    }
    post({ type: "started" });
  } else if (msg.type === "stop") {
    stopped = true;
    post({ type: "exit", code: 0 });
  }
};
