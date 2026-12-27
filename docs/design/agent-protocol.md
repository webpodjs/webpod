# Guest agent protocol

Status: **v1** (protocol version 1), implemented. Agent: `crates/webpod-agent`; host: the SDK's agent backend (`packages/sdk/src/agent/`).

`webpod-agent` runs inside the Linux guest and gives the host process-level control (spawn, stdio streams, signals, exit status, PTY size), instead of typing into the serial console and scraping the output. The wire format lives in `crates/webpod-agent-proto` (std only, no dependencies, builds for `wasm32-unknown-unknown`) so webpod-host uses the same code.

## Transport

The protocol needs one reliable, ordered byte stream per guest. The agent finds it in this order (`webpod-agent` with no arguments):

1. **virtio-console port** `/dev/virtio-ports/org.webpod.agent`. This is the path QEMU-Wasm uses: a `virtserialport` named `org.webpod.agent` whose chardev backend is a webpod-abi ring pair in channel mode. Ring payloads are arbitrary chunks of the byte stream; framing comes from this protocol, not from ring message boundaries.
2. **vsock**, connecting to the host (CID 2) on port 1024.

**Before the agent: the initramfs' hold.** With a root disk, the QEMU-Wasm initramfs (`engines/qemu-wasm/guest/init`, in engines whose `engine-manifest.json` `features` have `hold`) holds before it mounts the pod's data disk, reading text lines from this port, until `go <unix ms> <entropy, hex>` and a newline: it sets the clock, writes the entropy to `/dev/urandom` and goes on (anything else, or nothing for 3 s, lets it go on too: a host that sends nothing). Boot snapshots are taken in that hold ([snapshot.md](snapshot.md) section 4). The host writes the go once `pre-root` is on the console (the port is open then: the engine passes nothing to a port the guest has not opened), or right after resuming a snapshot taken there; the agent starts after it. A go that came after the hold stopped waiting is the boot's first agent's first input: the agent drops it up to its newline (no frame starts with `go `, its length would be above MAX_FRAME), and the SDK sends none once the agent has said Hello.

Explicit options: `--device PATH`, `--vsock-connect CID:PORT`, `--vsock-listen PORT`, and `--stdio` (native tests). Except with `--stdio`, the agent reconnects after the host goes away; on disconnect (and at a Resume) it SIGKILLs the processes it started, each with its process group (what a shell started too). An agent process that dies (killed, out of memory) cannot: pod-init starts another a second later, which first ends the process groups the last one left running and thaws the file systems it froze (Freeze), as recorded in `/run/webpod/agent` (root only; `WEBPOD_AGENT_STATE`, which `--stdio` uses only when set).

## Framing

`u32 LE length` + body; body = one tag byte + fields. Integers little-endian; strings and byte strings are `u32 LE length` + bytes (strings UTF-8). Body at most 1 MiB; data chunks at most 64 KiB. The agent skips a frame above that, or one that does not decode (an unknown tag, a short body), reading its body by the length and answering Error (`skipped...`): the session and its processes go on, and what the frame asked for is not answered. A zero length ends the session (the stream is broken). A Hello after the first (but the one answering a Resume, which ends with `resumed`) is a new session of the agent: the processes of the last are gone. The SDK fails what waits for them with `AGENT_RESTARTED` and goes on with the new session (agents with `rejoin`; `pod.on("agent-restart")`), or ends the connection (older agents).

**Sessions after the first** (`rejoin`, `resync`). Each Hello names its session (`session=<16 hex digits>`, random), and the host answers it with **Rejoin** `{ version, session }` instead of Hello. The boot's first session reads its input from the start. A later one (the last session ended, or the agent process died and pod-init started another) may begin in the middle of what the host sent the last: it drops its input up to the Rejoin that names it (13 bytes: length 11, tag 0x21, the version, the session) and logs how many bytes it dropped. What the host sent before that Rejoin is not done; the host fails it with the old session. An agent process that starts after one that died (`agent.pid` in `/run/webpod/agent` names a process that is gone) writes MAX_FRAME + 8 zero bytes before its Hello: they complete a frame the last one may have cut short, and the zero-length frames after it tell the host to look for the Hello. A host takes a zero-length frame from an agent with `resync` for that only when zeros run from it to the agent's Hello (MAX_FRAME + 16 at most), and a frame that does not decode for a frame cut short only when such a run follows it; anything else is a broken stream.

