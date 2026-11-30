// docs/quickstart.md's App; the booted pod is also left on window.__smoke for check.mjs.
import "@xterm/xterm/css/xterm.css";
import { bootPod, preview } from "virtual:webpod";
import { PodPreview, PodProvider, PodTerminal } from "@webpodjs/react";

const server = "require('http').createServer((q, s) => s.end('hello from the pod')).listen(3000)";
let ready;
window.__smoke = new Promise((r) => (ready = r));

export default function App() {
  return (
    <PodProvider
      boot={async () => {
        const t0 = performance.now();
        const pod = await bootPod({ image: "node", id: "quickstart" });
        ready({ pod, bootMs: Math.round(performance.now() - t0) });
        pod.spawn("node", ["-e", server]);
        return pod;
      }}
      preview={preview}
      fallback={<p>Booting…</p>}
    >
      <div style={{ height: 300 }}><PodTerminal /></div>
      <div style={{ height: 200 }}><PodPreview port={3000} /></div>
    </PodProvider>
  );
}
