import { useCallback, useEffect, useState } from "react";
import { bootPod, preview } from "virtual:webpod";
import { PodFileTree, PodPreview, PodProvider, PodTerminal, usePod, useProcess } from "@webpodjs/react";
import { ROOT, files } from "./template.js";

// Boots the node image and writes the template project on first use (the data disk persists it).
async function boot() {
  const dec = new TextDecoder();
  const pod = await bootPod({
    image: "node",
    id: "mini-ide",
    // The guest console (hvc0), for the browser console and test/e2e.mjs.
    onConsole: (bytes) => (window.__console = (window.__console ?? "") + dec.decode(bytes, { stream: true })),
  });
  window.__pod = pod;
  const exists = await pod.fs.stat(`${ROOT}/server.js`).then(() => true, () => false);
  if (!exists) {
    for (const [name, text] of Object.entries(files)) {
      const path = `${ROOT}/${name}`;
      await pod.fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
      await pod.fs.writeFile(path, text);
    }
  }
  return pod;
}

function Editor({ path }) {
  const { pod } = usePod();
  const [text, setText] = useState("");
  const [saved, setSaved] = useState(true);
  useEffect(() => {
    if (!path) return;
    let live = true;
    pod.fs.readFile(path, "utf8").then((t) => live && (setText(t), setSaved(true)), () => live && setText(""));
    return () => void (live = false);
  }, [pod, path]);
  const save = useCallback(async () => {
    await pod.fs.writeFile(path, text);
    // The guest flushes writes to the data disk every few seconds; sync so a reload keeps them.
    await pod.exec("sync", []);
    setSaved(true);
  }, [pod, path, text]);
  if (!path) return <div className="empty">Select a file</div>;
  return (
    <div className="editor">
      <div className="bar">
        {path} {saved ? "" : "●"} <button onClick={save} disabled={saved}>Save</button>
      </div>
      <textarea
        spellCheck={false}
        value={text}
        onChange={(e) => (setText(e.target.value), setSaved(false))}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key === "s") {
            e.preventDefault();
            void save();
          }
        }}
      />
    </div>
  );
}

function Server() {
  const p = useProcess("node", [`${ROOT}/server.js`], { cwd: ROOT });
  return (
    <div className="bar">
      server: {p.error ? `failed: ${p.error.message}` : p.running ? "running" : p.exit ? `exited (${p.exit.code ?? p.exit.signal})` : "starting"}{" "}
      <span className="log">{p.output.trim().split("\n").pop()}</span>
    </div>
  );
}

function Ide() {
  const [path, setPath] = useState(`${ROOT}/public/index.html`);
  return (
    <div className="ide">
      <aside>
        <PodFileTree root={ROOT} selected={path} onSelect={setPath} filter={(e) => e.name !== "node_modules"} />
      </aside>
      <main>
        <Editor path={path} />
        <div className="terminal">
          <PodTerminal command="sh" args={["-l"]} cwd={ROOT} />
        </div>
      </main>
      <section className="preview">
        <Server />
        <PodPreview port={3000} fallback={<div className="empty">Starting the server…</div>} />
      </section>
    </div>
  );
}

export function App() {
  return (
    <PodProvider
      boot={boot}
      preview={preview}
      fallback={<div className="empty">Booting the pod (about 15 s on a cold start)…</div>}
      error={(e) => <div className="empty">Boot failed: {e.message}</div>}
    >
      <Ide />
    </PodProvider>
  );
}
