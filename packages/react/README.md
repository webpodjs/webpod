# @webpodjs/react

React components for webpod pods. With `@webpodjs/vite-plugin`:

```jsx
import "@xterm/xterm/css/xterm.css";
import { bootPod, preview } from "virtual:webpod";
import { PodFileTree, PodPreview, PodProvider, PodTerminal, useProcess, usePod } from "@webpodjs/react";

export function App() {
  return (
    <PodProvider boot={() => bootPod({ image: "node", id: "my-app" })} preview={preview} fallback={<p>Booting…</p>}>
      <PodFileTree root="/app" onSelect={(path) => console.log(path)} />
      <PodTerminal command="sh" cwd="/app" />
      <PodPreview port={3000} />
    </PodProvider>
);
}
```

| | |
|---|---|
| `<PodProvider boot preview? fallback? error?>` | Boots the pod once per mount (`boot()`, e.g. `bootPod` from `virtual:webpod` or `Pod.boot(...)`), disposes of it on unmount. `preview`: `pod.net.expose` options for `PodPreview`. |
| `usePod()` | `{ pod, status: "booting" \| "ready" \| "error", error }` |
| `<PodTerminal command? args? cwd? env? options? onExit?>` | `command` (default `sh`) on a PTY, in xterm.js, resized with its container (FitAddon). Import `@xterm/xterm/css/xterm.css` once. |
| `<PodPreview port path? waitForPort? timeout? options? fallback? reloadKey? onReady?>` | Waits until the guest port accepts connections (`timeout`, default 120 s), then shows it in an iframe through `pod.net.expose` and the preview service worker; a failure says why, with a Retry button that waits again. While its server is starting (502, 503 or 504 in its port's first 20 s) the preview says so and loads again (`options={{ startRetry: false }}` turns it off, a number sets the seconds). On a preview origin (`relay` in the options, the vite plugin's `previewOrigin`) the iframe is sandboxed (`PREVIEW_SANDBOX`: no top-level navigation). Without one, the page in the iframe runs on the app's origin with the app's privileges: only preview code you trust there (`docs/deploy.md`, "Previews and isolation"). |
| `<PodFileTree root onSelect? selected? filter?>` | Lazily loaded directory tree, kept current with `pod.fs.watch`. |
| `useProcess(command, args?, options?, deps?)` | Runs a command while mounted: `{ output, running, exit, error, kill }`. |
| `waitForPort(pod, port, { timeout?, interval?, signal? })` | Resolves once the guest port accepts TCP connections. |

`npm test` renders them in Chromium (Playwright) on the SDK's in-memory backend; it is skipped when no Playwright browser is installed.
