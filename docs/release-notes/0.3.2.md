# WebPod 0.3.2: release notes

> The GitHub release's summary and its known issues, against 0.3.1: everything is in `CHANGELOG.md`'s "v0.3.2"
> section (`scripts/release/changelog.mjs`). Pods of 0.3.1 open on 0.3.2 and back (0.3.1 reads packs, which Safari,
> iOS and Firefox now make by default; going back, host processes' npm finds none of the packuments 0.3.2 kept as
> zstd, and fetches them again). **To go back to 0.3.0 or earlier, ship `workspace: { packs: false }` first**, also
> when the app never set it (`docs/upgrade-0.3.md`).

## Highlights

- **Safari and iOS no longer fill the disk with copies of the pod's files**: WebKit's `createWritable` leaves a copy
  of every file it writes in the browser's temporary directory, and the FS Worker wrote each new workspace file, image
  chunk and snapshot chunk with it (0.3.1's known issue: 39 GB on the team's Mac after four days of gates, 18 GB in its
  iOS 26 Simulator). On Safari and iOS every file now goes through a sync access handle, which leaves none: an npm
  install in a pod left 795 copies (108 MB) on 0.3.1, none now; writing nuxt's 13,236 files takes 308 ms instead of
  509 on Safari, 442 instead of 741 on iOS.
- **Python's REPL in a terminal**: `python` (`@webpodjs/tool-pyodide` 314.0.8-wp.2) and `python3.15`
  (`@webpodjs/tool-cpython`) start CPython's REPL, Ctrl-C is a KeyboardInterrupt there (at `>>>`, in `input()`, in
  `time.sleep` or a child process) and the shell goes on after Ctrl-D (0.3.1's known issue); a terminal's processes
  get `TERM`, and a prompt no longer comes before the result of the line before it.
- **npm's cache in host processes is a fifth of what it was**: its packuments are kept as zstd in every browser (0.3.1:
  gzipped on WebKit only, where pako's gzip took seconds): nuxt's install leaves 140 MB of cache instead of 626 in
  Chromium and Firefox (166 in WebKit), and its cold install in WebKit takes 58.2 s and 55.5 s instead of 64.8 and
  60.7 (Chromium and Firefox as before); zlib's deflate is zlib's own as wasm, 2.3 times pako's speed.
- **Faster host processes**: npm scripts' `sh -c` glue (`tsc -b && vite build`, `NODE_ENV=production webpack`) runs on
  the host (create-vite's react-ts build 2.86 s instead of 3.49 in Chromium, 3.17 instead of 3.79 in WebKit); reads,
  readlinks and closes take fewer round trips; pnpm 12's wasm is compiled once a page (`pnpm --version` 0.81 s instead
  of 1.39 in WebKit), and its threads no longer ask the process's main thread for clocks and random bytes. Across the
  team's compatibility suite, its matrix (240 commands) and L3 (create, install, dev and build of 53 projects)
  took ×0.70 to ×0.75 and ×0.73 to ×0.80 of 0.3.1's time on 0.3.2's candidates in Chromium, WebKit and Firefox (sums
  over what passed on both, one run each). In a pod, pnpm 12's cold install (an empty store) is 12 to 30 % faster
  than on 0.3.1, a warm one (the store full) 21 to 39 %, Firefox gaining the most; 0.3.1's WebKit stalled once in each
  project's cold installs (65.7 s, 113.4 s: the update check's wait, fixed below), 0.3.2 in none (medians of three,
  the release candidate against 0.3.1):

  | pnpm 12 install, cold / warm (s) | 0.3.2 | 0.3.1 |
  |---|---|---|
  | SvelteKit app, Chromium | 11.3 / 4.4 | 12.9 / 5.6 |
  | SvelteKit app, WebKit | 14.7 / 6.1 | 16.9 / 8.2 |
  | SvelteKit app, Firefox | 20.1 / 7.4 | 27.9 / 12.2 |
  | Nuxt app, Chromium | 46.3 / 15.8 | 55.3 / 24.4 |
  | Nuxt app, WebKit | 55.4 / 19.8 | 68.6 / 27.9 |
  | Nuxt app, Firefox | 89.0 / 33.4 | 127.0 / 52.3 |

