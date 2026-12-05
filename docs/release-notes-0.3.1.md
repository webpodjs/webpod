# WebPod 0.3.1: release notes

> The GitHub release's summary and its known issues, against 0.3.0: everything is in `CHANGELOG.md`'s "v0.3.1"
> section (`scripts/release/changelog.mjs`). Pods of 0.3.0 open on 0.3.1 and back, but for one opt-in (workspace
> packs, below: `docs/upgrade-0.3.md`, "Workspace packs (opt-in, after 0.3.0)").

## Highlights

- **pnpm 12 runs on the host**, as its wasm build `@pnpm/wasm` (0.3.0: in the guest unless
  `WEBPOD_HOST_PNPM_WASM=1`): `pnpm --version` in 1 s instead of 16, a vite project's install in 8 s instead of 85;
  corepack's pnpm and yarn stay on the host after `corepack enable`, and `pnpm` needs no `corepack enable` on
  `node-fast`.
- **A terminal's login shell has wpm's tools and `HOME`**: a tool `wpm install` put in `/root/.webpod/bin` was "not
  found" in webpod.top's terminal, whose shell had no `HOME` either.
- **CPython's threads**: `@webpodjs/tool-cpython` 3.15.2-wp.3 has `threading`, `concurrent.futures`' thread
  pools and `ThreadingHTTPServer` (`python -m http.server`), and Ctrl-C reaches a script that waits in a join.
- **pandoc as a tool package**: `@webpodjs/tool-pandoc` 3.14.0-wp.1, pandoc with its Lua filters and custom Lua
  writers, on the host (`wpm install pandoc`).
- **Less of WebKit's storage quota**: the data disk takes half of it, and npm's cache in `$HOME` keeps its packuments
  gzipped there (nuxt's install: 618 MB of cache, 156 now); small files can go into packs (experimental, below). In
  Linux WebKit electron-vite's template now builds on the host, in 5.5 s instead of 110, with the same output: 0.3.0's
  install left no room for rolldown's wasm build (`ENOSPC` fetching it), and the build ran in the guest's node.
- **Less memory on WebKit**: the FS Worker no longer makes gigabytes of garbage before it collects (it got another copy
  of the engine's memory with each of its devices): in Linux WebKit a gatsby build's page process peaked at 5.1 GB at
  most in 6 runs, where two of 6 reached 7.7 and 8.2 GB before; Safari's and iOS's pods have the same fix.
- **Host processes on WebKit**: sharp's threads are light threads (a gatsby build's live host Workers: 4 processes and
  2 threads instead of 7 or 8 and 3), its wasm build is compiled once a page, and an idle emscripten thread no longer
  stops the page's garbage collections.

## Fixed

- **WebKit: the FS Worker no longer makes gigabytes of garbage before it collects**: the SDK sent the engine's
  memory (a `SharedArrayBuffer`, 1.7 GB with a 512 MB pod) with each of the FS Worker's attaches (the disks, the
  workspace, the host shares) and `restore-memory`, and WebKit counts each copy a Worker gets in its heap, which it
  then lets grow by about as much before it collects: up to 5 GB of garbage. Each Worker gets it once now (the pump
  Worker of the console, agent and QMP channels too): a gatsby project's install, dev and build, 6 runs each, the
  page process's build peak 4.7 GB at the median either way, at most 5.1 GB instead of 8.2 (7.7 and 8.2 GB in two
  runs, the second ended at WebKit's 8 GB).
- **Login shells**: the `node` and `node-fast` images' `/etc/profile.d/webpod.sh` puts `/root/.webpod/bin`
  and `bin-low` back on the `PATH` that Alpine's `/etc/profile` sets anew. A process started without a `user`
  (`pod.spawn`, `pod.exec`, `PodTerminal`) has root's `HOME`, `USER` and `LOGNAME` unless the image or the call
  sets them (the guest agent: the engine changed). `wpm which` names a command's launcher first.
