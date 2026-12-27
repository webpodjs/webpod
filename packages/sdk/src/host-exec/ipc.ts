// The app's end of a host process's IPC channel (SpawnOptions.ipc): node's channel as its child_process lib frames it
// with the default "json" serialization (lib/internal/child_process/serialization.js), a line of JSON per message,
// over the frames a host process's channel carries ({ type: "ipc", data } and { type: "ipc-end" }: host-exec's
// worker.js ipcChannel).
import type { ProcessIpc } from "../types.js";

/** One frame of a process's IPC channel, both ways. */
export type IpcFrame = { type: "ipc"; data: Uint8Array } | { type: "ipc-end" };

/** What a spawn with `ipc` adds to the process's environment: node's lib opens the channel at its start from these. */
export const IPC_FD = 3;
export const IPC_ENV = { NODE_CHANNEL_FD: String(IPC_FD), NODE_CHANNEL_SERIALIZATION_MODE: "json" } as const;

/** Why a spawn with `ipc` is refused where host node does not run it (host mode off, or a backend of its own). */
export function noIpcHere(command: string): string {
  return `${command}: an IPC channel (ipc: true) needs a host node process; this pod runs it in the guest (hostExec off)`;
}

/**
 * The ProcessIpc on the app's end of a channel. Node's own messages on it (`{ cmd: "NODE_..." }`: handles, cluster's)
 * are not the app's and are left out, as node's `message` event leaves them out. A process that did not start
 * (`exit` rejects) ends it; one that ran ends it on the port.
 */
export function processIpc(port: MessagePort, exit: Promise<unknown>): ProcessIpc {
  const te = new TextEncoder();
  const td = new TextDecoder();
  const messages = new Set<(message: unknown) => void>();
  const disconnects = new Set<() => void>();
  let connected = true;
  let partial = "";
  const ended = () => {
    if (!connected) return;
    connected = false;
    port.onmessage = null;
    port.close();
    for (const l of [...disconnects]) l();
    messages.clear();
    disconnects.clear();
  };
  exit.catch(ended);
  port.onmessage = ({ data }: MessageEvent<IpcFrame>) => {
    if (data?.type === "ipc-end") return ended();
    if (data?.type !== "ipc" || !(data.data instanceof Uint8Array)) return;
    const lines = (partial + td.decode(data.data, { stream: true })).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      if (!line) continue;
      let message: unknown;
      try {
        message = JSON.parse(line);
      } catch {
        // (not node's framing: nothing of the app's)
        continue;
      }
      if (message && typeof message === "object" && typeof (message as { cmd?: unknown }).cmd === "string" && (message as { cmd: string }).cmd.startsWith("NODE_")) continue;
      for (const l of [...messages]) l(message);
    }
  };
  return {
    send(message: unknown): void {
      const text = JSON.stringify(message);
      if (text === undefined) throw new TypeError("ipc.send: the message is not a JSON value");
      if (!connected) return;
      const data = te.encode(text + "\n");
      port.postMessage({ type: "ipc", data } satisfies IpcFrame, [data.buffer]);
    },
    disconnect(): void {
      if (!connected) return;
      port.postMessage({ type: "ipc-end" } satisfies IpcFrame);
      ended();
    },
    get connected() {
      return connected;
    },
    on(event: "message" | "disconnect", listener: ((message: unknown) => void) | (() => void)): () => void {
      if (event === "message") {
        const l = listener as (message: unknown) => void;
        if (connected) messages.add(l);
        return () => void messages.delete(l);
      }
      if (event === "disconnect") {
        const l = listener as () => void;
        if (connected) disconnects.add(l);
        return () => void disconnects.delete(l);
      }
      throw new TypeError(`ipc.on: unknown event ${String(event)}`);
    },
  } as ProcessIpc;
}