- **yarn 1 runs on the host**: the `node` and `node-fast` images' `yarn` and `yarnpkg` are yarn 1's `bin/yarn.js`,
  which the release's tree carries (0.3.1: a sh launcher, and yarn in the guest's node): a SvelteKit app's cold install
  27.5 to 33.3 s, warm 3.3 s in Chromium (16.9 min and 3.7 min with the guest's yarn), a Nuxt app's 85 to 94 s and 22
  to 25 s (59 min cold in the guest), Firefox about twice that; node_modules and yarn.lock as native yarn 1's. npm's
  and yarn's commands on their global packages (`npm i -g`, `yarn global add`) start in the guest, where they work.
- **A guest's `/workspace` answers sooner**: the engine completes a 9P reply in the vCPU when it comes within 200 µs,
  instead of through QEMU's main loop: `rm -rf` of nuxt's `node_modules` in the guest's shell takes 77 s instead of
  123 in Chromium, 78 instead of 133 in WebKit, 158 instead of 207 in Firefox, `find` over it 52 s instead of 76 to
  82; an unlinked file's OPFS object goes in the background.
- **Small files go into packs by default on Safari, iOS and Firefox** (0.3.1: `workspace: { packs: true }`): faster
  there (nuxt's install from npm's cache in Firefox 39 s instead of 54; on Safari and iOS writing nuxt's files 2 to 3
  times faster), and iOS 18 no longer charges each a MiB of the quota; a pack no file is left in goes at the next sync.
  Chromium and Linux WebKit do not pack by default.
- **WebKit's quota on Linux** (Playwright's WebKit, GNOME Web: 1 GB): a new file still open when the workspace syncs
  is charged its size (gatsby's install 804 to 874 MB instead of 920 to 1000, and it no longer fails at the limit);
  the image chunk cache gives way to the pod's files when the quota is full, in every browser.
- **A pod in two tabs**: the other tab's guest goes on when the holder closes while it uses `/workspace`, and gets no
  EBADF after it takes the workspace over.
- **WebKit: a killed wasm tool that computes stops** within 10 ms (0.3.1's known issue: it kept a CPU core until the
  page was closed).

## Fixed

- **Safari and iOS: no copy of each new file left in the browser's temporary directory**. Where
  `navigator.storage.estimate()` reports a quota of 2 GiB or more as the FS Worker starts (Safari 82 GB, iOS 41 GB, a
  tenth of it in a frame of another site, growing with the usage), new workspace files, image chunks and snapshot
  chunks go through a sync access handle, and the net Worker's pod CA too: WebKit measures the origin's files before
  it refuses a request, so the MiB a file it grants such handles is no limit there (100,000 new files in a frame of
  another site on Safari, 60,000 on iOS: no error). `estimate()` then counts those grants while the page lives (an npm
  install in a pod: +414 MB of it, +91 on 0.3.1; not of the disk), and a full estimate is no longer taken for a full
  origin there. Playwright's WebKit on Linux (1000 MiB) writes them with `createWritable` as before (below).
- **Python's REPL**: `python`'s fds were never terminals (Pyodide's runtime asked node:fs, which has no
  isatty), and a host process's children had pipes where their parent had the terminal (`python3.15` is its
  launcher's child), so neither started its REPL: they read their input to Ctrl-D as a script. Pyodide's waits
  (`time.sleep`, a child, a socket, a server, `asyncio.run`) end with a KeyboardInterrupt at Ctrl-C, as CPython's
  blocking calls do, and a read of stdin with EINTR (host processes' signal word, below); `python3.15`'s launcher passes
  its signals to it. A program's `SIG_IGN` is honoured.
- **A host process's stdout and stderr on one terminal keep their order**: python's `>>>`
  (stderr) came before the result of the line before it (stdout), `node x 2>&1`'s lines out of order.
- **WebKit: a new file still open when the workspace syncs is charged its size**: it got its object at the sync
  (every second) with its bytes so far, the rest through a sync access handle, which WebKit charges the next power of
  two above the file's last byte (16 MiB + 4 KiB across a sync: 40 MiB of the quota, 16 now). gatsby's install in Linux
  WebKit comes to 804 and 874 MB instead of 920 to 1000 and passed 2 runs of 2 (0.3.1: 3 of 7).
- **The image chunk cache gives way to the pods' files**: an `ENOSPC` anywhere in the FS
  Worker stops new chunks for five minutes and removes cached ones (other images' first, never the 128 read last nor
  the image's boot profile), and the write that hit it is tried again; where `estimate()` tells what the disk holds,
  no chunk is cached while less than a tenth of the quota (32 to 256 MiB) is free. An `rm` makes room again.
- **A pod in two tabs**: a 9P request in flight when the holder tab went (closed or crashed) got no answer, and
  the other tab's `/workspace` waited for good; that tab's guest gets EIO for it now and goes on. A tab that takes the
  workspace over keeps its guest's fids itself (EBADF for a file looked up in the holder's last moments, 0.3.1-rc.1's
  upgrade check). A file its guest closed while it took the workspace over no longer leaves every later open
  with EBADF; its requests then wait for the new holder.
- **WebKit: a killed wasm tool that computes stops**: a WASI program's module is rewritten as it is compiled
  on WebKit (once a page) so that its loops ask the runner every 4096 iterations whether it was stopped; hot loops are
  2 to 10 % slower, `WEBPOD_WASM_STOP=0` leaves it as it is.
- **Host processes: a path with a trailing slash names a directory**, as on Linux (`existsSync(p + "/")`, glob
  libraries got the wrong answer).
- **Host processes: four differences from node**: `node -p code -- x`'s `--` in `process.argv`; SIGPIPE ended
  a node process, which node ignores; spawn's stdio of another of the parent's fds (`2>&1`'s); pnpm 12 colored what it
  wrote into a pipe or a file.
- **A chmod or chown in the workspace is a change**: host processes and the page's watchers saw none.
- **Host processes: a 9P reply goes to its own request**: a synchronous file call could take the reply of a
  clunk that a cached walk's callback sent while it waited, and decode it as its own: docusaurus's dev server died at
  an edit in Firefox (`RangeError: offset is outside the bounds of the DataView`, 3 runs in 9 on 0.3.1).
- **Host processes: a napi-rs substitute's thread takes its own file call's answer**: the wake-up of a thread's
  call (rolldown's, oxc's, rspack's wasm) could come late, after its next call had begun, which took it for its own
  answer and decoded the last one's; the thread failed (`can't convert undefined to BigInt`) and every later call of
  the addon waited for good: nuxt's dev server in Firefox under load showed no first page or no edit, or stopped (7
  rounds in 33 with two busy cores; none in 24 now).
- **yarn 1's `yarn install` on a terminal**: it asks yarnpkg.com for yarn's latest version, which sends no CORS
  headers, and threw after its retries, exit 1 about 12 s in (0.3.1's guest yarn too). The images turn the check off
  in yarn 1's own settings, `/usr/local/etc/yarnrc`, which the release's tree has too, for host processes' yarn 1.
  `yarnpkg` in the guest is the image's yarn 1 (it ran corepack's).
- **yarn 2 and later through a host process's yarn 1**: yarn 1 on the host got its cache folder
  (`YARN_PREFERRED_CACHE_FOLDER`) also when it hands a project's command to its `yarnPath`, and yarn 4 stopped with
  `Usage Error: Unrecognized or legacy configuration settings found`, as yarn 2 and later do on a `YARN_` variable
  that is none of their settings. It gets nothing then.
- **WebKit: a full origin can be cleaned up from the pod**: an `rm` there failed with ENOSPC (an unlink is a
  record in the store's metadata log, which WebKit charges the power of two above its last byte: `rm -rf` of what a
  host process wrote in `$HOME` stopped at its 21st file in a 100 MB frame of another site), and after a reload the
  pod's stores opened in memory, `$HOME` empty to its processes. The log keeps room after its records now, made while
  the origin has room, a full origin's stores open from it, and a sync that cannot make one file durable logs the
  others and flushes the log (it had left even the creates since the last sync unflushed).
- **A full origin's periodic sync warns once and backs off**: a share's (`webpod-home`, host processes'
  `$HOME`), which fails while a file written as the origin filled up has no object, warned every second and made that
  object again each time; now as the workspace's, warned once a minute at most, tried again after 2, 4, 8, then every
  10 s, and `ok again` when it succeeds. (A yarn 1 install that seemed not to exit after its ENOSPC was waiting for the
  responses it had paused, up to its `--network-timeout`, as native yarn 1 does.)
- **WebKit: pnpm 12's install no longer stops in its update check**: a short `Atomics.wait` that a program
  repeats in a loop (@pnpm/wasm's threads: 100 ms at a time) left a garbage collection of its heap unfinished, and the
  supervisor's synchronous instantiation of zlib's wasm waited for it: in Linux WebKit 50 s in six installs of 25, for
  good in two; 14 of 14 now took 10.9 to 12.4 s. A short wait that timed out lets a collection go on (at most every
  50 ms), so does a substitute's wasm wait whose timeout runs out.

## Changed

- **Host processes' npm keeps its packuments as zstd, in every browser**, under cache keys of their own; 0.3.1's
  gzipped entries are still read. `WEBPOD_NPM_PACKUMENT_GZIP=0` keeps them as npm does.
- **Host processes: zlib's deflate is zlib 1.3.1's, as wasm**, with its inflate (`zlib.deflate*`, `gzip*` and
  their streams: 135 MB/s instead of 58 at level 1 in V8).
- **Host processes: a child's stdio of a file stays on the host**: `spawn` and `spawnSync` with `stdio` of a
  file's fd (`fs.openSync("out.log", "a")`, `/dev/null`'s) fell back to the guest; the parent writes the file now, and
  a detached child (node's docs' long-running process) goes on writing it once its parent is gone: 1.7 to 2.0 s on the
  host for that case, 30 to 45 s by the guest's node.
- **Host processes: npm scripts' `sh -c` runs on the host** when it is commands joined by `&&`, `||` and `;`
  with assignments, `$VAR`s, `cd`, `export`, `echo` and redirections, as busybox ash does it; anything else (pipes,
  `$()`, globs, `if`) in the guest's sh as before. `WEBPOD_HOST_SH=0`: all in the guest.
- **Host processes: fewer round trips for a file's reads, readlinks and closes**, and **pnpm 12's wasm compiled
  once a page**.
- **WebKit: a new file past 16 MiB goes to its object in a few writes**, not one `Blob`, whose copy WebKit's
  network process keeps a while (a 64 MiB file: 233 MB more of it on Linux in one write, 138 in four). Safari and iOS
  write such files through a sync access handle now (above).
- **The net Worker wakes for less**: 3 to 8.5 % less time for 155 MB through 16 sockets of a host process.
- **Host processes: pnpm 12 installs faster**: `@pnpm/wasm`'s wasm threads read their clocks, take random bytes
  and yield themselves instead of asking the process's main thread (150,000 such calls in nuxt's install from its
  store, 0.9 ms each), and a light thread's messages reach its Worker's listeners at once. pnpm 12.26.0, cold / warm:
  a SvelteKit app's 11.2 → 9.4 s / 5.5 → 5.0 s in Chromium, 13.4 → 11.5 / 6.4 → 5.8 in WebKit, 14.2 → 13.6 / 8.2 → 6.0
  in Firefox; a Nuxt app's 44.6 → 35.1 / 31.5 → 26.7, 54.2 → 47.3 / 37.6 → 32.7, 64.3 → 56.2 / 43.9 → 40.4. The same
  node_modules and lockfile.
- **9P: the vCPU waits up to 200 µs for a reply after its kick** and completes it there (the device property
  `spin-us`, 0 turns it off; the vCPU holds QEMU's global lock meanwhile): see the highlights; `npm install express`
  in the guest from npm's cache 97 s instead of 110 (Chromium); boots and an idle guest's CPU unchanged.
- **Workspace: an unlinked file's object goes in the background**, two at a time: an unlink of a file with an
  object took 0.7 ms in Chromium and WebKit, 6.9 in Firefox, 0.19, 0.12 and 1.0 now.
- **Workspace packs by default in Safari, iOS and Firefox**: in WebKit where new files go
  through sync access handles (Safari, iOS 26: a quota of 2 GiB or more; iOS 18), and in Firefox; not in WebKit with a
  smaller quota (Linux: there `createWritable` charges bytes, and packs would only save time for room), nor in
  Chromium. `packs: true` packs in every browser (0.3.1: WebKit only), `false` in none and takes a pod back to the
  format 0.3.0 reads. **A pod with a packed file cannot be opened by 0.3.0 or earlier**: ship `packs: false` first to
  go back there. A pack no file is left in goes at the next sync (after nuxt's `rm -rf` 95 MiB left, 148 before).
- **Host processes: npm's and yarn 1's commands on their global packages start in the guest**: `npm` with
  `-g`, `--global`, `--location=global` (or `npm_config_global`, `npm_config_location`), but those that print a path
  or a setting, and `npm link`; yarn 1's `yarn global`, `yarn link`, `yarn unlink`. Their packages are in the
  guest's `/usr/local`, which host processes see as the image's, read-only (`npm i -g` failed there with EROFS).
- **Host processes: three small costs less**: `new URL` of an invalid string, a directory's rename or removal
  in host processes' cache, and a socket's data copied once less in Chromium and Firefox. WebKit's extra CPU in a cold
  npm install is its own fetch path (each response chunk through its network process, `docs/host-exec.md`,
  Performance).

## Added

- **Host processes: the signal word**: `globalThis[Symbol.for("webpod.host")].useSignals()` gives a host node
  process an `Int32Array(2)` on shared memory that whoever delivers it a signal it handles writes first, and from then
  on a read of stdin that waits ends with `EINTR` at such a signal (Pyodide's interrupt buffer: its `python` takes
  Ctrl-C at `>>>`, in `input()` and in a computation). Without the call nothing changes. `docs/host-exec.md`, "The
  signal word".
- **Host processes: a child has its parent's terminal** at the fds 0 to 2 it inherits: `isTTY`, its size and
  resizes, a WASI program's `isatty`, raw mode.
- **SDK: a pty's `TERM`**: `pod.spawn` with `pty` sets `TERM=xterm-256color` unless `env` has one.

## Tool packages

| Package | Version | |
|---|---|---|
| `@webpodjs/tool-pyodide` | 314.0.8-wp.2 | the REPL on a terminal, Ctrl-C in it |
| `@webpodjs/tool-cpython` | 3.15.2-wp.4 | the line REPL without PyREPL's warning; Ctrl-C in a computation |

`python` on a terminal is CPython's line REPL (3.13's PyREPL needs a terminal in raw mode). Ctrl-C while a statement
waits (`time.sleep`, a child process, a socket, a server, `asyncio.run`) is a KeyboardInterrupt out of that wait; at
`>>>`, in `input()` and in a computation (`while True: pass`) it needs this release's host mode (the signal word):
with 0.3.1's, a ^C there shows as `^C` only. Waits of Pyodide's own (`pyodide.http.pyfetch`) print the
KeyboardInterrupt and go on.

`python3.15` starts CPython's line REPL on a terminal at once (the warning `can't use pyrepl: No module named
'termios'` was first: WASI has no termios; `-S`, `-E` and `-I` still print it), and Ctrl-C reaches a computation that
makes no system call (`while True: pass`): the eval loop makes one every 1024 of its checks, 0.3 to 0.4 % of a tight
loop's time.

The other packages are 0.3.1's. `docs/tools.md`.

## Known issues

- **WebKit on Linux can hang under a very large JavaScript heap**: at the kernel's `vm.max_map_count` (65530
  by default) WebKit's allocator retries a failing `madvise()` forever and the page stops answering (`gatsby build` in
  host mode, at about 8 GB). `sudo sysctl -w vm.max_map_count=1048576` avoids it; Safari is not affected.
- **WebKit: a big project's build in host mode takes about 4.7 GB** of the page's process (`gatsby build`, Linux
  WebKit: 4.3 to 5.1 GB; Chromium 2.6), which WebKit ends past 7 GB + 1 GB on machines with up to 16 GB.
- **Linux WebKit still leaves a copy of each new file in `/tmp`** (Playwright's WebKit, GNOME Web: with their quota
  of 1 GB the FS Worker keeps `createWritable`, which WebKit charges a file's size): as much as was written, until
  `/tmp` is cleaned or the machine restarts. Deleting `/tmp/FileSystemWritableStream-*` while no
  WebPod page is open gives the room back. A WebKit bug.
- **Storage quotas**: on Safari and iOS `navigator.storage.estimate()` counts a MiB or more for each file written
  since WebKit last measured, GB while the page lives (not what the files hold, nor a limit). In Linux WebKit an
  install can still come close to the 1 GB: electron-vite's template 983 to 992 MB after it, gatsby's 832 to 880 MB
  (5 installs of 5 passed, 41 to 47 s).
- **`rm -rf` of a big `node_modules` in the guest's shell still takes a minute or more** (nuxt's: 77 s in Chromium, 158
  in Firefox): each file is 6 to 10 9P round trips. A host process removes it in seconds (an npm script's `rm`, `node
  -e "require('fs').rmSync('node_modules', { recursive: true })"`).
- **yarn 1 keeps every platform's optional packages in its cache** (natively too): 607 MB for a SvelteKit app, 1.3 GB
  for a Nuxt app, whose cold `yarn install` Linux WebKit's 1 GB quota has no room for (ENOSPC; npm and pnpm take this
  platform's only). After `corepack enable` the guest's `yarn` is corepack's, host processes' from `PATH` still the
  image's yarn 1.
- **`npm i -g` runs in the guest**, slowly (`npm i -g cowsay` 3 min 51 s in Chromium), and the bins it installs run
  in the guest's node: `npx`, the project's own install or a tool package are faster (`docs/host-exec.md`, Known gaps).
- **Firefox: a dev server on Vite 8 in host mode (nuxt's) at times stops** after `Ready`, no first page coming (one
  run in four on 0.3.2-rc.2, without load; 0.3.1 too): when one of rolldown's wasm threads starts a thread, it waits
  for the process's main thread, which waits in rolldown for that thread; the process then takes no signal either.
  Reload the page (the pod and its files stay) and start the dev server again. A fix is for 0.3.3.
- **`corepack enable` runs in the guest** (about 20 s), as it writes the image's `/usr/local/bin`.
- **Turbopack does not run on the host** (webpack does); **SolidStart's first page on Firefox** answers 503 while
  nitro starts; **host processes**: no UDP beyond the pod's loopback, no TLS over a stream that is not a socket, nx in
  its WebAssembly mode; **tool packages**: DuckDB runs one thread, PostgreSQL is PGlite (one backend), PHP has no
  Fibers. As in 0.3.0 (`docs/release-notes-0.3.0.md`).