- **corepack**: `corepack enable` (which writes the image's `/usr/local/bin`, so runs in the guest) no longer
  sends corepack's later commands to the guest for good; the `node-fast` image has corepack's `pnpm` and `pnpx`
  shims, as `node` has, and so does the host's tree.
- **A spawnSync whose child another process kills returns**, with the signal, as node's.
- **A killed wasm program stops at once**: at its next call or wait, within 100 ms; its end is reported once
  nothing of it runs any more. One that computes without a call still runs until the browser ends it (below).
- **A signal reaches a WASIX program's thread that waits**: libwebpod-wasix's threads build waits in 100 ms
  slices; `sem_wait` answers EINTR as Linux's. Programs built with it before need a rebuild.
- **WebKit: the data disk takes half the quota it took**, its 4 MiB chunks 4 MiB each, not 8.
- **WebKit: an emscripten build's idle threads no longer stop the page's garbage collections**: their waits are
  100 ms slices too, as napi-rs threads' since 0.3.0.
- **WebKit: gatsby's processes no longer hold a buffer of 128 MiB each**: yoga-layout-prebuilt's asm.js heap
  is 32 MiB in host mode.

## Changed

- **sharp's own wasm build is compiled once a page**: `@img/sharp-wasm32` (sharp 0.33 and later) gets the
  page's shared Module of its file, as sharp 0.32's binding and the napi-rs substitutes do, and so do the Workers the
  SDK boots ahead of processes (`hostExec.pool`), which got only the Modules compiled before them: a second process's
  `require('sharp')` takes 220 ms instead of 440 in WebKit, 150 to 170 instead of 256 in Chromium.
- **pnpm 12 on the host**: `@pnpm/wasm` of the same version, fetched on first use, for pnpm 12's executable,
  its wrapper's entry and corepack's pnpm; `WEBPOD_HOST_PNPM_WASM=0` runs the native executable in the guest, as
  0.3.0 did. It gets no `NODE_EXTRA_CA_CERTS` that is the pod's CA (with it, `@pnpm/wasm` refused to install).
- **emscripten's pthreads are light threads**: a module Web Worker of the process each (sharp's libvips
  threads), not a host Worker of its own (about 55 MB, 170 ms to start); `WEBPOD_LIGHT_THREADS=0`: none.
- **npm's packuments gzipped** in host processes' npm cache on WebKit, at level 1: Chromium and Firefox, whose
  quota is not the tight one, keep them as npm does (host processes' gzip is JavaScript: it made nuxt's install 12.5 s
  slower). `WEBPOD_NPM_PACKUMENT_GZIP=1` gzips them in any browser, `=0` in none. The guest's npm does not read those
  entries.