| Tag | Host -> guest | Fields |
|---|---|---|
| 0x01 | Hello | version u16 |
| 0x02 | Spawn | id u32, command str, args [str], env [(str, str)], cwd opt str, pty opt (cols u16, rows u16), user opt str, then (agents with `landlock`, a confined process) landlock [layer: [rule: path str, flags u8 (1 rw, 2 dir)]] |
| 0x03 | Stdin | id, data bytes |
| 0x04 | CloseStdin | id |
| 0x05 | Signal | id, signal u8 (Linux number) |
| 0x06 | Resize | id, cols u16, rows u16 |
| 0x07 | OutputAck | id, stream u8 (1 stdout, 2 stderr), bytes u32 |
| 0x08 | Fs | req u32, op u8, op fields (below) |
| 0x09 | InstallCa | req u32, pem str |
| 0x0a | FsNotify | [(kind u8, path str)] — no reply |
| 0x0b | Freeze | req u32, paths [str], timeout_ms u32 |
| 0x0c | Thaw | req u32 |
| 0x0d | Reseed | req u32, unix_ms u64, entropy bytes |
| 0x0e | Mount | req u32, source str, target str, fstype str, options str |
| 0x0f | Resume | — |
| 0x10 | FsReplay | req u32, [(kind u8, path str)] — FsNotify answered with Result (`fs-replay`) |
| 0x11 | HostExecInfo | runners [str], mounts [str], excludes [str] (`host-exec`, below) |
| 0x12 | HostStarted | id |
| 0x13 | HostFallback | id, reason str |
| 0x14 | HostOutput | id, stream u8, data bytes |
| 0x15 | HostStdinAck | id, bytes u32 |
| 0x16 | HostTty | id, fd u8, raw bool |
| 0x17 | HostExited | id, kind u8 (0 code, 1 signal), code i32 or signal u8 |
| 0x18 | HostListen | req u32, addr str, port u16, uid u32 (`host-listen`, below) |
| 0x19 | HostUnlisten | req u32 |
| 0x1a | HostConnect | req u32, port u16 (`host-listen`, below) |
| 0x1b–0x1f | reserved for host mode | |
| 0x20 | Kill | req u32, pid i32, signal u8, uid u32 (`kill`, below) |
| 0x21 | Rejoin | version u16, session u64 — the host's Hello to a Hello with `session=` (`rejoin`, above) |
| 0x22 | WatchListen | req u32, interval_ms u32 (0: once, and stop watching) (`listen-watch`, below) |
| 0x23 | UnixListen | req u32, path str, uid u32, gid u32, umask u32 (`host-unix`, below) |
| 0x24 | UnixUnlisten | req u32 |
| 0x25 | UnixConnect | req u32, path str, uid u32, gid u32 |
| 0x26 | UnixData | conn u32, data bytes |
| 0x27 | UnixAck | conn u32, bytes u32 |
| 0x28 | UnixEnd | conn u32 |
| 0x29 | UnixClose | conn u32 |

| Tag | Guest -> host | Fields |
|---|---|---|
| 0x81 | Hello | version u16, agent str |
| 0x82 | Spawned | id, pid u32 |
| 0x83 | SpawnFailed | id, errno i32, message str |
| 0x84 | Output | id, stream u8, data bytes |
| 0x85 | StdinAck | id, bytes u32 |
| 0x86 | Exited | id, kind u8 (0 code, 1 signal), code i32 or signal u8 |
| 0x87 | Error | message str |
| 0x88 | FsResult | req u32, kind u8, reply fields (below) |
| 0x8a | CaInstalled | req u32, bundle opt str, warnings [str] |
| 0x8b | CaSettled | req u32, warnings [str] |
| 0x8c | Result | req u32, errno i32 (0 = ok), message str — answers Freeze / Thaw / Reseed / Mount / FsReplay |
| 0x89 | FsEvents | watch u32, [(kind u8, path str)] — kind 1 create, 2 modify, 3 delete, 4 overflow |
| 0x8d | HostSpawn | id u32, runner u8 (1 node), argv [str], env [(str, str)], cwd str, umask u32, uid u32, gid u32, groups [u32], pid u32, ppid u32, tty 3×bool (fd 0/1/2), cols u16, rows u16, then to a host with the runner `stdio` stdio 3×u8 (fd 0/1/2, below), then to a host with the runner `landlock` too the shim's landlock layers (as Spawn's, "Landlock" below) |
| 0x8e | HostStdin | id, data bytes |
| 0x8f | HostCloseStdin | id |
| 0x90 | HostSignal | id, signal u8 |
| 0x91 | HostResize | id, cols u16, rows u16 |
| 0x92 | HostOutputAck | id, stream u8, bytes u32 |
| 0x93 | HostOutputClosed | id, stream u8 |
| 0x94 | reserved for host mode (HostChildEvent) | |
| 0x95 | HostListening | req u32, errno i32 (0 = ok), port u16 |
| 0x96 | HostConnected | req u32, errno i32 (0 = ok), port u16 |
| 0x97 | Killed | req u32, errno i32 (0 = ok) |
| 0x98 | Listening | req u32, full bool, [(open bool, addr str, port u16, uid u32, pid u32 (0: not known), command str)] (`listen-watch`, below) |
| 0x99 | UnixListening | req u32, errno i32 (0 = ok) (`host-unix`, below) |
| 0x9a | UnixAccepted | req u32, conn u32 |
| 0x9b | UnixConnected | req u32, errno i32 (0 = ok), conn u32 |
| 0x9c | UnixData | conn u32, data bytes |
| 0x9d | UnixAck | conn u32, bytes u32 |
| 0x9e | UnixEnd | conn u32 |
| 0x9f | UnixClose | conn u32 |

`opt` = u8 0/1 then the value; `[T]` = u32 count then elements.

## Semantics

