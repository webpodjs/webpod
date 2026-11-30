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
  by the net Worker. HTTPS works for allowed hosts (the pod CA is installed in the guest). Raw TCP
  (databases, SSH, git) to listed endpoints goes through a relay: `tcp: ["github.com:22"]` with
  `relay: { url, getToken }` adds one relay route per endpoint, nothing more.
- **Previews**: this example never shows what the guest serves; it only reads output and files.
  If you add a preview (`pod.net.expose`, `<PodPreview>`) of a server the agent's code started,
  that page runs on your app's origin with your app's privileges (its storage, its pods, its relay
  tokens). Until previews get an origin of their own, deploy such an app on a dedicated origin
  that holds no other data or sessions (`docs/deploy.md`, "Previews and isolation").
- **Limits**: each run gets its own directory under `/sandbox`, is killed with SIGKILL after
  `timeoutMs`, and its output is capped at 1 MiB per stream. Leave room for emulation: node
  itself takes about 8 s to start and its first `fetch()` about 20 s more (Chromium), so the
  page's default timeout is 60 s.

```js
const sandbox = await createSandbox({ tcp: ["github.com:22"], relay: { url: "wss://relay.example/v1/connect", getToken } });
await sandbox.run({ code: "import net from 'node:net'; net.connect(22, 'github.com').once('data', (d) => console.log(String(d)))" });
// SSH-2.0-babeld-...
```

```sh
# from the repo root, as for examples/mini-ide (node image, Workers, SDK)
cd examples/agent-sandbox && WEBPOD_ENGINE=/path/to/engine-dist npx vite
node test/e2e.mjs http://localhost:5173/      # runs, files, timeout, blocked host
```

### Raw TCP with a local relay

`vite.config.js` sets the plugin's `devRelay`: under `vite dev` the dev server signs relay tokens
(only for the endpoints in `WEBPOD_RELAY_ALLOW`, default `github.com:22`) and the page passes
`devRelay` to the sandbox when the TCP field (or `?tcp=host:port`) is set. Run a relay with the
same secret:

```sh
export WEBPOD_RELAY_SECRET=$(openssl rand -hex 32)
cargo run -p webpod-relay -- serve --listen 127.0.0.1:8790 --secret-env WEBPOD_RELAY_SECRET &
WEBPOD_ENGINE=/path/to/engine-dist npx vite           # same shell: the dev server signs with it
# open http://localhost:5173/?tcp=github.com:22, or:
RELAY=1 node test/e2e.mjs http://localhost:5173/      # also reads an SSH banner (RELAY_TCP=host:port)
```

In production your backend issues the tokens (`docs/relay-protocol.md`, "Issuing tokens").

