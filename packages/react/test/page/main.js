// Renders the components on the SDK's in-memory backend; the test reads the DOM.
import { StrictMode, createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import "@xterm/xterm/css/xterm.css";
import { Pod } from "@webpodjs/sdk";
import { createMemoryBackend } from "@webpodjs/sdk/testing";
import { PodFileTree, PodPreview, PodProvider, PodTerminal, useProcess, usePod } from "../../dist/index.js";

window.__boots = 0;
async function boot() {
  window.__boots++;
  const pod = await Pod.boot({ backend: createMemoryBackend() });
  await pod.fs.mkdir("/w/sub", { recursive: true });
  await pod.fs.writeFile("/w/a.txt", "a");
  await pod.fs.writeFile("/w/sub/b.txt", "b");
  // More than a process's outputBuffer (1 MiB): the components read all of it.
  await pod.fs.writeFile("/big.txt", "x".repeat(1536 * 1024) + "the end\n");
  window.__pod = pod;
  return pod;
}

function Output() {
  const p = useProcess("echo", ["hello", "from", "useProcess"]);
  return h("pre", { id: "proc" }, p.output, p.exit ? `exit ${p.exit.code}` : "");
}

function BigOutput() {
  const p = useProcess("cat", ["/big.txt"], { maxOutput: 20 });
  return h("pre", { id: "big" }, p.output, p.exit ? `exit ${JSON.stringify(p.exit)}` : "");
}

function Status() {
  const { status } = usePod();
  return h("p", { id: "status" }, status);
}

function App() {
  const [selected, setSelected] = useState("");
  return h(
    "div",
    null,
    h(Status),
    h(PodFileTree, { root: "/w", selected, onSelect: setSelected }),
    h("p", { id: "selected" }, selected),
    h(Output),
    h(BigOutput),
    h("div", { id: "term", style: { width: 400, height: 120 } }, h(PodTerminal, { command: "echo", args: ["terminal", "works"] })),
    h("div", { id: "bigterm", style: { width: 400, height: 120 } }, h(PodTerminal, { command: "cat", args: ["/big.txt"], onExit: (s) => (window.__bigTermExit = s) })),
    // The memory backend has no networking: the wait fails at once (the test gives the pod a port, then Retry).
    h("div", { id: "preview" }, h(PodPreview, { port: 3000, timeout: 200 })),
  );
}

// StrictMode mounts, unmounts and remounts: still one pod.
createRoot(document.getElementById("root")).render(h(StrictMode, null, h(PodProvider, { boot, fallback: h("p", { id: "status" }, "booting") }, h(App))));
