# Listening ports (`pod.net.on("listen" | "close")`)

Status: implemented (the API, the host processes' side, the execution origin's relay, the agent's `listen-watch`). The kernel notification below is a follow-up.

An IDE that forwards ports automatically (VS Code's port forwarding, a preview list) has to know when a program in the pod starts listening on a TCP port, and when it stops. The app can't see that today: the net Worker knows a port only once something connects to it, and a guest's own `/proc/net/tcp` would have to be read by a process the app starts. This document describes events for it, and what each side of the pod has to do.

## API

```ts
interface PodListen {
  port: number;
  /** The address it listens on, as the process gave it: "0.0.0.0", "::", "127.0.0.1", "::1" (a name: as given). */
  address: string;
  /** Where the process runs. */
  runner: "host" | "guest";
  /** Its pid (a host process's, or the guest's; a host process the guest's node shim started has the shim's), null when not known. */
  pid: number | null;
  /** Its command line, space-separated, when known (at most 512 bytes). */
  command?: string;
}

interface PodNet {
  // ... expose, connect
  /** "listen": a process of the pod listens on a TCP port; "close": that listener is gone. */
  on(event: "listen" | "close", listener: (e: PodListen) => void): () => void;
  /** The pod's listening TCP ports now. */
  listening(): Promise<PodListen[]>;
}
```

- An entry is keyed by `runner`, `address` and `port`: a process that listens on `127.0.0.1:3000` and `::1:3000` has two. A `close` carries the same fields as the `listen` it ends.
- Events come in the order the listeners came and went on each side. Between the host and the guest there is no order: a port is held by one side at a time, because the two share one port space (agent protocol, "Host listen").
- A port a host process holds in the guest (HostListen) is reported once, as `runner: "host"`, never also as the guest's.
- A new `listen` listener first gets one for each port open then (the guest's once its first snapshot came), then each change. Subscribing is what starts the guest's watch (below), and the last unsubscribe ends it; `listening()` takes one snapshot without starting it.

## Host processes

The controller already registers every listen (the net Worker and the agent's HostListen) and every unlisten. It also knows a process's end, which closes that process's listens. These become the host side's events: `listen` once the listen succeeded (the port is known, including port 0's pick), and `close` at unlisten or at the process's end. `pid` is the process's, and `command` is its argv from its `proc-info`. The table is the same one `/proc/net/tcp` reads.

This needs no guest. So it works before the guest is up (host processes started early) and in a pod without one (pure host mode).

## Guest processes (agent: `listen-watch`)

The guest's own programs (a server started in a terminal or by `pod.spawn` of a guest command) are seen only by the guest's kernel. The agent watches them when the host asks.

### Detection

| Way | Cost | Latency |
|---|---|---|
| Read and parse `/proc/net/tcp` (`tcp6` too where the kernel has IPv6) | the kernel formats a line for every socket in every state (established, time-wait); text parsing | the poll interval |
| **`NETLINK_SOCK_DIAG` dump** (`SOCK_DIAG_BY_FAMILY`, `AF_INET`, states `1 << TCP_LISTEN`) | the kernel walks only the listening hash and sends binary records (address, port, uid, inode); no formatting | the poll interval |
| A kernel notification (a small patch: a generation counter bumped by `inet_csk_listen_start` / `inet_csk_listen_stop`, readable and pollable from `/proc`, as `0002-fsnotify-watched` adds `/proc/fs/fsnotify_watched`) | none while nothing changes: the agent blocks in `poll()`, then dumps once | immediate |

The guest kernel has `CONFIG_INET_DIAG=y` and `CONFIG_INET_TCP_DIAG=y`, and no IPv6. The agent uses the sock_diag dump, and falls back to `/proc/net/tcp` where the dump fails (another kernel). The kernel notification is a follow-up: it removes the polling, but needs a kernel build. The agent would use it where present (`/proc/net/webpod_listen_gen`, say) and poll otherwise.

**Polling.** The interval is 1 s while the host watches, and 250 ms for 5 s after the agent starts a process (Spawn, a shim's guest node), since that is when a server usually starts. A terminal's own commands are not seen by the agent, so they get the 1 s interval: VS Code scans every 2 s at the least. The guest's kernel is tickless when idle (`CONFIG_NO_HZ_IDLE`), so a poll is a wakeup that would not otherwise happen. One dump of a few listening sockets is a few syscalls. Measured natively (x86-64 Linux, 20 listeners open, `cargo test --release bench_poll -- --ignored` in `crates/webpod-agent`): a sock_diag dump takes 32 µs, `/proc/net/tcp` 870 µs, and a whole poll (the dump, leaving out the agent's own sockets, nothing new) 26 µs. Under the emulator's TCG that is expected to be 10 to 50 times as much, about 0.3 to 1.5 ms of the engine's time per second while watched. The in-pod figure (the engine's idle CPU with and without a watch) is still to be measured on a booted pod. A pod nobody watches does not poll at all.

**What is reported.** The agent leaves out its own sockets: its HostListen listeners (those are the host's, above) and HostConnect's one-time listeners, by their inodes (`fstat` of its fds). For a socket it has not seen before, it finds the process by the inode (`/proc/[0-9]*/fd/*` links `socket:[inode]`, once per new socket, not per poll) and reads its `/proc/<pid>/cmdline`. If the socket is gone first, or the process belongs to another user's namespace, `pid` is null.

### Protocol

New tags (`listen-watch` in Hello):

| Tag | Direction | Message | Fields |
|---|---|---|---|
| 0x22 | host → guest | WatchListen | req u32, interval_ms u32 (0: stop watching) |
| 0x98 | guest → host | Listening | req u32, full bool, [(open bool, addr str, port u16, uid u32, pid u32 (0: not known), command str)] |

- **WatchListen** with an interval starts (or changes) the watch. It is answered at once by **Listening** `{ req, full: true }`, the whole table. After that, changes come as **Listening** `{ req: 0, full: false }`, which hold only the sockets that opened (`open`) or closed since the last one. Interval 0 stops the watch and is answered by a full snapshot too: that is how `listening()` asks once without starting the watch.
- A new session (an agent restart, a Resume, a boot snapshot resumed) has no watch. The host sends WatchListen again if anyone still watches. The full snapshot then replaces the host's view of the guest: an entry it does not list gets a `close`, and a new one gets a `listen`.
- Without `listen-watch` (an older agent or image) there are no guest entries. `listening()` then has the host's only.

## The SDK

- `Pod.net.on` and `listening()` merge the sources of listening ports, each a `PodListens` (`watch(listener)`: the open ones as `listen`, then each change; `snapshot()`): the host side, `HostExecSide.listens` (the controller's listen table), and the backend's, `PodBackend.listens` (the agent backend's guest watch). They keep one table keyed as above, and emit only changes.
- The first `on` subscriber makes the backend send WatchListen, and the last unsubscribe stops it.
- **Execution origin.** The pod runs in the frame, so the frame's Pod does the merging. The app's `pod.net.on` sends `net.watch` over the frame's RPC, the frame forwards the events as `netListen` (as `agentRestart` is forwarded), and `listening()` is an RPC call. The app's own host-exec side (`RemoteHostExec`) adds nothing, so nothing is counted twice.
- **Before the guest is ready** (host processes first): host events come at once. The guest's snapshot comes once the agent is ready, if someone watches by then; `listening()` before then has the host's only.
- **Without a guest** (pure host mode): host events only.

## Tests

- **Agent** (Rust, guest-free where possible): the sock_diag parser on recorded replies, the `/proc/net/tcp` fallback parser, the exclusion of the agent's own listeners, and deltas after a poll.
- **SDK** (mock Worker and mock agent backend): merging, dedupe, a `close` at a process's end, the reconciliation after a new session, `listening()` without a watch, and the execution origin's relay.
- **e2e** (a booted pod): `python3 -m http.server` / `node server.js` in the guest and `vite` on the host give `listen`, then `close` when they are killed. Idle CPU with and without a watch is measured.
