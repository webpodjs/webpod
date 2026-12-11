# wasix-lite: processes, pipes, sockets and threads for WASI programs on the host

Status: implemented in host-exec since 0.3.0 (`packages/host-exec/src/wasix-lite.js`, `wasix-proc.js`, `wasix-sock.js`, `wasix-net.js`, `wasi-worker.js`): steps 1 to 4 of §7 (process basics, processes, sockets, threads), and step 5 (`epoll_*`, `fd_event`) since 0.6.0; `webpod.host.caps` says `wasixLite`, `spawn`, `net` and `threads`. The C library, `libwebpod-wasix`, is in [webpod-tools](https://github.com/webpodjs/webpod-tools) (`scripts/tools/common/webpod-wasix-*.c`). The sections below are the design, with "As built" notes where the implementation settled details.

wasix-lite is the part of WASIX (`wasix_32v1`, Wasmer's extension of WASI preview 1) that maps onto what host mode already has: the spawn route and the controller for child processes, the net Worker for sockets, Web Workers on a shared memory for threads. It has no `fork` and no `exec`. It is what git's hooks, editors, pagers, credential helpers and remotes, CPython's `subprocess` and `socket`, and tools such as curl and make need, and what a WASI preview 1 program cannot do.

## 0. Decisions

1. **ABI: `wasix_32v1` names and signatures, a subset.** The functions are wasix-libc's (`api_wasix.h`, generated from `wasix_v1.witx`, at wasix-org/wasix-libc 2025b44a), so a binary built for the subset also runs on Wasmer, and a wasix-libc binary runs here as far as it stays inside it. Every other `wasix_32v1` import is linked to a stub that answers ENOSYS (`stack_checkpoint`/`stack_restore`, which `fork` needs, trap), so a module loads and fails where it uses them, as a program does with a system call the kernel lacks. No new import module of ours.
2. **Binaries: wasi-sdk 34 and wasi-libc as today, plus `libwebpod-wasix.a`** (webpod-tools' scripts/tools/common, next to webpod-posix): `posix_spawn`, `waitpid`, `pipe`, `dup`/`dup2`, `fcntl`'s fd flags, `kill`, `getpid`, `sigaction`, sockets and `getaddrinfo` on the subset's imports, replacing wasi-libc's ENOTSUP stubs (wasi-libc's `pipe`, `dup` and `dup2` link today and fail). One toolchain, one libc; a package imports what it calls and no more. wasix-libc stays a reference and a second source, not the build (§3).
3. **Runtime: in host-exec, on the light WASI Worker.** A module that imports `wasix_32v1` runs split in two: the light Worker becomes the process (an event loop: the controller, its children's ports, net-client, signals) and the wasm runs on a thread Worker of its own, which blocks in `Atomics.wait` (pipe.js's `waitGC` on WebKit) while the process side does the work and writes the answer into shared memory. A WASI preview 1 module without `wasix_32v1` imports runs on the light Worker's own thread, as before.
4. **No fork, no exec, no asyncify, no JSPI.** `proc_fork` would copy the instance's memory and needs asyncify'd binaries; JSPI is not in WebKit. Blocking calls block a thread, as host-exec's 9P and `spawnSync` already do.
5. **The same routes and rules as a host node process** (§5): a wasm program gets nothing a `node` child of the same process could not do.
6. **Order** (§7): file descriptors, pipes and the process basics; `proc_spawn` and `proc_join` over the spawn route; git (its `start_command` on `posix_spawn`, a JS remote helper for https); sockets; threads; CPython.

## 1. What it builds on

| Piece | What it does | What wasix-lite takes from it |
|---|---|---|
| `wasi-preview1.js` (`createWasi`) | WASI preview 1 on an injected fs and stdio; its fd table has stdio, files and directories; `poll_oneoff` waits for stdin and clocks; `sock_*` and `proc_raise` are ENOSYS | the fd table, generalized (§4.2); its preview 1 functions unchanged |
| `wasi-vfs.js` | `wasiFs` over the process's VFS (9P mounts, `/dev`, the read-only tree; prefetch), `wasiStdio` over a stdin pipe | as it is |
| `impl-wasi.js` | node:wasi for node programs (napi-rs substitutes, run.cjs), `WEBPOD_LOCK_OWNER` | nothing: node:wasi is preview 1; wasix-lite is not offered to node programs |
| `wasi-worker.js` | a light Worker per WASI program (no node lib), the controller's protocol 1, its stdin pipe, out messages, exit, fallback | the process side of a wasix-lite program |
| `spawn-route.js` | a child of a host process goes to `node`, `wasi`, `guest` or `answer` | `proc_spawn`'s routing, unchanged |
| `worker.js` `host.spawn` | a child over a MessagePort: stdin a SAB pipe (node children) or `stdin` messages (guest children), output as `out` messages with credit, `exit`, `kill`; `kill-pid` and `listen` through `ctl` | the same messages from the process side |
| `net-client.js`, `udp-socket.js`, `unix-socket.js` | a host process's TCP, UDP and unix sockets: the net Worker's host connections (routes, deny rules, CORS proxy, relay), listens held in the guest by the agent | sockets, from the process side |
| `tools/run.cjs`, `webpod.host` | wpm's runner: `abi: "wasix-lite"` exited 126 before wasix-lite (`caps.wasixLite` was false); `needs` against `caps` | the route sends a wasix-lite plan to the light Worker (§4.6) |
| webpod-tools' `scripts/tools/common/webpod-posix*.c` | what wasi-libc lacks, answered as a system that cannot (`system()` ENOSYS; fork, exec, kill fail) | `libwebpod-wasix.a` replaces those answers where the subset can (§3) |

## 2. The subset

Signatures are `api_wasix.h`'s. "Process side" is the light Worker's JS (§4.1); "wasm thread" is the thread the program runs on.

### 2.1 Process basics (stage 1: no new peer)

| Function | Here | Limits |
|---|---|---|
| `getcwd(path, *len)`, `chdir(path)` | the process's cwd, start's at first; `chdir` checks the directory through the VFS | wasi-libc keeps a cwd of its own (relative paths): libwebpod-wasix's `chdir` sets both |
| `proc_id`, `proc_parent` | the host pid and ppid (the controller's), as `getpid` of a node process | `proc_parent` of another pid: ESRCH unless it is a child |
| `fd_dup(fd)`, `fd_dup2(fd, min, cloexec)` | a new fd on the same open file description (§4.2): `fd_dup`'s the lowest free one, `fd_dup2`'s the lowest from `min` on (F_DUPFD's, Wasmer's) | `fd_renumber` stays preview 1's (`from` goes; Wasmer keeps it): libwebpod-wasix's `dup2(old, new)` closes `new`, then `fd_dup2(old, new, 0)` |
| `fd_fdflags_get/set` | FD_CLOEXEC on the fd (wasix-libc's `fcntl(F_SETFD)`) | |
| `fd_pipe(*r, *w)` | a SAB pipe (pipe.js), its two ends in the fd table: the first reads what the second writes, as Wasmer's (its header calls them both ways) | 64 KB, a Linux pipe's |
| `poll_oneoff` (preview 1) | widened: pipes and sockets as well as stdin and clocks, read and write readiness | `epoll_*`, `fd_event`: §2.5 |
| `tty_get/tty_set` | cols and rows from start's size and resize; `echo` / `line_buffered` set raw mode as `setRawMode` does (HostTty for the shim's processes) | width and height 0 |
| `proc_signals_sizes_get`, `proc_signals_get` | the dispositions the parent passed (`proc_spawn`'s, ignored signals of a guest parent) | wasix-libc's start needs them |
| `callback_signal(name)` | the export the process side calls for a signal (wasix-libc: `__wasm_signal`) | delivered at a call's return or in a wait (§4.4) |
| `proc_raise` (preview 1), `proc_raise_interval` | the signal to itself; an interval timer (`setitimer`, SIGALRM) on the process side | |
| `proc_exit2` | `proc_exit` (no vfork context) | |
| `thread_sleep`, `thread_parallelism`, `thread_id` | `Atomics.wait` with a timeout; the pod's cpus (host-exec's); the thread's id (§2.4) | |

### 2.2 Processes (stage 2)

| Function | Here | Limits |
|---|---|---|
| `proc_spawn3(name, args, envs, fd_ops, sigs, search_path, path)`, `proc_spawn2` (the same with line-feed lists) | the process side sends the controller a `spawn` as `host.spawn` does: spawn-route picks node, wasi (another light Worker), guest or answer; `search_path` looks `name` up in `path` as `execvp`; envs null: the process's | the older `proc_spawn` (preopens, chroot, stdio modes): ENOSYS |
| `fd_ops`: CLOSE, DUP2, OPEN, CHDIR, FCHDIR | applied to a copy of the fd table, in order, before the child's stdio is taken from fds 0 to 2 (§4.3) | an fd above 2 the child keeps: only a pipe or a socket end of a node or wasi child; a guest child gets 0 to 2 |
| signal dispositions | IGNORE or DEFAULT per signal, for the child's `proc_signals_get`; to a node child its ignored signals | a guest child: SIGINT and SIGQUIT ignored only as the agent's spawn allows (none today) |
| `proc_join(*pid, flags, *status)` | the child's exit, kept on the process side until joined; NON_BLOCKING; pid none: any child; status exit or signal | WAKE_STOPPED: never stopped (no job control) |
| `proc_signal(pid, sig)` | a child: its `kill`; another pid: `kill-pid` (the controller: host processes, the guest's with this process's uid) | |

### 2.3 Sockets (stage 3)

| Function | Here | Limits |
|---|---|---|
| `sock_open(af, type, proto)` | INET / INET6 × STREAM (net-client.js), DGRAM (udp-socket.js); UNIX STREAM: unix-socket.js (between host processes) | raw sockets, SEQPACKET: ENOTSUP |
| `sock_connect` | the net Worker's host connection (its routes and deny rules); EINPROGRESS for a non-blocking fd, `sock_status` and `poll_oneoff` after | |
| `sock_bind`, `sock_listen` | `listen` through `ctl`, as a node process's: the agent holds the port in the guest (host-listen), the net Worker hands over the connections | |
| `sock_accept_v2`, `sock_accept` (preview 1) | the accept queue on the process side | |
| `sock_recv`, `sock_send`, `sock_shutdown` (preview 1); `sock_recv_from`, `sock_send_to` | data through the socket's rings (§4.3); UDP datagrams with their address | MSG_PEEK, MSG_WAITALL: ENOTSUP at first |
| `sock_status`, `sock_addr_local`, `sock_addr_peer` | from the connection's state | the peer of an accepted connection: net-client's address |
| `sock_set_opt_*`, `sock_get_opt_*` | NODELAY, KEEPALIVE, REUSEADDR, REUSEPORT, the buffer sizes and timeouts accepted (sizes and timeouts read back as set); others ENOTSUP | |
| `resolve(host, port, *addrs, n)` | the net Worker's `lookup` (the guest's fake-IP table and the relay's DNS, as node's `dns.lookup`) | |

As built: the thread's side is `wasix-sock.js` (the description kind "socket" through createWasi's `hooks.kinds`: `fd_read` and `fd_write` are its recv and send, `poll_oneoff` waits for it), the process side `wasix-net.js`. A socket's buffers are the thread's: a status word (SEQ bumped at each event, STATE, ERR the pending error, ACCEPTQ, BELL, WANT) and two pipe.js rings, rx 256 KB (a datagram as a record with its sender) and tx 64 KB; they go to the process side with the socket's first call (a thread waiting in `Atomics.wait` takes no message), an accepted connection's with its accept. Every socket call is answered at once in channel; a blocking connect, accept, recv or send waits on the socket's own word in 50 ms slices, its signals looked at between them as in a pipe's wait, so no call stays pending on the process side (no call-cancel). What arrives is written into rx as it has room, the rest held with the connection paused (net-client.js then holds it unacknowledged: the net Worker's window throttles the sender) until the thread's doorbell after a read (WANT); tx is taken at the doorbell after a write (BELL), a unix connection's window holding the rest. Conventions agreed with the library: a port in `__wasi_addr_port_t` is the number itself, `sock_send` and `sock_send_to` answer EPIPE without SIGPIPE (the library raises it without MSG_NOSIGNAL; `fd_write` on a socket raises it, as on a pipe), `SO_ERROR` is `LAST_ERROR` read once, a non-blocking connect is EINPROGRESS and then FD_WRITE (its error, a failed one's), `sock_status` of a pipe is ENOTSOCK, resolve's nothing found ENOENT. A stream's bind to port 0 takes an ephemeral port at once (getsockname says it); a bind to a port another socket of the process holds is EADDRINUSE; a connection to one of the process's own listeners has Linux's ports at both ends (CPython's socketpair fallback checks them), and a close of one end resets the other once it sends. The timeouts (RECV, SEND, CONNECT, ACCEPT) apply. Not done: multicast, `sock_send_file`, IPv6 other than the loopback and mapped addresses (the net Worker's are IPv4).

A program's own TLS (curl on OpenSSL) goes through the net Worker as the guest's does: an intercepted https connection whose certificate the pod's CA signs, or, on a route that passes TLS through untouched (the relay's TCP), the server's own. Its CA files are the guest's, at the guest's paths: `/etc/webpod/pod-ca.pem` (the agent's `POD_CA_FILE`, ca.rs), the system bundle, and the hash directory `/etc/webpod/certs` once the agent indexed it. `SSL_CERT_FILE`, `SSL_CERT_DIR`, `CURL_CA_BUNDLE` and the others are the process's environment, as the agent set them for the shim; the runner adds only those missing. Host processes do not see the guest's root file system (their `/` is the read-only tree, npm's files), so the controller puts those files into the read-only tree it hands them, read from the guest once the agent installed the CA: the same paths on both sides, no file of the runner's own. As built: the controller reads the agent's profile (`/etc/profile.d/webpod-ca.sh`), which names the files and variables, when host mode starts and again once the CA is installed and settled (the hash directory comes then); every start (node, worker_threads, wasi, wasix-thread, the shim's) carries them as `rootFiles` on one SharedArrayBuffer (`roTree.add`); a `pod.spawn`'s host process gets the variables it has not got.

### 2.4 Threads (stage 4)

| Function | Here | Limits |
|---|---|---|
| `thread_spawn_v2(*start, *tid)`, `wasi.thread-spawn` (wasi-threads) | another thread Worker with the same Module and the shared memory; it calls the module's `wasi_thread_start(tid, start_args)` | the module's memory must be imported and shared |
| `futex_wait`, `futex_wake`, `futex_wake_all` | `Atomics.wait` / `notify` on the memory (`waitGC` on WebKit) | |
| `thread_join`, `thread_exit`, `thread_signal` | the process side's thread table; a signal to a thread is delivered there as to the process | |

A process with threads has one fd table: its fd calls go through the process side, which then holds the 9P sessions (§4.2). A single-threaded program keeps them on its thread.

The binaries (webpod-tools' scripts/tools/common/toolchain.sh's `WASI_CC_THREADS`, `WASI_THREADS_LDFLAGS` and `setup_common_threads`, libwebpod-wasix's threads build) are wasi-libc's threads target, wasm32-wasip1-threads: a module imports `env.memory` (shared, its maximum the binary's: 1 GiB unless the tool gives another) and `wasi.thread-spawn`, and exports `memory`, `_start`, `wasi_thread_start` and `__wasm_signal`; `thread-spawn` answers a tid from 1 to 0x1FFFFFFF (wasi-libc asserts it) or a negative number (pthread_create's EAGAIN). wasi-libc's waits are the instruction `memory.atomic.wait32`, not `futex_wait`; it has no `pthread_exit` (no unwinding without Wasm exceptions), which libwebpod-wasix adds (below): a thread ends when its start routine returns or it calls `pthread_exit`, `exit` or `proc_exit` in any thread ends the process, as `main`'s return and a trap in any thread do. The test program is wxprobe-threads.js (packages/host-exec/test/fixtures/wxprobe: its `thread-*` subcommands, the expected output native).

Signals with threads, the runner's part as libwebpod-wasix has it (webpod-wasix-signal.c, webpod-wasix-thread.c): the dispositions are the process's; the mask and the signals held are a thread's, a new thread starts with its creator's mask, and `pthread_sigmask` is `sigprocmask`.

- A signal of the process's (the owner's kill, a `proc_signal`, SIGALRM of `proc_raise_interval`, SIGCHLD) runs on the main thread, the one of `_start`: the runner calls `__wasm_signal` there, at its next call's return or in its wait (§4.4), and interrupts no other thread's wait. A signal the main thread blocks is held for it until it unblocks it, even if another thread does not block it (Linux would give it to that thread).
- A thread's own signal runs on that thread: SIGPIPE of its write (`__wasm_signal` on the thread that wrote, at that call's return); `raise` and `kill` of the process itself are the library's, in the calling thread at once; `thread_signal` is the target thread's (libwebpod-wasix's `pthread_kill`).
- `__wasm_signal`'s answer DEFAULT, on any thread, ends the process and all its threads, as by the signal.
- A thread in `memory.atomic.wait32` (`pthread_join`, a mutex, a condition) cannot be interrupted by the runner, as a computation without calls cannot: libwebpod-wasix's threads build waits in slices of 100 ms (wasi-libc's weak `__wasilibc_futex_wait_maybe_busy`, webpod-wasix-thread.c), a `sched_yield` between two, at whose return the thread takes its signals: their handler, or their default action (a SIGTERM ends a process whose main thread waits in a join), within 100 ms; a wait in which a handler ran answers EINTR, as Linux's futex wait does, which `sem_wait` and `sem_timedwait` return, while a mutex, a condition and a join wait again (musl's). The threads build's `<unistd.h>` (wasix-include) says `_POSIX_SEMAPHORES`, which wasi-libc's leaves out though it has musl's semaphores, so that what looks for it waits on them rather than on a condition: CPython's locks and joins, whose EINTR is Ctrl-C's KeyboardInterrupt. SIGKILL ends the process anyway.

