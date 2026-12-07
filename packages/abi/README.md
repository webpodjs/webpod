# @webpodjs/abi

TypeScript implementation of the webpod ring ABI (docs/design/abi.md), byte-compatible with
`crates/webpod-abi` and the engine's C side. Used by the engine Worker, the host's device Workers
and the SDK (which copies `src/ring.ts` at build time so its `dist/` stays dependency-free).

```ts
import { Ring, RingProducer, RingConsumer, waitForMessage } from "@webpodjs/abi";

Ring.init(memory, offset, 64 * 1024); // engine: format a ring in its wasm memory
const rx = new RingConsumer(memory, offset); // attach: validates, never rewrites the header
for {
  const m = rx.peek(); // zero-copy view, valid until release()
  if (!m) { await waitForMessage(rx); continue; } // waitAsync + watchdog (WebKit)
  handle(m.bytes);
  m.release(); // returns whether the producer was woken
}
await new RingProducer(memory, other).pushAsync(bytes);
```
