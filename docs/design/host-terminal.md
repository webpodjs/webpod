# Host terminals and a host shell for host-only pods

Status: **accepted**; built in steps (section 10): steps 1 (the host terminal), 2 (wpm in host-only pods: the SDK's tree, not npm's), 3 (the host shell, `packages/host-exec/src/wsh.js`, its builtins' programs in `/usr/bin`) and the default tools of 5 (coreutils; busybox's package not yet) are built, and job control (3.5). Builds on [host-only.md](host-only.md) (a pod without a guest), [wasix-lite.md](wasix-lite.md) (WASI programs with processes, pipes and a terminal), the host processes guide ([../host-exec.md](../host-exec.md)) and the tool packages ([../tools.md](../tools.md)).

## 1. Goal

A host-only pod (`Pod.boot({ guest: false })`) runs `node`, `npm`, `npx`, wasm programs and `sh -c` of a small subset, but it has no terminal and no interactive shell: `pod.spawn(shell, { pty })` fails with `UNSUPPORTED`, `ls` or `grep` is not found, `pod.tools` is refused. An IDE (WebCode), a tutorial or an agent's sandbox on such a pod cannot give its user a terminal.

This design adds what a WebContainers-style environment has, on the host only:

1. **A host terminal**: `pod.spawn(cmd, args, { pty })` in a host-only pod gives the process a terminal emulated on the page (a line discipline: echo, line editing, Ctrl-C, raw mode, window size), with the same `PodProcess` API as a guest pty (`write`, `resize`, `kill`, output).
2. **A host shell**: an interactive POSIX-like shell that runs as a host process (prompt, history, completion, pipes, redirections, globs, `$( )`, `if`/`for`/`while`, functions, background jobs), the pod's `sh` when there is no guest.
3. **Common commands**: the shell's builtins, and coreutils-like programs as tool packages (wasm on the light WASI Worker), installed by wpm, which host-only pods get too.

Non-goals: a Linux userland (native binaries, `apk`, `/proc` of the guest's), `setuid`/users, a full bash. Job control (`Ctrl-Z`, `fg` and `bg` of a stopped job) came later (3.5). A full pod keeps its guest's terminals and busybox ash; nothing here changes it (section 8 says what it could take later).

## 2. What exists and what is missing

| Piece | Today | Missing for a terminal on the host |
|---|---|---|
| host processes' terminal (`impl-tty.js`) | a process the guest's shim started on a terminal has it at fds 0 to 2: `isTTY`, the window size and `resize`, `setRawMode` reported to its owner (`tty` message), stdin asked for as it reads (`stdin-want`); its children inherit it | an owner on the page: today the guest agent's pty is the owner, and the kernel's line discipline is the guest's |
| wasm programs' terminal (wasix-lite `tty_get`/`tty_set`) | the same owner: size, `echo` and `line_buffered` as raw mode | the same |
| node-pty's binding (`impl-node-pty.js`) | a terminal of the guest's | throws in a host-only pod |
| `sh -c` (`host-sh.js`) | lists of and-or lists of simple commands, variables, `cd`, `export`, `echo`, redirections to files | pipes, globs, `$( )`, compound commands, functions, an interactive mode; in a host-only pod a script outside the subset is `UNSUPPORTED` |
| signals (`kill`, the controller) | to one host process; a guest child's reach its process group | process groups: Ctrl-C reaches one pid, not a pipeline |
| commands | tool packages (coreutils, git, ripgrep, jq, ...) through wpm's launchers | wpm in a host-only pod (wpm is in the images, not in npm's tree: `tools` is `UNSUPPORTED`); no grep, sed, awk, find, xargs, diff, tar or an editor as tools |

So most of the process side is there; what is new is an owner for the terminal on the page, a shell, and the commands.

## 3. The host terminal

### 3.1 Where it lives