As built: a module that imports its memory runs with threads from its start (wasi-worker.js `threaded`), one that imports no `wasix_32v1` function too (a program of wasi-threads alone: a wasm32-wasip1-threads build of Rust's std or of wasi-sdk's pthreads, which takes these threads and WASI preview 1). The process side reads the import's limits from the binary, makes the shared memory, and starts each thread as a thread Worker of the process (the controller's `wasix-thread`; the main thread's tid is 1, the others' from 2, at most 64 at once: past them `thread-spawn` is negative). `thread-spawn` and `thread_spawn_v2` answer once the new thread's Worker has its instance, so `pthread_create` returns with a thread that runs (a Worker takes tens of milliseconds to start), and one that does not start is EAGAIN. A thread keeps what is its own: argv, the environment, the clocks (one monotonic clock for the process, the process side's), random, its signals (a word of its own; the main thread's has the process's), `futex_wait` / `futex_wake` (`Atomics.wait` on the memory in 50 ms slices) and `thread_*`; every other call goes to the process side (§4.2). On WebKit the module's `memory.atomic.wait32` and `wait64` are rewritten into slices with `sched_yield` between them (wasm-gc.js), so that a thread blocked there lets its heap's collection end. `thread_exit` on a thread other than the main one ends it as its start routine's return would (a JavaScript exception thrown from the import unwinds its wasm frames: no Wasm exceptions are needed), `thread_join` waits for that thread's end, `thread_signal` puts the signal in that thread's word. The interval timer is the process side's, its SIGALRM the main thread's. Another process's kill of a host child that has a handler for the signal reaches the handler (a child's `signals` go to the controller too), where it ended the child before (wxprobe's thread-kill: a child signals its parent).