- The guest sends Hello on connect, the host answers with Hello. Version mismatch -> Error. Hello's `agent` string is the agent's name and version, then words naming optional behaviour: `ca-gate` — a Spawn received while an InstallCa is still in its fast path waits for it (and so do the messages after it), so a host may hand the Pod out before CaInstalled and the first process still trusts the CA. `fs-replay` — FsReplay is understood. `fs-sync` — the Fs op Sync is understood. `mount-bind` — Mount takes fstype `bind`. `host-exec` — host mode (below): the host may send HostExecInfo and the other host-mode messages; a host never sends them otherwise. `host-listen` — HostListen and HostUnlisten are understood (below). `pid-max=N` — the guest kernel's pid_max (/proc/sys/kernel/pid_max): the host numbers the processes the guest does not (host mode's children) above it and above 32768, the most this guest's kernel can have, so that a host pid is never a guest one. `kill` — Kill is understood (below). `rejoin` — Hello names its session (`session=<hex>`), answered with Rejoin; a session after the boot's first drops its input up to it ("Framing"). `resync` — an agent process after one that died writes the zero preamble before its Hello. `resume-hello` — the Hello answering a Resume ends with `resumed`. `listen-watch` — WatchListen is understood (below). `host-unix` — the Unix messages are understood (below). `fs-watched` — the Result of an FsReplay batch skipped because nothing in the guest watches its file system says so (below). `landlock` — Spawn's landlock is understood (below).
- Process ids are chosen by the host and unique within a connection.
- Without `pty`, a spawned process is a process group of its own (its pid is the group's id): a Kill of -pid reaches what it starts too, and its `kill 0` does not reach the agent.
- **Kill** `{ req, pid, signal, uid }` (`kill`): kill(2) in the guest, `signal` (0: only the check) to `pid`, a process group when below -1, with the permission user `uid` has (the agent makes the call in a child that takes that uid; 0: the agent's own). Answered by **Killed** `{ req, errno }`: 0, or kill(2)'s errno (ESRCH 3, EPERM 1, EINVAL 22). Host mode signals the group of a host process's guest child with it, and the guest's pids a host process signals (process.kill, with the process's uid).
- With `pty`, the process gets a new session with the PTY as controlling terminal; stdout carries the terminal output, stderr is empty, Ctrl-C is just byte 0x03 on stdin, and CloseStdin sends EOT (a PTY cannot be half-closed).
- **Flow control**: per process and stream, at most 256 KiB of Output may be unacknowledged by OutputAck; the agent stops reading the child's pipe until credit returns, so a slow page backpressures the guest process instead of buffering without bound. Symmetrically the host keeps at most 256 KiB of Stdin unacknowledged by StdinAck.
- Exited is sent after all Output of that process.

## Host mode (`host-exec`)

The guest's `node` can run in the page instead: in images with host mode (`node-fast`: `/usr/local/sbin/node`, first in `PATH`; see [webpod-images](https://github.com/webpodjs/webpod-images)) `node` is this binary, which acts as a shim when called as `node` or `webpod-hostexec`, and the guest's node is `/usr/libexec/webpod/node` (`WEBPOD_GUEST_NODE`).

- **Negotiation.** The agent names `host-exec` in Hello. A host that can run node in the page sends HostExecInfo: its `runners` (`node`; `node --test` and `node --watch` when it runs node:test's runner and watch mode; `stdio` when it takes HostSpawn's `stdio`, which an older host fails as trailing bytes), and the path prefixes its processes see (`mounts`, minus `excludes`, e.g. a workspace's local paths kept on the data disk). It may send it again when that changes. Until the agent has one with `node` (and again after a Resume, or when the host goes), every shim runs the guest's node.
- **Shim.** It runs the guest's node (`execv`, argv, env and stdin untouched) when `WEBPOD_NODE=guest`, `NODE_CHANNEL_FD` is set, a socket is open above fd 2 (a guest parent's stdio pipes above 2: the agent takes fds 0 to 2 only), a node option of argv or `NODE_OPTIONS` is not one host mode runs with (`--inspect*`, `--prof`, `--cpu-prof`, `--jitless`, `--check`, `-i`, unknown ones,...; `--no-maglev`, `--no-sparkplug`, `--invocation-count-for-*` are accepted and ignored by the host; node:test's runner, `--test` with the `--test-*` options it passes on to its children, and watch mode, `--watch` with `--watch-path` and `--watch-preserve-output`, run on the host; `--version`/`-v`, `--help`/`-h` and `--completion-bash` on the command line are printed by the host as node prints them; the SDK's `pod.spawn` and a host process's children check the same list), there is no script and no `-e`/`-p`, `--test` nor one of those (REPL, script on stdin), or the entry is in a fallback table (`/etc/webpod/host-exec.json`, `/workspace/.webpod/host-exec.json`, `$HOME/.cache/webpod/host-exec-fallback.json`: `{ "guest": [pattern] }`, a pattern with `/` a glob on the entry's real path, one without a package or file name). Otherwise it connects to `/run/webpod/hostexec.sock` (`WEBPOD_HOSTEXEC_SOCK`; mode 0666, the agent takes the caller's identity from SO_PEERCRED) and hands over argv, env, cwd, the resolved entry and its fds 0/1/2 (SCM_RIGHTS).
- **Agent.** It answers a shim with Fallback at once when there is no host, no HostExecInfo with `node`, an option of argv or `NODE_OPTIONS` is node:test's (`--test*`, `--experimental-test*`) or watch mode's (`--watch*`) and the runners have no `node --test` or `node --watch` (a host from before ran them as plain node), the cwd or the entry is not under `mounts` (or is under `excludes`), or HostSpawn would be larger than a frame. Otherwise it sends HostSpawn with an id of its own (pid, ppid, uid, gid, groups and umask of the shim, which fds are terminals and their size, and to a host with the runner `stdio` what fds 0 to 2 are: 1 a terminal, 2 `/dev/null`, 3 another character device, 4 a pipe, 5 a socket, 6 a regular file, 7 a directory, 0 something else). An fd 0 that is `/dev/null` is no stdin to the host (a read ends at once, a WASI program finds `/dev/null`: `rg x < /dev/null` searches the cwd); the others come through HostStdin as it is read.
- **Start or fall back.** The host answers HostStarted, or HostFallback (only before HostStarted): the shim then runs the guest's node, which finds stdin as it was.
- **Stdin on demand.** The stdin credit starts at 0: the host grants it with HostStdinAck while the process reads stdin (readStart) and stops granting it after readStop. The agent reads fd 0 only within the credit, so data the process never asked for stays for whoever reads next (`{ node -e 1; cat; } < file`, keys typed in a terminal). EOF is HostCloseStdin.
- **Output.** HostOutput goes to the shim's fd 1 or 2, written by a thread per stream, or by one thread for both when they are one file (a terminal, `2>&1`), which keeps the order they came in; HostOutputAck returns the credit once written (at most 256 KiB unacknowledged per stream, as Output). When the fd has no reader any more (EPIPE: `node x | head -1`) the agent sends HostOutputClosed once; the host then fails the process's later writes to that stream with EPIPE, as in the guest. HostOutput for it is still acknowledged, and dropped.
- **Terminal.** HostTty switches fd `fd` to libuv's raw mode or back; the agent restores the settings at the end. The shim forwards SIGINT, SIGTERM, SIGHUP, SIGQUIT, SIGUSR1, SIGUSR2 and SIGCONT as HostSignal; on SIGWINCH the agent reads the terminal's size and sends HostResize.
- **End.** HostExited comes after all HostOutput. The agent closes its copies of the shim's fds, then the shim exits with the code, or kills itself with the signal (its parent sees WIFSIGNALED). A shim that goes away (killed) gets its host process a HostSignal SIGKILL. When the host goes or a Resume replaces it, a process not started yet runs in the guest's node, a started one ends as by SIGHUP; so does a shim whose agent went away after the start.
- **Known difference.** Ctrl-Z (SIGTSTP) stops the shim, not the host process. Not implemented yet; a possible fix: the shim takes SIGTSTP, sends HostSignal SIGTSTP and stops itself (SIGSTOP), forwards SIGCONT; the host pauses the process's Worker between two turns of its event loop.

## Host listen (`host-listen`)

A host process (host mode, or any process the host runs in the page) that listens on a port has the agent hold the same port in the guest, so both sides see one port space, and forward the guest's connections to it.

- **HostListen** `{ req, addr, port, uid }`: the agent binds and listens on `addr:port` (an IP literal; SO_REUSEADDR as node does; `::` takes IPv4 too unless the guest's `bindv6only` says otherwise, and on a guest kernel without IPv6, the default one, `::` and `::1` are bound as `0.0.0.0` and `127.0.0.1`; port 0: the guest's kernel picks) and answers **HostListening** `{ req, errno, port }` with the port held. A port the guest's programs hold already is EADDRINUSE (98); then the host's listen fails the same way. Once held, a guest program binding it gets EADDRINUSE from the guest's kernel. `uid` is the host process's identity: a port below `/proc/sys/net/ipv4/ip_unprivileged_port_start` is EACCES (13) unless `uid` is 0 (the agent binds as root). An address that is not an IP literal is EINVAL.
- **Forwarding.** Each connection the agent accepts on it is connected to the default gateway (`/proc/net/route`; `WEBPOD_GATEWAY` in tests) on the same port, and bytes are copied both ways (a thread per direction; EOF is passed on as a half-close, an error resets both). Without a default route yet (the guest's DHCP lease, which boot does not wait for and a resumed snapshot gets within a second or so) it waits for one up to 10 s, then resets the connection; agents before reset it at once. The net Worker hands a guest connection to the gateway on a port a host process listens on to that process ([net-worker README](../../packages/net-worker/README.md#host-sockets), "Host sockets"). So `curl localhost:5173` in the guest reaches vite on the host. The page's connections (pod.fetch, previews, pod.net.connect) do not pass through the guest: the net Worker hands them to the host process directly.
- **HostUnlisten** `{ req }` (no answer): closes that listener; connections forwarded already go on, as with node's `server.close()`. Messages are handled in order, so listen → close → listen on one port (vite 8 probes its port that way) needs no wait.
- **Order on the host.** For a fixed port the host registers it on the net Worker before HostListen (and releases it again on an error), so a guest connection right after the listen is not reset; for port 0 it needs the guest's pick first.
- When the host goes or a Resume replaces it, every listener and forwarded connection is closed.
- Without `host-listen` (an older agent) the host's listen only registers on the net Worker: the guest neither sees the port taken nor reaches it.
- **HostConnect** `{ req, port }`, the other way: a host process connects to the pod's localhost and no host process listens there (the net Worker joins those itself), so it is the guest's. The agent connects to `127.0.0.1:port` in the guest (a server bound to the guest's loopback is reached as from the guest), then offers that connection on a one-time listener (`0.0.0.0`, a port the kernel picks) and answers **HostConnected** `{ req, errno, port }` with that port, or the connect's errno (ECONNREFUSED 111); before the guest's lease it waits for its default route up to 10 s first (ENETUNREACH 101 without one). The net Worker dials it from the gateway; the first connection whose source is the default gateway is joined to the guest's (another pod of the page LAN may reach the address too), then the listener closes. Nobody within 10 s: the offer and the connection end. Once joined, the connection has no timeout (the images' agents before 0.4.1 ended one that was idle for 10 s: the accepted socket kept the offer's receive timeout). A Resume or the host's going ends them as the listeners. HostConnect and HostListen both come with `host-listen`, from agent 0.1.4 on.

## Landlock (`landlock`)

A Spawn's `landlock` confines the process and all it starts to its layers of rules, as host-exec's `landlock-run` does a host process's (`docs/host-exec.md`, "landlock-run"; the SDK sends it for a guest child of a confined host process). The agent (`crates/webpod-agent/src/landlock.rs`) makes a ruleset for each layer that handles every file system access of the kernel's Landlock ABI (Linux 6.6: ABI 3), each rule `path` with read, list and execute, or all of them (`rw`), a file's rule a file's rights only; it creates a cgroup of the process's own (`webpod-landlock-<agent pid>-<n>` below its own cgroup on the cgroup2 mount, which it mounts at `/sys/fs/cgroup` at the first such spawn when there is none); the child, before its exec and while still root, moves itself into that cgroup, sets no_new_privs and restricts itself with each ruleset, then takes its user. The kernel without Landlock or no cgroup2 fail the Spawn (SpawnFailed: nothing runs unconfined); a rule whose path the guest has not got (a host share of its own) is left out, granting nothing.

- **Its shims.** A shim's process in such a cgroup (its descendants stay there: moving out writes another cgroup's `cgroup.procs`, which its rules deny) has its HostSpawn carry the layers, to a host whose HostExecInfo names the runner `landlock` (with `stdio`), which confines the host process to them; any other host's shim runs the guest's node (Fallback), which the layers confine.
- **Lifetime.** A cgroup goes once nothing is in it: when its process ends, at the next confined spawn, and those an agent before this one left.
- Hello names `landlock`; without it (an older agent) the SDK runs a confined host process's guest child under the guest's `landlock-run` with `WEBPOD_NODE=guest` instead.

## Host unix sockets (`host-unix`)

Host processes' unix sockets reach the guest's processes, and the other way round, at the same paths. Host processes' sockets live in the controller's registry (`packages/host-exec/src/unix-socket.js`: a listener by its path, a connection a MessagePort pair between two Workers), so without this a guest process (a host process's child that runs in the guest, one that fell back there, the guest's shell) finds the socket file but no listener behind it, and a host process cannot connect to a guest program's socket at all (ECONNREFUSED, "host processes cannot connect to the guest's unix sockets"). js-debug needs the first: its launch, child-process following, JavaScript Debug Terminal and auto-attach start the debuggee with the path of an IPC socket the extension host (a host process) listens on in `os.tmpdir()`, and a debuggee that runs in the guest (one with `--inspect`, which host mode does not run) connects to it; so does VS Code's `code` CLI in a guest terminal, to `VSCODE_IPC_HOOK_CLI`.

The guest's kernel keeps unix sockets on the 9P shares as on a local file system (`/workspace`, `$HOME` and `/tmp`: a server and a client of the guest's on one path talk), so the agent can hold a host listener's path in the guest. The bytes go over this channel, as a process's stdio does: no net Worker in between (a pod without a network has unix sockets too), with the same credit.

- **UnixListen** `{ req, path, uid, gid, umask }` (host -> guest): the agent binds a SOCK_STREAM unix socket on `path` (absolute; a name starting with `\0` is the abstract namespace) as `uid`/`gid`, sets its socket file's mode to 0777 & ~umask (as the host process's own bind made it), listens (backlog 511) and answers **UnixListening** `{ req, errno }` (0, or bind(2)'s errno: EADDRINUSE 98 when a guest program holds the path, EACCES 13, ENOENT 2 without the directory, EINVAL 22 for a relative path or one too long for `sun_path`). As `uid`/`gid`: on a thread of its own whose effective user, group and groups (`gid` alone) are theirs (the raw syscalls, which change that thread only): the directory's permission is checked as theirs, the socket file is theirs, and a guest client's SO_PEERCRED says them. A socket file already there that no guest socket listens on (a connect that does not wait is refused: the host process's own bind made it on the share, or a process that died left it) is replaced, as the host process's bind replaced it; anything else there (a guest program's listener, a file that is no socket) is EADDRINUSE.
- **UnixAccepted** `{ req, conn }` (guest -> host): a guest process connected to that listener; `conn` (u32, the agent's, unique within the agent process) names the connection from then on. It comes before anything else of the connection.
- **UnixConnect** `{ req, path, uid, gid }` (host -> guest): a host process connects to a path no host process listens on; the agent connects as `uid`/`gid` (as above: the socket file's permission is checked as theirs, the server's SO_PEERCRED says them; a full backlog waits, as a blocking connect does) and answers **UnixConnected** `{ req, errno, conn }` (0 and the connection, or connect(2)'s errno with conn 0: ECONNREFUSED 111, ENOENT 2, EACCES 13).
- **UnixData** `{ conn, data }` both ways (at most 64 KiB a frame), **UnixAck** `{ conn, bytes }` both ways (the reader took them: at most 256 KiB of UnixData unacknowledged per direction and connection; the agent stops reading the socket meanwhile, as for Output, so a host side that does not read holds the guest's writer back; the agent acknowledges the host's once written to the socket), **UnixEnd** `{ conn }` both ways (the writer's shutdown, after the data it sent before: the other direction stays open).
- **UnixClose** `{ conn }` both ways, no answer. From the host: what it sent before is still written, then the socket closes (the guest program reads EOF after it, and its writes fail with EPIPE); nothing more comes for `conn`. From the guest: its socket failed, a read (ECONNRESET: the program closed it with bytes it had not read) or a write of the host's data (EPIPE: the program closed its end). A connection whose directions both ended (a UnixEnd each way) is over without one. A message for a connection that is over is dropped.
- **UnixUnlisten** `{ req }` (host -> guest, no answer): closes the listener (once it is done the name is free for the next bind, an abstract one too) and removes its socket file when it is still the one the agent bound (its device and inode); connections accepted already go on. An unknown `req` is nothing.
- **Order.** The host answers a host process's listen once UnixListening came (a guest client right after the listen finds it), whatever its errno (the listen is the host's: host processes still reach it; the log says the guest's programs do not), unless the guest is not up (a staged boot): then the listen succeeds at once and UnixListen goes when the guest is. UnixListen and UnixUnlisten are done in the order they come (a listen, close and listen on one path). A host process's close sends UnixUnlisten; the process removes its socket file on the share too, as libuv does.
- **Lifetime.** A Resume or the host's going closes every listener and connection of the session (the listeners' socket files removed), as `host-listen`'s; a connect still on its way answers nobody. The host binds the listeners still open again, under their requests, once the agent's next session is up (`rejoin`), and its connections of the last session end (a `reset` to their processes).
- **Not carried.** SCM_RIGHTS and SCM_CREDENTIALS (a fd or credentials sent on such a connection: the message's bytes go, its ancillary data not), SOCK_DGRAM and SOCK_SEQPACKET sockets, socket files outside what the guest and host processes share (a host process cannot bind outside the workspace and the shares anyway).
- Hello names `host-unix`; without it (an older agent) host processes' unix sockets stay theirs, as before.
- **Host side** (`packages/sdk/src/host-exec/controller.ts`, the backend's `hostUnix`: `HostGuestUnix` next to `HostGuestPorts`): the controller sends UnixListen for every host process's unix listen (`uid`/`gid` its identity's, `umask` the process's: `unix-listen`'s `umask`), and bridges each connection between the agent's `conn` and its end of a MessageChannel whose other end the process has, in unix-socket.js's protocol (`data`, `ack`, `end`, `reset`): a guest program's as `unix-accept`, a host process's connect to a path no host process listens on through UnixConnect (then `unix-connected`, or its error with the guest's errno and `guest: true`: host-exec does not add its note that the guest's sockets cannot be reached). The process's close of its end (`unix-close`) closes the guest's once the process's `end` came on the port (its last message there); a process that is gone, 50 ms later (what it sent before may still be on its way).

## Read-only trees in the guest

The read-only trees host processes see at `/` (`hostExec.tree`, `pod.hostExec.addTree`: an IDE's server package at `/opt/webcode-server`) are the page's, not the guest's: a process that falls back to the guest and reruns there, or a guest child of a host process, does not find them (js-debug's bootloader and `terminateProcess.sh` are files of the server package). They come to the guest as a 9P share of their own, served read-only from the trees' SharedArrayBuffers, and bind-mounted at the trees' roots. No new agent message: Mount (`9p`) and Mount `bind` (`mount-bind`) do it.

- **The share.** `webpod-trees`, a 9P device after the other shares, which an image declares as it does `webpod-home` and `webpod-tmp` (`webpod-build build --share webpod-trees`, build.json `shares`): its boot snapshot's device layout has it, and an image without it has no trees in the guest (an FS Worker serving one that the snapshot has not boots the pod cold: "extra" shares). Its volume has no mount point (`{ class: "9p", id: "webpod-trees", msize, trees: true }`): nothing mounts it at boot. The FS Worker serves it from the trees the SDK hands it (`{ type: "tree-add", req, share: "webpod-trees", tree: SharedArrayBuffer }`, answered `{ type: "tree-added", req, error? }`; the SharedArrayBuffer itself, no copy), each over the ones before as for host processes (a later tree's entry over an earlier one's, directories merged), with a read-only 9P2000.L server of its own (`packages/fs-worker/src/trees.js`): walk, getattr, read, readdir and readlink from the trees' entries (modes theirs, a directory's 0755, owner root, times the tree's addition), no xattrs, every change EROFS. It keeps nothing in OPFS, and nothing of it is in a disk or memory snapshot; it has no host sessions (host processes have the trees themselves) and no page port.
- **Which trees.** Every tree but npm's (the first of `hostExec.tree`, or the default `tree.bin`: the guest has its own npm at those paths), at its roots: `addTree`'s `roots`, else its packages' and files' directories (`treeRoots`, as the guest's node shim gets them). The host-exec controller hands them over once the guest is up (after a staged boot, at `agent hello`), one added later before `addTree` resolves; one that fails is logged (host processes still have it).
- **Mounts** (the backend's `hostTrees`, `packages/sdk/src/host/backend.ts`; agents with `mount-bind`). With the first tree the SDK mounts the share on `/run/webpod/trees` (Mount `webpod-trees`, `9p`, `ro,trans=virtio,version=9p2000.L,msize=<msize>,cache=none,access=client`), then binds each root that the guest does not have or has empty (an Fs Stat and ReadDir first) with Mount `bind` from `/run/webpod/trees<root>` (the agent makes the directory in the guest's root file system if missing). A root inside one bound already is there with it (the share is all the trees at once). A root the guest has with files in it is left to the guest's, and the log says so. A guest resumed from a memory snapshot may have the share's mounts on the snapshot's 9P session, which the FS Worker does not know: each is unmounted (lazily) before the trees are handed over again; at every boot the FS Worker starts with no trees.
- **What the guest sees.** The same files at the same paths as host processes, read-only: a fallen-back process that reads its package's files, or runs a script there (`terminateProcess.sh` with its mode), works; one that writes there fails with EROFS, as it would on the host. An agent that takes `ro` as Mount's flag (below) mounts it read-only (MS_RDONLY: `ro` in /proc/mounts); an older one mounts it read-write, and every change still fails with EROFS from the server.

## Listening sockets (`listen-watch`)

The guest's own listening TCP sockets, for the host's `pod.net.on("listen")` ([listen-events.md](listen-events.md)).

- **WatchListen** `{ req, interval_ms }`: answered at once by **Listening** `{ req, full: true }` with every listening socket. With an interval, the agent then looks again every `interval_ms` (every 250 ms for 5 s after it starts a process, Spawn), and sends **Listening** `{ req: 0, full: false }` with the sockets that opened (`open`) or closed since, when any did. Interval 0 answers once and ends the watch; so does the next WatchListen (the last one's watch ends), a Resume, or the host's going.
- The sockets come from a sock_diag dump (`NETLINK_SOCK_DIAG`, `SOCK_DIAG_BY_FAMILY`, TCP in state LISTEN, IPv4 and IPv6 where the kernel has it), else from `/proc/net/tcp` and `tcp6`; a socket is the same while its inode is. The agent's own listeners (HostListen's, HostConnect's one-time offers) are left out. `pid` and `command` (the process's command line, space-separated, at most 512 bytes) are its process's, found once per new socket by the `socket:[inode]` links of `/proc/*/fd`; 0 and empty when not found.

## Image defaults

`/etc/webpod/image.json` (written by webpod-build from the OCI config) sets what every spawn starts from: `{ "env": ["K=V",...], "workingDir": "/app", "user": "1000:1000" | "node",... }`. With the file present the agent clears its own environment and applies, in order: the image env (plus a default `PATH` if it has none), the CA variables, the request's env. The cwd defaults to `workingDir` (else `/`). The user (request `user`, else the image's) is resolved like a container runtime does — `uid[:gid]` or `name[:group]` against the guest's `/etc/passwd` and `/etc/group`, supplementary groups from `/etc/group`, `HOME`/`USER`/`LOGNAME` from the passwd entry — and applied with setgroups/setgid/setuid before exec. An unknown user fails the spawn with EINVAL. With no user the process is the agent's (root), and its passwd entry gives the `HOME`, `USER` and `LOGNAME` that the image env does not set (as a container runtime: before such a spawn, a terminal's shell, had no `HOME`).

## File system

Host requests carry a host-chosen `req` id; each gets exactly one FsResult, possibly out of order (the agent runs requests concurrently). Paths must be absolute. Errors carry the Linux errno. Reads and writes are positional chunks of at most 512 KiB, so files of any size stream without per-file state in the guest.

| op | Fields | Reply |
|---|---|---|
| 0 Stat | path str, follow bool (false = lstat) | Stat |
| 1 ReadDir | path | Entries (sorted by name) |
| 2 Mkdir | path, mode u32, recursive bool | Unit |
| 3 Remove | path, recursive bool | Unit |
| 4 Rename | from str, to str | Unit |
| 5 Chmod | path, mode u32 | Unit |
| 6 Symlink | target str, path str | Unit |
| 7 ReadLink | path | Path |
| 8 Read | path, offset u64, len u32 | Data (empty at EOF) |
| 9 Write | path, offset u64, data bytes, create bool, truncate bool, mode u32 | Unit |
| 10 Watch | watch u32, path, recursive bool | Unit, then FsEvents until Unwatch |
| 11 Unwatch | watch u32 | Unit |
| 12 Sync | path (empty: every file system) | Unit — `fsync` of the file and its directory, or `sync` (`fs-sync`) |

FsResult kinds: 0 error (errno i32, message str), 1 Unit, 2 Stat (type u8: 1 file 2 dir 3 symlink 4 other, mode u32, size u64, mtime_ms i64), 3 Entries [(name str, type u8)], 4 Path str, 5 Data bytes.

FsNotify reports changes the host made behind the guest (shared workspace written by the page); the agent replays each through the guest VFS so inotify watchers (vite, nodemon, chokidar, watchdog, inotifywait) fire: modify -> `utimensat` with the current times (IN_ATTRIB, nothing changes); create of a file -> rename to `<path>.~wp`, link back, unlink `<path>.~wp` (IN_MOVED_FROM, IN_CREATE; a version written meanwhile stays); create of an empty directory -> rmdir + mkdir with its mode and owner (IN_CREATE|IN_ISDIR), of one with entries -> `utimensat`; delete -> create-exclusive then unlink (IN_CREATE + IN_DELETE; not once another process opened that file to write or wrote to it). Batches are replayed in order, one at a time ([workspace-fs.md](workspace-fs.md) §3). The host should suppress the echo of these on its side. FsReplay is the same, answered with Result once its batch is done; a batch is skipped while no process in the guest has an inotify mark on that file system (the webpod kernel's `/proc/fs/fsnotify_watched`, read for each batch; with another kernel `/proc/*/fdinfo`, read again after 50 ms when there was none, 200 ms when there was one): a watcher that starts later reads the tree as it then is. A skipped batch is answered 50 ms after the previous skipped one at the soonest, so that a host writing many files sends a few batches a second. While something watches it, only the changes an inotify watch can see are replayed: in a directory with a watch, and a modify of a file with one (the watches' inodes from every inotify fd's fdinfo, read once a batch); a directory the batch made in a watched one gets up to 250 ms to be watched too (a recursive watcher adds a watch when it reads the create) before its entries count as unwatched. With a fanotify fd in the guest, or no inotify watch on that file system (dnotify), every change is replayed. A batch that replayed nothing is answered as a skipped one. With `fs-watched`, the Result of a batch skipped because no process had an inotify mark on that file system has the message `unwatched` (any other answer none): for a second after it, the SDK makes a page `mkdir -p`'s levels in one request rather than one at a time ([workspace-fs.md](workspace-fs.md) §3).

Watches use inotify (recursive watches follow new directories, not symlinks). Events are batched until 30 ms of quiet (at most 200 ms or 512 events per batch); repeats and a modify right after a create in the same batch are dropped. `overflow` means events were lost: rescan.

## Pod CA (TLS interception)

InstallCa carries the Pod root CA **certificate** (webpod-net `PodCa::cert_pem()`); the agent refuses anything containing a private key. Installation is additive (system roots are never replaced), idempotent, and split in two so boot is not held up by the distribution tools:

**Fast path → CaInstalled** (plain file operations, ~15 ms natively):
- writes `/etc/webpod/pod-ca.pem` (the CA alone) and a persistent anchor named after the CA's fingerprint (`/usr/local/share/ca-certificates/webpod-pod-ca-<fp>.crt`, `/etc/pki/ca-trust/source/anchors/webpod-pod-ca-<fp>.pem`), removing anchors of earlier CAs;
- removes a previously installed, different Pod CA from all stores, then appends the CA to every system bundle present (Debian/Alpine/Arch, RHEL, openSUSE paths; creates `/etc/ssl/certs/ca-certificates.crt` if there is none) and to Python certifi bundles (system, `/usr/local`, `/root/.local`, conda, pip's vendored copy);
- sets, for every later spawn and in `/etc/profile.d/webpod-ca.sh`: `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, `PIP_CERT`, `CURL_CA_BUNDLE`, `GIT_SSL_CAINFO`, `DENO_CERT`, `AWS_CA_BUNDLE`, `CARGO_HTTP_CAINFO` (the bundle) and `NODE_EXTRA_CA_CERTS` (the CA alone).

curl, wget, node, requests/pip, git and OpenSSL-based tools trust the CA from this point.

If `/etc/webpod/certs` was made from the current bundle (an earlier boot with the same CA and an unchanged bundle), `SSL_CERT_FILE` already names `/etc/webpod/pod-ca.pem` and `SSL_CERT_DIR` `/etc/webpod/certs` (see the index step below).

**Slow path → CaSettled** (background): `update-ca-certificates` / `update-ca-trust extract`, re-append to bundles they rebuilt, and per JDK replace the `webpod-pod-ca` alias (`keytool -importcert -cacerts`, JDK 8 keystore fallback) and drop stale `debian:webpod-pod-ca-*` entries. On success `/etc/webpod/ca-settled.pem` records the CA, so the next boot with the same CA sends CaSettled immediately. Java may not trust the CA before CaSettled.

**Index, before CaSettled** (background, whenever the bundle changed since the last index): the bundle is split into `/etc/webpod/certs/<subject hash>.<n>` (OpenSSL's `openssl rehash` names, Pod CA included; `.source` records the bundle it came from), then `SSL_CERT_FILE` is set to the Pod CA alone and `SSL_CERT_DIR` to that directory for later spawns and in the profile. OpenSSL clients that use the default paths (Alpine's wget through `ssl_client`, Python's `ssl`, `openssl`) then load one certificate at start-up and look up public roots on demand (relayed TLS that is not intercepted) instead of parsing the whole bundle: under TCG that is ~1.7 s of each start (wget https 2.4 s → 0.95 s). Variables that only take a bundle file (`CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`, `GIT_SSL_CAINFO`,...) keep the full bundle. Natively the slow path takes 1–2.5 s on Debian with a JDK; images that bake the agent should not need any other step.

Verified natively against a locally signed server, including a CA rotation on the same rootfs: curl, wget, node fetch, requests, urllib, git and Java HttpClient trust the current CA only, and `openssl s_client` still verifies a public chain.

## Snapshots and maintenance

- **Freeze** opens each path (failing at once if one cannot be opened), `sync()`s, then `FIFREEZE`s each path's file system (the ext4 data disk under the overlay: `/data`), so a disk snapshot taken by the FS Worker is consistent; guest writes block meanwhile. Already-frozen file systems count as success; on any other error the ones frozen by this request are thawed again. The agent thaws by itself after `timeout_ms` (a lost host must not leave the guest frozen). **Thaw** (`FITHAW`) is idempotent. The SDK's `pod.snapshot()` is Freeze → FS Worker snapshot → Thaw (in `finally`).
- **Reseed** after restoring a memory snapshot: sets `CLOCK_REALTIME` and feeds `entropy` to the kernel RNG (`RNDADDENTROPY`, credited; written to `/dev/urandom` without credit if that is refused), then has the kernel's CRNG reseed from it at once (`RNDRESEEDCRNG`; else at its next interval, up to a minute, until when a resumed guest's random bytes are still the snapshot's). Mandatory, otherwise every Pod restored from the same snapshot shares its RNG state.
- **Mount** is `mount(2)` (target created if missing), e.g. the 9p workspace after a restore: `Mount { source: "webpod-ws", target: "/workspace", fstype: "9p", options: "trans=virtio,version=9p2000.L,msize=1048576,cache=none" }`. Skipped when `source` is mounted on `target` with that type already. `ro` among the options is the mount flag (MS_RDONLY, as mount(8) takes it), the rest the file system's data string (an older agent passes `ro` in the data string, where 9p ignores it). Fstype `bind` (`mount-bind`) bind mounts the directory `source` on `target` unless something is mounted on `target` already; both are made if missing, a new `source` owned like `target`'s parent: a shared folder's local paths (`node_modules` kept on the data disk) in one round trip.

## Building

```sh
rustup target add x86_64-unknown-linux-musl
cargo build -p webpod-agent --release --target x86_64-unknown-linux-musl # static-pie, ~750 KB
```

Native round-trip tests (`cargo test -p webpod-agent`) drive the real binary over `--stdio`.
