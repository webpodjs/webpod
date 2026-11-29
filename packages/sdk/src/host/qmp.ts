import { WebPodError } from "../errors.js";
import type { ByteChannel } from "./channel.js";

/** QMP (QEMU Machine Protocol) over the engine's qmp channel: one JSON object per line. */
export class QmpClient {
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  readonly #ready: Promise<void>;
  #nextId = 1;
  #closed: unknown;

  constructor(channel: ByteChannel) {
    this.#writer = channel.writable.getWriter();
    let greeted!: () => void;
    const greeting = new Promise<void>((r) => (greeted = r));
    void (async () => {
      const reader = channel.readable.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg: { QMP?: unknown; id?: number; return?: unknown; error?: { class?: string; desc?: string } };
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.QMP) greeted();
          else if (typeof msg.id === "number") {
            const p = this.#pending.get(msg.id);
            this.#pending.delete(msg.id);
            if (msg.error) p?.reject(new WebPodError("EIO", `QMP: ${msg.error.class ?? "error"}: ${msg.error.desc ?? ""}`));
            else p?.resolve(msg.return);
          }
        }
      }
      this.#closed = new WebPodError("DISPOSED", "QMP channel closed");
      for (const p of this.#pending.values()) p.reject(this.#closed);
      this.#pending.clear();
    })().catch(() => {});
    this.#ready = greeting.then(() => this.#send("qmp_capabilities").then(() => {}));
    this.#ready.catch(() => {}); // surfaced by execute()
  }

  #send(execute: string, args?: Record<string, unknown>): Promise<unknown> {
    if (this.#closed) return Promise.reject(this.#closed);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      const line = JSON.stringify(args ? { execute, arguments: args, id } : { execute, id }) + "\n";
      this.#writer.write(new TextEncoder().encode(line)).catch(reject);
    });
  }

  /** Runs a QMP command (after the capabilities handshake) and resolves with its `return`. */
  async execute<T = unknown>(command: string, args?: Record<string, unknown>, timeoutMs = 30000): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new WebPodError("EIO", `QMP ${command}: no answer in ${timeoutMs} ms`)), timeoutMs);
    });
    try {
      await Promise.race([this.#ready, timeout]);
      return (await Promise.race([this.#send(command, args), timeout])) as T;
    } finally {
      clearTimeout(timer);
    }
  }
}