`pthread_exit` and `pthread_kill` (since 0.6.0) are libwebpod-wasix's (webpod-tools' webpod-wasix-thread.c; wasix-include's pthread.h and signal.h declare them). On a thread `pthread_create` started, `pthread_exit` runs the thread's cleanup handlers (`pthread_cleanup_push`, which `-Wl,--wrap=_pthread_cleanup_push` and `_pthread_cleanup_pop` let it see), keeps its value in the thread's own storage, and calls `thread_exit`: the runtime's exception unwinds the thread's frames, and once the module's export `__webpod_thread_exiting` says so, the thread Worker calls `wasi_thread_start` again on the same thread (its stack and thread-local storage as they were), whose start routine (libwebpod-wasix's, around the program's) returns that value at once: wasi-libc then ends the thread as at a return (its keys' destructors, a joiner woken, a detached thread's stack freed, the thread list unlocked). A C++ destructor in the frames it leaves does not run. On the main thread it runs the cleanup handlers and the keys' destructors, then waits for the threads `pthread_create` started to end and exits 0, as Linux's process does at its last thread's end; the main thread still takes the process's signals meanwhile. `pthread_kill` is `thread_signal` of the thread's tid (`thread_id` in the thread, noted before `pthread_create` returns; the main thread's 1), held by the thread's own mask as its other signals; to itself `raise`'s; a thread that ended ESRCH. A runtime before this ends a thread at its `pthread_exit` without wasi-libc's end (its joiner waits for good). The test program's `thread-pthread-exit`, `thread-main-exit` and `thread-pthread-kill` subcommands have the native build's output.

