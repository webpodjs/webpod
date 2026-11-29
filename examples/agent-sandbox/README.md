# Agent code sandbox

Runs code for an AI agent on a webpod pod in the page: `src/sandbox.js` is a framework-free API
an agent's tool-call handler can use as is.

```js
import { createSandbox } from "./sandbox.js";

const sandbox = await createSandbox({ allow: ["api.github.com"] });   // network allowlist
const r = await sandbox.run({ code: "console.log(6 * 7)", files: { "data.csv": "a,b\n" }, timeoutMs: 10_000 });
// { exitCode: 0, signal: null, timedOut: false, stdout: "42\n", stderr: "", durationMs, dir }
await sandbox.readFile(r.dir + "/output.json");
```

- **Isolation**: the code runs in a Linux guest (QEMU-Wasm) inside the browser tab, not on a server.
- **Network**: `mode: "none"` plus one `fetch` route per allowed host; everything else is refused
  by the net Worker. HTTPS works for allowed hosts (the pod CA is installed in the guest).
- **Limits**: each run gets its own directory under `/sandbox`, is killed with SIGKILL after
  `timeoutMs`, and its output is capped at 1 MiB per stream.

```sh
# from the repo root, as for examples/mini-ide (node image, Workers, SDK)
cd examples/agent-sandbox && WEBPOD_ENGINE=/path/to/engine-dist npx vite
node test/e2e.mjs http://localhost:5173/      # runs, files, timeout, blocked host
```