- **WebKit: a file of a power of two of 1 MiB or more that a sync access handle creates is charged its size**, not
  twice. New files of 16 MiB or more are still written with `createWritable` in one
  `Blob` (0.3.0's): a sync access handle would have cost the next power of two of the quota for each (electron's
  180 MB binary: 256 MB, past WebKit's 1 GB in an install); 0.3.2 takes the network process's copies of them up again.
- **Processes without a `user` have `HOME`, `USER` and `LOGNAME`**: see Fixed; an app that relied on an
  empty `HOME` sees `/root`.

## Added

- **Workspace packs, experimental and opt-in** (`workspace: { packs: true }`): on WebKit, small files a guest
  or host process closes go into packs instead of an OPFS file each, which iOS 18 charges at least 1 MiB (40 files of
  40000 bytes: 42 MiB as files, at most 6 MiB in a pack). **A pod with a packed file opens on 0.3.1 and later only**:
  0.3.0 refuses it (`EIO: init: EIO: <pod>`, nothing changed); to go back, ship `workspace: { packs: false }` first
  (`docs/upgrade-0.3.md`, "Workspace packs").

## Tool packages

| Package | Version | |
|---|---|---|
| `@webpodjs/tool-cpython` | 3.15.2-wp.3 | the threads build |
| `@webpodjs/tool-pandoc` | 3.14.0-wp.1 | new: pandoc, with Lua filters |

CPython's `threading`, `queue`, `concurrent.futures`' thread pools and `http.server`'s `ThreadingHTTPServer`; a thread
is a Worker of the process (50 to 80 ms to start, about 5 MB in Chromium), and WebKit starts the program in about
0.8 s (0.65 s single-threaded).

pandoc 3.14 is built from its tag by GHC's WebAssembly backend, its data files in the wasm: its readers and writers,
templates, defaults files, citeproc, Lua filters and custom Lua writers, its output the native release's in the
recipe's 27 cases. No PDF output, executable filters, network or server mode; it runs on the host only (in the guest
the image's own `pandoc`, if it has one). 63 MB of wasm, 17.5 MB to download: a small document takes 0.2 to 0.4 s a
run, and the first run in a page compiles the module, 0.7 to 1.3 s more. On WebKit (Safari, iOS) the page holds
about 0.5 to 0.6 GB more once the module is compiled (Safari 27.2, iOS 26 and 18.6; Chromium about 130 MB): on a
phone with little memory, which a pod already takes 1.4 to 2 GB of, the system may end the page.

The other packages are 0.3.0's. `docs/tools.md`.

## Known issues

- **WebKit on Linux can hang under a very large JavaScript heap**: in WPE and WebKitGTK browsers (GNOME Web,
  Playwright's WebKit) the page's process gets a memory mapping of its own for each page WebKit's allocator gives
  back; at the kernel's `vm.max_map_count` (65530 by default) the allocator retries a failing `madvise()` forever and
  the page stops answering. Seen with `gatsby build` in host mode, at about 8 GB. `sudo sysctl -w
  vm.max_map_count=1048576` avoids it. Safari (macOS, iOS) is not affected. Details:
.
- **WebKit: a big project's build in host mode takes about 4.7 GB**: `gatsby build` peaks at 4.3 to 5.1 GB of the
  page's process in Linux WebKit (4.7 at the median of 6 runs; Chromium: 2.6 GB), mostly the JavaScript heaps of the
  build's node processes' Workers. WebKit ends a page past 7 GB + 1 GB on machines with up to 16 GB (15 GB + 1 GB
  above), which 0.3.0's peaks (4.4 to 8.8 GB) reached in about one round in six.
- **A killed wasm program that computes without a call runs on**: WebKit's (Safari's, iOS's) `Worker.terminate()`
  does not stop a wasm loop that calls no import, so it keeps a CPU core until the page is closed; Chromium stops it
  after 2 s. Its parent sees the end at once.
- **`corepack enable` runs in the guest** (about 20 s), as it writes the image's `/usr/local/bin`: `pnpm` and
  `pnpx` need no `corepack enable` on `node-fast`, and `corepack enable pnpm` runs on the host.
- **Storage quotas**: WebKit charges a file written through a sync access handle by its capacity (at least 1 MiB)
  and gives nothing of a deleted file back until the page is closed; iOS 18, without `createWritable`, charges every
  file so. Workspace packs (above) are the opt-in for it. The image chunk cache keeps the room it takes, also when
  the quota is full (`ENOSPC` after an `rm`). An install can still come close to WebKit's 1 GB (electron-vite's
  template: 983 to 992 MB after it, in Linux WebKit); a host process whose wasm substitute cannot be fetched then runs
  in the guest, slower. gatsby's install comes to 920 to 993 MB there, and sharp 0.32's install script then fails at
  times (2 runs in 5 on 0.3.1, 2 in 2 on 0.3.0).
- **WebKit keeps a copy of every file written with `createWritable`** in its temporary directory: it writes the stream
  into a temporary file (`FileSystemWritableStream-*`) and copies that over the file at the close, without deleting it.
  On WebKit the FS Worker writes each new workspace file so, whole at its close (where `createWritable` is: not iOS 18),
  and the chunks of the image chunk cache and of snapshots too. The copies are not in the origin's quota but take the
  system's disk, as much as was written: in `/tmp` on Linux (GNOME Web, Playwright's WebKit) until it is cleaned or
  the machine restarts, in the Networking process's temporary directory on macOS and iOS until the system cleans it
  (macOS: files unused for three days; iOS: when it needs the room). A Mac after four days of gate runs had 186,046 of
  them, 39 GB, its iOS 26 Simulator's Safari 68,631, 18 GB. A WebKit bug; deleting `/tmp/FileSystemWritableStream-*`
  on Linux, or `$TMPDIR/com.apple.WebKit.Networking+com.apple.Safari/FileSystemWritableStream*` on macOS, while no
  WebPod page is open gives the room back.
- **Python's REPL in a terminal** (found after the release): `python` (Pyodide) and `python3.15` (CPython) do not
  see the terminal as one, so without arguments they start no REPL: Pyodide's reads its input to the end (Ctrl-D) and
  runs it as a script, Ctrl-C does not stop it; CPython's ends on Ctrl-C, but the terminal then takes no more input.
  `python -i` gives Pyodide's REPL (Ctrl-C at its prompt does nothing yet).
- **Turbopack does not run on the host** (webpack does); **SolidStart's first page on Firefox** answers 503 while
  nitro starts; **host processes**: no UDP beyond the pod's loopback, no TLS over a stream that is not a socket, nx in
  its WebAssembly mode; **tool packages**: DuckDB runs one thread, PostgreSQL is PGlite (one backend), PHP has no
  Fibers. As in 0.3.0 (`docs/release-notes-0.3.0.md`).
