import { useCallback, useEffect, useRef, useState } from "react";
import { bootPod, preview } from "virtual:webpod";
import { PodFileTree, PodPreview, PodProvider, PodTerminal, usePod, useProcess } from "@webpodjs/react";
import { FAST_ROOT, ROOT, fastFiles, files } from "./template.js";

// The fast mode (default): node, npm and npx run as host processes, in the browser's own JavaScript
// engine, on the node-fast image, in the SDK's execution origin (docs/host-exec.md). ?mode=guest: the
// regular mode, node in the pod's emulated Linux (the node image), in this page. Each has its own pod.
const MODES = {
  fast: { id: "mini-ide-fast", image: "node-fast", root: FAST_ROOT, files: fastFiles, first: "index.html", label: "fast mode: node and npm on the browser's engine" },
  guest: { id: "mini-ide", image: "node", root: ROOT, files, first: "public/index.html", label: "regular mode: node in the pod's Linux" },
};
const mode = new URLSearchParams(location.search).get("mode") === "guest" ? "guest" : "fast";
const M = MODES[mode];

// Boots the mode's pod and writes its template project on first use (the pod persists it).
async function boot() {
  const dec = new TextDecoder();
  const pod = await bootPod({
    image: M.image,
    id: M.id,
    ...(mode === "fast" ? { hostExec: { node: true } } : { executionOrigin: false }),
    // The guest console (hvc0), for the browser console and test/e2e.mjs.
    onConsole: (bytes) => (window.__console = (window.__console ?? "") + dec.decode(bytes, { stream: true })),
  });
  window.__pod = pod;
  window.__fallbacks = [];
  pod.hostExec.on("fallback", (e) => window.__fallbacks.push(e));
  const exists = await pod.fs.stat(`${M.root}/${Object.keys(M.files)[0]}`).then(() => true, () => false);
  if (!exists) {
    for (const [name, text] of Object.entries(M.files)) {
      const path = `${M.root}/${name}`;
      await pod.fs.mkdir(path.slice(0, path.lastIndexOf("/")), { recursive: true });
      await pod.fs.writeFile(path, text);
    }
  }
  return pod;
}

// The mode, host mode's status and what ran in the guest instead (fallback events).
function ModeBar() {
  const { pod } = usePod();
  const [fallbacks, setFallbacks] = useState([]);
  useEffect(() => pod.hostExec.on("fallback", (e) => setFallbacks((f) => [...f, e].slice(-5))), [pod]);
  const s = pod.hostExec.status;
  const other = mode === "fast" ? "guest" : "fast";
  return (
    <header className="mode">
      <b>{M.label}</b>
      <span className="status">hostExec: {s.node}{s.reason ? ` (${s.reason})` : ""}</span>
      {fallbacks.map((f, i) => (
        <span key={i} className="fallback" title={f.reason}>
          in the guest: {f.argv.join(" ").slice(0, 60)} ({f.reason})
        </span>
      ))}
      <a href={`?mode=${other}`}>switch to the {other === "fast" ? "fast" : "regular"} mode</a>
    </header>
  );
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

const state = (p) => (p.error ? `failed: ${p.error.message}` : p.running ? "running" : p.exit ? `exited (${p.exit.code ?? p.exit.signal})` : "starting");
const last = (p) => p.output.trim().split("\n").pop();
// Whether the server said it listens (the template server's "listening on", vite's "Local:"), and from then on (its
// output is the last 100,000 characters): the preview is shown once it did, so that a server slower to start than
// PodPreview's wait for its port (120 s: a first visit on a slow network, the image still downloading) gets its
// preview all the same.
function useListening(p) {
  const now = /listening on|Local:/.test(p.output.replace(/\x1b\[[0-9;]*m/g, ""));
  const [said, setSaid] = useState(false);
  useEffect(() => void (now && setSaid(true)), [now]);
  return said || now;
}

// Guest mode: the template's Node server on port 3000.
function GuestPreview() {
  const p = useProcess("node", [`${ROOT}/server.js`], { cwd: ROOT });
  const listening = useListening(p);
  const starting = <div className="empty">Starting the server…</div>;
  return (
    <>
      <div className="bar">
        server: {state(p)} <span className="log">{last(p)}</span>
      </div>
      {listening ? <PodPreview port={3000} fallback={starting} /> : starting}
    </>
  );
}

// Fast mode: npm install (a line per registry request, shown until the preview is up), then vite dev on
// port 3000, both host processes.
function FastPreview() {
  const install = useProcess("npm", ["install", "--no-audit", "--no-fund", "--loglevel=http"], { cwd: FAST_ROOT });
  const ok = install.exit?.code === 0;
  const dev = useProcess(ok ? "npm" : null, ["run", "dev"], { cwd: FAST_ROOT }, [ok]);
  const p = ok ? dev : install;
  const listening = useListening(dev);
  const log = p.output.trim().split("\n").slice(-30).join("\n");
  const pending = <pre className="empty">{ok ? "Starting vite…" : "npm install…"}{"\n"}{log}</pre>;
  return (
    <>
      <div className="bar">
        {ok ? "vite dev" : "npm install"}: {state(p)} <span className="log">{last(p)}</span>
      </div>
      {ok && listening ? <PodPreview port={3000} fallback={pending} /> : pending}
    </>
  );
}

// The terminal's shell, and another once it ends (exit, Ctrl-D): a line says how it ended, Enter or the button starts
// the next one (the terminal stayed as it was and looked stuck).
function Shell() {
  const [run, setRun] = useState(0);
  const [exited, setExited] = useState(null);
  const box = useRef(null);
  const restart = useCallback(() => {
    setExited(null);
    setRun((n) => n + 1);
  }, []);
  // The new terminal takes the keyboard (the button had it).
  useEffect(() => {
    if (run) box.current?.querySelector(".xterm textarea")?.focus();
  }, [run]);
  return (
    // (capture: xterm.js stops the keys it takes; not "terminal", xterm.js's own element's class)
    <div className="shell" ref={box} onKeyDownCapture={(e) => exited && e.key === "Enter" && e.target.tagName !== "BUTTON" && restart()}>
      <PodTerminal key={run} command="sh" args={["-l"]} cwd={M.root} onExit={setExited} style={{ height: "auto", flex: 1, minHeight: 0 }} />
      {exited && (
        <div className="term-exit">
          [process exited with {exited.code === null ? `signal ${exited.signal}` : `code ${exited.code}`}]{" "}
          <button onClick={restart}>Restart the shell</button> or press Enter
        </div>
      )}
    </div>
  );
}

function Ide() {
  const [path, setPath] = useState(`${M.root}/${M.first}`);
  return (
    <div className="ide">
      <ModeBar />
      <aside>
        <PodFileTree root={M.root} selected={path} onSelect={setPath} filter={(e) => e.name !== "node_modules"} />
      </aside>
      <main>
        <Editor path={path} />
        <Shell />
      </main>
      <section className="preview">
        {mode === "fast" ? <FastPreview /> : <GuestPreview />}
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
