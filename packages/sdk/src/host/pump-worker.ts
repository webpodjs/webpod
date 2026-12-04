// Ring pumps for the host's byte channels (console, agent, qmp), off the page's main thread: a
// hidden page has its timers throttled to ~1 Hz, which would slow the guest down with it.
// Protocol (main <-> this module Worker):
//   main -> { type: "open", id, memory?, toEngine, fromEngine } | { type: "demand", id }
//           | { type: "write", id, seq, data: ArrayBuffer } | { type: "close", id } | { type: "stop" }
//   worker -> { type: "data", id, chunks: ArrayBuffer[] } (answers one demand)
//           | { type: "written", id, seq } | { type: "error", id, message } | { type: "stopped" }
// Reads are demand-driven, so a page that stops reading leaves the ring full and the guest
// backpressured, never an unbounded queue here. An open's memory (the engine's) comes with the first one: the next
// ones use that.
import { RingConsumer, RingProducer, settleWaits, waitReadable, waitWritable } from "./ring.js";

interface Channel {
  rx: RingConsumer;
  tx: RingProducer;
  demand: boolean;
  reading: boolean;
  writes: { seq: number; data: Uint8Array }[];
  writing: boolean;
  closed: boolean;
}

const scope = self as unknown as { postMessage(m: unknown, t?: Transferable[]): void; onmessage: ((e: { data: any }) => void) | null };
const channels = new Map<string, Channel>();
const WAIT = { watchdogMs: 20 };
let engineMemory: SharedArrayBuffer | undefined;

async function serveReads(id: string, ch: Channel): Promise<void> {
  if (ch.reading) return;
  ch.reading = true;
  try {
    while (ch.demand && !ch.closed) {
      const batch = ch.rx.drain(256);
      if (batch.length === 0) {
        await waitReadable(ch.rx, WAIT);
        continue;
      }
      ch.demand = false;
      const chunks = batch.map((b) => b.buffer as ArrayBuffer);
      scope.postMessage({ type: "data", id, chunks }, chunks);
    }
  } catch (e) {
    scope.postMessage({ type: "error", id, message: String((e as Error)?.message ?? e) });
  } finally {
    ch.reading = false;
  }
}

async function serveWrites(id: string, ch: Channel): Promise<void> {
  if (ch.writing) return;
  ch.writing = true;
  try {
    const max = ch.tx.maxMessageLen;
    for (let w = ch.writes.shift(); w && !ch.closed; w = ch.writes.shift()) {
      for (let off = 0; off < w.data.length; off += max) {
        const part = w.data.subarray(off, off + max);
        while (!ch.tx.tryPush(part)) {
          if (ch.closed) return;
          await waitWritable(ch.tx, part.length, WAIT);
        }
      }
      scope.postMessage({ type: "written", id, seq: w.seq });
    }
  } catch (e) {
    scope.postMessage({ type: "error", id, message: String((e as Error)?.message ?? e) });
  } finally {
    ch.writing = false;
  }
}

scope.onmessage = ({ data: m }) => {
  const ch = channels.get(m.id);
  switch (m.type) {
    case "open":
      if (m.memory) engineMemory = m.memory;
      if (!engineMemory) {
        scope.postMessage({ type: "error", id: m.id, message: "open: no engine memory" });
        break;
      }
      channels.set(m.id, {
        rx: new RingConsumer(engineMemory, m.fromEngine),
        tx: new RingProducer(engineMemory, m.toEngine),
        demand: false,
        reading: false,
        writes: [],
        writing: false,
        closed: false,
      });
      break;
    case "demand":
      if (ch) {
        ch.demand = true;
        void serveReads(m.id, ch);
      }
      break;
    case "write":
      if (ch) {
        ch.writes.push({ seq: m.seq, data: new Uint8Array(m.data) });
        void serveWrites(m.id, ch);
      }
      break;
    case "close":
      if (ch) ch.closed = true;
      channels.delete(m.id);
      break;
    case "stop":
      // Before terminate(): the ring waits have no timeout, settle them first.
      for (const c of channels.values()) c.closed = true;
      channels.clear();
      void settleWaits().then(() => scope.postMessage({ type: "stopped" }));
      break;
  }
};