### 2.5 epoll and eventfd (stage 5)

| Function | Here | Limits |
|---|---|---|
| `epoll_create(*fd)` | an epoll: a description of its own in the fd table (§4.2), its interest list empty | libwebpod-wasix's `epoll_create1(EPOLL_CLOEXEC)` sets FD_CLOEXEC after |
| `epoll_ctl(epfd, op, fd, *event)` | op 0 add, 1 mod, 2 del (wasix-libc's); the fd's events and its `__wasi_epoll_data_t` (24 bytes, given back as they were) | EEXIST, ENOENT, EBADF, EINVAL (an fd that is no epoll, an epoll added to itself) as Linux's |
| `epoll_wait(epfd, *events, max, timeout, *n)` | the interest list's fds as `poll_oneoff`'s subscriptions (read for EPOLLIN, EPOLLPRI, EPOLLRDHUP; write for EPOLLOUT), at most `max` ready ones; timeout in ns, all ones none; a signal in the wait EINTR, as `poll`'s | level-triggered: EPOLLET taken as that (a program that reads until EAGAIN, as edge-triggered ones do, sees no difference); EPOLLONESHOT off once reported, until a mod |
| `fd_event(initial, flags, *fd)` | an eventfd: an 8-byte counter, written to add, read to take (all of it, or 1 with SEMAPHORE); a read of 0 waits, or EAGAIN with O_NONBLOCK; readable when not 0, `poll` and epoll see it | a write past 2^64 - 2 waits, as Linux's |

As built: `wasix-lite.js`'s description kinds `epoll` and `event` (createWasi's `hooks.kinds`, as the sockets'), their waits createWasi's: `epoll_wait` is `poll_oneoff`'s wait (`pollSubs` in `wasi-preview1.js`) on the subscriptions of its list, so it waits for pipes, sockets, stdin, eventfds and other epolls as `poll` does. An interest is by fd, with the description the fd named when it was added: once that fd is closed (or its number another description's), it leaves the list, as Linux's does at its file's last close. With threads, an epoll and an eventfd are the process's, on the process side (§4.2), so a thread's write to an eventfd wakes another thread's `epoll_wait`. Linux's event bits are not WASIX's (EPOLLIN 1, EPOLLOUT 2, EPOLLRDHUP 4, EPOLLPRI 8, EPOLLERR 16, EPOLLHUP 32, EPOLLET 64, EPOLLONESHOT 128): libwebpod-wasix maps them (`webpod-wasix-epoll.c`, `wasix-include/sys/epoll.h`, `sys/eventfd.h`). The test program's `epoll`, `eventfd` and `thread-eventfd` subcommands (wxprobe) have the native build's output.