A `HostTerminal` in the SDK's host-exec controller (`packages/sdk/src/host-exec/terminal.ts`), on the page or in the execution origin's frame, wherever the controller runs. It is the owner of a terminal in the sense of `impl-tty.js`: the process (and its children) send it their output, their raw-mode changes and their stdin wants; it sends them input, `resize` and signals. For the app it is the `PodProcess` of `pod.spawn(..., { pty })`: `stdin` is the keyboard, `stdout` the screen (stderr merged, as a guest pty's), `resize(size)` the window.

Nothing changes in the Workers' protocol for a process at the terminal: it is the shim process's protocol (`tty: [true, true, true]`, `winsize`, `resize`, `tty`, `stdin-want`), with the controller in the agent's place.

### 3.2 Line discipline

A subset of Linux's `n_tty`, with termios state per terminal (`termios` below: what the process set):

| | Cooked (default) | Raw (`setRawMode(true)`, wasix `tty_set` without `echo`/`line_buffered`) |
|---|---|---|
| Input | buffered per line; `ICRNL` (`\r` to `\n`); erase (`DEL`, `^H`), `^U` kill line, `^W` erase word, `^V` literal next; `^D` at the start of a line is EOF (a read of 0), elsewhere ends the read with what is there | each byte as it comes, no echo |
| Echo | `ECHO`, `ECHOE` (erase as `\b \b`), `ECHOCTL` (`^C` shown as `^C`) | none |
| Signals (`ISIG`) | `^C` SIGINT, `^\\` SIGQUIT to the foreground process group (3.3), and the line is flushed; `^Z` SIGTSTP, which stops it (3.5) | none: the bytes reach the program (node's raw mode clears `ISIG`, as its libuv does) |
| Output | `OPOST`/`ONLCR`: `\n` to `\r\n` | the same (node's raw mode keeps `OPOST`, as libuv's) |
| Flow control | `^S`/`^Q` (`IXON`) off by default; output waits for the app's reader (`outputBuffer`), as a guest pty's | the same |
| Size | `resize` sets it and sends `SIGWINCH` to the foreground group | the same |

node's `setRawMode` is raw mode in libuv's sense (`cfmakeraw` but `OPOST`); that is the only change most programs make. A wasm program's `tty_set` maps `echo` to `ECHO` and `line_buffered` to `ICANON`. A finer termios API (`stty`) is not needed now; `stty sane`, `stty -echo`, `stty raw` and `stty size` are a builtin of the shell (4.4), on the same state.

### 3.3 Sessions and process groups

Host processes have pids but no sessions or groups. The terminal needs to know whom `^C` is for, and a pipeline (`npm run dev | tee log`) is several processes. Minimal model:

- The process `pod.spawn(..., { pty })` starts is the session leader; its pid is the session's and the first foreground group's.
- A host process may start a child in a new group (`spawn`'s `detached: true`, as node's `setsid`; or the shell's job, below) and set the terminal's foreground group (`tcsetpgrp`): a host-only call, `globalThis[Symbol.for("webpod.host")].tty.setForeground(pgid)` for node programs (the shell), `tcsetpgrp` in libwebpod-wasix later for wasm ones. A group is a pid and the processes started in it (the controller knows each process's parent; a child inherits its parent's group unless started in a new one).
- `^C`, `^\\`, `SIGWINCH`: to every process of the foreground group. `kill(-pgid, sig)` (`process.kill(-pgid)`) reaches a group too.
- When the session leader exits the terminal hangs up: `SIGHUP` to the session's processes, then the `PodProcess` ends with the leader's status, as a guest pty's.
- A background group that reads the terminal is not stopped (no `SIGTTIN` from the terminal): its read competes with the foreground's; one that writes, writes (`TOSTOP` off, as by default on Linux).

### 3.4 What starts on a host terminal

`pod.spawn(command, args, { pty })` in a host-only pod, routed as without `pty` (`routeTopLevel`): `node`, `npm`, `npx`, a tool's command (a wasm program then gets the terminal through wasix-lite's `tty_*`), `sh` and `/bin/sh` (the host shell, section 4). Anything else is `UNSUPPORTED` as before. In a full pod `pty` keeps starting the process in the guest: nothing changes there.

node-pty's binding (`impl-node-pty.js`) gets a host terminal in a host-only pod, where it threw: its `fork` starts its program as `pod.spawn` with `pty` would (the extension terminals and tasks of an IDE's extension host, which load node-pty from the server's folder), its master fd reads and writes the `HostTerminal`.

### 3.5 Job control

As built (0.6.0): host processes stop and continue, and the host shell has jobs.

- **A stop** is SIGSTOP, or SIGTSTP, SIGTTIN or SIGTTOU without a handler, from the terminal (`^Z` in cooked mode), a process (`kill`, `process.kill(pid | -pgid)`) or a parent (`child.kill`); SIGCONT continues the process, then its handler runs if it has one. The controller keeps each process's state; a stopped process waits on its stop word (StartMessage's `stopWord`): a node process at its Worker's next turn, where everything of it waits (timers, I/O, its handlers), and in its waits for stdin, so that it reads nothing typed meanwhile; a wasm one at its next call and in its waits (a WASIX program's threads too). A computation that makes no call stops at its next one, as a signal reaches it. Signals other than SIGKILL wait for its continuation, but a default action that ends it, which ends it at once.
- **Orphaned groups** do not stop by SIGTSTP, SIGTTIN or SIGTTOU (POSIX's rule): a group none of whose processes has a parent in another group of its session, such as the terminal's own process (`pod.spawn`'s `node` REPL): nobody would continue it. SIGSTOP stops any host process.
- **A parent** hears its child's stop and continuation (waitpid's `WUNTRACED`, `WCONTINUED`: the controller's `child-stop` and `child-cont`), which node's `child_process` does not tell: the host's child handle calls its `onwebpodstop(signal)` and `onwebpodcont()` (the host shell's). A spawn's own option `[Symbol.for("webpod.pgroup")]` starts a child in a process group (0: one of its own, as `setpgid(0, 0)`; else that group of its session), and `globalThis[Symbol.for("webpod.host")].tty.setForeground(pgid)` is `tcsetpgrp` (0: the caller's own group): the terminal's `^C`, `^\\`, `^Z` and resizes go to the foreground group.
- **The host shell** (interactive, on a terminal) runs each foreground pipeline as a job: its programs in a group of their own (the first one's pid), the terminal's foreground until the job ends or stops. On `^Z` the shell takes the terminal back, prints `[n]+  Stopped  <command>` and goes on with status 148 (128 + SIGTSTP), as bash does for the rest of a list; `jobs` lists the job as Stopped, `fg [%n]` makes it the foreground and continues it, `bg [%n]` continues it in the background, `kill %n` signals its group. A background job (`&`) can be stopped (`kill -STOP %n`) and brought to the foreground too. A builtin or a function runs in the shell's process and does not stop; nor does a guest child.
- node's REPL and readline programs in raw mode: their `^Z` is readline's `process.kill(process.pid, "SIGTSTP")`, which stops the process there; their SIGCONT handler sets raw mode again.

## 4. The host shell

### 4.1 Choice

| Option | For | Against |
|---|---|---|
| **A shell in JavaScript, run as a host node process** (chosen) | it is a node program: it gets the terminal, `readline` (raw mode, history, completion), `child_process` (its commands routed as any host process's), `fs` on the mounts, signals, for free; it grows from `host-sh.js`, whose words, expansions and exit codes already follow busybox ash; it can run builtins in its own process (no Worker per `echo`) | a parser and an interpreter to write and test (POSIX's grammar is small; the work is in expansions and redirections); one host process (node's lib, about 48 MB) per shell |
| busybox ash, dash or bash built for wasix-lite | the real shell | they need `fork`, which wasix-lite has not and will not have (no asyncify: wasix-lite.md §0.4): every subshell, pipeline stage and `$( )` forks |
| brush (a bash in Rust) or nushell for WASI | no `fork` in their design | brush spawns through `std::process` (wasix-lite's `proc_spawn` would do), but its job control and terminal handling assume Unix; nushell is not POSIX (npm scripts and READMEs assume `sh`); both are several MB of wasm to download |
| an existing JS bash interpreter (mvdan/sh's JS build, just-bash and the like) | less to write | they bring their own file system and commands, or are no longer maintained, and their behaviour is bash's, not ash's |

So: the host shell is written here, a node program in host-exec (`packages/host-exec/src/shell/`), `host-sh.js`'s lexer grown into a parser of POSIX's shell grammar and an interpreter. It is the `sh` of host-only pods: `sh`, `/bin/sh` and `ash` (and `bash`, which runs as `sh`: a script that uses bash's extensions fails at them) on the app's spawns, a host process's `sh -c`, `execSync`, `spawn(..., { shell: true })`, and the `#!/bin/sh` scripts a host process starts. host-sh.js's subset stays what a full pod runs on the host (section 8).

### 4.2 Language

POSIX `sh` (XCU 2), as busybox ash runs it, which is what the guest's `sh` is, so that a script behaves the same in either kind of pod:

- simple commands, assignments, redirections (`<`, `>`, `>>`, `>|`, `<>`, `n>&m`, `n<&-`, here documents `<<`, `<<-`), pipelines (`|`, `!`), lists (`;`, `&`, `&&`, `||`), `( )` and `{ }`, `if`, `case`, `for`, `while`, `until`, functions;
- expansions: `~`, parameters (`${x:-y}` and the other forms, `$#`, `$@`, `$*`, `$?`, `$$`, `$!`, positional parameters), `$( )` and backquotes, `$(( ))`, field splitting on `IFS`, pathname expansion (globs, on the process's `fs`), quote removal;
- `set -e`, `-u`, `-x`, `-o pipefail` (ash has it), `-f`, `-n`; `trap` (EXIT, INT, TERM, HUP, ERR as ash), `local`;
- not: `set -m`'s stopping, `fg`/`bg` of stopped jobs, `ulimit`, `umask` beyond a stored value, bash's `[[ ]]`, arrays, `<( )`.

**Subshells without fork.** A subshell (`( )`, `$( )`, a pipeline's stage that is a compound command or a builtin, `&` of one) runs in the shell's own process, on a copy of the shell's state (variables, functions, cwd, traps, open fds), so that it cannot change the parent's, as a forked child cannot. Its exit is a value, its `exit` ends the copy only. A stage that is an external command is a child process. `$$` stays the shell's pid in a subshell, as in POSIX. Builtins and subshells in a pipeline run concurrently with the other stages through async streams (the interpreter is async: node's event loop, not threads), and a stage that blocks on a pipe waits without blocking the others.

**Processes.** An external command is `child_process.spawn` with the shell's fds as its stdio (the terminal at 0 to 2 by inheritance, a pipe, a file's fd: host-exec has stdio of files and fds above 2, host-exec.md "Differences"); it is routed by spawn-route as any host process's child (node, wasi, a tool's launcher; in a host-only pod, nothing else: 127, `sh: <cmd>: not found`). Each pipeline or command of an interactive shell is a job in a group of its own, which the shell makes the terminal's foreground group while it runs (3.3), and takes back at the prompt.

### 4.3 Interactive mode

With a terminal at fd 0 (or `-i`): `$HOME/.profile` for a login shell (`-l`), then `$ENV` (as ash); `PS1` (default `\w \$ `, with ash's escapes), `PS2`; line editing on node's `readline` in raw mode (emacs keys, `^R` history search, `^A`/`^E`, `^L`), history in `$HISTFILE` (default `$HOME/.ash_history`, ash's), completion of commands (builtins, functions, aliases, `PATH`), paths and variables; `^C` at the prompt discards the line; `^D` on an empty line exits (`IGNOREEOF` not supported); `jobs`, `wait`, `kill %n`, `fg %n` and `bg %n`, `^Z` (job control, 3.5); `alias`. The prompt's cwd is the shell's `PWD`.

Shell integration for IDE terminals (OSC 633 / 133 sequences, current directory OSC 7) is the shell's to print: built in behind `WEBPOD_SHELL_INTEGRATION=1` (VS Code's own scripts for bash and zsh do not apply to this shell), so that an IDE can show command boundaries and exit codes without injecting a script.

### 4.4 Builtins

The shell runs these in its own process (no Worker, no start cost; in a pipeline as a concurrent stage):

- POSIX's special and regular builtins: `:`, `.`, `break`, `continue`, `eval`, `exec` (of an external command: the shell waits for it and exits with its status, as no `exec(2)` exists; its pid is the child's), `exit`, `export`, `readonly`, `return`, `set`, `shift`, `times`, `trap`, `unset`, `alias`, `unalias`, `cd`, `command`, `false`, `getopts`, `hash`, `jobs`, `kill`, `read`, `true`, `type`, `umask`, `wait`, `pwd`, `echo`, `printf`, `test`/`[`, `local`;
- terminal: `stty` (3.2's subset), `clear`, `reset`, `tput` (`cols`, `lines`, `clear`, `colors` of xterm-256color), `tty`;
- environment: `env` (with a command: run it with the environment; `-i`, `-u`), `which`, `printenv`, `basename`, `dirname`, `sleep`, `seq`, `yes`;
- files, where a program would cost more than the work (5.3): `cat`, `head`, `tail`, `wc`, `mkdir`, `rm`, `cp`, `mv`, `touch`, `ln`;
- file system, where wasm cannot do it (WASI has no modes): `chmod`, `ln -s` (WASI's symlinks are relative to a preopen; fs's are not), `touch -d`, `stat` (busybox's format), `du`, `df` (the FS Worker's quota).

Each builtin that also exists as a program (`echo`, `printf`, `test`, `env`, `which`, `stat`, `chmod`, ...) is also a file a host process can `spawn`: `/usr/bin/<name>` in the read-only tree (the SDK's tree of a host-only pod), a script `#!/bin/sh` that runs the builtin, on `PATH` before the tools in `bin-low`, as the images' busybox programs are; a builtin that defers to a program for an option it has not got skips these. A node program's `spawn("chmod")` thus finds one, at a host node process's cost; programs mostly call `fs.chmod` instead. So does the page's `pod.spawn` of one (by its name or `/usr/bin/<name>`, 0.6.1): the host shell runs it (`sh -c '"$0" "$@"' <name> ...`).

## 5. Commands

### 5.1 wpm in host-only pods

wpm and its launchers are node programs; they need no guest, only the image that carries them. They go into npm's tree (`/usr/local/lib/node_modules/@webpodjs/wpm`, `/usr/local/bin/wpm`), as webpod-images' `node` image has them, so that every pod with host processes has the same wpm. Then:

- `pod.tools`, `BootOptions.tools` (registration at boot, download on first use) and `wpm` in a terminal work in a host-only pod, in `$HOME/.webpod` on the home share (`webpod-home`: needed; without it `tools` stays `UNSUPPORTED`, `$HOME` being read-only).
- A tool's `guestRun` (what runs the command without host mode) never applies: a command whose manifest needs the guest (`git submodule`, `rebase -i`: tools.md) exits 127 and says it needs the guest, as the launcher does without one today.

### 5.2 Default command set

What a terminal user expects of `sh` on Linux, and where it comes from in a host-only pod:

| Commands | From |
|---|---|
| `cd`, `echo`, `printf`, `test`, `kill`, `env`, `which`, `chmod`, `clear`, ...; `uname`, `hostname`, `whoami`, `id`, `nproc`, `stat`, `timeout`, `ps` (`/proc`'s host processes), `du`, `df`, `free`, `uptime`, `file`, `tree`, `rev`, `column` (0.7.0) | the shell's builtins (4.4) |
| `ls`, `cat`, `cp`, `mv`, `rm`, `mkdir`, `head`, `tail`, `wc`, `sort`, `uniq`, `cut`, `tr`, `tee`, `date`, `base64`, `sha256sum`, ... | `@webpodjs/tool-coreutils` (uutils, wasm), in `bin` (not `bin-low`: there is no image program before it) |
| `grep`, `sed`, `awk`, `find`, `xargs`, `diff`, `patch`, `tar`, `gzip`/`gunzip`, `unzip`, `less`, `vi`, `hexdump` | a new package, `@webpodjs/tool-busybox`: busybox's applets for wasix-lite, without its shells and init, with the applets that only spawn (`xargs`, `find -exec`) on `posix_spawn` (webpod-tools; GPL-2.0, a package of its own with its source release, as git). |
| `git`, `rg`, `jq`, `curl`, `sqlite3`, `python`, ... | their tool packages, as now (`rg` and `jq` default tools too, from 0.7.0) |
| `node`, `npm`, `npx`, `corepack`, `pnpm`, `yarn` | npm's tree, as now |

The SDK registers the default set at boot in a host-only pod with a home share (`hostExec.defaultTools`, 6.: the SDK's pinned versions and integrities of coreutils and busybox; from 0.7.0 ripgrep and jq as well): a few kB of launchers, each package downloaded on the first use of one of its commands (coreutils 3.7 MB, tools.md; busybox's to measure). An app passes `defaultTools: false` for none, and its own `tools` as with a full pod.

Which commands are builtins is decided by what a command costs (5.3): a wasm program takes 30 to 55 ms (median) to run, a builtin under a millisecond. At a prompt 50 ms is not felt; in a script's loop it is (`for f in *.txt; do cat "$f"; done` over 200 files: 10 s against 0.2 s). So the commands with small, fixed semantics that scripts call in loops are builtins too: `cat`, `head`, `tail`, `wc`, `basename`, `dirname`, `mkdir`, `rm`, `cp`, `mv`, `touch`, `ln` (GNU's options that scripts use; anything else runs the program). `ls`, `sort`, `grep`, `sed`, `awk`, `find` stay programs: their options and output are large, and the wasm builds have them as they are.

### 5.3 What a command costs

A host-only pod in Playwright on Linux (4 cores; Chromium, Firefox, WebKit), a host node process running each command 20 times one after the other (`child_process.spawn`, output read; median, and p10 to p90, in ms), against the same work in its own process:

| | Chromium | Firefox | WebKit |
|---|---|---|---|
| in the process (`fs.readdirSync` of 50 files) | 0.5 (0.3–2.3) | 0.8 (0.3–1.7) | 0.3 (0.1–3.6) |
| coreutils `ls` (wasip1, the light WASI Worker) | 31 (20–94) | 50 (38–98) | 47 (40–63) |
| coreutils `true` | 47 (23–64) | 54 (22–112) | 45 (27–56) |
| coreutils `cat` of a small file | 39 (23–73) | 51 (30–97) | 42 (35–63) |
| busybox `grep -c` (wasix-lite: a process side and a wasm thread Worker) | 79 (48–144) | 109 (43–209) | 71 (55–92) |
| busybox `sed -n 1p` | 73 (47–128) | 97 (50–182) | 75 (52–107) |
| a node child (`node -e ''`, pooled Workers) | 62 (22–263) | 53 (21–335) | 81 (43–121) |
| `pod.exec("ls")` from the page | 41 | 57 | 56 |

The first `ls` of a pod also compiles coreutils' 11 MB module: 210, 310 and 400 ms from the page. A wasix-lite program costs about twice a wasip1 one (two Workers). So busybox is built twice from one source (5.4): the applets that need neither processes nor the terminal (`grep`, `sed`, `awk`, `diff`, `patch`, `hexdump`, `find` without `-exec`) as a wasip1 program, the others (`xargs`, `find -exec`, `tar -z`, `unzip`; `less` and `vi`, which need the terminal's raw mode and size) as a wasix-lite one.

### 5.4 busybox for WASI

busybox 1.37.0 with these applets (`grep`, `sed`, `awk`, `find`, `xargs`, `diff`, `patch`, `tar`, `gzip`, `unzip`, `less`, `vi`, `hexdump`, `ps`, `which`), without its shells, builds with wasi-sdk 34 and webpod-tools' webpod-posix and libwebpod-wasix: 862 KB of wasm (305 KB gzipped). `grep`, `sed`, `awk` and `find` ran on the light runner in all three engines. What the package needs, besides a build recipe:

| Gap | Who uses it | What to do |
|---|---|---|
| `setjmp`/`longjmp` | libbb's error exits, `vi` | `-mllvm -wasm-enable-sjlj` and `-lsetjmp`: wasm exception handling, which the three engines have |
| `vfork` (libbb's `spawn`, `xvfork`) | `xargs`, `find -exec`, `tar -z` and `unzip`'s decompressor pipes | a patch to `posix_spawn` (libwebpod-wasix has it): in the probe `xargs` failed with ENOSYS |
| termios: webpod-posix's `termios.h` has `ISIG`, `ICANON` and `ECHO` only, and `tcgetattr` fails (ENOTTY); no `struct winsize` or `TIOCGWINSZ`; no `tcflush`, `cfmakeraw` | `vi`, `less`, libbb's line editing | Linux's termios values in webpod-posix, and `tcgetattr`/`tcsetattr`/`TIOCGWINSZ` in libwebpod-wasix on wasix-lite's `tty_get`/`tty_set` (raw mode and the size): what a terminal on the host (section 3) answers |
| `sigsuspend` | libbb's signal waits | libwebpod-wasix, on its signal mask and `poll_oneoff` |
| ownership and identity: `chown`, `fchown`, `lchown`, `mknod`, `setuid` and the like, `getgroups`, `chroot`, `fchdir`, `setsid`, `settimeofday`, `ttyname_r`, `sched_getaffinity`, `getrlimit` | `tar`, `cp -p`, `sed -i`, libbb | webpod-posix stubs: ownership as the one user (root) has it, the rest EPERM or ENOSYS |
| headers: `paths.h`, `sys/sysmacros.h`, `mntent.h`, `sys/statfs.h`, `net/if.h` | libbb | small headers in the recipe |
| libbb's x86 SHA assembly | libbb | left out of the build |

busybox is GPL-2.0: a package of its own with its complete source in its release, as git's (webpod-tools' README).

### 5.5 Environment

A host terminal's process gets, under the spawn's `env`: `TERM=xterm-256color` (unless given), `HOME=/root`, `USER=root`, `SHELL=/bin/sh`, `LANG=C.UTF-8`, `PATH` the host processes' default (`/root/.webpod/bin`, `/usr/local/bin`, `/usr/bin` with the builtins' programs, `/root/.webpod/bin-low`). `/bin/sh` is a file in the read-only tree, and `#!/bin/sh` and `#!/usr/bin/env sh` scripts run in the host shell (by their interpreter's name), so that shebangs resolve.

## 6. API

```js
const pod = await Pod.boot({
  guest: false,
  engine: { fs: { url, init: { podId: "ide", workspace: { localPaths: [] }, shares: ["webpod-home", "webpod-tmp"] } }, net: { url } },
  hostExec: { node: true }, // defaultTools: true in a host-only pod with a home share
});
const term = pod.spawn("sh", ["-l"], { pty: { cols: 80, rows: 24 }, env: { WEBPOD_SHELL_INTEGRATION: "1" } });
term.runner; // "host"
term.stdout.pipeTo(xtermSink);  // the screen
keyboard.pipeTo(term.stdin);    // the keys: ^C is SIGINT to the foreground job
await term.resize({ cols: 120, rows: 30 });
```

- `SpawnOptions.pty` in a host-only pod: a host terminal (section 3). Accepted with `node`, `npm`, `npx`, a tool's command and `sh`; else `UNSUPPORTED` as now.
- `HostExecOptions.commands`: today the list of commands that run as host node (`node`, `npm`, `npx`); it keeps that meaning as an array. The default command set has its own option: `hostExec.defaultTools: boolean` (default `true` in a host-only pod with a home share, `false` otherwise).
- `pod.hostExec.status.terminal`: `"host"` in a host-only pod, `"guest"` in a full one, so that an app knows which it gets.
- The vite plugin's `bootPod({ guest: false })` passes the home share (as now) and the default tools' locks.
- No new export: the shell is a host-exec file, the terminal a controller class.

## 7. Security

Nothing new crosses the pod's boundary: the shell and its commands are host processes and wasm programs with the files, network and ports host processes have (host-exec.md "Security"); the terminal is a stream between the app and the controller, as a guest pty's. wpm in the tree downloads as it does in the images (the pod's network, sha512-checked, no package scripts), and the default tools are pinned by integrity in the SDK.

## 8. A full pod

None of this is needed in a full pod, whose guest has busybox's ash and a real pty. Two parts could serve it later, separately: the host shell as the runner of npm's scripts that `host-sh.js`'s subset does not cover today (pipes, `$( )`, `if`: they run in the guest's `sh`, 0.1 to 0.18 s each, host-exec.md), and wpm in the tree for host processes of images without wpm. Not part of this work.

## 9. Open questions

- **Conformance**: the shell is tested against busybox ash and dash on a corpus of npm scripts, project READMEs' snippets and ash's own tests (`busybox/shell/ash_test`); the guest's ash (a full pod) is the reference in CI.
- **`tcsetpgrp` for wasm programs**: busybox's `vi` and `less` read the terminal in the foreground; they need size and raw mode (wasix-lite has them), not their own groups. Job control from a wasm program is not needed.
- **Memory of small commands**: coreutils declares 112 MB (`memoryMB`, for its large sorts), so `ls | grep x | wc -l` takes 3 × 112 MB of the budget (768 MB on phones). Small utilities should declare less (per command `memoryMB` in the manifest, or a light class under `memoryReserveMB`).
- **Copy-on-write of a subshell's state**: a deep copy per `$( )` is cheap for variables, not for a large function table; to measure on real scripts (nvm's `nvm.sh` is the usual worst case).

## 10. Steps

1. `HostTerminal` (line discipline, sessions and groups, `resize`, hang-up) in the controller; `pod.spawn(node, { pty })` in a host-only pod (node's REPL, `npm init`'s prompts). Tests: SDK unit tests of the line discipline on byte streams; e2e in the three engines: a REPL, `^C` of a running script, raw mode (a prompt library), resize.
2. wpm in npm's tree (webpod-images' release builds the tree; this repository's `npm-tree.mjs`), `tools` and `pod.tools` in host-only pods.
3. The host shell, non-interactive first (`sh -c`, scripts, shebangs: npm scripts beyond the subset), with the conformance corpus; then interactive (readline, history, completion, jobs), `/bin/sh` and `/usr/libexec/webpod/bin` in the tree.
4. node-pty's binding on a host terminal (an IDE's extension terminals and tasks).
5. `@webpodjs/tool-busybox` in webpod-tools; the default command set at boot.
6. User docs: host-exec.md's "Host-only pods" (terminals, the shell, commands) and its zh-CN page.
