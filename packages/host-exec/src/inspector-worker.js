// The host inspector's io Worker (docs/design/host-inspector.md, section 2): node's inspector endpoint
// (src/inspector/io.js) on a debugged host process's inspector port. The controller starts it (a process's
// "inspector-open") and listens on the port for it; its connections come from the net Worker (src/net-client.js), the
// pod's port space: host processes, the guest, the page. It holds none of the program's objects: what a session sends
// goes to the process's mailbox, what the process answers comes back on its channel.
//   -> { type: "start", net, debuggee, mailbox, uuid, address, port, req, target, version }   (net, debuggee: MessagePorts)
//   <- { type: "started" } | { type: "error", message }
import { netClient } from "./net-client.js";
import { inspectorServer } from "./inspector/io.js";

self.onmessage = ({ data: m }) => {
  if (m?.type !== "start") return;
  try {
    const shown = (m.address === "0.0.0.0" || m.address === "::" ? "127.0.0.1" : m.address) + ":" + m.port;
    const server = inspectorServer({ uuid: m.uuid, address: () => shown, target: m.target, version: m.version, mailbox: m.mailbox, poke: () => m.debuggee.postMessage({ t: "poke" }) });
    m.debuggee.onmessage = ({ data }) => server.fromDebuggee(data);
    const net = netClient(m.net, { listen: () => ({ port: m.port, req: m.req }) });
    const l = net.listen(m.address, m.port, (peer, attach) => {
      let c = null;
      const stream = attach({ ondata: (b) => c?.data(b), onend: () => c?.end(), onerror: () => c?.end() });
      c = server.connection((bytes) => stream.write(bytes), () => stream.close());
    });
    if (!l || l.error) throw new Error("listen: " + (l?.error ?? "no network"));
    self.postMessage({ type: "started" });
  } catch (e) {
    self.postMessage({ type: "error", message: e?.message ?? String(e) });
  }
};
