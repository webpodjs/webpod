// The inspector's mailbox (docs/design/host-inspector.md, section 2): what the io Worker sends the debuggee, on a
// SharedArrayBuffer, so that a paused debuggee (blocked in Atomics.wait, no event loop) takes its messages. The other
// way is postMessage, which a blocked Worker still sends.
//   header Int32Array(8): [0] the pause word (the probes' Atomics.load(__wp_P, 0): a pause request), [1] bytes written,
//   [2] bytes read, [3] a counter bumped (and notified) at each write, [4] 1 once the io closed its connections after the
//   process's bye (it waits for that before it exits: their peers see the end at once)
//   ring: the messages, each a u32 length and its UTF-8, wrapping
// One writer (the io), one reader (the debuggee). The byte counts wrap as int32s (the ring's size is a power of two).
export const MAILBOX_BYTES = 1 << 20;
const HEADER = 32;

export function createMailbox(bytes = MAILBOX_BYTES) {
  return new SharedArrayBuffer(HEADER + bytes);
}

export function mailboxWriter(sab) {
  const h = new Int32Array(sab, 0, 8), ring = new Uint8Array(sab, HEADER), size = ring.length;
  const enc = new TextEncoder();
  const put = (bytes, at) => {
    const o = at & (size - 1), first = Math.min(bytes.length, size - o);
    ring.set(bytes.subarray(0, first), o);
    if (first < bytes.length) ring.set(bytes.subarray(first), 0);
  };
  return {
    header: h,
    /** Writes text if there is room: false otherwise (the caller retries once the reader took some). */
    write(text) {
      const body = enc.encode(text), len = new Uint8Array(4);
      new DataView(len.buffer).setUint32(0, body.length, true);
      const w = Atomics.load(h, 1), r = Atomics.load(h, 2);
      if (body.length + 4 > size - ((w - r) | 0)) {
        if (body.length + 4 > size) throw new RangeError("inspector message of " + body.length + " bytes");
        return false;
      }
      put(len, w);
      put(body, (w + 4) | 0);
      Atomics.store(h, 1, (w + 4 + body.length) | 0);
      Atomics.add(h, 3, 1);
      Atomics.notify(h, 3);
      return true;
    },
    pause() { Atomics.store(h, 0, 1); },
    closed() { Atomics.store(h, 4, 1); Atomics.notify(h, 4); },
  };
}

export function mailboxReader(sab) {
  const h = new Int32Array(sab, 0, 8), ring = new Uint8Array(sab, HEADER), size = ring.length;
  const dec = new TextDecoder();
  const get = (at, n) => {
    const out = new Uint8Array(n), o = at & (size - 1), first = Math.min(n, size - o);
    out.set(ring.subarray(o, o + first));
    if (first < n) out.set(ring.subarray(0, n - first), first);
    return out;
  };
  return {
    header: h,
    /** The messages written since the last take. */
    take() {
      const out = [];
      let r = Atomics.load(h, 2);
      const w = Atomics.load(h, 1);
      while (((w - r) | 0) > 0) {
        const n = new DataView(get(r, 4).buffer).getUint32(0, true);
        out.push(dec.decode(get((r + 4) | 0, n)));
        r = (r + 4 + n) | 0;
      }
      Atomics.store(h, 2, r);
      return out;
    },
    /** Blocks until something is written after the counter value seen (or ms pass). */
    wait(seen, ms) { return Atomics.wait(h, 3, seen, ms); },
    get counter() { return Atomics.load(h, 3); },
    /** Waits (at most ms) for the io to have closed its connections. */
    waitClosed(ms) { return Atomics.wait(h, 4, 0, ms); },
  };
}