### 2.6 Not in it

`proc_fork`, `proc_fork_env`, `proc_exec*`, `proc_snapshot` (ENOSYS), `stack_checkpoint`, `stack_restore` (a trap: only asyncify'd `fork` reaches them), `port_*` (a virtual network card), `sock_pair` (ENOTSUP; `fd_pipe` is the pair), `sock_send_file`, multicast, `dl*`, `closure_*`, `call_dynamic`, `reflect_signature`, `context_*`, `clock_time_set` (EPERM). A program that forks gets an error where it forks: git without the spawn patch, CPython's `subprocess` without `posix_spawn` (§6).

## 3. Where the binaries come from

| | wasi-sdk 34 + wasi-libc + libwebpod-wasix (chosen) | wasix-libc (Wasmer's) |
|---|---|---|
| Toolchain | ours (webpod-tools' scripts/tools, sha256-pinned), as every package now | a second sysroot built from wasix-libc's tag with wasi-sdk's clang |
| Imports | preview 1 and the wasix-lite functions the program calls | wasix-libc's start needs `proc_signals_*` and `callback_signal`; it is built with `THREAD_MODEL=posix` (atomics, an imported shared memory) |
| `posix_spawn`, `waitpid`, `system`, `popen` | libwebpod-wasix: wasix-libc's own implementations (on `proc_spawn3`, `proc_join`), taken over with their MIT notice | there |
| sockets, `getaddrinfo` | libwebpod-wasix, on the subset | there |
| `fork` | ENOSYS | `proc_fork` (asyncify): ENOSYS here too |
| Packages built on it now | all (git, CPython, sqlite,...) | none |

libwebpod-wasix.a: `posix_spawn`, `posix_spawnp`, the file actions and attributes used (adddup2, addclose, addopen, addchdir_np, setsigdefault, setsigmask accepted), `waitpid`, `wait`, `system` and `popen` (`/bin/sh -c`: the guest's shell, through the route), `pipe`, `pipe2`, `dup`, `dup2`, `dup3`, `fcntl` F_DUPFD / F_DUPFD_CLOEXEC / F_GETFD / F_SETFD, `kill`, `getpid`, `getppid`, `sigaction` and `signal` (a table called from the `callback_signal` export), `alarm` / `setitimer`, and `socket`, `bind`, `listen`, `accept`, `accept4`, `connect`, `send`, `recv`, `sendto`, `recvfrom`, `shutdown`, `getsockname`, `getpeername`, `setsockopt`, `getsockopt`, `getaddrinfo`, `freeaddrinfo`, `gai_strerror`, `getnameinfo` (numeric), with the headers wasi-libc's wasip1 target lacks. `chdir` sets wasi-libc's cwd and the runtime's; `posix_spawn` adds a CHDIR file action with the libc's cwd, so a child starts where `getcwd()` says. The crt-cwd constructor stays (it is what sets the cwd from `PWD`).

Rust: wasm32-wasip1's std has no `std::process::Command` and no `std::net` sockets. A Rust tool that needs them calls libwebpod-wasix through `libc` (extern "C"); cargo-wasix (Wasmer's patched std, `wasm32-wasmer-wasi`) is not taken (a toolchain of its own, fork-based parts).

## 4. The runtime

### 4.1 Process side and wasm thread

```text
controller (page) <-protocol 1-> light Worker: the process (event loop) <-port, SAB-> thread Worker: the wasm
                  <-protocol 1-> children's ports, net-client, signals 9P sessions of its own
                                      the word, the reply and doorbell buffers createWasi + wasix-lite
```

- The controller starts a light Worker for a route of kind `wasi`. If `WebAssembly.Module.imports` names `wasix_32v1`, the light Worker asks the controller for its thread (`wasix-thread`): another `wasi-worker.js` Worker the controller boots as a thread of the process, as a `worker_threads` thread (the process's pid, 9P sessions of its own: a P9Vfs and its fids live in one Worker), starts with a port and ends with the process. On the port the light Worker sends it the Module, the stdin pipe, start's argv, env, cwd, ids and tty, the output's credit and the process's word (below); else it runs the module itself, as before.
- A call the wasm thread cannot answer alone (spawn, join, a socket, a signal, a child's pipe that needs a pump) is `postMessage` to the process side, then `Atomics.wait` on the thread's slot of the channel buffer, which the process side fills (result, errno, data) and notifies. The process side never waits: what it waits for (a connection, a child's exit) answers when its event comes. This is worker.js's `ctlCall` turned around. Stage 1 has no such call: what the process side has for the thread then is the word's (§4.4). Stage 2's are spawn, join and signal: the slot is `chan`, a SharedArrayBuffer the process side writes the answer's JSON into, then the call's id; a join a signal interrupts (EINTR) is given up (`call-cancel`), and an answer that came meanwhile is put back, so the next join gets that child.
- Bulk data does not go through the channel: pipes and sockets are SAB rings (pipe.js) the wasm thread reads and writes itself; the process side fills and drains them from its events. A ring the process side must drain (a guest child's stdin, a socket's send ring) gets a doorbell `postMessage` from the wasm thread after a write: WebKit loses cross-Worker `Atomics.waitAsync` wake-ups, a message it does not.
- Output to the owner (fd 1 and 2 when they are the process's own): `out` messages from the thread on its port, which the process side passes on; the thread waits on credit itself, as a process does.

### 4.2 The fd table

createWasi's table becomes a table of open file descriptions with reference counts: stdio (the process's own), file and directory (9P handles), pipe end, socket, epoll and eventfd (§2.5). `fd_dup` and `fd_dup2` share an entry, `fd_renumber` moves one, `fd_close` drops a reference, FD_CLOEXEC is per fd. A `dup2` onto 0, 1 or 2 replaces the process's stdio for the program (what `2>&1` in a library does). `fd_fdstat_get` reports a pipe as a socket (as uvwasi does), a socket as `socket_stream` or `socket_dgram`.

With threads (stage 4) the table and the 9P sessions move to the process side and every fd call is a round trip there: fds are the process's, not a thread's, and a P9Vfs and its fids live in one Worker. Single-threaded programs (git, sqlite, coreutils) keep the direct path.

As built: the process side has the fd table (createWasi with `o.async`), its 9P sessions, the sockets (wasix-sock.js and wasix-net.js both there) and the children. A thread's call is a message with the call's arguments (pointers into the shared memory, which the process side reads and writes itself), answered in that thread's `chan` (a slot per depth: a signal handler that makes calls in a wait). The process side never waits: a call that would (a pipe's or socket's read or write, stdin, `poll_oneoff`, the owner's credit, a join, a resolve) is a generator that yields what it waits for, and is resumed once that is ready (looked at after every call and event of the process side, else by a timer from 1 to 16 ms) or its time is up. A signal the thread's program handled in such a wait (without SA_RESTART) cancels the call: the process side answers EINTR, or what the call did before the cancel came, so nothing it read is lost. A blocking write to a pipe writes all of it, as on Linux. `poll_oneoff` of clocks alone stays the thread's (a sleep). A file of the program's is opened in the process side's sessions, as before in the thread's.

### 4.3 A child's stdio

After `fd_ops` on a copy of the table, each of the child's fds 0 to 2 is one of:

| The fd | A node or wasi child | A guest child |
|---|---|---|
| a pipe end | its SAB ring as the child's stdin; its out messages, written into the ring by the process side (stdout, stderr) | stdin: the process side reads the ring at each doorbell and sends `stdin` messages; output: written into the ring |
| the process's own stdio | inherited, as `host.spawn`'s `"inherit"` | the same |
| a file | opened again by path in the child (as a shell's `< file`); its offset its own | the same, through the agent's spawn (a redirect of its `sh -c`) |
| `/dev/null`, closed | none | none |
| a connected stream socket | its rx ring as the child's stdin, its tx ring for the child's output (written there by the process side), the socket's doorbell after each write and as the child takes from rx | the same |
| a listener, a datagram socket, one not connected | none | none |

The ring writes from out messages advance the child's credit once taken, so a parent that does not read its child's pipe holds the child, as on Linux.

As built: a pipe's description has holders, an Int32Array on a SharedArrayBuffer counting the processes that hold its write end and its read end; a child holds what it got until it ends (the process side lets them go once what it wrote is in the ring), so the last holder's close is EOF for the reader, or EPIPE for the writer. A guest child's stdin is pumped from the ring by the process side as it fills (`Atomics.waitAsync` raced by 20 ms: WebKit loses its wake-ups), without doorbells. Fds 3 and up go to a node child only (wasi-worker.js has none). A child's end is kept until a join takes it, and is SIGCHLD to the thread.

### 4.4 Blocking, signals, WebKit

- Every blocking call is a wait on a SAB: the channel slot (spawn, join, connect, accept), a ring (read, write, recv, send when full), the memory (futex), the clock (sleep, poll's timeout). In the thread a ring's wait goes in slices of 50 ms (pipe.js `setWaitHook`) and the clock's waits on the process's word, which a signal notifies (and stdin's ring); between two slices the thread looks at its signals and timers. `poll_oneoff` waits on its rings by turns, 5 ms each.
- On WebKit each wait is `waitGC`'s slices, so a garbage collection of the page can finish; no `waitAsync` is relied on across Workers.
- A signal (the owner's `kill`, a `proc_signal`, the shim's HostSignal, SIGPIPE, SIGALRM) sets a bit in the process's word and notifies every waiting thread. The owner sends the program's signals as to a node process with handlers: once the program has a callback, the thread says `signals` (every one but SIGKILL and SIGSTOP); without one a kill ends the Worker, the default action. SIGPIPE (a write without a reader: fd 1 or 2 whose reader the owner closed, a pipe of its own) and SIGALRM (`proc_raise_interval`) are the thread's own. The wasm thread looks at the word at each wasix-lite and preview 1 call's return and in every wait: with a handler (`callback_signal`'s export) it calls it; an ignored one goes; else the default action, the process ending as by that signal. A wait the signal interrupts returns EINTR, unless the handler was installed with SA_RESTART (libwebpod-wasix's `sigaction` restarts the call).
- A program in a long computation without calls does not see a signal until its next call (a JavaScript Worker cannot be interrupted); SIGKILL is the Worker's `terminate()`, as for any host process.

### 4.5 The light Worker without wasix

A preview 1 module keeps a single Worker. The cost of the second Worker (its start, the Module shared) is paid only by modules that import `wasix_32v1`.

### 4.6 Routing and the manifest

- A wpm package with `abi: "wasix-lite"`: spawn-route's launcher plan takes it to the light Worker as for `wasip1`, with its `needs` (`spawn`, `net`, `threads`) checked against what the runner has at that stage; one it lacks sends the command to the guest (the manifest's `guestRun`), as `needs` do now.
- An executable module named directly (`./prog.wasm`) with `wasix_32v1` imports: the same Worker.
- `webpod.host.caps`: `wasixLite`, then `spawn`, `net`, `threads` as the stages land. run.cjs (a host node process) does not run wasix-lite itself; its 126 stays for the guest and for a route that could not take the plan.
- In the guest there is no wasix-lite (node's WASI is preview 1): such a package says `guestRun: "path"` (the guest's own program) or `"none"`.

## 5. Security

- A child goes through spawn-route and the controller like a node process's: the fallback tables, the uid (a guest child runs as the process's user through the agent), the controller's process limits (`maxProcesses`'s memory budget).
- A socket is a host connection of the net Worker: the pod's routes, egress mode, CORS proxy, relay and deny rules; a listen goes through the controller and the agent (host-listen), with its uid check for low ports.
- `proc_signal` reaches the process's children directly and anything else only through `kill-pid`, which answers as kill(2) does for that uid.
- The fd table holds what the program opened through the VFS and what it created (pipes, sockets): no handle of the page, of the process side or of another process gets into it. A file given to a child is opened again by path, with the child's own permission check.
- No new import module, no host function a wasm program could call that a host node process of the same user cannot: wasix-lite is a second door to the same rooms.

## 6. Acceptance

**git first.** What `tool-git`'s notes listed as failing before wasix-lite, with the guest's git as the reference. As built, the remotes are the helper (`lib/remote-http.cjs` in webpod-tools' git package: git's remote helper protocol over node's http and https), git is built without threads, and git:// uses libwebpod-wasix's sockets:

1. libwebpod-wasix in git's build; git's `start_command` and `finish_command` on `posix_spawn` and `waitpid` (a `__wasi__` branch of run-command.c, next to the Windows one that spawns too: dup2 file actions for `in`, `out`, `err`, CHDIR for `dir`, the child's environment); `wasi.patch`'s "runs in its process instead" parts go.
2. Hooks: pre-commit and commit-msg as shell scripts (the guest's `sh`, through the route), husky's; exit codes and output as native. `!` aliases, `git stash`, `git gc` (pack-objects, repack as children), credential helpers (`store`; `cache` talks to its daemon over a unix socket: stage 3), git's shell-script commands (the guest's `sh`, through the route).
3. Remotes: a JS `git-remote-https` (a node command of the git package: `abi: "node"`, node's https through the net Worker) speaking the remote-helper protocol. git's fetch-pack demultiplexes a sideband with `start_async`, which without threads forks: either the helper takes `fetch` and `push` itself (it receives the pack and runs `git index-pack`, it runs `git pack-objects` for a push: children of its own) or git waits for stage 4. The helper first, so clone, fetch and push of a public https repository work before threads. Then `git clone`, `fetch`, `pull`, `push` against a local test server (smart HTTP) in the harness, and against GitHub in a pod.
4. What stays out: editors and pagers (git's children get pipes, not the terminal; `commit` without `-m` says so), `gpg` signing (no gpg), `git daemon`, ssh remotes (no ssh).

**Then CPython** (`tool-cpython`): rebuilt with libwebpod-wasix; `subprocess` on `os.posix_spawn` (`_USE_POSIX_SPAWN` on WASI; `preexec_fn` raises), `os.system`, `os.popen`, `_socket` and `select` (poll) on stage 3, `ssl` with the pod's CA; `subprocess.run(["git", "status"])` (a wasm child), `urllib.request` of an https URL, `pip download`. Threads (`threading`) with stage 4.

Each stage has harness cases (`packages/host-exec/test`) built from a C test program with wasi-sdk 34 and libwebpod-wasix (the `wprobe` fixture's way), compared with the same program built natively: fd and pipe behavior, spawn with each kind of child and each stdio, join and signals, sockets against the harness's net Worker, threads with futexes; on Chromium, Firefox and WebKit.

## 7. Steps

Steps 1 to 5 are implemented.

| Step | host-exec, SDK | webpod-tools' scripts/tools |
|---|---|---|
| 1 | createWasi's open file descriptions (dup, dup2, CLOEXEC, pipes, poll on pipes); getcwd/chdir, proc_id, tty, the signal imports; ENOSYS stubs for the rest; the light Worker's wasix mode with the thread Worker and channel (§4.1) | libwebpod-wasix's fd and process-identity part (pipe, dup*, fcntl, getpid, sigaction, kill to self); the C test program |
| 2 | proc_spawn3 / proc_spawn2, proc_join, proc_signal on the process side; the child stdio table of §4.3 (rings filled from out messages with credit, doorbells for a guest child's stdin); SDK controller: a light Worker's spawn, reap and kill-pid taken as a node Worker's (protocol 1) | posix_spawn, waitpid, system, popen; git's start_command on them; hooks and aliases in git's test.json |
| 3 | sockets on the process side over net-client.js and udp-socket.js, their rings; resolve; poll on sockets; the pod's CA file and variables | the socket part of libwebpod-wasix; the JS `git-remote-https` helper and its tests (a local smart-HTTP server); curl as a test package |
| 4 | threads: thread_spawn_v2 and wasi-threads, futexes, the fd table on the process side for threaded programs | CPython: subprocess, socket, select, ssl, then threading |
| 5 | epoll_create, epoll_ctl, epoll_wait and fd_event on createWasi's waits (§2.5) | libwebpod-wasix's sys/epoll.h and sys/eventfd.h (epoll_create1, epoll_pwait, eventfd_read, eventfd_write) |

Step 1 alone runs nothing new for users; steps 1 and 2 together give git its hooks, aliases, stash, gc and submodules; step 3 its remotes over https. CPython's subprocess needs step 2 and its rebuild (step 4), its network step 3.

## 8. Open points

- **wasix-libc binaries from Wasmer's registry**: they load once the signal imports and `path_open2` are there, and run where they stay in the subset; most of the registry's need fork or threads. Not a goal: whether to test any of them is for the user to decide.
- **Files handed to children** are opened again by path (§4.3): two processes do not share an offset, unlike a POSIX fd. A child that needs the parent's offset (`{ read line; cat; } < file` written as one wasm program) sees the file from its start.
- **The terminal** goes to no child of a wasm process (as for a node process's guest children today): editors and pagers are out until a child can be given the shim's terminal.
- **JSPI** could later answer a blocking call without the second Worker on Chromium and Firefox; not before WebKit has it.
