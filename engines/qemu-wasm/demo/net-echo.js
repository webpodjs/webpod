// Minimal L2/L3 responder for the demo and tests: answers ARP for the gateway address and ICMP
// echo requests sent to it, so the guest can `ping` through the webpod netdev. The real host runs
// webpod-net's NetStack on the same frames.
import { waitForMessage } from "./abi/index.js";

const GW_MAC = [0x52, 0x55, 0x0a, 0x00, 0x02, 0x02];
const GW_IP = [10, 0, 2, 2];

const eq = (a, off, b) => b.every((x, i) => a[off + i] === x);

function checksum(buf, off, len) {
  let sum = 0;
  for (let i = 0; i < len; i += 2) sum += (buf[off + i] << 8) | (buf[off + i + 1] ?? 0);
  while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
  return ~sum & 0xffff;
}

/** Returns the reply frame for `f`, or null. */
export function respond(f) {
  if (f.length < 42) return null;
  const type = (f[12] << 8) | f[13];
  if (type === 0x0806 && f[21] === 1 && eq(f, 38, GW_IP)) {
    const r = new Uint8Array(42);
    r.set(f.subarray(6, 12), 0); // to the sender
    r.set(GW_MAC, 6);
    r.set([0x08, 0x06, 0, 1, 0x08, 0, 6, 4, 0, 2], 12);
    r.set(GW_MAC, 22);
    r.set(GW_IP, 28);
    r.set(f.subarray(22, 32), 32); // sender MAC + IP become the target
    return r;
  }
  if (type === 0x0800 && f[23] === 1 && eq(f, 30, GW_IP)) {
    const ihl = (f[14] & 0x0f) * 4;
    const icmp = 14 + ihl;
    if (f[icmp] !== 8) return null;
    const r = f.slice();
    r.set(f.subarray(6, 12), 0);
    r.set(GW_MAC, 6);
    r.set(f.subarray(30, 34), 26); // swap IPs
    r.set(f.subarray(26, 30), 30);
    r[24] = r[25] = 0;
    const ipsum = checksum(r, 14, ihl);
    r[24] = ipsum >> 8;
    r[25] = ipsum & 0xff;
    r[icmp] = 0; // echo reply
    r[icmp + 2] = r[icmp + 3] = 0;
    const totalLen = (f[16] << 8) | f[17];
    const sum = checksum(r, icmp, totalLen - ihl);
    r[icmp + 2] = sum >> 8;
    r[icmp + 3] = sum & 0xff;
    return r;
  }
  return null;
}

/** Serves frames until the page goes; `stats` counts frames each way. */
export async function serveEcho(fromEngine, toEngine, stats, onError) {
  try {
    for (;;) {
      const m = fromEngine.peek();
      if (!m) {
        await waitForMessage(fromEngine);
        continue;
      }
      const frame = m.bytes.slice();
      m.release();
      stats.rx++;
      const reply = respond(frame);
      if (reply) {
        await toEngine.pushAsync(reply);
        stats.tx++;
      }
    }
  } catch (e) {
    onError?.(e);
  }
}
