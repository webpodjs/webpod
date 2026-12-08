# VS Code's server (REH) in host mode

openvscode-server's remote extension host server (`out/server-main.js`, no web UI involved) runs as a host process with run.mjs --project, natively first: the server starts and answers `/version`, then a client makes an ExtensionHost connection as the workbench does (WebSocket upgrade without frames, the auth / sign / connectionType handshake, the extension host's Ready, init data, its Initialized), with a server on port 5173 meanwhile. A preload (`trace-proc.cjs`, `NODE_OPTIONS`) records what the extension host reads of `/proc` and runs with `child_process.exec`: its port finder's scan at its start, which has to find 5173 and the REH server's 3999 in `/proc/net/tcp`. stderr has the server's output and that record.

```sh
cd packages/host-exec
F=test/fixtures/vscode-reh
node $F/setup.mjs /tmp/vscode-reh && PROJECT_SKIP='\.map$|/\.vsdata' node test/run.mjs --project /tmp/vscode-reh $F/cmds.json
```

The servers need a net Worker (`packages/net-worker/dist`, which run.mjs serves when it is there). setup.mjs downloads openvscode-server's release (its version and sha256 pinned there, about 77 MB) and keeps `out/`, `node_modules/`, `package.json` and `product.json` (its node, its built-in extensions and its web UI's resources are not needed). The commands' variables:

| Variable | |
|---|---|
| `PHASE2=1` | the ExtensionHost connection after `/version` |
| `NAMED_PIPE=1` | the extension host connects back to the server over a named pipe (what the server does on Windows), its socket not handed over IPC: host mode passes no handles over IPC (`send(message, socket)`) |
| `SKIP_SHELL_ENV=1` | `--force-disable-user-env`: the server does not start a login shell to read the user's environment (in a pod, a shell in the guest) |
| `PARENT_PID=1` | the init data's `parentPid` is the server's, as the workbench's is: the extension host checks that it runs (`process.kill(pid, 0)`) and loads `@vscode/native-watchdog` |
