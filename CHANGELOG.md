# Changelog

All packages, the engine and the built-in images share one version (`docs/release.md`). A
release's notes on GitHub are its section here (`scripts/release/changelog.mjs`); `git log` has
every commit.

## Unreleased

### Changed

- **The repository is https://github.com/webpodjs/webpod; the tool packages' recipes are
  https://github.com/webpodjs/webpod-tools**: `scripts/tools`, `scripts/oxc-wasip1` and `scripts/typescript-wasip1`, with
  their workflows, moved to webpod-tools, and each `@webpodjs/tool-*` version's complete source is a release of it,
  `<tool>-<version>` (its `webpodjs-tool-<tool>-<version>-source.tar`), in place of a directory of
  webpod-tool-sources. The packages' `repository`, `homepage` and `bugs` name webpodjs/webpod.
  `scripts/release/gate-linux.sh` (toolbuild, tools-local) and `packages/host-exec/test/fixtures/wxprobe/build.sh` take a
  checkout of webpod-tools from `WEBPOD_TOOLS` (default `../webpod-tools`).

- **9P: in Firefox the guest waits long enough for most replies**: after the guest's kick the engine's
  9P device waited 200 µs for the reply, where Firefox's FS Worker answers in 200 to 700 µs: it missed
  lcreate's and unlinkat's replies nearly all and read's half, each then through QEMU's main loop. The wait now
  follows the replies of the request's 9P type, 4 times their average latency up to 500 µs, asleep on the reply ring
  after its first 200 µs (spinning through it took a loaded page's FS Worker its CPU); a type whose replies average
  less than 100 µs (Chromium's and WebKit's most) is waited for 200 µs as before, and one whose waits of 500 µs mostly
  miss once in 16 kicks. In Firefox (Linux, 4 cores, a pod's one vCPU) a tree of 4,400 files took 6 % less to make,
  14 % less to `find` and 7 % less to `rm -rf`, 20,000 reads of one byte 24 % less; in Chromium and WebKit as long as
  before or a little less. The guest's network while its 9P is busy is as fast as before (waits of 4 times the average
  for every type made Chromium's 4 to 8 % slower, waits of up to 1 ms Firefox's 9 %). The device's properties
  `spin-max-us` (0: 200 µs always) and `spin-stats` (the waits by 9P type in the engine's log every 5 s) are the boot
  message's 9p device's `spinMaxUs` and `spinStats`; the engine's stats count the waits (`p9_spin_*`, layout v7).

- **Host processes: fewer short-lived objects on npm's thread**: a directory renamed or removed (each of
  cacache's renames of a file into place) dropped what host-exec's 9P client knew below it by a look at every key it
  had, an iterator step and an object each: in the last 22 s of a cold npm install of nuxt in Firefox, 45% of what npm's
  thread allocated. Those keys are indexed by their directory now. And a 9P reply, an fs call (its two phases, a stat's
  array, a batch's finishes), a codec chunk and a hash block allocate less: no rest array spread after another
  argument (SpiderMonkey's baseline iterates it, an object per element), one closure for a two-phase call's finish. What
  host-exec allocates itself on npm's thread in a warm install is a third less (12.6% of the thread's in all), and a
  warm install of nuxt in the harness 4 to 6% faster in each browser (Linux, 4 runs: Firefox 29.8 to 28.2 s, Chromium
  19.3 to 18.1, WebKit 21.6 to 20.8; GC of npm's heap: Firefox's nursery 1102 to 1016 ms, Chromium's 685 to 613).

### Fixed

- **Packs: a pack mostly garbage is compacted while the pod runs, the last one too**: the pack small
  files went into last kept the bytes of every file removed from it while another file was left in it, at the next
  open too: after a guest's `rm -rf` of nuxt's `node_modules`, with another project's files packed after them,
  62.5 MiB of packs in Linux WebKit with packs on, 11.7 now. A pack whose garbage is more than its files take, 4 MiB
  at least, has its files moved into a new pack, 4 MiB at each sync (a 9P request waits 50 to 80 ms at most
  meanwhile), and goes; not while the origin has no room for it. The metadata log is compacted too once the store has
  fewer than half the nodes of its snapshot: it kept nuxt's 31 MiB snapshot, 64 MiB of WebKit's quota. `webpod-ws`
  after that `rm -rf`: 174 MiB on 0.3.2, 76 now (85 without packs).

- **A project's own yarn 1 on the host**: a yarn 1 release that a project keeps as its `yarn-path`
  (`yarn policies set-version`'s `.yarn/releases/yarn-1.22.19.cjs`), which the image's yarn 1 hands its commands to,
  got no cache folder in 0.3.2: it skipped yarn's cache for root, which host processes cannot write, with two warnings
  for `/tmp/.yarn-cache-0`. It gets `$HOME/.cache/yarn` now, as the image's yarn 1 does, when its name has its version.

- **Host processes: Vite 8's dev server no longer stops for good in Firefox**: a napi-rs substitute's
  thread (rolldown's) that starts a thread asks its process's main thread, which makes the Worker, and waits for it; one
  that asked while the main thread was in a sync call of the addon that waited in turn for that thread left both
  waiting: `nuxt dev` stopped at "Building server" and did not take SIGTERM (Firefox under load, about one dev server in
  150; the known issue of 0.3.2). The main thread now makes it in its waits in the addon's wasm, between two slices of
  100 ms (as on WebKit since, now on every engine for an addon with threads), from a slot the thread fills beside
  its message.

## v0.3.2 (2026-12-06)

The summary, the highlights and the known issues are `docs/release-notes-0.3.2.md`; going back to 0.3.0 or earlier:
`docs/upgrade-0.3.md`, "Workspace packs (0.3.1 opt-in, by default in Safari, iOS and Firefox after it)".
### Added

- **Host processes: the signal word**: `globalThis[Symbol.for("webpod.host")].useSignals()` gives a host
  node process an `Int32Array(2)` on shared memory that whoever delivers it a signal it has a handler for writes first
  (`[0]` the signal, which the program clears: Pyodide's interrupt buffer; `[1]` a count), and from then on a read of
  stdin that waits ends with `EINTR` (the error's `signal` its name) at each such signal, the read waiting then or the
  next one: Pyodide's `python` takes Ctrl-C at `>>>`, in `input()` and in a computation (with
  `@webpodjs/tool-pyodide` 314.0.8-wp.2). Without the call nothing changes (a read goes on, as node's).
  `docs/host-exec.md`, "The signal word".

### Changed

- **yarn 1 on the host**: the `node` and `node-fast` images link `/usr/local/bin/yarn` and `yarnpkg` to
  yarn 1's `bin/yarn.js` (node:22-alpine's `/opt/yarn-v1.22.22`), as npm and corepack link a package manager's bin,
  where node:22-alpine linked `yarn` to yarn's sh launcher (five forks in the guest before its node), and the release's
  tree has that yarn 1 with the two links (13 entries, 5.3 MB more): a terminal's `yarn` reaches the host through the
  node shim, and host processes find it on `PATH`. `yarn --version` took 54 s in the guest's node, 0.6 s on the host (a
  node-fast pod, Linux Chromium). `yarn install` in a pod, cold (no cache or lockfile) / warm (the cache,
  `--prefer-offline`): a SvelteKit app's (1,917 entries in node_modules) 27.5-33.3 s / 3.3-3.4 s in Chromium, 52.7-56.3
  / 8.8-9.0 in Firefox, 16.9 min / 3.7 min with the guest's yarn (Chromium); a Nuxt app's (14,504) 85-94 s / 22-25 s in
  Chromium, 193-197 / 69-71 in Firefox, 59 min cold with the guest's (natively 6.3 / 0.7-1.1 s and 18.7-21.9 /
  5.9-6.6 s); node_modules and yarn.lock native yarn 1's in each. yarn 1 keeps every platform's optional packages in its
  cache (607 MB and 1.3 GB, natively too), which Linux WebKit's 1 GB quota has no room for (Known gaps). The SDK's shim
  runs a script the tree has as a link (`/usr/local/bin/*`) as what the guest's link leads to, a readlink in the guest
  (7 to 12 ms): after `corepack enable` the guest's `yarn` is corepack's on the host too. `build-assets.sh` fails when
  the node image's yarn link leads nowhere (a node:22-alpine digest with another `YARN_VERSION`).

- **Host processes: three small costs less**: `new URL` of an invalid string without the engine's
  exception (`URL.parse`; npm's hosted-git-info tries one for each dependency's spec: half its time in Chromium); a
  directory's rename or removal drops what host processes cached below it by an index of their keys, not a scan of
  all of them (`rm -rf` of 600 directories 5 to 13 % faster, a rename of one 20 to 45 %); and in Chromium and Firefox a
  socket's data is the buffer the net Worker transferred, not copied once more (a cold npm install's 600 MB of
  responses; WebKit copies it as before). A cold npm install of nuxt is as fast as before within its noise.

- **9P: a guest's request to `/workspace` is answered sooner**: the engine's 9P device completed each
  reply from QEMU's main loop, which then woke the guest's waiting task: a request took 0.85 ms from the guest in
  Chromium and 1.6 in Firefox, where the FS Worker answers most in 0.05 to 0.16 ms, and a file's `rm` is 6 to 10 of
  them. After the guest's kick the vCPU now waits up to 200 µs for the reply and completes it before it returns to the
  guest. On Linux (4 cores, a pod's one vCPU), `rm -rf` of nuxt's `node_modules` (13,601 entries) took 77 s instead
  of 123 in Chromium, 78 instead of 133 in WebKit, 158 instead of 207 in Firefox; `find` over it 52 s instead of 76,
  52 instead of 82, 84 instead of 118; 20,000 reads of one byte 12.5 s instead of 23.8, 13.0 instead of 24.3, 32.9
  instead of 36.1 (a reply that takes longer than the wait comes as before); `npm install express` in the guest from
  npm's cache 97 s instead of 110 (Chromium). Boots and an idle guest's CPU are unchanged. The vCPU holds QEMU's global
  lock while it waits: the device property `spin-us` sets the wait (`virtio-9p-webpod-pci,...,spin-us=N` in the
  engine's `qemu-args.js`; 0 turns it off).

- **Workspace: an unlinked file's object goes in the background**: the FS Worker's unlink of a file with
  an OPFS object waited for its `removeEntry`, 0.7 ms in Chromium and WebKit and 6.9 ms in Firefox, for each such
  file a guest's `rm -rf` or a host process removes. The unlink is logged as before and answered at once, and the
  objects go after it, two at a time (each takes the Worker's time from the requests: with eight at a time an unlink
  took 2.0 ms in Firefox): 2000 files of 40 KB unlinked one after the other took 0.19 ms each in Chromium, 0.12 in
  WebKit, 1.0 in Firefox (the FS Worker's probe). What a stopped FS Worker had not removed yet goes at the next open,
  as any orphan's object, also in the background now. An object made or opened again for the same inode meanwhile (a
  packed file written again, a dump restored, a new file given an orphan's number after an open) has its removal done
  or waited for first; a write that finds the origin full waits for the removals, 5 s at most, before the image chunk
  cache gives way. The workspace stats count the objects still to remove (`removing`). Most of a
  `node_modules`' files are inline (16 KiB at most, no object): nuxt's `rm -rf` took about as long, its 9P round
  trips most of it ("9P: a guest's request to `/workspace` is answered sooner").

- **Workspace packs by default in Safari, iOS and Firefox**: a small file
  (past the inline limit, at most 256 KiB) a guest or host process closes goes into a pack, in the workspace and
  `webpod-home`, unless `workspace.packs` says otherwise, where that pays: in WebKit where new files go through sync
  access handles (a quota of 2 GiB or more: Safari, iOS 26; iOS 18, without `createWritable`), which it charges at
  least 1 MiB each until it measures the origin's files again (40 files of 40 KB took 40 MiB of the quota as objects,
  5 to 8 in a pack), and in Firefox, which makes an OPFS file slowly (nuxt's npm install from npm's cache took 39 s
  instead of 54, Linux). Not in WebKit with a smaller quota (Linux: Playwright, GNOME Web), which charges
  `createWritable`'s files their bytes (23 s instead of 27 there, for room the bytes of files written again or deleted
  keep in their pack), nor in Chromium (22 s against 23). `packs: true` packs in every browser (0.3.1: WebKit only),
  `false` in none and takes a pod back to the format 0.3.0 reads. A pod with a packed file cannot be opened by 0.3.0
  or earlier (`EIO: init: EIO: <pod>`, nothing changed; 0.3.1 opens it): to go back to 0.3.0, ship `packs: false`
  first (`docs/upgrade-0.3.md`, "Workspace packs"). The upgrade check's `pk` expects what the old release does with a
  packed pod (from 0.3.1 it reads it).

- **Workspace packs: a pack no file is left in goes at the next sync**: the bytes of files deleted from a
  pack, or out of it to be written again, stayed in it until the pod's next open, which removes the packs no file
  points into and compacts the half-empty ones but the last: after a guest's `rm -rf` of nuxt's `node_modules` the
  workspace kept 148 MiB of packs and metadata log (Linux WebKit, `workspace: { packs: true }`; without packs 31 MiB
  of log), and each reinstall in the session added its small files again. The sync after a packed file went now
  removes the packs no file points into once its log is flushed, the one appended to too (the next file packed starts
  a new one): 95 MiB were left, mostly the last pack's (vite-react's files, packed after nuxt's), which an open still
  does not compact. `docs/design/workspace-packs.md` §2.1.

- **Host processes: a child's stdio of a file stays on the host**: `spawn` and `spawnSync`'s `stdio` of
  a file's fd at fds 0 to 2 (`fs.openSync("out.log", "a")`, a stream on it, `/dev/null`'s) made the process fall back
  to the guest, or end with 70 once it had opened the file for writing (an open for writing is a side effect). The
  parent now writes what the child writes there into the file at the fd's offset, O_APPEND as the fd is (its own writes
  and other children's at the same fd by turns, also once it closed its fd), feeds a stdin from the file from the offset
  on and leaves the offset where the child stopped reading (a guest child's: where the feed got to); `/dev/null`'s fd
  is `"ignore"`. A detached child (node's docs' long-running process: `{ detached: true, stdio: ["ignore", out, err] }`,
  `unref()`) opens the files again at the parent's offset and goes on writing them once its parent is gone (its fds 0
  to 2 those files: `process.stdout` a SyncWriteStream); one that runs in the guest or as wasm still makes its parent
  fall back. A child that is not detached sees a pipe there, a guest child's stdout and stderr into one file keep each
  its order but not the order between them, and a detached child's writes do not move its parent's offset
  (`docs/host-exec.md`, "Stdio of files"). In a pod the long-running process's case took 1.7 to 2.0 s on the host, 30
  to 45 s by the guest's node ( `stdio-file-diff`).

- **Host processes' npm keeps its packuments as zstd, in every browser**: 0.3.1 kept them gzipped on
  WebKit only, pako's gzip costing nuxt's install 11 s there and 13 to 25 s in Chromium and Firefox. They are
  kept as zstd at level 1 now, in every browser, under cache keys of their own (` webpod-zstd`), which costs an install
  little or nothing: nuxt's took 21.3 s instead of 23.2 not compressed in Chromium, 32.1 instead of 34.4 in WebKit, 39.8
  instead of 37.8 in Firefox, again from its cache 16.4 s instead of 18.8 (Chromium); its 600 MB of packuments take
  118 MB (gzipped: 141), kit's 170 MB 39 (host-exec's harness). 0.3.1's gzipped entries and those an npm without the
  change kept are still read; a process whose page could not fetch zstd's wasm (482 KB, fetched when first used)
  keeps them gzipped. `WEBPOD_NPM_PACKUMENT_GZIP=0` keeps them as npm does (`docs/design/opfs-quota.md` §5.1).

- **Host processes: zlib's deflate is zlib's own, as wasm**: `zlib.deflate*`, `zlib.gzip*` and their streams
  (npm's packuments where zstd is missing, vite build's gzip sizes, compression middleware) ran on pako, zlib's port to
  JavaScript; they run on zlib 1.3.1's deflate compiled to wasm with its inflate (one module of 60 KB in `host-node.js`,
  instead of 28 KB), at 2.3 times pako's speed (135 MB/s instead of 58 at level 1, 86 instead of 37 at level 6, in V8).
  Gzipping nuxt's 600 MB of packuments added 5 s to its npm install instead of 13 in Chromium, 4.5 instead of 11 in
  WebKit (where 0.3.1 does it), 7 instead of 25 in Firefox (host-exec's harness). A build of host-exec without the
  wasm codecs (no clang for wasm32) still has pako.

- **WebKit: a new file past 16 MiB goes to its object in a few writes**: `createWritable` gets it in
  writes of a quarter of it (16 to 64 MiB, the rest first), not in one `Blob`, whose copy WebKit's network process
  keeps a while: a 64 MiB file took 233 MB more of it on Linux in one write, 138 in four (a 180 MiB one on Safari 27.2
  +283 MB and on iOS 26 +548 in one write, +13 and +21 in writes of 16 MiB: probes). WebKit counts each write
  the file's size after it until it measures the origin's files again: `navigator.storage.estimate()` shows such a
  file up to 2.5 times its size until then (Linux) or while the page lives (Safari, iOS, whose quota of tens of GB
  grows by itself), and as many files fit as before (Linux, a quota of 1000 MiB: 15 of 64 MiB). As many
  `createWritable` streams as before (the copies WebKit leaves in its temporary directory); the FS Worker's
  workspace stats count their writes (`writableWrites`). A file past the 64 MiB the FS Worker holds for creations, or
  one still open when the workspace syncs, still gets its object then and the rest of its bytes through a sync access
  handle. `docs/design/opfs-quota.md` §2.

- **The net Worker wakes for less**: its pump made an `AbortController` for each sleep and aborted it to
  wake, which under load is thousands of times a second (a host process's message, a fetch's chunk): 10% of its busy
  time in Chromium while host processes downloaded 150 MB/s. A sleep's end is handed over instead
  (`@webpodjs/abi`'s `waitReadable` option `onSleep`), and the stack's next timer bounds the sleep's own watchdog: 120
  documents of 20 KB to 8 MB (155 MB) through 16 sockets of a host process took 3% less time in Chromium, 6.5% in
  WebKit, 8.5% in Firefox (median of 12 runs each, a server on the LAN). An install from a registry over the internet
  does not see it: there the network path adds a few milliseconds to a request (`docs/host-exec.md`, Known gaps).

- **Host processes: pnpm 12 installs faster**: `@pnpm/wasm`'s wasm threads (light threads) sent every WASI
  call to their supervisor, the process's main thread, which ran them one after the other and answered (150,000 for
  nuxt's install from its store, 0.9 ms each). A thread's clock, random bytes and yields are its own now (compat.js's
  edits of @pnpm/wasm's runtime; one a version of it has not got the text of is said to the trace: `compat-missed`),
  and every light thread's messages reach its Worker's listeners at once, without a second clone and a turn of the
  loop. pnpm 12.26.0's install, the median of three, cold / warm, before → after: a SvelteKit app's 11.2 → 9.4 s /
  5.5 → 5.0 s in Chromium, 13.4 → 11.5 / 6.4 → 5.8 in WebKit, 14.2 → 13.6 / 8.2 → 6.0 in Firefox; a Nuxt app's
  44.6 → 35.1 / 31.5 → 26.7, 54.2 → 47.3 / 37.6 → 32.7, 64.3 → 56.2 / 43.9 → 40.4 (natively 4.3 / 0.9 s). The same
  node_modules and lockfile as before.

- **Host processes: fewer round trips for a file's reads, readlinks and closes**: a read-only open brings
  the file's attributes and first 64 KB with it, and a sequential read of small pieces gets the next 256 KB ahead
  (while nothing changed the file); `readlink` answers from what the process knows of the path (a directory's listing,
  its lstat: EINVAL or ENOENT, nearly always) or with one round trip; `closeSync` waits only for the fd's own writes on
  their way. pnpm 12 on the host (whose WASI reads 4 KB at a time and readlinks every path it opens) made half as many
  9P waits: an install took 4.7 s instead of 5.4 in Chromium, 5.3 s instead of 5.9 in WebKit (an empty store; 1.56 s
  instead of 1.66 and 1.74 instead of 1.81 with its store and lockfile; a vite project of 14 packages, host-exec's
  harness). npm and vite build as before.

- **Host processes: pnpm 12's wasm is compiled once a page**: @pnpm/wasm, which runs pnpm 12 on the host, read and compiled its 58 MB pnpm.wasm in every process that ran pnpm: 0.2 s to read it, and 0.1 s in Chromium,
  0.5 s in WebKit to compile it. Host mode gives it the page's shared Module of that file (by its path, size and mtime),
  as sharp's own build gets its own: `pnpm --version` took 0.68 s instead of 0.97 in Chromium, 0.81 s instead of
  1.39 in WebKit, and an install whose store and lockfile have what it needs 1.6 s instead of 1.9 (Chromium), 1.9 s
  instead of 2.6 (WebKit; a vite project of 14 packages, host-exec's harness). `WEBPOD_COMPAT=0`: as it was. On WebKit
  the page's first compile of it no longer spends 0.4 s looking for wasm waits it has none of (where one may be is found
  with indexOf first), and the napi-rs substitutes' and sharp's modules' get that too: rspack's 0.22 s now 0.03 s.

- **Host processes: `sh -c` of npm scripts' glue runs on the host**: a host process's `sh -c` of a script
  of commands joined by `&&`, `||` and `;`, with assignments, `$VAR`s, `cd`, `export`, `echo` and redirections to files
  (npm scripts such as `tsc -b && vite build`, `NODE_ENV=production webpack`, `echo "Error: no test specified" && exit 1`,
  an install script's `prebuild-install || node-gyp rebuild`) ran in the guest's sh, and each node command it started
  went back to the host through the guest's shim. Such a script now runs as a host process
  (`packages/host-exec/src/host-sh.js`) that does what the guest's sh, busybox ash 1.37, does with it (its words and
  variables, `cd`'s `PWD` and `OLDPWD`, exit codes and messages; a command a signal ended is 128 + n with the signal's
  message, the last one's signal the script's own, as ash's exec of it; Ctrl-C goes to the command that runs) and starts
  each command as a host process's child. Anything else (pipes, `$()`, globs, `if`, `test`,...) runs in the guest's sh
  as before, and so does a script most of whose commands run in the guest (`rm -rf dist && mkdir dist`); host-exec's 111
  cases give the same output, exit code or signal both ways in a pod ( `sh-host-diff`; one differs by
  host-exec's SIGPIPE, which node ignores and host processes do not). create-vite 9's react-ts `npm run build` took
  2.86 s instead of 3.49 in Chromium, 3.17 instead of 3.79 in WebKit, 3.42 instead of 4.14 in Firefox (`sh-host-time`);
  `npm run` of `node -e 0 && node -e 0` 0.48 s instead of 0.63, 0.46 instead of 0.77, 0.57 instead of 0.87.
  `WEBPOD_HOST_SH=0` in a process's environment: its `sh -c` in the guest.

### Fixed

- **mini-ide (webpod.top): a terminal whose shell ended starts another**: after `exit` or Ctrl-D
  the terminal showed nothing more and took no input, as if stuck. It now says how the shell ended
  (`[process exited with code N]`, or the signal) and starts a new one at Enter or with its button, in the fast and
  the regular mode.

- **WebKit: `rm` works on a full origin**: an unlink is a record in its store's metadata log, whose file
  WebKit charges the power of two above its last byte; on a full origin the record that needed the next one failed
  with ENOSPC, and nothing could be removed, also after a reload (`rm -rf` of what a host process wrote in `$HOME`
  stopped at its 21st file, in a 100 MB frame of another site). In WebKit the log's file now keeps room after its
  records (an eighth of it, 256 KiB at least), made `2^k - 1` bytes long while the origin has room, which WebKit
  charges `2^k` and which takes the later records; zeros end a log for every release, and a torn tail is zeroed at
  open, not cut. A compaction that finds no room no longer fails the sync (its records are flushed first; it is tried
  again once the log has grown an eighth more), and a share that cannot sync at the FS Worker's stop no longer keeps
  the workspace and the data disk from closing. A sync with a file whose contents it cannot make durable logs the
  others' and flushes the log (it logged nothing, the records since the last one not durable either). And after a
  reload on a full origin the pod's stores open from it: the OPFS probe makes a new file, which WebKit refuses there,
  and they opened in memory (`$HOME` empty to the pod's processes). `docs/design/opfs-quota.md` §5.4.

- **`npm i -g` runs in the guest**: npm's commands on its global packages (with `-g`, `--global`,
  `--location=global`, `npm_config_global` or `npm_config_location`, but those that print a path or a setting,
  `npm root -g`; and `npm link`) and yarn 1's `yarn global`, `yarn link` and `yarn unlink` (corepack's yarn's
  `yarn global` too) start in the guest, the shim's and `pod.spawn`'s: their packages are in the guest's `/usr/local`,
  which host processes see as the image's, read-only. `npm i -g cowsay` failed on the host with EROFS after 4.4 s, once
  npm had written its cache; in the guest it takes 3 min 51 s (Chromium), and the bins it installs run in the guest's
  node. `docs/host-exec.md`, Known gaps: what to use instead (`npx`, the project's own install, a tool package).

- **yarn 1's `yarn install` on a terminal**: on a terminal an install asks yarnpkg.com for yarn's
  latest version, which sends no CORS headers: the net Worker answered 502, and yarn, after four tries, threw from the
  request's callback, exit 1 about 12 s in (the guest's yarn in 0.3.1 too). The `node` and `node-fast` images turn
  the check off in yarn 1's own settings, `/usr/local/etc/yarnrc` (`disable-self-update-check true`), which the
  release's tree has too, for host processes' yarn 1 (yarn 1 reads `<prefix>/etc/yarnrc`, the prefix node's); 1.22.22
  is yarn 1's last release. Not in the environment: yarn 2 and later, which yarn 1 hands a project's commands to (its
  `yarnPath`), fail on a `YARN_` variable that is none of their settings (`Usage Error: Unrecognized or legacy
  configuration settings found`), as they did on 0.3.2-rc.2's `YARN_DISABLE_SELF_UPDATE_CHECK=true`.

- **yarn 2 and later through yarn 1 on the host**: a host process's yarn 1 got
  `YARN_PREFERRED_CACHE_FOLDER` (its cache) also when it hands its command to a project's `yarnPath`
  (`.yarnrc.yml`'s `yarnPath`, `.yarnrc`'s `yarn-path`), and yarn 4 failed on it (Usage Error); with that is the
  guest's `yarn` in such a project. It gets nothing then.

- **`yarnpkg` in the guest is the image's yarn 1**: the SDK ran the guest's `/usr/local/bin/yarnpkg`, yarn
  1's, as corepack's `yarnpkg.js` on the host (corepack's yarn, which it downloads).

- **FS Worker: a full origin's periodic sync warns once and backs off**: webpod-home's (host
  processes' `$HOME`), which fails while a file written as the origin filled up has no object, warned every second and
  made that object again each time (a whole file's `createWritable` in WebKit, ahead of the share's requests) for as
  long as the file stayed. It is now the workspace's: warned when its error changes, else once a minute, with the
  store's counts, and tried again after 2, 4, 8, then every 10 s until it succeeds, which it says
  (`webpod-home sync: ok again`). (The yarn 1 install in Linux WebKit that did not exit after its ENOSPC was waiting
  for the responses it had paused, up to its `--network-timeout`, as native yarn 1 does: 70 to 170 s after the error
  with the default 30 s.)

- **Host processes: a 9P reply goes to its own request**: a host process's synchronous file call
  could take the reply of a clunk that a cached walk's callback sent while the call waited (the directory cache of a
  `mkdir`, once another process had changed the tree), and the call the clunk's reply: a walk read past it
  (`RangeError: offset is outside the bounds of the DataView`), as docusaurus's dev server died at an edit in Firefox, or decoded another reply as its own. Every reply now goes to its request in the order
  they were sent (`p9-vfs.js`'s `p9Link`).

- **Host processes: a napi-rs substitute's thread takes its own file call's answer**: a thread of a
  wasm substitute (rolldown's, oxc's, rspack's) asks its process for each file call and waits in one buffer it keeps
  for all of them; the process's wake-up for one call could come after the thread had seen that answer and made its
  next call, which then took the wake-up as its answer and decoded the last one's. Rolldown's thread failed (`can't
  convert undefined to BigInt`: an `ENOENT` read as stats), and every later call of the addon waited for good: nuxt
  dev in Firefox under load showed no first page (vite's resolve of its SSR entry, through vite-node's 60 s retries:
  `Rendering GET / (7m 53s)`), or no edit, or stopped (heath's loops; 7 of 33 rounds in the harness with two busy
  cores). The call waits until its answer is there (`impl-napi.js`'s `threadFsProxy`).

- **Host processes: a child has its parent's terminal**: the children of a process the guest's shell
  started on a terminal have it at the fds 0 to 2 they inherit (`stdio: "inherit"`, `{ fd }` of one): a node child's
  `isTTY`, size and resizes, a WASI program's `isatty` and wasix-lite's `tty_get`, their raw mode the terminal's. They
  had pipes there, so python3.15 (`@webpodjs/tool-cpython`, its launcher's child) did not start its REPL. And a
  wasix-lite tool's launcher passes the signals it gets to its command and ends as it does: Ctrl-C in python3.15's REPL
  is a KeyboardInterrupt (it ended the launcher, and python with it).

- **SDK: a pty's `TERM`**: `pod.spawn` with `pty` sets `TERM=xterm-256color` unless `env` has one (there
  was none in the guest's terminal, nor in the host processes its shell starts).

- **Tool packages: python3.15's REPL without PyREPL's warning; ^C in a computation**:
  `@webpodjs/tool-cpython` 3.15.2-wp.4 starts CPython's line REPL on a terminal at once; it said `warning: can't use
  pyrepl: No module named 'termios'` first (WASI has no termios). Its standard library's `sitecustomize` sets
  `PYTHON_BASIC_REPL` for CPython's main only (`os.putenv`: not in the program's `os.environ`), as
  `@webpodjs/tool-pyodide` does; one the environment has is kept. And ^C reaches a computation that makes no system
  call of its own (`while True: pass`): wasix-lite's runner delivers a signal when a WASI call returns, and the eval
  loop makes one (`sched_yield`, which does nothing there) every 1024 of its checks: a KeyboardInterrupt as CPython's
  natively, for about 0.5 µs a call, 0.3–0.4% of a tight loop's time.

- **A host process's stdout and stderr on one terminal keep their order**: the guest agent wrote a
  host process's stdout and its stderr to the shim's fds from a thread each, so where both are one file (a terminal,
  `2>&1`) what the process wrote to one could come before what it had written to the other first: python's `>>>`
  prompt (stderr) before the result of the line before (stdout), `node x 2>&1 |...`'s lines out of order. One thread
  writes both then, in the order they came (the engine's initramfs: `crates/webpod-agent`).

- **WebKit: pnpm 12's install no longer stops in its update check**: a host process's short
  `Atomics.wait` (100 ms or less) that a program repeats in a loop left a garbage collection of its heap unfinished, as
  a long one did before slices: @pnpm/wasm's threads wait 100 ms at a time for their supervisor's answers,
  JavaScriptCore's GC helper threads stayed in their collections, and the supervisor's synchronous instantiation of
  zlib's wasm (to gunzip the update check's answer: a WebAssembly memory past the fast ones, a synchronous collection)
  waited for them. pnpm 12's cold install of a small project in Linux WebKit stopped there 50 s in six installs of 25,
  for good (until its 300 s limit) in two, about 1 s in others. A short wait that timed out now lets a collection go on
  as well (at most every 50 ms), and so does a wait of a substitute's wasm whose timeout runs out (`wasm-gc.js`): 14
  installs of 14 took 10.9 to 12.4 s, against 0.3.1 in rounds between them three of seven under 12 s, three 61 to 62 s
  and one stopped. Chromium and Firefox are unchanged.

- **Host processes: a path with a trailing slash names a directory**: `stat("file/")`, `readlink`, `open`,
  `existsSync`, `readFileSync` and the others took `file/` as `file` (and `lstat("link-to-dir/")` returned the link):
  a trailing slash now means what it does on Linux, the last component a directory (a symlink to one followed; ENOTDIR
  for anything else), `x/.` the directory itself, for node's fs and the WASI programs' path calls alike. Code that tells
  a directory by `existsSync(p + "/")`, and glob libraries, got the wrong answer.

- **Host processes: four differences from node fixed**: `node -p code -- x` had `--` in
  `process.argv` (node's options after `-e` / `-p`'s code were taken for its arguments); SIGPIPE ended a node process
  (its own `process.kill(process.pid, "SIGPIPE")`, its parent's or another process's kill), which node ignores, and the
  guest's shim of one that did died by SIGTERM (it does by the signal its host process ended by now: SIGPIPE, SIGALRM,
  a trap's SIGABRT); spawn's stdio of another of the parent's fds (`["ignore", "inherit", 1]`, a stream's fd, what
  `2>&1` makes) had the child's own fd instead, its stderr at fd 2; and pnpm 12 colored what it wrote into a pipe or a
  file, which its native executable does not (@pnpm/wasm's WASI has fds 0 to 2 a terminal: one that is none is a
  socket to it now).

- **A pod in two tabs: the other tab's guest goes on when the holder closes while it uses `/workspace`**: a 9P request of its guest in flight when the holder went (closed or crashed) fails with EIO, its answer gone
  with the holder, but the FS Worker did not give the guest that answer: the request stayed unanswered and its 9P
  device stopped with it, so the guest's `/workspace` waited for good (a dev server or an install in the second tab
  when the first one was closed). The guest gets the EIO now, and its other requests go on.

- **A pod in two tabs: no EBADF in the other tab's guest after a takeover**: the tab that takes the
  workspace over went on with its guest's 9P session as the holder had last sent it, at most every 300 ms and not
  after it was closed, so a file its guest had looked up in the last moments was EBADF there, and so was a fid number
  it had clunked and used again (0.3.1-rc.1's upgrade check; a user's close of the holder tab, mostly). The tab keeps
  its guest's fids itself now, from the requests it sends and their answers, and takes from the holder's last push
  only what those do not tell (a listing being read, an xattr transfer); so does a tab that a new holder goes on with.

- **A pod in two tabs: no EBADF on all of `/workspace` after a takeover**: the tab that takes the
  workspace over took its guest's fids as the holder's lock was granted, then sent its guest's requests to the holder
  that had gone until the workspace was open: a fid its guest clunked meanwhile stayed in the new holder's session,
  and the guest, which gives each new fid the lowest free number, made that one again for every file it then opened
  (Firefox under load: one run in eight of a test with three takeovers). The requests made while it takes over wait
  for it now. Such a tab also sets its budgets on the workspace it takes over, as on one it opens (on a constrained
  device 32 MiB of new files' bytes held in memory rather than 64; in WebKit 4 OPFS objects created at once, not 16).

- **Safari and iOS: no copy of each new file left in the browser's temporary directory** (aspen; otter found it): every `createWritable` stream, which the FS Worker used on WebKit for each new workspace file, image chunk
  and snapshot chunk, leaves a copy of the whole file in the
  browser's temporary directory, which WebKit never removes (macOS clears files unused for three days, iOS when it
  needs the room): the team's Mac had 39 GB of them after four days of gates, its iOS 26 Simulator 18 GB (0.3.1's
  known issue). Where `navigator.storage.estimate()` reports a quota of 2 GiB or more as the FS Worker starts (Safari
  82 GB, iOS 41 GB, a tenth of it in a frame of another site, growing with the usage), every file now goes through a
  sync access handle, which leaves none: WebKit measures the origin's files before it refuses a request, so the MiB a
  file it grants such handles is no limit there (100,000 new files in a frame of another site on Safari, 60,000 on
  iOS: no error). The estimate then counts those grants while the page lives (nuxt's 139 MB of files: about 1.1 GB),
  so the FS Worker no longer takes a full estimate for a full origin there (a write WebKit refuses is still ENOSPC; a
  sync access handle it refuses on a really full disk is EIO there, after the retries).
  nuxt's files took 308 ms instead of 509 on Safari, 442 instead of 741 on iOS; a 512 MiB snapshot's chunks 580
  instead of 1068 and 781 instead of 1474. Playwright's WebKit on Linux (1000 MiB, 100 MiB in such a frame) writes
  them with `createWritable` as before, copies included. The FS Worker's init
  log line says which (`WebKit's quota <n> MiB: new files...`). The net Worker writes its pod CA
  (`webpod-net/<caKey>.ca.pem`) through a sync access handle on WebKit, so a pod leaves no copy at all (one a CA
  before). `docs/design/opfs-quota.md` §2.

- **The image chunk cache gives way to the pods' files**: the root images' chunks
  it keeps in OPFS (`webpod-chunks`, the origin's) stayed when the quota was full, and room an `rm` freed went to the
  next chunks a guest read, so writes failed with `ENOSPC` after it too. Now an `ENOSPC` anywhere in the FS Worker
  stops new chunks for five minutes (another one starts it again) and removes cached ones: least recently cached
  first, other images' (an older release's) before the current one's, never the 128 the FS Worker read last nor its
  image's boot profile (an offline boot needs them). The data disk's write, a workspace object's creation or write and
  the metadata log's write that hit it are tried again once after. Where `estimate()` tells what the disk holds
  (Chromium, Firefox, WebKit with a small quota and `createWritable`), no chunk is cached while less than a tenth of
  the quota (32 to 256 MiB) is free. One tab removes at a time (Web Lock `webpod:chunks:evict`), another tab's write
  waiting for it (10 s at most) before it tries again; a chunk removed is downloaded again when next read (not
  offline). The FS Worker's root stats say what it gave up: `cacheFull`, `cacheEvictions`, `cacheEvicted`,
  `cacheEvictedBytes`, `cacheSkipped`.

- **WebKit: a new file still open when the workspace syncs is charged its size** (hazel; aspen found it): the FS Worker syncs the workspace every second, and a new file it found still open got its object then with
  its bytes so far, the rest through a sync access handle, which WebKit charges the next power of two above the
  file's last byte (16 MiB + 4 KiB written across a sync: 40 MiB of `estimate()`, 16 now). Such a file keeps its
  bytes with the FS Worker and is written whole again with `createWritable` at its close (one that changed at more
  than three syncs while open, a log, goes through a sync access handle as before). The page's `writeFile` says which
  write is the file's last, which the FS Worker takes as its close: its object is written then, whole, not at the next
  sync (a small one goes into a pack when packs are on); an older SDK sends no such flag (its files get their object
  at a sync, kept, as above), and an older FS Worker ignores it. A new file past the 64 MiB the FS Worker holds for
  creations still gets the rest of its bytes through a sync access handle, now closed at the file's close, which
  WebKit counted the next power of two while open (Linux, a quota of 1000 MiB: 9 such files of 100 MiB fit, 7 before;
  `docs/design/opfs-quota.md` §2).

- **Tool packages: pyodide's `python` on a terminal is CPython's REPL**: `@webpodjs/tool-pyodide`
  314.0.8-wp.2. Pyodide's fds 0 to 2 were never terminals (its runtime asked node:fs, which has no isatty), so
  `python` without a script read its input as a script until ^D, and `sys.stdin.isatty()` was False; it is CPython's
  line REPL now (`python -i` was, and still is; 3.13's PyREPL needs a terminal in raw mode). A ^C while Python waits
  (`time.sleep`, a child process, a socket, a server, `asyncio.run`) runs the program's handler there, as CPython's
  blocking calls do: a KeyboardInterrupt out of the wait (it ended the process before), so the REPL's statement ends
  there and a script's traceback is CPython's; after a handler that returns, the wait goes on (PEP 475); a signal the
  program ignores (SIG_IGN) is nothing, where it ended the process. A read of stdin that ends with EINTR at a signal
  (webpod 0.3.2's host mode) gives Python the signal, as CPython has it: KeyboardInterrupt at `>>>` and in `input()`
  (before, a ^C at `>>>` is seen once the next statement waits, which it leaves alone). A terminal some other process
  made non-blocking (EAGAIN) was the end of stdin; Pyodide waits and reads again now. A connection its client closed
  before Python accepted it (a port's probe) kept a blocking server (`socketserver`) waiting for its end for good: what
  comes on it is kept from the start now.

- **A chmod or chown in the workspace is a change**: a setattr that changed a file's
  mode or owner alone, not its size or times, made no event, so host processes kept what they had of the file (a
  script made executable in the guest stayed EACCES to a running host process's spawn), and the page's watchers saw
  nothing. It is a modify event now, as Linux's `IN_ATTRIB` (node's `fs.watch` reports a change); a change of atime
  alone still is not.

- **WebKit: a killed wasm tool that computes stops**: WebKit's `Worker.terminate()` (Safari, iOS, WPE)
  does not end a wasm loop that makes no call, nor one whose calls return, so a WASI or WASIX program killed while it
  computed (a long jq, sqlite or CPython run, Ctrl-C in a terminal) kept a CPU core until the page was closed (0.3.0's
  known issue). On WebKit a WASI program's module is now rewritten as it is compiled (once a page, `src/wasm-stop.js`):
  each call of a function with loops counts their iterations, and every 4096 of them asks the runner whether the program
  was stopped, which then ends it with a trap. A killed program spinning in a loop ends within 10 ms, and the page's CPU
  use goes from a core to 0.03–0.05 (without the rewrite each killed one kept its core); hot loops are 2 to 10 % slower
  (jq 3–5 %, CPython 2–9 %, ripgrep 5–7 %, sqlite 8–10 %), and a tool's first run on a page longer by the rewrite (in
  WebKit 20 ms for jq's 1.5 MB, 85 ms for CPython's 13 MB, 0.3 s for 58 MB of wasm), which is compiled in place of the
  module as it was. Not on Chromium and Firefox, which end such a Worker (Chromium after 2 s): `WEBPOD_WASM_STOP=0` in a
  program's environment leaves it as it is, `=1` rewrites it there too (a kill then stops it at once on Chromium as
  well).
## v0.3.1 (2026-12-05)

The summary, the highlights and the known issues are `docs/release-notes-0.3.1.md`; from 0.3.0 and back:
`docs/upgrade-0.3.md`, "Workspace packs (opt-in, after 0.3.0)".
### Added

- **Tool packages: pandoc**: `@webpodjs/tool-pandoc` 3.14.0 (`-wp.1`), pandoc 3.14 built from its tag for
  wasm32-wasi by GHC's WebAssembly backend as pandoc's own wasm build is (its data files in the wasm), with Lua filters
  and custom Lua writers (Lua's setjmp and longjmp on WebAssembly's legacy exception handling). Its output is pandoc
  3.14's Linux release's in the recipe's 27 cases (Markdown, HTML, LaTeX, Typst, DocBook and the others; docx, ODT and
  EPUB read back; templates, defaults files, citeproc, stdin), on Chromium, Firefox and WebKit. No PDF, executable
  filters, network or server mode. 63 MB of wasm (17.5 MB to download): a small document takes 0.2–0.4 s a run, the
  first run in a page 0.7–1.3 s more; it runs on the host only. Its complete source (GPL), with its 160 Haskell
  packages and GHC's libraries and GMP, is in webpod-tool-sources. `scripts/tools` builds Haskell with GHC's WebAssembly toolchain
  (`setup_ghc_wasm`, pinned), the dependencies a build plan's sdists in a local repository (`hackage.txt`).

- **Workspace packs, opt-in: `workspace: { packs: true }`**: on WebKit, a file closed through 9P (by the
  guest or a host process) that is past the inline limit and at most 256 KiB goes into a pack, a file of many such
  files' contents, instead of an OPFS file of its own: WebKit charges every file a sync access handle wrote at least
  1 MiB of the origin's quota, which without `createWritable` (iOS 18) is every object (40 files of 40000 bytes: 42 MiB
  as objects, at most 6 MiB in a pack, 8 once each was written again). For the workspace and `webpod-home`; Chromium and
  Firefox charge bytes and get no packs. A pod with a packed file can no longer be opened by a release without packs
  (0.3.0 and before: `EIO: init: EIO: <pod>`, nothing in it changed, the new release opens it again; a tab of such a
  release that takes the pod over from one of this release gets no answer): `workspace: { packs: false }` takes its
  files out of the packs and the store back to the format those releases read (the FS Worker warns when it could
  not). Exports and snapshots are the same either way. `docs/design/workspace-packs.md`, `docs/upgrade-0.3.md`.

- **Tool packages: CPython's threads**: `@webpodjs/tool-cpython` 3.15.2-wp.3 is CPython's
  wasm32-wasip1-threads build: `threading`, `queue`, `concurrent.futures`' thread pools, `socketserver`'s
  `ThreadingMixIn` and `http.server`'s `ThreadingHTTPServer` (`python -m http.server`), a thread's sockets,
  subprocesses and files the process's. A thread is a Worker of the process on its shared memory (50–80 ms to start,
  about 5 MB of the page in Chromium); Ctrl-C and `kill` reach a script that waits in a join, a lock or a queue
  (below). It needs host mode's `threads` (0.3.0's); with threads every file call goes through the process's Worker,
  and WebKit starts it in about 0.8 s, 0.165 s more than wp.2 (Chromium and Firefox as before).

### Changed

- **Host processes: sharp's own wasm build is compiled once a page**: sharp 0.33 and later load
  `@img/sharp-wasm32`, whose glue read and compiled its 9–11 MB module in every process that loaded sharp (and on WebKit
  rewrote its waits there). Host mode gives it the page's shared Module of that file (by its path, size and mtime), as it
  does sharp 0.32's binding and the napi-rs substitutes: a second process's `require('sharp')` took 220 ms instead of
  440 in WebKit, 150–170 instead of 256 in Chromium (sharp 0.35.6, host-exec's harness). Such Modules now also reach
  the Workers the SDK boots ahead of processes (`hostExec.pool`), which got only the ones compiled before their boot:
  the next process after a compile ran in one of them and compiled again.

- **Host processes: emscripten's pthreads are light threads**: a node build of emscripten's with pthreads
  starts its own script again as each thread (`workerData` "em-pthread": `@img/sharp-wasm32`, sharp 0.33's and later
  ones' own and sharp 0.32's binding in host mode, whose libvips makes 4 to 7 a process), and each was a host Worker of
  its own (node's lib, its own 9P sessions: about 55 MB and 170 ms to start). Such a thread is now a module Web Worker
  of the process that runs the glue with what of node's emscripten's thread code takes there (`worker_threads`'
  `parentPort` and `workerData`, `fs.writeSync`, `path.posix`, `os.cpus()`, `process.binding('constants')`, crypto's
  random fill); its file system, environment and exit calls go to its main thread, as emscripten proxies them. Chromium
  and WebKit start a Worker's own Worker only while that Worker runs its event loop, and emscripten's main thread may
  wait for a new thread at once: a process starts four light Workers ahead when it loads such a build, and a thread
  made while none is ready, or a build that requires other modules, is a host Worker as before. A sharp process at
  concurrency 1 (four threads) peaked 140 MB lower in WebKit and 270 MB in Chromium, and its first operations took
  0.9 s less (host-exec's harness, sharp 0.32's binding). `WEBPOD_LIGHT_THREADS=0`: none.

- **Host processes: pnpm 12 runs on the host by default**: pnpm 12's npm package wraps a native
  executable (Rust), which ran in the guest unless `WEBPOD_HOST_PNPM_WASM=1`: on webpod.top (0.3.0, Chromium) a
  `pnpm --version` took 16 s there, an install of vite (14 packages) 85 s with an empty store, 61 s with a full one.
  It runs as `@pnpm/wasm` of the same version on the host now (fetched on first use): 1 s, 8 s and 6 s (npm: 0.3 s,
  2 s, 4 s); corepack's pnpm (`corepack pnpm`, the `pnpm` shim) and the binary its wrapper downloads too.
  `WEBPOD_HOST_PNPM_WASM=0` (or `WEBPOD_LIGHT_THREADS=0`) runs the native executable in the guest, as before. It gets
  no `NODE_EXTRA_CA_CERTS` that is the pod's CA, with which `@pnpm/wasm` refused to install ("Custom TLS trust roots
  is unavailable in WebContainers"), on 0.3.0 with `WEBPOD_HOST_PNPM_WASM=1` too.

- **Host processes' npm keeps its packuments gzipped**: npm 10 fetches each package's full packument (for
  the lockfile's licenses and the libc of optional dependencies) and keeps every one in its cache, `$HOME/.npm`, the
  pod's, which counts in the origin's storage quota: nuxt's install wrote 576 MB of them beside 54 MB of tarballs and
  its 211 MB `node_modules`, and filled WebKit's 1 GB (`docs/design/opfs-quota.md`). On WebKit (Safari, iOS, WebKit on
  Linux), whose quota is the tight one, they are kept gzipped now, at level 1 (nuxt's: 91 MB, its cache 618 MB → 156),
  under cache keys of their own, which an npm without the change (the guest's) does not read; installs, lockfiles,
  `--offline`, revalidation and `npm cache verify` are as they were. Not in Chromium and Firefox by default: host
  processes' gzip is JavaScript, and at level 6 (0.3.1-rc.0 and rc.1, every browser) it made nuxt's install 12.5 s
  slower on Chromium. `WEBPOD_NPM_PACKUMENT_GZIP=1` keeps them gzipped in any browser, `=0` as npm does. npm's tree
  for host processes carries the change (`packages/host-exec/scripts/npm-patches.mjs`, appended by `build-assets.sh`);
  the guest's npm is as it was.

- **WebKit: an object of a power of two of 1 MiB or more that a sync access handle creates costs its size**: it is truncated to a byte less before its write, which WebKit charges its size instead of twice (the next power
  of two above its last byte: a 16 MiB file 16 MiB, was 32). iOS 18's objects, which all get a sync access handle, and
  those on WebKit whose bytes kept changing while `createWritable` wrote them. The candidates rc.0 to rc.2 also wrote
  every new file of 16 MiB or more through a sync access handle, not in one `Blob` (whose copy WebKit's network process
  holds a while: 352 MB at its peak for 100 MiB); not 0.3.1's: WebKit charges such a file the next power of two of the
  quota whatever it is truncated to (180 MiB: 256), which failed electron's install on WebKit's 1 GB. The network
  process's copy is 0.3.2's to look at again.

### Fixed

- **WebKit: the FS Worker no longer makes gigabytes of garbage before it collects**: each message
  that carried the engine's memory (a `SharedArrayBuffer`, 1.7 GB with a 512 MB pod) made another object of it in the
  Worker that got it, which WebKit counts at its whole size in that Worker's heap, and lets the heap grow by about as
  much before its next collection. The FS Worker got one with each of its attaches (the disks, the workspace, the host
  shares) and with `restore-memory`: up to 5 GB of garbage before it collected (in a gatsby project's install and
  build, no collection from 5 s to 217 s). The SDK now sends the engine's memory to each Worker once (the FS Worker,
  the pump Worker of the console, agent and QMP channels); the FS Worker's later attaches, `snapshot-memory` and
  `restore-memory` leave it out and it uses the one it has (`docs/host-engine.md` §4). A gatsby project's install, dev
  and build, 6 runs each with and without it: the page process's build peak is 4.7 GB at the median either way, and at
  most 5.1 GB where it reached 7.7 and 8.2 GB in two of them (the second ended at WebKit's 8 GB).

- **Host processes, WebKit: an emscripten build's idle threads no longer stop the page's garbage collections**: sharp's libvips threads (`@img/sharp-wasm32`) idle in their futexes' `memory.atomic.wait32`, which has no
  timeout, and on WebKit a thread blocked there keeps its heap's collection from ending: the page's GC helper threads
  wait in it, and another heap's synchronous collection (a WebAssembly memory past JavaScriptCore's fast ones, a
  Worker's end) then waits for ever. Such a module's waits are now 100 ms slices as
  well, with the glue's empty `_emscripten_check_blocking_allowed` called between two, where the thread lets its
  collection end: the module the glue compiles, and sharp 0.32's binding's. A process whose six threads blocked so
  while it made memories and garbage was stuck in 3 runs of 3 before, in none since. `WEBPOD_WASM_GC=0`: as before.

- **Host processes, WebKit: gatsby's processes no longer hold a buffer of 128 MiB each**:
  yoga-layout-prebuilt 1.x (Yoga in asm.js: ink 2's and 3's layout, so gatsby-cli's reporter, which every process of
  gatsby's loads) has its heap in an ArrayBuffer of a fixed 128 MiB, which node commits only where it is touched.
  JavaScriptCore counts a Worker's buffers in the garbage it lets the Worker keep (about twice its heap and buffers),
  and a gatsby build's processes (six with six CPUs) held 0.8 GB of such buffers. Host mode compiles that file with a
  heap of 32 MiB, room for some 26000 layout nodes (a terminal's has a few hundred): in a gatsby build the main process
  referenced 88 MB of buffers instead of 188 MB, a worker 50 MB instead of 151 MB (Chromium, host-exec's harness).
  `WEBPOD_COMPAT=0` leaves the file as it is.

- **Host processes: a spawnSync whose child another process kills returns**: a node or wasm child that
  `spawnSync` / `execSync` / `execFileSync` waited for, killed by another process (typically its own child, with
  `process.kill(process.ppid)`) with SIGKILL or a signal it has no handler for, ended, but the spawnSync never
  returned: its parent, blocked in it, was told as an asynchronous parent is, and the child's end reached nothing that
  answers a spawnSync. It returns now as node's does (`status` null, `signal` the signal), as its own `timeout`'s kill
  does (a wasm child's once nothing of it runs any more); a handler the child has for the signal takes it as before.
  A spawnSync's child can be signalled from the spawnSync on, its Worker up or not.

- **A terminal's login shell has wpm's tools and `HOME`**: a login shell (`sh -l`, webpod.top's terminal)
  reads Alpine's `/etc/profile`, which sets `PATH` anew without `/root/.webpod/bin` and `bin-low`, so a tool `wpm`
  installed was `not found` there; the `node` and `node-fast` images' `/etc/profile.d/webpod.sh` puts them back where
  the images' `PATH` has them. And a process started without a `user` had no `HOME`, `USER` or `LOGNAME`: now
  `pod.spawn`, `pod.exec` and a `PodTerminal` without one get root's (`HOME=/root`, `USER=root`, `LOGNAME=root`, from
  the guest's passwd) unless the image's environment or the call's `env` sets them, as a container runtime does (the
  guest agent: an engine change). `wpm which` names a command's launcher first
  (`git: /root/.webpod/bin/git runs...`; `--json` and `pod.tools.which`: `launcher`): the `.wasm` it runs is no
  program of the guest's, whose shell read it as a script. On 0.3.0: `docs/tools.md`, "Files and PATH".

- **corepack's package managers stay on the host after `corepack enable`**: `corepack enable` writes
  its shims to the image's `/usr/local/bin`, outside the host's shares, and runs in the guest (about 20 s); the SDK
  then learned corepack as a program to run in the guest (`$HOME/.cache/webpod/host-exec-fallback.json`), and every
  corepack command after it, its `pnpm` and `yarn` shims too, ran in the guest's node: `corepack pnpm --version` in
  19 s instead of 1. corepack is not learned now, and a learned `corepack` is not read (the SDK, and the guest agent's
  node shim: an engine change). The `node-fast` image has corepack's `pnpm` and `pnpx` shims in `/usr/local/bin`, as
  `node` has, and so does the host's tree (`webpod-npm-tree-<version>.bin`): `pnpm` runs on the host without
  `corepack enable`, whose shims the host did not see (`pnpm` then ran in the guest), and `corepack enable pnpm` has
  nothing to write. `corepack enable` itself still runs in the guest, its `yarn` shims replacing the image's yarn 1.

- **WebKit: the data disk takes half the quota it took**: WebKit (Safari 27.2, its Linux build) charges an
  OPFS file a sync access handle writes by its capacity, which grows to the power of two above what a write needs, so
  each 4 MiB chunk of the data disk written to its end cost 8 MiB of the origin's quota. Such a chunk file is grown to
  one byte short of its end first, which gives it 4 MiB (`docs/design/opfs-quota.md`). Other browsers charge bytes,
  as before.

- **Host processes: a killed wasm program stops at once**: Chromium lets a Worker that does not return to
  its event loop run 2 s after `terminate()`, also one waiting in `Atomics.wait`, and a killed WASI or WASIX program
  went on meanwhile: one that read its parent's stdin took what the next reader of it was to get (24 of 4000 bytes in
  the test), a busy one kept a core. The controller now sets a stop word before it terminates a wasm Worker, which the
  program sees at its next call or in its wait (within 100 ms), and the end of a killed wasm child comes once nothing of
  it runs any more (a Web Lock its Workers hold while they run it, 1 s at most): a node parent's `kill()` and `'exit'`,
  another process's kill, a WASIX parent's `proc_signal` and join, the SDK's spawnSync `timeout`. One that computes
  without a call runs on until the browser ends it (Chromium after 2 s; WebKit, Safari's and iOS's too, does not stop a
  wasm loop without a call at all), doing nothing more once it calls; its end is reported after that second.

- **libwebpod-wasix: a signal reaches a thread that waits**: the threads build's futex waits
  (`pthread_join`, mutexes, conditions, semaphores: wasi-libc's `__wasilibc_futex_wait_maybe_busy`) wait in slices
  of 100 ms with a `sched_yield` between two, where host mode's runner delivers the process's signals. A SIGTERM or
  SIGINT to a program whose main thread waited in a join took effect when the join ended (Chromium and Firefox; WebKit
  slices waits itself), never for a thread that runs on; it does within 100 ms now, and a wait in which a handler ran
  answers EINTR as Linux's futex wait does, which `sem_wait` returns. Its `<unistd.h>` says `_POSIX_SEMAPHORES`
  (wasi-libc's has musl's semaphores but does not say so), so that CPython's locks and joins wait on them rather than
  on a pthread condition, which goes on waiting: Ctrl-C's `KeyboardInterrupt` in a join. Programs built with it
  before need a rebuild (`docs/design/wasix-lite.md` §2.4).

## v0.3.0 (2026-12-04)

The summary, the highlights and the known issues are `docs/release-notes-0.3.0.md`; upgrading from 0.2.x:
`docs/upgrade-0.3.md`.
### Added

- **Host processes: directory walks and WASI programs make fewer 9P round trips**: a stat in a
  directory the process listed, right after the one before it there, brings the next entries' stats in the same round
  trip (node's readdir and stat of each entry; a WASI program's `fd_readdir` and `path_filestat_get`), a WASI program's stats
  list a directory after 4 misses in a row there (git's index refresh), its read-only `path_open` brings the file's attributes
  and first 64 KB, and its readdir is one round trip. rg over 2000 files took 1358 ms in Chromium, 1718 in Firefox,
  1560 in WebKit, 938, 1124 and 988 now; git status 742, 869, 822, now 640, 711, 653 (native: 125 and 91 ms;
  `docs/host-exec.md`, "Performance").

- **Host processes: JSPI**: `WebAssembly.Suspending` and `WebAssembly.promising` are the browser's in a
  host process (node 22 has neither), checked with a wasm stack suspended while the process blocks in sync fs and
  `spawnSync` (WebKit's waitGC slices) in Chromium 159, Firefox 159 and WebKit 27.2; wpm's runner sees it as the host's
  `caps.jspi` (a tool's `needs.jspi`, Pyodide's).

- **Tool packages: wpm**: command-line tools built for WebAssembly install as npm packages with a
  `webpod` manifest in their package.json (`@webpodjs/tool-<name>`, R3): `wpm install git` puts the package in
  `$HOME/.webpod/pkgs` and a launcher per command in `$HOME/.webpod/bin`, which runs the wasm on the host
  (webpod's WASI, the compiled Module shared by the page's processes) and in the guest without host mode (its
  node's WASI, or a native program of the same name further on `PATH`). `.webpod/tools.json` pins a project's
  versions (`wpm install git` there installs the pinned one); every tarball's sha512 is checked and no package
  script runs. What the host cannot give a tool (its manifest's `needs`, `guest` arguments) runs it in the guest
  (`docs/host-exec.md`, "Tools (wpm)"). The `node` and `node-fast` images and npm's tree carry wpm, and their
  `PATH` (host processes' default too) has `/root/.webpod/bin` before the image's programs and `/root/.webpod/bin-low`
  (a manifest's `"shadow": false` commands) after them; the SDK has `pod.tools` (`install`, `register`, `list`,
  `remove`, `which`) and `Pod.boot`'s `tools`, an image's build.json `tools` (`webpod-build build --tools`, `--env`):
  launchers for locked packages, downloaded on first use. With the `node` image, whose `$HOME` host processes cannot
  write (no host shares), wpm runs in the guest, and so do its tools.

- **Host processes: a memory budget**: a tool whose manifest declares its `memoryMB` (Pyodide's 220)
  starts on the host once `hostExec.memoryBudgetMB` (2048 MB, 768 on phones) has room for it, first come first served,
  alone whatever it asks; past `hostExec.memoryWaitMs` (120 s) it exits 75 and says why. One that declares at most
  64 MB starts in `hostExec.memoryReserveMB` (128 MB besides the budget) when the budget has no room for it: `psql`
  (48) next to `postgres` (800, more than a phone's budget, which it takes alone) waited 120 s and exited 75.
  Node processes declare none: `maxProcesses` limits them as before.

- **Tool packages: ripgrep, jq, sqlite3 and coreutils**: the first packages for wpm
  (above), built for wasm32-wasip1 from upstream's source by `scripts/tools/build.sh` (wasi-sdk 34, Rust 1.100.1; the
  same bytes on any machine), with their licenses and a SOURCES.md, and tested against a native build of the same
  source (`test.json`, `.github/workflows/tools.yml`; publishing is by hand, `scripts/tools/README.md`):
  `@webpodjs/tool-ripgrep` 16.0.0 (`rg`), `@webpodjs/tool-jq` 1.8.2, `@webpodjs/tool-sqlite` 3.54.1 (`sqlite3`, its
  `<db>.lock` in host processes' form: below) and `@webpodjs/tool-coreutils` 0.13.0 (uutils' multicall program: `ls`,
  `cat`, `sort`, `sha256sum`,..., after the image's own on `PATH`, `"shadow": false`). A package's version is
  upstream's with `-wp.<revision>`. WASI preview 1 has no processes, sockets, file modes or time zones (local time is
  UTC).

- **Tool packages: git**: `@webpodjs/tool-git` 2.56.1 (`-wp.2`, of abi
  wasix-lite: below): git's local commands (init, add, commit, status, diff, log, branch, switch, merge, rebase,
  cherry-pick, reset, tag, grep, blame, archive,...) and its remotes on the host, as a native git of the same source
  gives them. It starts its children with `posix_spawn` and `waitpid`: hooks (a node script on the host, a shell
  script such as husky's in the guest's sh), `!` aliases, `stash`, `gc`, `worktree`, textconv. http and https remotes
  go through a remote helper in JavaScript over the pod's network (smart HTTP's protocol v0), credentials from `git
  credential`'s helpers, `GIT_ASKPASS` or the URL, sent to their URL's origin alone, as curl does; local, `file://`
  and `ssh://` remotes without a sideband (a server's messages come without "remote: "); `git://` on the pod's
  sockets. What needs more (submodules, `git credential` itself, scheduled maintenance, signing, `rebase -i`'s editor,
  git's shell-script and Perl commands) the manifest sends to the guest's own git when it has one (`apk add git`;
  `guestRun: "path"`, `subcommandArgs`); so does a pod without host mode (node's WASI has no `wasix_32v1`). WASI
  cannot change mode bits: the index keeps its modes and a file a checkout writes over keeps its own, but one git
  creates is not executable (a 100755 file a checkout or `git apply` makes); a hook without its x bit is left out, as
  natively. GPL-2.0: its complete source is published with it (`webpodjs-tool-git-<version>-source.tar`).

- **Tool packages: curl**: `@webpodjs/tool-curl` 8.23.0 (`-wp.1`, of abi wasix-lite) with OpenSSL 3.5
  and zlib, on host mode's sockets: HTTP and HTTPS (not HTTP/2 or HTTP/3), FTP and FTPS, WebSocket, `file` and IPFS
  through a gateway. TLS verifies with the guest's CA bundle and directory (`/etc/ssl/certs`), where host mode puts
  the pod's CA, as Alpine's curl does; `--cacert`, `--capath`, `CURL_CA_BUNDLE` and `SSL_CERT_FILE` as curl reads
  them. Names resolve synchronously (no threads): `--connect-timeout` and `--max-time` do not bound a lookup. Without
  host mode it is the image's curl (`guestRun: "path"`).

- **Tool packages: CPython**: `@webpodjs/tool-cpython` 3.15.2 (`-wp.2`, of abi
  wasix-lite), CPython's own WASI build with zlib, bz2, lzma, sqlite3, decimal's C implementation and OpenSSL 3.5:
  `python3.15` and `cpython`, a script interpreter that starts in 0.2 s (`python`, `python3` and `pip` are Pyodide's,
  below). `subprocess` starts the pod's programs as a node process's children (`posix_spawn`; no fork), `os.system`
  and `os.popen` the guest's `sh`; TCP, UDP and unix sockets, `select.poll`, `getaddrinfo` and `ssl` go over host
  mode's network as a node process's (urllib and http.client with https, `http.server`'s HTTPServer), `ssl` verifying
  with the guest's CA files at `/etc/ssl`, where host mode puts the pod's CA. No threads yet (`threading.Thread.start`
  raises), no `compression.zstd`. It runs on the host only (`guestRun: "none"`): in the guest, another `python3.15` on
  `PATH`, else exit 126.

- **Tool packages: Python with pip and its servers (Pyodide)**:
  `@webpodjs/tool-pyodide` 314.0.8, Pyodide's CPython 3.14.2 for emscripten as a node program: `python`, `python3`,
  `python3.14`, `pip`, `pip3` and `pip3.14`. CPython's own command line (`-c`, `-m`, scripts, the REPL, its tracebacks
  and exit codes), `python -m venv`, pip on micropip (PyPI's wheels, Pyodide's builds of numpy and the other binary
  packages, sdists and editable installs built by their PEP 517 backend), `subprocess` on node's `child_process`,
  blocking sockets and TLS clients on node's (requests, urllib3, redis-py), asyncio's servers on `node:net` (uvicorn,
  FastAPI, aiohttp, websockets) and WSGI's on node's http server (`flask run`, Django's `runserver`, gunicorn, `python
  -m http.server`), their reloaders keeping the port. It needs JSPI: the browser's in host mode (Chrome 137, Firefox
  153 and Safari 27 on; without it `python` and `pip` say so and exit 126), node 22's `--experimental-wasm-jspi` in
  the guest. It declares 220 MB for `hostExec.memoryBudgetMB`. No threads, UDP or TLS servers.

- **Tool packages: PostgreSQL**: `@webpodjs/tool-postgres`
  19.0.0, PGlite 0.6.1 (PostgreSQL 19.0) as a server on a TCP port, for psql, pg, Prisma, Drizzle or Django in the
  pod: `postgres` (it initializes a missing data directory; `-D memory://`), `initdb`, `pg_isready`, `psql` (a
  JavaScript one over the protocol: `-c`, `-f`, scripts on stdin, its output formats, meta-commands and variables,
  `COPY... FROM STDIN` and `TO STDOUT`, `\copy`) and `pg_dump` (PostgreSQL 19's, plain text). PGlite is one backend
  for all connections: a transaction is served alone, the others waiting (a long one stalls them). Any user and
  password are accepted, as it is for the pod's own clients; no TLS, unix sockets or replication.

- **Tool packages: Valkey**: `@webpodjs/tool-valkey` 9.1.1: `valkey-server` (also `redis-server`)
  on `node:net`, with Lua, streams, pub/sub, transactions and RDB persistence as valkey-server's (saved in the
  server's process: no fork, so no AOF), and `valkey-cli` (`redis-cli`), a JavaScript one with its options and its
  formatting of replies, not its modes. No threads, TLS, cluster or replication.

- **Tool packages: PHP and Composer**: `@webpodjs/tool-php` 8.4.28 as
  php-wasm 3.1.67 (WordPress Playground's build): `php` (the CLI, `php -S`) with the real file system, PHP's own ini
  defaults and its usual extensions (curl, gd, mbstring, openssl, PDO with SQLite and MySQL, zip, OPcache with a file
  cache,...; not intl), its processes node's child processes (`proc_open` of an array without a shell), its sockets
  `node:net`'s, and `composer` (2.11.3) installing from Packagist. No Fibers; file locks hold within a process only;
  the libraries are php-wasm's, some old (OpenSSL 1.1.1t). GPL-2.0-or-later: its complete source, with the libraries
  compiled into its wasm, is published with it.

- **Tool packages: DuckDB**: `@webpodjs/tool-duckdb` 1.4.3 as duckdb-wasm 1.32.0: DuckDB's CLI
  (its options, dot commands, `~/.duckdbrc`, output modes and box renderer: the native CLI's output) with the json,
  parquet and icu extensions. A database opened for writing and its WAL are files DuckDB writes itself, so what a
  process committed before it was killed is replayed by the next one; processes take DuckDB's locks on a database as
  natively (a writer keeps the others out), a killed one's taken as gone; httpfs's remote files and `INSTALL` go
  through the network. One thread, no fsync; it declares 544 MB for `hostExec.memoryBudgetMB`.

- **Host processes: a tool's locks name their owner**: a WASI program's environment has
  `WEBPOD_LOCK_OWNER` (`<pid>.<tid>.<session>`, the process as host processes name a lock's owner) and a tool's node
  program has `globalThis[Symbol.for("webpod.host")].lockOwner()`: a lock file made in that form (a symbolic link to
  its owner, as `host-lock.js` makes them) is held as host processes hold theirs, and taken over only once its owner
  is gone. `@webpodjs/tool-sqlite`'s `sqlite3` makes its `<db>.lock` so: it and node:sqlite or better-sqlite3 on one
  database exclude each other, and a killed shell's lock is taken over at once (SQLite's own lock, a directory, after
  10 s; `docs/host-exec.md`, "WASI").

- **Host processes: wasm programs on a light WASI runner**: a host process's child that is a wasm program
  (an executable WASI module, or a tool launcher whose plan, wpm's runner's `resolveTool` with the project's pin, is a
  command of `abi: "wasip1"` needing nothing but stdin) runs on `dist/wasi-worker.js`, a Worker without node's lib, instead
  of a host node process running the launcher: `git --version` (git 2.52 wasm32-wasip1) took 256 ms in Chromium, 320 ms
  in Firefox and 255 ms in WebKit, now 25, 48 and 33 ms; about 4 MB a process where node's was about 48 MB. Exit codes,
  stdin and fds 0 to 2's types, kills as node:wasi's in a node child; the manifest's `memoryMB` reserved first;
  `WEBPOD_LOCK_OWNER` the process's own (host-lock.js's owner); a trap is SIGABRT; a module that needs more than WASI
  preview1 runs in the guest. What the plan does not give it (a missing version, the manifest's guest arguments) is
  the launcher's, as before. `WEBPOD_WASI=0` in the child's environment: as before.

- **Host processes: WASIX programs, wasix-lite's first step**: a wasm child
  that imports `wasix_32v1` (libwebpod-wasix's builds) runs on the light WASI runner too, its wasm on a
  thread of the process (a second Worker, started and ended with it by the controller): `dup`, `dup2` and
  `FD_CLOEXEC` on open file descriptions, one-way pipes with `poll`, `getcwd` / `chdir`, its pid and parent's, and
  signals (its callback gets those its owner sends, in a wait too: `EINTR` or `SA_RESTART`). Spawning,
  sockets and threads are the next steps (`ENOSYS` now); `webpod.host.caps` says nothing of it yet.

- **Host processes: a WASIX program's children, wasix-lite's second step** (cinder; umber's libwebpod-wasix
  `posix_spawn`, `waitpid`, `system`, `popen`): `proc_spawn3` / `proc_spawn2` start a child as a host process's
  do (node, wasi, the guest's), its fds 0 to 2 what the program's fd table and file actions make of them (pipes, files,
  its own stdio, nothing), its pipes held back while the parent does not read them; `proc_join` (`waitpid`, `WNOHANG`,
  any child, `EINTR`), `proc_signal`, the dispositions a parent gives its child, SIGCHLD. Tool packages of
  `abi: "wasix-lite"` run on the light WASI runner (`needs` up to `stdin` and `spawn`), and `webpod.host.caps` says
  `wasixLite` and `spawn`.

- **Host processes: a WASIX program's threads, wasix-lite's fourth step** (cinder; bramble's threads build of
  the toolchain and libwebpod-wasix): a wasm32-wasip1-threads program (wasi-threads' `thread-spawn`, an
  imported shared memory; WASIX's `thread_spawn_v2`, `futex_*`, `thread_join`, `thread_signal`) runs its threads as
  Workers of the process on one shared memory: pthread's threads, mutexes, conditions, thread-local storage. Its fd
  table, cwd, children, sockets and timer are the process's, on its process side, which every thread's calls reach
  (a blocking one waits there without holding the process: `EINTR` or `SA_RESTART` when a signal comes); a signal of
  the process's runs on the main thread, a thread's own `SIGPIPE` on it, and `exit` or a signal's end on any thread
  ends the process. Tool packages of `abi: "wasix-lite"` may need `threads`; `webpod.host.caps.threads` is true.
  Another process's kill of a host child with a handler for the signal now reaches the handler (it ended the child).

- **Host processes: a WASIX program's sockets, wasix-lite's third step** (vale; umber's libwebpod-wasix sockets
  and resolver): `socket`, `bind`, `listen`, `accept`, `connect`, `send`, `recv`, `sendto`, `recvfrom`,
  `shutdown`, `getsockname`, `getpeername`, the options and `getaddrinfo` of a WASIX program are a host node process's
  sockets: TCP on the net Worker's host connections (the pod's routes, egress mode, CORS proxy, relay and deny rules), a
  listen held in the guest by the agent and reached by previews and `pod.fetch`, UDP and unix sockets between host
  processes, names through the net Worker. Non-blocking connect with `poll` and `SO_ERROR`, `poll` and `select` on
  sockets, `MSG_PEEK`, `MSG_WAITALL`, `MSG_DONTWAIT`, `SO_RCVTIMEO`, `EINTR` in a blocking call as for a pipe,
  `SIGPIPE`; the bytes go through rings of the socket's own. The pod's CA files (`/etc/webpod/pod-ca.pem`, the system
  bundle, `/etc/webpod/certs`) are in host processes' read-only tree, read from the guest once the agent installed the
  CA (start's `rootFiles`), and a `pod.spawn`'s host process gets the CA's variables (`SSL_CERT_FILE`,
  `CURL_CA_BUNDLE`,...) it has not got. Tool packages of `abi: "wasix-lite"` may need `net`; `webpod.host.caps.net`
  is true. curl runs so as a host process: HTTP, its own TLS trusting the
  pod's CA, unix sockets (`tests/curl-pod.spec.ts`, staged by `scripts/stage-tool.sh curl`); the tools'
  `--project` cases spawn a `wasix-lite` command's wasm, which the light WASI runner takes.
  OpenSSL's default CA file (`/etc/ssl/cert.pem`, Alpine's link to the bundle) is in host processes' read-only tree
  too, as the guest has it: CPython's ssl without `SSL_CERT_FILE` ( `@webpodjs/tool-cpython`;
  `tests/cpython-pod.spec.ts`, staged by `scripts/stage-tool.sh cpython`). A WASIX program's child of a shell's path
  neither the host nor the guest has is ENOENT, `sh -c`'s too: CPython's subprocess tries PATH's directories in turn.

- **Host processes: `/dev` and the root's listing**: `/dev/null`, `zero`, `random`,
  `urandom` and `tty` (the process's terminal, else ENXIO) for node's fs and WASI programs (the read-only tree had
  no `/dev`), and `fs.readdirSync('/')` lists the mounts (`workspace`, `root`, `tmp`, `dev`) besides `usr`:
  php-wasm walks the root and found none of them.

- **Host processes: `dgram` and `module.syncBuiltinESMExports()`**: UDP sockets between host processes
  on the pod's loopback (bind, ephemeral ports, `EADDRINUSE`, `reuseAddr`, send, connect, IPv6 and dual-stack), where
  `dgram.createSocket` sent the process to the guest; a datagram elsewhere fails with `ENETUNREACH` and says why
  (a browser has no UDP). `syncBuiltinESMExports()` reaches `import { readFileSync } from 'fs'` after a patch of
  `require('fs')` (mocks), as node's.

- **A pod goes on after its guest agent restarts**: when the agent in the guest is
  killed or runs out of memory (pod-init starts it again a second later), or its stream breaks, the
  pod connects to its new session: the commands that were running end with `AGENT_RESTARTED`, as
  what else waited for the agent, and the pod runs commands again, with its pod CA, host mode and
  the ports host processes hold in the guest.
  `pod.on("agent-restart")` tells it (`final` when the pod does not go on: 4 restarts within a
  minute). Both streams start over at a frame, even when the agent died in the middle of one
  (`packages/sdk/README.md`; `docs/agent-protocol.md`, "Framing"). With this release's engine;
  with an older agent the connection ends as before.

- **Host processes: `node --test` and `node --watch`**: node:test's runner and watch mode
  run on the host instead of in the guest. `--test` with its options (`--test-reporter`, `--test-name-pattern`,
  `--test-only`, `--test-concurrency`, `--experimental-test-isolation`, `--experimental-test-coverage`,...)
  runs each test file as a host child; the reporters' output is node's (a failing test's location too).
  `--watch`, `--watch-path` and `--watch-preserve-output` restart the program when a file it loaded changes
  (its ES modules are reported as node's loader reports them), and a host child now takes a signal it
  has a handler for (watch mode's SIGTERM). Difference: what a test writes itself, and its warnings, can
  come at another place among the reporter's lines (`docs/host-exec.md`, "Known gaps").

- **Host processes: CommonJS apps start faster**: an app of 200 modules took 314 ms in Chromium, 469
  in Firefox, 404 in WebKit; 257, 368 and 331 ms now (native node: 48 ms); jest 29's first run of a test file 1.75,
  2.52 and 2.06 s, now 1.37, 1.89 and 1.79 s. A module's file is read in one 9P round trip instead of three, and the
  CJS loader's lookups (package.json up a module's path, extensions, index files) are answered from directory
  listings (`docs/host-exec.md`, "Performance").

- **Host processes: big ES modules load faster**: pnpm 11's `--version` (its 16 MB `dist/pnpm.mjs`)
  took 3.9 s in Chromium, 5.7 s in Firefox, 4.9 s in WebKit; 2.1, 3.1 and 2.4 s now, and 1.0, 1.4 and 1.1 s once its
  rewrite is cached (native node: 0.4 s). An ES module's dependencies become their blob: URLs in one pass over its
  text, acorn finds a scope's names in a Set (a bundle of tens of thousands of declarations parsed in quadratic time),
  pnpm 11's ESM bin runs without AsyncLocalStorage across `await` as pnpm's others, and the rewrite of a module of 64
  KB and more is cached next to the AsyncLocalStorage rewrite's (`docs/host-exec.md`, "Performance").
  `WEBPOD_HOST_STATS` has a process's start phases and compile counts ("Diagnostics").

- **Host processes: ES modules start sooner, and a 0 ms timer is not clamped to 4 ms**:
  what host mode rewrites in an ES module (its specifiers, `import()` calls, `Function` callees) is found by a token
  scan, about four times as fast as acorn's parse, which it falls back to where the scan is not sure
  (`WEBPOD_ESM_SCAN=0`: acorn's always; the two agree on the 11,605 files of the fixtures' `node_modules`); an ES
  module's file is read in one 9P round trip instead of three; napi-rs threads' scripts are linked on the scan's
  specifiers (about 85 ms less in each process that loads rolldown's or oxc-parser's binding); a lookup below a
  directory that is not there is ENOENT from the listings up its path, and the failing `lstat`, `readlink` and `open`
  calls of napi-rs threads (rolldown's resolver: about 750 in SolidStart's start, each making node's error with its
  stack) are answered from them. vite dev with SolidStart is ready in 3.28 s instead of 3.51 in Chromium, vite with
  react in 1.48 s instead of 1.63. A chain of `setTimeout(f, 0)` took 4 ms a step in the three browsers (HTML's clamp
  of nested timers), 1.2 to 1.4 ms now (node: 1 ms): debounces, polls and schedulers.

- **Host processes: a read of a small file zeroes less**: the workspace's 9P server zeroed a buffer of a
  read's count before reading (node's `readFile` asks for 512 KiB, then once more at the end), 1 MiB for each module
  of a few KB; it is what the file has past the offset now, the same bytes. 2,000 files of 200 B to 40 KB read as
  `readFile` does: WebKit 449-644 ms, now 348-420 ms (Chromium and Firefox about the same).

- **Host processes: `vm` contexts**: `vm.createContext`, `runInContext`,
  `runInNewContext`, `vm.Script` and `compileFunction` with a parsing context work in host
  processes, without a realm of their own: a context's global is its sandbox behind a Proxy, and its
  code runs inside `with` (`packages/host-exec/README.md`, "vm contexts"; the differences from node in
  `docs/host-exec.md`: the built-ins are the process's, a name nothing defines reads as undefined).
  jest, in its node and jsdom environments, and vitest's `jsdom` environment run on the host: the
  `node-fast` image's fallback table no longer has `jest` and `jest-worker` (the bench's jsdom test
  file: 2.4 s, 615 s in the guest). What a host process cannot do there falls back to the guest: a
  `timeout`, `microtaskMode: 'afterEvaluate'`, and vm modules (`--experimental-vm-modules`, on the
  command line or in `NODE_OPTIONS`, runs the process in the guest from its start).

- **Host processes: `AsyncLocalStorage` across `await`**: host
  processes run node 24's model on node 22's lib (`--experimental-async-context-frame`): stores follow
  `await`, `then()`, timers, `nextTick`, `queueMicrotask` and the callbacks of fs, net, dns and child
  processes, as in node (frameworks' request stores, OpenTelemetry's context). There is no engine hook for
  it, so the sources are rewritten as they load (`packages/host-exec/README.md`, "AsyncLocalStorage"):
  each `await` sets the frame it was in again, and so do `catch`, `finally` and `for await`, without
  a microtask more; a scan finds what to rewrite, acorn's parse where it cannot tell. Package
  managers and tsc run without it (by their main script: npm, npx, yarn, pnpm, corepack, `tsc`,
  `tsserver`; `WEBPOD_ACF=1` turns it on there too), elsewhere it costs a few percent (jest with
  jsdom about 10 %); `WEBPOD_ACF=0` turns it off. Rewritten sources of 64 KB and more are cached in
  `/workspace/.webpod/cache/acf/v<version>`. An async function's `toString()` shows the rewrite, and a stack
  frame on a line with an `await` has another column than in node (`docs/host-exec.md`).

- **Host processes: next**: next 16
  runs on the host, the `node-fast` image's fallback table no longer has `next` (it needed
  `AsyncLocalStorage` across `await`, above). Host mode starts it a little differently
  (`docs/host-exec.md`, "Package adjustments"; `WEBPOD_COMPAT=0` turns them off): `next dev`
  and `next build` get `--webpack` (Turbopack has no WebAssembly build: it needs
  `WEBPOD_NODE=guest`), next loads SWC's wasm build when
  `@next/swc-wasm-nodejs` is installed, and `next dev --experimental-https` gets a self-signed
  certificate for localhost instead of mkcert's. The bench's app in Playwright's Chromium: `next build`
  35 s (76 min in the guest), `next start` answering 20 requests at once in 3.1 s, `next dev` 17 s to
  its pages, each request with its own headers and cookies. create-next-app 16's default project
  (tailwind, `cacheComponents`) builds and runs on the host: `next build` 44 s with its styles (40
  minutes in the guest), `next dev` 19 s to its page. Its tailwind comes through Turbopack loaders
  in `next.config` (`turbopack.rules`), which webpack would leave out (its CSS unstyled, no error):
  host mode gives them to webpack as rules of its own. Rules webpack cannot have (a `condition`,
  `as` another type of file) run `next dev` and `next build` in the guest instead, with Turbopack,
  and `webpod:` says why.

- **Host processes: V8 coverage**: `@vitest/coverage-v8`, jest's
  v8 provider and c8 run on the host. The code compiled while precise coverage is on (`node:inspector`'s
  `Profiler`, or `NODE_V8_COVERAGE` from the start) is instrumented to count what V8 counts, at
  V8's ranges and with its function names, and reported as V8 does; stacks and `toString()` show the
  file's code. The bench's vitest and jest coverage reports are the guest's (4 s and 2 s on the host,
  about 125 s each in the guest); instrumented code runs slower (vitest on unjs's tests: 13.4 s with
  coverage, 10.9 s without). Other inspector methods fall back (`docs/host-exec.md`, "Coverage").

- **Host processes: better-sqlite3**: better-sqlite3 11.x to 13.x, a
  node-gyp addon, loads on the host as its binding on SQLite's official wasm build, the instance
  node:sqlite has in that process: the addon's API (user functions, aggregates, window functions,
  virtual tables, `backup`, `serialize`), under drizzle-orm and prisma's
  `@prisma/adapter-better-sqlite3` too; `loadExtension` and 13.x's databases from file descriptors
  fall back. It is the official build's SQLite, with no WAL and `<db>.lock` directories for locks
  (`docs/host-exec.md`, "Known gaps"); a process's locks are removed when it ends, node:sqlite's too.
  The bench's drizzle-orm and prisma app: `npm ci` 5.3 s (380 s in the guest), its run 1.5 s (81 s).

- **Host processes: bcrypt and argon2**: bcrypt 5.x and 6.x and argon2 0.40
  and up, node-gyp addons, load on the host as their bindings on mature implementations fetched on first
  use as the wasm substitutes are: bcrypt's on bcryptjs 3.0.3 (bcrypt in JS), argon2's on @node-rs/argon2's
  wasm32-wasi build 2.2.2, every package of the fetch pinned to its version and sha512. The hashes are the
  native addons', with their checks and errors, the arguments read as the native code reads them (a salt
  or hash as a C string, a lone surrogate in a password as U+FFFD, rounds 4 to 30 and gen_salt's as a
  byte, `$2a$`'s key length wrapping at 255 bytes: compared with the native addons for each), compare
  in constant time; their install scripts (node-gyp-build's test load) stay on the host too. A process
  that required one ran in the guest (the bench's scripts: 25-34 s and 12-15 s; about 3 s on the host
  now, 1.8 s native). bcrypt's asynchronous hashes run on Web Workers, `UV_THREADPOOL_SIZE` of them
  (4), as native's on libuv's thread pool (50 logins at once 1.1 s in Chromium and WebKit, native
  1.3 s, the server's other requests answered meanwhile in under 50 ms; on the process's thread they
  took 3.4 s and held those back as long). A bcrypt password Buffer that is not UTF-8, a salt with
  characters outside bcrypt's base64, argon2's `associatedData` and versions other than 0x10 and 0x13
  fall back (`docs/host-exec.md`, "Native addons").

- **Host processes: oxlint and oxfmt**: oxc publishes their napi bindings for native platforms
  only, so oxlint ran in the guest (node-fast's fallback table) and oxfmt with it. `scripts/oxc-wasip1/build.sh`
  builds both from an oxc tag (`oxlint_vX.Y.Z`) for wasm32-wasip1-threads, with small patches for WASI (the library
  only, the working directory from `PWD`, the ignore crate's directory entries on WASI, no symbolic links followed),
  as `@webpodjs/oxlint-binding-wasm32-wasi` and `@webpodjs/oxfmt-binding-wasm32-wasi` of the same versions
  (`.github/workflows/oxc-wasip1.yml` builds the tags npm has not got yet; publishing is by hand), which host mode
  loads in place of `@oxlint/binding-*` and `@oxfmt/binding-*`, their threads as `worker_threads` threads. oxlint's
  diagnostics and `--fix`, and oxfmt's formatted files, are native's on the three browsers; a run takes 0.8 to 1.5 s. No JS plugins (oxc has them on 64-bit platforms only).

- **Host processes: napi-rs addons' threads start sooner**: a process no longer waits 1 s once the
  last thread of a napi-rs wasm addon has loaded, oxlint's
  and oxfmt's threads load with the addon, together, instead of one after the other (`NAPI_THREADS_AHEAD`), a thread
  takes its process's resolutions of its runtime's modules, and `require()`'s function of an ES module of 64 KB and
  more is cached as the ES module rewrite is (@emnapi/core's 340 KB: 60 ms in each process and thread). oxlint on 6
  files took 1.9, 2.3 and 2.2 s in Chromium, Firefox and WebKit, 0.8, 1.0 and 0.9 s now; `oxfmt --check` 1.7, 2.1 and
  2.1 s, 1.2, 1.4 and 1.1 s (`docs/host-exec.md`, "Performance").

- **Host processes: sqlite3**: node-sqlite3 5.x and 6.x, a node-gyp addon, loads
  on the host as its binding on SQLite's official wasm build, the instance node:sqlite and better-sqlite3
  have: Database, Statement, their queues (serialize, parallelize, exclusive close and exec), parameters (an
  ArrayBuffer view as a blob, as napi's IsBuffer), rows, errors and the trace, profile and change events, as
  the addon gives them; under knex and sequelize too. Its work runs in a task of its own instead of libuv's
  thread pool, so callbacks come in the addon's order, and `interrupt()` finds no statement in flight
  (natively too when it follows the call at once). `Backup` and `loadExtension` fall back.
  `npm install sqlite3` succeeds on the host: its install script (prebuild-install's download from GitHub's
  releases, which have no CORS headers, or node-pre-gyp's, else a node-gyp build the guest cannot make) writes
  a placeholder where the package's loader looks for the addon instead, which host processes load as the
  binding (regular node cannot: `npm rebuild sqlite3` builds the addon in the guest).

- **Host processes: prisma**: prisma 7's CLI runs on the host
  without its native schema engine. `generate`, `validate` and `format` no longer try to download
  it (binaries.prisma.sh has no CORS headers), nor does `@prisma/engines`' postinstall, and on
  SQLite `db push`, `db pull`, `db execute` and `migrate` (`dev`, `deploy`, `reset`, `status`,
  `diff`, `resolve`) run on webpod's: the engine's official wasm build with prisma's SQLite driver
  adapter on `node:sqlite`, both fetched into `/workspace/.webpod/cache/npm-wasm` on first use
  (`docs/host-exec.md`, "Package adjustments"; a `PRISMA_SCHEMA_ENGINE_BINARY` of your own is used
  instead). Other providers get an error saying so. The bench's project, generate and 7 commands on
  SQLite: 26 s in Chromium (53 minutes in the guest), the same files and rows.

- **Host processes: yarn berry with PnP, corepack, workspaces**: yarn 4's node
  processes run on the host with PnP too: `--experimental-loader` and `--loader` are host options
  now (on the command line and in `NODE_OPTIONS`, where yarn puts `--require.pnp.cjs
  --experimental-loader.pnp.loader.mjs`), worker threads take `NODE_OPTIONS` as node's do, a
  `#!/bin/sh` script that only `exec`s node (yarn's `PATH` wrappers) starts that node on the host,
  and `process.versions` takes yarn's `pnp`. corepack's downloads pass their hash check (a
  `crypto.Hash` piped into gave a wrong digest). yarn install, node, run, dlx and workspaces
  foreach, a vite build under PnP, corepack's pnpm 10 and `corepack use pnpm@11`, pnpm and npm
  workspaces give native node's output (`packages/host-exec/test/fixtures/pm`). corepack runs on the
  host: the release's read-only tree has it, with the image's links in `/usr/local/bin` (npm's too;
  2,021 files and 11.7 MB, 57 and 0.6 MB more, which an earlier host-exec cannot read: a tree goes
  with its release's host-exec), and its pnpm and yarn shims run there once `corepack enable` linked
  them; that command, as any process that writes to the tree before anything visible happened, runs
  in the guest. corepack's pnpm 12 is `@pnpm/wasm` with `WEBPOD_HOST_PNPM_WASM=1`, as pnpm 12
  installed by npm.

- **Host processes: nx**: nx 24 runs on the host, on the wasm32-wasi build in nx's
  own package, the one its loader falls back to when no native binding loads, with two fixes: nx
  24.1's loader registers an older build's classes ("WorkspaceContext is not a constructor"), and
  the build's `std::process::id()` panics on WASI. nx then runs in its WebAssembly mode: no daemon
  (a warning on stderr), no pseudo terminal or TUI, its file cache instead of its SQLite database
  (in the guest, its database's WAL needs shared memory maps, which the 9P mounts refuse:
  `SQLITE_IOERR_SHMMAP`), and no performance summary after a run (`docs/host-exec.md`, "Native
  addons"). Two projects in npm workspaces, in Playwright's Chromium, WebKit and Firefox:
  `nx show projects` 2.0, 2.7 and 2.9 s, `nx run-many -t build` 3.0, 4.4 and 4.3 s (849 s in the
  guest, with the database in `/dev/shm`), again from nx's cache 2.4, 3.2 and 3.4 s, `nx graph
  --file` 1.8, 2.6 and 2.6 s. The `node-fast` image's fallback table no longer sends `nx` to the
  guest.

- **DNS: SRV, TXT, MX and the other records through the relay**: with a relay, the
  pod resolves the DNS records other than A and AAAA, for the guest (`dig`, `nslookup -type=srv`,
  its node) and for host processes (`dns.resolveSrv`, `resolveTxt`,..., `resolveAny`, `reverse`;
  their results as node's): the gateway asks `network.dns.upstream` (default `9.9.9.9:53`, Quad9)
  over DNS over TCP through the relay, one stream with the queries pipelined, and caches the answers
  for the guest and the host together (their TTL, at most 5 minutes). A `mongodb+srv://` connection
  string resolves. A and AAAA records stay the pod's fake IPs, taken out of the answers, so
  connections still go by name through the routes. The guest's UDP answers fit its query's size
  (truncated, TC), and the gateway answers DNS over TCP. The relay's destination policy must allow the
  upstream (`docs/relay-protocol.md`, "The pod's DNS resolver"); if it refuses, queries fail at once
  (ESERVFAIL, the reason under `WEBPOD_NODE_TRACE=1`). It follows the routes: a deny rule for the
  upstream, or `mode: "none"` without a route to it, turns it off. The names go to the relay's
  operator and the upstream, which sees the relay's address; `network.dns: false` keeps them in the
  pod (`docs/deploy.md`).

- **Host processes: TLS servers**: `https.createServer`, `tls.createServer` and
  `http2.createSecureServer` hung on the host, waiting for a handshake no connection made. They take their connections
  as they come now, plaintext, as TLS sockets with the handshake done (`encrypted`, ALPN `http/1.1` when the server
  offers it): the page's (previews, and `pod.fetch` of `https://localhost:<port>`, which took `http:` only), whose
  channel is what protects them, and host clients' to the pod's localhost, whose TLS is plaintext at both ends and
  goes to such a server only: to another listener (a proxy, a port forwarder) it is refused, so the plaintext stays in
  the browser (`docs/host-exec.md`, "Security"). Such a client checks the server's certificate as node does
  (`authorized`, `rejectUnauthorized` and `getPeerCertificate()` are native node's for the chain the server was given,
  against its `ca` or `NODE_EXTRA_CA_CERTS`). vite dev over https and `next dev --experimental-https` run on the host.
  No HTTP/2 (an h2-only server answers HTTP/1.1, as node's does), no SNI and no client certificates; a client in the
  guest that does TLS itself gets a failed handshake, and a host process cannot do TLS to a server in the guest's
  localhost ("Known gaps").

- **Host processes: stdio above fd 2**: `spawn`'s `stdio` entries at fds 3 and up
  work between host processes: `'pipe'` is a pipe both ways, as libuv's socketpair (the child reads
  and writes it with fs, `fs.createReadStream(null, { fd })` or a `net.Socket({ fd })`, the parent
  with `child.stdio[n]`), `'ignore'` leaves it closed, and `'inherit'`, an fd or a stream of the
  process's own stdio (or of such a pipe its parent gave it) pass that on. thread-loader's workers
  talk to their pool that way: vue-cli 5's `build`, which stopped with `EPIPE`, gives native node's
  files (18, 24 and 29 s in Chromium, WebKit and Firefox; 5 to 7 s natively). A child that would
  run in the guest with any of them, and `spawnSync` with them, make the parent fall back; in the
  guest, the node shim leaves a process with a socket above fd 2 there (`docs/host-exec.md`,
  "Differences from node in the guest").

- **Host processes: TypeScript type stripping, got, docusaurus, expo**:
  `.ts`, `.mts` and `.cts` modules run with their types stripped, as node 22's default type
  stripping runs them (from `import()`, as the main module, through `require()` and load hooks;
  `node a.ts` printed nothing), and what it refuses (`enum`, `namespace`, parameter properties,
  TypeScript under `node_modules`) fails with node's errors. got 11 and later and http2-wrapper
  load (`internalBinding('js_stream')`: every process requiring got fell back) and their HTTPS
  requests work; TLS over a stream that is no socket is not supported (Known gaps). rspack's wasm
  build gets the project's browserslist configuration and its threads are `worker_threads` threads
  (a context module of 2,000 files: 8 s, 106 s as Web Workers), napi-rs wasm threads get file system
  results of any size (docusaurus 3.10's start and build), `@swc/html` runs as `@swc/html-wasm`,
  `expo start` runs without its mDNS announcement (host processes have no UDP: Known gaps), and on
  WebKit and Firefox `Date.parse` and `new Date(string)` read the strings V8 reads that the engine
  refuses (`2019-05-28Z`: docusaurus's blog archive failed on WebKit). A file another process
  made after a lookup here found it missing opens (create-expo-app's template was ENOENT).

- **Host processes: gatsby 5**: `gatsby develop` and `gatsby build` run on the host
  (in the guest a build of the starter did not finish in 15 minutes). lmdb 2.5.x, gatsby's datastore and
  a native addon with no wasm build, loads as its binding on a store of host mode's own: lmdb's JS runs
  as it is, and gatsby's workers and its engines (lmdb's JS bundled, its addon copied) read what the
  main process wrote (`docs/host-exec.md`, "Known gaps": a file of its own beside `data.mdb`, read
  transactions are not snapshots, memory and times). sharp 0.32 (gatsby-plugin-sharp's) loads as
  `@img/sharp-wasm32` 0.33.5's binding, fetched into the cache: its images are libvips 8.15's, not the
  native build's bytes. parcel 2's `@parcel/fs-search`, `@parcel/hash` and `@parcel/source-map`, with
  which gatsby compiles its config, have bindings of their own (XXH3-64 for the hash). gatsby-starter-default's
  build takes 135 s in Chromium, 205 s in WebKit and 238 s in Firefox (54 s natively) and gives the files
  of a native build with the same sharp, but for the build time a page prints (and, in Firefox, the order
  of a page's `<meta>` tags: `docs/host-exec.md`, "Known gaps"); develop serves the page at 62 s in
  Chromium, 88 s in WebKit and 103 s in Firefox (23 to 28 s natively), and an edit of it is in the page's
  chunk 2 to 3 s later. Another lmdb (2.6, 2.7, 2.9) falls back.

- **Host processes: lmdb 2.8 and 3.x, Angular's persistent build cache**: lmdb 2.8.x
  (@parcel/cache 2.12's) and 3.0 to 3.5 (@angular/build's, Angular 17 and later) load as the binding 2.5
  has, on its store and locks, with what their JS asks besides: asynchronous gets, ranges' `exclusiveStart`
  and `inclusiveEnd`, `ifVersion`'s `ifLessThan`, asynchronous transaction callbacks, and 3.x's
  `getWriteTxnId`, `directWrite`, locks and user shared buffers (a thread's own: `docs/host-exec.md`, "Known
  gaps"). Angular 21's `ng build` had no cache in host mode (lmdb did not load); now a second build of a new
  project finds its 253 entries and takes 12 s instead of 16 in Chromium, 15 instead of 22 in WebKit, 15
  instead of 22 in Firefox (2.6 s instead of 4.2 natively). Angular 22 used node:sqlite instead, and now
  lmdb's file as natively: a second build takes 9 s instead of 10 in Chromium, 13 instead of 16 in WebKit,
  13 in Firefox either way. A process's asynchronous gets keep no memory (native lmdb keeps every 256 KB
  of values read until the process ends).

- **Host processes: napi-rs addons as their wasm32-wasi builds**: any napi-rs
  platform package (`<name>-linux-x64-gnu`,...) loads as `<name>-wasm32-wasi` of the same version: the copy npm
  installed beside it, else the registry's, fetched into `/workspace/.webpod/cache/npm-wasm` with the dependencies its
  tarball does not bundle (`@napi-rs/wasm-runtime`, emnapi; every tarball's sha512 checked). @tailwindcss/oxide's
  (tailwind 4's scanner: `@tailwindcss/cli`, its vite and PostCSS plugins), oxc's, unrs-resolver's (jest 30),
  @rspack/binding's and the others' run on the host (0.2 loaded rolldown's alone so), and an addon required late
  (after a server listened) stays there instead of ending with 70. Their wasm threads are Web Workers, or
  `worker_threads` threads for those whose synchronous calls wait for threads that read files (oxide's;
  `WEBPOD_NAPI_THREADS`). On WebKit their waits, and any `Atomics.wait` of a host process, go in 100 ms slices so that
  JavaScriptCore's garbage collections end (a process with five such addons stopped 5 times in 5), and Buffers and
  `TextDecoder` over their shared memory decode as node's on every browser (rsbuild dev's CSS). A react-router 7 build
  with tailwind 4 (0.2.x's known issue) runs on the host. `docs/host-exec.md`, "Native addons".

- **Host processes: @swc/core, @parcel/watcher, sass-embedded and sharp's wasm build** (aster; cinder): @swc/core (napi-rs, with no wasm32-wasi build) loads as @swc/wasm of the same version, its API (transform,
  parse, print, minify, the `*File` calls) and its `.swcrc` as @swc/core's binding reads them
  (`@vitejs/plugin-react-swc`, @swc/cli, swc-loader, @swc/jest: native's output in the three browsers; `bundle`, wasm
  plugins, `jsc.baseUrl` and `jsc.paths` fall back). @parcel/watcher's binding is host mode's own, on the mounts'
  change events, batched and ignored (`ignore` globs) as the native watcher's, with its snapshots (`@tailwindcss/cli
  --watch`). sass-embedded loads as sass of the same version, which has its JS API (0.2.0's known issue: its
  compiler ran in the guest; `docs/host-exec.md`, "Package redirects"). sharp's wasm build (`@img/sharp-wasm32`, which
  sharp's loader goes on to) finishes its operations: emscripten's threads found a global `postMessage` (a host
  process has none now, as node), and an SVG input aborted on randomness drawn into shared memory (crypto, below);
  sharp 0.35's encodes are native's, byte for byte, in Chromium.

- **Host processes: TypeScript 7's tsc and pnpm 12 as their wasm builds** (aster; cinder;
  sparrow; aspen): both are native executables. TypeScript 7's tsc (Go) runs as the same version's wasip1
  build, fetched on first use and compiled once for the page's processes: TypeScript's own
  `@typescript/typescript-wasip1-wasm` from 7.1 on, else ours, `@webpodjs/typescript-wasip1`, built from the 7.0 tags
  unmodified (`scripts/typescript-wasip1`, `.github/workflows/typescript-wasip1.yml`), else it runs in the guest, as
  its `--watch`, `--lsp` and `--api` do (no file watcher, one thread). `tsc -b` of create-vite's react-ts template on
  7.0.2 gives native's diagnostics, exit codes and `.tsbuildinfo` files in 3.2-3.9 s (4.2-4.7 s the first time; native
  0.5 s). pnpm 12 runs as `@pnpm/wasm` when a host process's environment has `WEBPOD_HOST_PNPM_WASM=1`, its 40 to 60
  wasm threads light threads (a module Web Worker without node's lib, not counted against `hostExec.maxThreads`;
  `WEBPOD_LIGHT_THREADS=0`: none): an install of 41 packages takes 23 s in Chromium, 25 s in WebKit and 34 s in
  Firefox (457 s in the guest); without it pnpm 12 runs in the guest, as before. `process.execve` runs its program as
  a child on the process's stdio and ends as it ends, and `worker_threads` messages of plain objects are serialized
  without an exception per object (round trips with a thread: 1.2k a second in Chromium, 13k now; Firefox 1.7k, 5k).
  `docs/host-exec.md`, "Native executables".

- **Host processes: node:sqlite**: `require('node:sqlite')` had no binding, so a process
  that used it ran in the guest (pnpm 11, whose store index is a `DatabaseSync`). `DatabaseSync` and `StatementSync`
  are node's now, on SQLite 3.54.1's official wasm build (node 22.23.5's SQLite version; `@sqlite.org/sqlite-wasm`)
  and the process's files: parameters, rows, errors (`ERR_SQLITE_ERROR` with its `errcode`), read-only and URI
  databases. There is no WAL (`journal_mode=WAL` stays a rollback journal) and its locks are `<db>.lock` files every
  host process sees ("Known gaps"); user functions, aggregates, sessions, extensions and `backup` fall back. The wasm
  is host-exec's `dist/sqlite3.wasm` (and `brotli.wasm` and `zstd.wasm`, below), beside its Worker: the page fetches
  it for the processes, whose Workers send no request (`connect-src 'none'`), so a deployment that serves the Worker's
  directory as it is serves them too.

- **Host processes: zlib's brotli and zstd**: `zlib.brotli*` and `zlib.zstd*` were unsupported: a
  server whose compression middleware answered a browser's `accept-encoding: br` fell back after it listened (exit
  70). They are brotli 1.1.0's and zstd 1.5.7's official C sources (node 22.23.5's versions) compiled to wasm, fetched
  when a process first uses one, with node's parameters, dictionaries and errors, and node's bytes. A deflate stream's
  `params()` changes its level and strategy as node's does (compression middleware, tar writers).

- **Host processes: crypto**: asymmetric keys and their operations on the
  browser's WebCrypto: RSA, RSA-PSS, EC (P-256, P-384, P-521), Ed25519 and X25519 keys in PEM, DER and JWK, signatures
  (`createSign`, `crypto.sign`: PKCS#1 v1.5, PSS, ECDSA, Ed25519), `generateKeyPair`, RSA-OAEP, ECDH and X25519; what
  node does synchronously runs on the page's `crypto.subtle` while the process waits (jsonwebtoken 9's 1000 RS256
  signatures: 1.2 s in Chromium, 1.1 s in WebKit, 3.1 s in Firefox, 0.7 s natively; the tokens are native's). SHA-3,
  SHAKE, SHA-512/224 and /256, PBKDF2, HKDF, scrypt and AES (ECB, CBC, CTR, GCM, its tag compared in constant time)
  with node's errors, WebCrypto's digests, HMAC, PBKDF2 and HKDF, and random fills of a view of shared memory. What
  WebCrypto lacks (secp256k1, DSA, DH, Ed448, X448, RSA PKCS#1 v1.5 encryption, encrypted PEM) and the other ciphers
  (CCM, OCB, ChaCha20-Poly1305, DES) fall back.

- **Host processes: ES module graphs with a cycle**: the browser's module loader cannot
  link one, so such a graph (yargs' ES build: postcss-cli) sent the whole process to the guest (0.2's known gap). Its
  `import()` now runs it through host mode's own loader, the one `require()` of an ES module uses: node's order and
  live bindings, a top-level await waited for as node waits (postcss-cli 12: 1.4 s instead of 104 s in Chromium). A
  top-level `for await` in such a graph still falls back.

- **Host processes: more of node's API** (sparrow; aster; meadow;
  cinder; flint): `NODE_OPTIONS`, read as node reads it (its `--require` and `--import` preloads and
  its other options; it ends at a word that is no option; node's exit 9 for what it refuses), and `.env` files
  (`--env-file`, `--env-file-if-exists`, `util.parseEnv`, `process.loadEnvFile`); `node --version`, `--help` and
  `--completion-bash` print on the host; `node -e` and `--input-type=module -e` with module syntax,
  `import.meta.resolve` of a module that is not there, import attributes checked where node checks them (tsx's JSON
  imports), and `WebAssembly.compileStreaming` and `instantiateStreaming` of node's `Response` (`fetch()`'s);
  `fs.cpSync`, `fs.mkdtemp` with a relative prefix, `copyFile` with `COPYFILE_FICLONE_FORCE` (ENOTSUP, as on ext4:
  pnpm 11 hard-links its packages instead of copying them) and BYOB readers of byte streams; `perf_hooks`' histograms
  and `monitorEventLoopDelay`, `performance.timeOrigin`, `process.availableMemory`, `constrainedMemory`,
  `resourceUsage` and `threadCpuUsage`, `util.getCallSites`, `navigator.language` and ICU's default locale from
  `LANG`; `dns.resolve4` and `resolve6` (the addresses `dns.lookup` gives), `net.BlockList` and `net.SocketAddress`;
  `node:wasi` with the preopens it is given, and only those, and the process's stdout and stderr. A program that is
  nowhere is ENOENT for `spawn`, as node's (jest's watchman probe printed the SDK's error).

### Changed

- **Host processes: each Worker holds 7 MiB of shared buffers, not 28**: its ctl (the synchronous answers:
  spawnSync, WebCrypto, assets) starts at 1 MiB and grows to what an answer needs, up to `hostExec.syncBufferBytes`
  (16 MiB, as before), and its 9P sessions' rings are 1 MiB each way, not 2 (msize 512 KiB - 64). JavaScriptCore lets a
  Worker, the page and the FS Worker make garbage in proportion to the buffers they hold; npm ci and file writes are as
  fast. Where the browser has no growable SharedArrayBuffer, ctl is all of syncBufferBytes as before.

- **Host processes: an import graph with a cycle runs on the realm's engine but for the cycle** (sparrow; aspen): a blob: URL cannot be part of a cycle, so such a graph (vite's config in SolidStart: 153 modules, a cycle of
  two) ran whole on require()'s linker. Now only the cycle (a strongly connected component of the graph, Tarjan's on
  the engine's walk) and the modules the engine evaluates between its first body and its last are linked there, each
  run from a stub in its place, in the engine's order; the rest of the graph is the engine's. A cycle that star-exports
  a module the engine evaluates before it (or has a top-level `for await`) still runs the whole graph there. And
  require()'s linker takes the modules from the token scan instead of acorn's AST (about four times as fast; acorn's
  where the scan is not sure, with coverage, or with `WEBPOD_ESM_SCAN=0`). SolidStart's
  `loadConfigFromBundledFile`: the scan took it from 1394 to 1281 ms in Chromium, 1729 to 1276 in Firefox and 1387 to
  1192 in WebKit, the cycle alone (another session) from 1060 to 914, 1049 to 891 and 1040 to 946; its first page
  comes 0.4 to 0.7 s sooner. Known gaps: a module of such a cycle has two namespace objects (its stub's, which
  `import()` and the graph's other modules get, and the cycle's own), and a module outside it that imports a non-root
  member does not wait for a top-level await at the cycle's root.

- **Host processes: a napi-rs thread's file system calls reuse one buffer**: each sync call of a
  thread's WASI made a 10 KB SharedArrayBuffer (rolldown's resolver: about 1500 in vite dev's start); one per thread
  now, a larger result in one of its size.

- **Host processes: the pool grows while processes start one after another**: a process that starts
  within 5 s of the last and finds no booted Worker in the pool (npm's scripts, a test runner's workers, `spawnSync` in
  a loop) waits about 200 ms for one's boot; the pool then keeps `hostExec.poolBurst` Workers (3, 2 on phones, as far
  as `memoryBudgetMB` has room for them at 32 MB each) and goes back to `pool` (1) 5 s after the last such miss,
  ending the others. `node -e 0` back to back: medians 123, 153 and 122 ms to 67, 68 and 66 (Chromium, Firefox,
  WebKit), means 104, 118, 86 to 82, 89, 69; `spawnSync` children 92, 108, 90 to 27, 78, 50 (means 103, 106, 94 to
  87, 87, 64).

- **Host processes: a third of host-node.js loads when a process first needs it**: pako (zlib's
  deflate), V8 coverage, prisma's engine script and the bindings `process.dlopen` loads (lmdb, better-sqlite3,
  node-sqlite3, parcel, sharp, bcrypt and argon2, extract-zip) are files of their own, `host-node-<name>.js`
  (0.44 MB; host-node.js is 0.86 MB), which every Worker parsed at its start: a new Worker's `importScripts` 86, 81
  and 49 ms to 61, 58 and 36 (Chromium, Firefox, WebKit), `node -e 0` in a new Worker 175, 200, 164 to 146, 169,
  150. The page gives them as assets (the SDK's `HOST_CHUNKS`), fetched ahead once the first Worker booted and the
  page is idle (on constrained devices when first asked for). **Deployments**: they are in host-exec's `dist/`,
  listed in `host-node-chunks.json`, and must be served next to `worker.js` (an execution origin that copies the
  package's `dist/` whole has them); without one a warning names it and its URL, and the process that needed it
  falls back to the guest (`packages/host-exec/README.md`, "Chunks").

- **Output nothing reads no longer holds a process up; `pod.exec` has a `maxBuffer`**: a guest process
  whose stdout or stderr the app did not read stopped once 256 KB of it waited (the agent's window), one whose stdout
  alone the app read stopped on its stderr, and a host process's output piled up in the page without end. Now a stream
  nothing reads (no reader, or its reader released) keeps the last `outputBuffer` bytes, 1 MiB by default
  (`SpawnOptions.outputBuffer`, `Pod.boot({ outputBuffer })`), and drops the older ones: `p.dropped` counts them,
  `exit` carries them when not zero, and a process's first drop logs a warning. From a stream that is read nothing is
  dropped: the process waits while `outputBuffer` is not read, a host process too (it never waited for the app). An app
  that waits for `exit` before it reads gets the last `outputBuffer` bytes: use `pod.exec`, or a larger
  `outputBuffer` (`Infinity` keeps all). `pod.exec` collects 16 MiB of each stream at most (`maxBuffer`): past it the
  process is killed and `exec` rejects with `ENOBUFS`, as node's `exec`; `truncate: "tail"` keeps the last bytes
  instead (the SDK README, "Output"). The same in an execution origin, where the app's page holds the buffer.

- **A preview waits for a server that is starting**: a dev server answers 502, 503 or 504 for a while
  after it listens (SolidStart's nitro: 503 'Vite environment "nitro" is unavailable' for a few seconds, on Firefox
  nearly every time). A preview's navigation (a GET of a page) answered so within 20 s of its port's first answer is
  retried by the preview worker, after 0.5, 1, 2 and then every 4 s, the preview saying that the server is starting
  meanwhile; once the 20 s are up, or another status comes, the server's own response is shown. Subresources, other
  methods and `pod.fetch` are never retried. `pod.net.expose(port, { startRetry: false })` turns it off, a number
  sets the seconds (`ExposeOptions.startRetry`; PodPreview's `options` and PodProvider's `preview` take it too).

- **Less engine memory while host processes write the workspace**: the guest agent
  learns whether anything in the guest watches the workspace (and so needs the page's changes
  replayed) from one small read of `/proc/fs/fsnotify_watched`, a guest kernel patch, where it
  read every process's inotify fdinfo each 50 ms; the batches it skips are answered 50 ms apart,
  so the host's changes come in a few batches a second. During a host `npm install` of an
  Angular 22 app on WebKit the engine compiles about 560 JIT modules for this instead of 1 150,
  its memory about 250 MB less; npm is not slower. With a guest watcher every change is replayed
  as before. With this release's engine.

- **A guest watcher no longer has the guest replay what it cannot see**: with
  something in the guest watching the workspace, the agent replayed every change the page or a host
  process made there, about 50 ms each under TCG, also those in directories no inotify watch is on;
  a host `npm ci` of an Angular app (16k files) under a watcher that ignores node_modules kept the
  guest busy for many minutes. Now only changes in a watched directory, and modifies of a watched
  file, are replayed (a directory made in a watched one gets 250 ms to be watched too): a batch of
  1024 changes takes 0.7-6 s instead of 17-55 s. With this release's engine.

- **Previews on an origin of their own are at its root**: with `{id}` in the relay's
  host name, as in the default `https://{id}.webpodsandbox.top/v<version>/preview-relay.html`, the
  preview of a port is the root of its own origin, `https://<id>.webpodsandbox.top/`, instead of
  `.../v<version>/__webpod/<podId>/<port>/`: its pages see the paths the guest serves, so
  client-side routers match them (react-router 7 dev showed its 404 page after hydrating) and a
  reload comes back to the same page. The relay registers its preview worker for the whole origin
  (`Service-Worker-Allowed: /` on `preview-serviceworker.js` when it is not at the root; without
  it previews keep the prefix), and every path is the guest's but `/__webpod/` and the relay's
  own files. Previews on a preview origin that previews share, and on the app's origin, keep the
  prefix (`docs/deploy.md`, "Paths in a preview").

- **Host processes: DNS records other than A and AAAA fail as in the guest**:
  `dns.resolveSrv`, `resolveTxt`, `resolveMx` and the others threw `ERR_WEBPOD_HOST_UNSUPPORTED`
  on the host, usually after the process had done something visible, so it exited 70 (a
  `mongodb+srv://` connection string). Without a resolver for those records (without a relay, or with
  `network.dns: false`; with one, above) the guest's DNS answers them with no data: they fail with
  node's `ENODATA` error now (`dns.reverse` with `ENOTFOUND`), as in the guest (`docs/host-exec.md`,
  "Known gaps").

- **node-fast: what runs from `.next` stays on the host**: the image's fallback table
  sends only the node workers of a guest next's Turbopack to the guest (`**/.next/build/chunks/**`,
  `**/.next/dev/build/chunks/**`), not all of `.next` (0.2.1's `**/.next/**`): a standalone
  build's `node.next/standalone/server.js` runs on the host (the bench's: 20 requests in 3.0 s; in
  the guest it had not answered in 15 minutes).

- **Host processes: the rewrite caches' versions are the rewrites' fingerprints**: the
  AsyncLocalStorage rewrite's cache directory (`/workspace/.webpod/cache/acf/v<version>`) and the ES
  module rewrite's files in it (`e<version>-...`) are named by a hash of what makes each rewrite's
  output, which the build computes (`packages/host-exec/scripts/rewrite-fingerprint.mjs`: the rewrites'
  sources, node's acorn), instead of numbers raised by hand: a change to a rewrite cannot run on the
  old one's cache, and a release that leaves the rewrites as they were keeps it (its processes do not
  rewrite their big sources again). Of the other versions a process's first write there keeps the most
  recently written one, another release's on the same workspace, and removes the rest.

- **Host processes: what host mode cannot do falls back instead of failing**: a binding function that
  host mode does not implement returned undefined, so the program crashed with a TypeError (no fallback) or went on
  with a wrong result. Every one of them, and a binding host mode does not have, now throws
  `ERR_WEBPOD_HOST_UNSUPPORTED`; before the process's first side effect it runs the process again in the guest at
  once, even where the program would catch the error (test runners' workers, CLIs that print errors; not in a thread
  or a forked child), after it the process ends with 70, and `WEBPOD_NODE_TRACE=1` prints which one. `inspector.url()`
  is undefined (vitest's start).

- **Host processes report the CPUs their pools fit in**: `os.cpus()`, `os.availableParallelism()` and
  `navigator.hardwareConcurrency` were the device's cores, while `hostExec.maxProcesses` and `maxThreads` let fewer
  run: on a 32-core device piscina's default pool failed (`ERR_WORKER_INIT_FAILED`: 48 threads, 16 allowed) and
  jest-worker's 31 children waited for good. They are the device's cores now, at most `maxProcesses` - 2 and half of
  `maxThreads` (6 with the defaults), in a process's threads and children too.

- **`pod.spawn` and host processes' children check node's options as the shim does**: the shim
  runs node on the host only with the options it knows, but `pod.spawn` and a host process's node children sent only
  some (`--inspect`, `--prof`,...) to the guest and did not look at `NODE_OPTIONS`. All three check the command line
  and `NODE_OPTIONS` against one list now, split as node splits it (a double-quoted value with a space is one word):
  another option runs the process in the guest, with `node option <name>` as the fallback's reason.

### Fixed

- **Host processes: a wasm substitute's fetch leaves its packages' type declarations out**: FETCH
  installed every dependency of the substitute, `@types/*` too, which nothing runs: `@rollup/wasm-node`'s
  `@types/estree` was two more requests of the registry, about 0.45 s of a cold pod's `vite dev` start in Safari (its
  fetch 1.0–1.5 s, 0.2.6's, which installed no dependencies, 0.66–0.96 s).

- **Host processes: `worker.terminate()` stops the thread before it resolves**: a thread that does not
  return to its event loop (a tight loop) went on running after `await worker.terminate()`, 2 s in Chromium (which ends
  such a Worker by force only then), some ms in Firefox and WebKit, and changed what it shares with others meanwhile
  (a SharedArrayBuffer counter kept going); thread pools that cancel a task by terminating its thread (tinypool,
  piscina) saw it. A thread now runs holding a Web Lock of its own, which its parent takes before the 'exit'. A thread
  terminated before it ran exits with 0, as node's, and no longer starts later: the SDK started one whose end came while
  its Worker still booted, which then held a `maxThreads` slot until its process ended.

- **Host processes: a WASI program's waits on a pipe see the other end's close**: a WASI program on the
  light runner that read a pipe (its stdin: `fd_read`, `poll_oneoff`) or waited for room to write one looked at the
  other end's close, then waited on a word the close does not change: a close in between was slept through for good,
  as host processes' reads of their stdin were until 0.2.7 (Chromium's wasi-stdin-children: a child's stdin ended right
  after its last write). Their waits are in slices of 100 ms now, the close looked at after each.

- **Host processes, Safari: vite dev's first start in a pod no longer takes a second more**: on
  JavaScriptCore the project's own modules are loaded as blob: scripts (their frames then name their file), and so
  were the packages host-exec fetches into the workspace's cache (`.webpod/cache`: the wasm substitutes, rollup's
  `@rollup/wasm-node`); Safari's synchronous `importScripts` of a blob: URL in a Worker now and then takes about a
  second, mostly the first one after a fetch: 933 bytes of rollup's `dist/native.js` took 1 s in 4 of 4 cold starts
  (vite ready 3.2–3.7 s, 0.2.6's 1.9–2.2 s). Those are evaluated as `node_modules`' are now (2.2–2.9 s), and so are
  wpm's packages' node scripts (`$HOME/.webpod/pkgs`: tool-git's `git-remote-https` right after `wpm install git`).

- **Host processes: a child of the guest shell's command reads the stdin it inherited**: the guest
  shim hands a host process its stdin as it reads it (stdinDemand), and a host child that inherited that stdin never
  asked for it: `echo abc | python3.15 -c 'import sys; print(sys.stdin.read())'` with tool-cpython 3.15.2-wp.2 waited
  for good (a wasix-lite tool's launcher runs it as a `spawnSync` child), and so did a node program's child that reads
  its inherited stdin (`spawnSync(..., { stdio: 'inherit' })` or `spawn`, a node or wasm child). Such a child now asks
  for it too, through its parent (spawn) or the controller (spawnSync), a WASIX program's children as well.

- **Host processes, Firefox: worker_threads messages with a SharedArrayBuffer or a port arrive** (sparrow;
  aspen): Firefox delivers a SharedArrayBuffer over a MessagePort between Workers only sometimes (else
  `messageerror`, the message gone with the ports in it), and a port's mailboxes are SharedArrayBuffers: a channel
  between threads could hang for good (vitest's and tinypool's tasks with ports, a SharedArrayBuffer sent on a port).
  Such a message goes through the controller now, to the thread the port's other end is in, in sequence with the rest,
  also while that end moves on to another thread. On every browser a message with ports to a thread that has ended, or
  posted on a closed port, closes its ports (their peers get `'close'`), and detaches the ArrayBuffers it transfers,
  as node's.

- **Host processes: tinypool's workers get tasks with a port or a SharedArrayBuffer**: tinypool
  (vitest's `--pool=threads`), piscina's fork, waits for its tasks in `Atomics.wait` and takes them with
  `receiveMessageOnPort`, which has only the mailbox's messages while the thread is blocked: such a task never arrived
  and the pool hung. Its worker scripts (0.7's `dist/esm/worker.js` to 2's) get `PISCINA_DISABLE_ATOMICS=1` now, as
  piscina's, and take their tasks in events.

- **Host processes: a required ES module's exports as its importers see them**: the
  realm's modules that import a module `require()` loaded (or a cycle's) read its exports through a facade that each
  assignment to one updates; a `for (x of...)` or `for (x in...)` of an exported `x`, an assignment in parentheses
  (`(x) = 1`) or in a parameter's or a pattern's default did not, and they kept the old value. And `export default
  (function () {})` (an expression in parentheses) in such a module did not compile.

- **Host processes: an `import()`'s modules run in its AsyncLocalStorage context**:
  `als.run('M', () => import('./p.mjs'))`: `p`'s top level, its static dependencies' and a CommonJS module's it imports
  saw no store (node: `'M'`); they run in the context of the import that runs them now: the first that loads them, or
  the next after one whose graph failed to link (an export not found). A module's top-level `als.enterWith()` is not
  the store of the modules its graph runs after it (`docs/host-exec.md`, "Known gaps").

- **Host processes: node-gyp-build's install tests stay on the host**: the install script of
  bufferutil, utf-8-validate, msgpackr-extract and the other node-gyp-build packages loads the package's prebuild to see
  that it loads, which a host process cannot (no substitute), so the test ran again in the guest: a guest node for each
  such package. In an Angular 22 `npm ci` (msgpackr-extract's) that was 10 s and about 700 engine JIT modules: npm ci
  goes from 62–68 s to 49–51 on Chromium, from 67 to 53 on Firefox and from 35 to 23 on WebKit now, and that of a
  project with ws's bufferutil and utf-8-validate from 13.5 s to 2.9. When the prebuild the guest's node picks is one it
  loads, as the file says (an x86-64 N-API object needing only libraries and symbols the image has, from a table
  generated from it: `docs/host-exec.md`, "Package adjustments"), the test passes on the host, as in the guest, and
  `node_modules` is the same; otherwise it runs in the guest as before. The guest's node shim also learned a program
  that fell back by `.bin` when it was started through `node_modules/.bin` (which matched nothing): it learns the
  package of the script's real path now, and nothing from an install script.

- **Host processes: gatsby's build after its develop**: host mode's lmdb store was a dot file,
  `<dir>/.webpod-lmdb`, which gatsby's delete of its cache (globby's `.cache/**`, dot files left out) left behind, as it
  does not native lmdb's `data.mdb`: the build found the query results' hashes of the develop before it, wrote no static
  query result into the `public/` emptied before it, and failed (`ENOENT … lstat public/page-data/sq/d/<hash>.json`,
  without that cache "Query was not run and no cached result was found"). The store is `<dir>/data.webpod.mdb` now (its
  lock `data.webpod.mdb.lock`); one of the old name moves there when it opens.

- **Host processes: the image's platform files**: host processes see the image's
  `/etc/alpine-release` and `/etc/os-release` (a link to `/usr/lib/os-release`, as in the image) and the names of its
  OpenSSL libraries in `/usr/lib` now, so that what tells its platform by them takes the guest's: node-gyp-build 4.x
  took a glibc prebuild where the guest's node takes the musl one (utf-8-validate), and prisma's platform detection
  took the pod for Debian (`debian-openssl-1.1.x`, with a warning that it found no OpenSSL) where the guest says
  `linux-musl-openssl-3.0.x`. They are generated from the image (`packages/host-exec/scripts/guest-files.mjs`, checked
  against `images/node-fast/source` by the build); the libraries' names are links to `/.webpod/guest-only/...`, which
  is not there (the libraries are the guest's).

- **Host processes: npm ci removes an existing node_modules in seconds again**: stats of a directory's
  entries all at once, as rimraf's `fs.promises.rm(recursive)` makes them (npm ci removes node_modules so, each
  top-level entry at once), each fetched the next entries' stats again: about 40 9P requests a file, a
  million and 128 s in Chromium for an Angular app's 16k files. A stat of an entry a prefetch asked for already fetches
  nothing more: 100k requests, 3.6 s.

- **Host processes: a pipe's writer waits for its reader**: a host process's stdout and stderr to its
  parent, a guest child's output to its host parent and a parent's writes to its child's stdin never waited: with the
  reader paused or stuck, what it did not take piled up in the page without end (WebKit kills a page past its memory
  limit), and `pipe()` of a big file into a child that did not read held all of it. Now a writer waits once 1 MB is not
  taken, as a full pipe's on Linux (a Linux pipe: 64 KB); the guest shim's processes wait for the guest's reader. A
  process the app started (`pod.spawn`, `pod.exec`) waits for the app's reader as a guest one does (under
  Changed).

- **A host process's output after its reader cancelled**: `pod.spawn`'s host processes went on
  writing into the cancelled stream, and each later chunk threw a TypeError in the page ("Controller is already
  closed"). What comes after a cancel goes nowhere now, as for a guest process.

- **Host processes: nothing of the program runs after `process.exit()`**: its code went on until the
  controller ended the Worker, a child's a little longer under the SDK than under host-exec's test harness: a tool's
  launcher that host processes' memory budget refused (exit 75) still started the tool. `process.exit()` now stops
  the process there, as node's does.

- **WebKit: less memory while host processes work on files**: the FS Worker copied every 9P request
  and reply into an ArrayBuffer of its own (an Angular app's `npm install`: 182k requests, 0.5 GB), and on WebKit every
  new file's bytes once more for `createWritable`, garbage that JavaScriptCore collects late. Requests and replies now go
  through memory each of its rings reuses batch after batch, and new files are copied a piece at a time from buffers
  pooled by size: WebKit's `write()` writes a view's whole ArrayBuffer whatever its offset and length, so a piece is a
  whole buffer. The pieces go to the file in one `write()`, as one Blob when there are several: WebKit
  charges a stream the file's size after each of its writes against the origin's quota while the page lives, and
  written a piece at a time a 100 KiB file cost 260 KiB, one of 1.3 MiB 6.1 MiB (0.3.0-rc.1's `npm install` took 3
  times 0.2.6's quota in the page on Safari 27 and iOS 26). WebKit's page process at that install's peak: 3.5–4.6 GB →
  3.4–3.8 GB (6 and 7 runs; Chromium and Firefox about the same); reading its `node_modules` once: +0.6 → +0.5 GB. On phones, tablets and devices with at most 4 GB, the
  FS Worker keeps at most 32 MiB of small files inline in its memory (64 MiB elsewhere): there more of them get an OPFS
  file of their own.

- **WebKit: about 1 GB more in the page after an npm install**: a garbage collection of the FS Worker's
  heap that a burst of file system requests started (each request is copied into an ArrayBuffer: an Angular app's
  `npm install` makes 180k of them, 0.5 GB) ended only at the Worker's next ArrayBuffer, i.e. its next request: the page
  process kept 1.0–1.4 GB of that garbage after the install, for as long as the pod made no file system request. On
  WebKit the FS Worker now makes a small ArrayBuffer once a second for 30 s after its last request, and the garbage goes
  within about 20 s (4.0 → 2.7 GB after that install). The FS Worker's `stats` reply has its wasm memory's size
  (`wasmBytes`; it only grows: 0.1 → 0.2–0.3 GB in that install).

- **Host processes: a guest's `< /dev/null` is no stdin**: a node or WASI program the guest's shell
  started with its stdin from `/dev/null` got an empty pipe on the host, so `rg x < /dev/null` read it and exited 1
  instead of searching the cwd. The agent tells the host what the shim's fds 0 to 2 are (HostSpawn's `stdio`, to a host
  whose HostExecInfo names the runner `stdio`; `docs/agent-protocol.md`), and `/dev/null` is no stdin there, as spawn's
  `"ignore"`: a read ends at once, a WASI program finds `/dev/null`, and node's `fs.fstatSync(0)` is that character
  device (for `"ignore"` too, which was a pipe). It takes the new agent (the engine); with an older agent or host
  nothing changes. A file or another device as stdin still comes through a pipe (Known gaps).

- **`exportTar` piped into an OPFS file on WebKit**: WebKit's
  `FileSystemWritableFileStream.write(view)` writes the view's whole buffer, not the view, and a chunk of
  `exportTar` could be a view of a larger buffer (of a file's read stream, or a file that grew meanwhile, cut to its
  size): such a chunk is copied now, so the file read back is the tar.

- **A site's storage that does not answer**: WebKit's storage of a site left inconsistent (its website
  data deleted in part) may never settle some calls, and the pod waited without a word: `no reply to init` after
  30 s, or a boot that never ended. The FS Worker gives the first calls 10 s (the OPFS probe, the pod's lock; any
  other call of its init 15 s), then opens the pod in memory in this tab: the data disk (sparse), the workspace
  and `$HOME`, without snapshots; `pod.backend.storage` is `"stalled"`, and a warning names the call and says to
  clear the site's data. A call that stops answering later fails a boot in progress at 20 s (`EIO: the site's storage
  did not answer: OPFS getFileHandle("…") pending for 20 s; …`) and is a warning after it. The net Worker gives the
  pod CA's load 10 s too. Boot errors say how far the boot got (`engine did not report its channels (its last step:
  engine main, at 4.2 s)`, `guest agent did not say hello (its last step: console: webpod: formatting /dev/vdb,
  …)`; `no reply to init (its last step: init: workspace)`), and the boot's last steps after the agent's hello (the
  pod CA, the shares' mounts) have 60 s.

- **Host processes: a WASI program's stdin**: `node:wasi`'s stdin was always at its end:
  `echo '{"a":1}' | jq.a` printed nothing, sqlite3's shell and CPython's `input()` read nothing. It is the
  process's now, a read waiting for data or the end as a pipe's, and `poll_oneoff` waiting for it. Its fds 0 to 2
  were character devices that seek, a terminal too (wasi-libc's `isatty` was false: no colors, no prompts) and a pipe
  too (rg, Go's `ModeCharDevice` took it for one); they are what uvwasi makes of them now, a terminal a character
  device that does not seek and a pipe a socket. A file given as its stdin, stdout or stderr
  (`new WASI({ stdout: fs.openSync('out.txt', 'w') })`) read as empty, and what was written to it was lost; it is
  that file now, its size too (`git hash-object --stdin` hashed an empty blob). No stdin (spawn's `'ignore'`) is
  `/dev/null`'s, a character device, as in node: ripgrep searched an empty stdin instead of the cwd.

- **Host processes: no Worker `close()` on the global**: a sloppy function's `this.close()` closed the
  process's Worker (gone, no exit) where node throws a TypeError; `reportError()` failed the process, `onerror` and the
  rejection handlers were the Worker's. They are not globals now, as in node.

- **Host processes: a server's connections have the addresses node gives them**: every connection
  a host process's server got came from `127.0.0.1` port 0, at the address it listened on (`0.0.0.0`, `::`), and a
  host client's to the pod's localhost from `10.0.2.15`. As node has a loopback connection now: its local end the
  address it came to (an unspecified one's loopback, `::ffff:127.0.0.1` on `::`), its peer that family's loopback on
  a port of the ephemeral range (`req.socket.remoteAddress`, express's `req.ip`), a client's local end `127.0.0.1`
  (else the guest's address). A pod e2e (`host-listen.spec.ts`) checks what servers listen on (`127.0.0.1`,
  `0.0.0.0`, `::`, `::1`, `localhost`, none, port 0), `EADDRINUSE` against another host process, the same one and
  the guest's programs, a port free again after its server or process ended, half-open connections, and that the
  guest, host processes, `pod.fetch`, `pod.net.connect` and previews reach them, host processes a guest server
  (`docs/host-exec.md`, "Servers"; what node does otherwise, in "Known gaps").

- **Host processes: the guest reaches their servers before it has its lease**: a guest connection to a
  host process's server in the guest's first seconds was reset (`wget` killed by SIGPIPE, curl's "Connection reset
  by peer"), and so was a host process's connection to a guest server (ECONNRESET): the agent forwards them by the
  guest's default route, which boot does not wait for (its DHCP lease; a resumed snapshot gets one within a second
  or so). The agent waits for it now, up to 10 s. With this release's engine.

- **Host processes: sequelize's SQLite dates on WebKit**: a date and time with a space before
  its zone, as sequelize stores its `DATE`s in SQLite ("2020-02-02 00:00:00.000 +00:00"; `createdAt`,
  `updatedAt`), and the like (`Z`, `UTC`, `GMT+0100`, `+0530`), were Invalid Dates on WebKit: V8 reads them
  (its legacy parser), JavaScriptCore does not. Host processes on WebKit read them as V8 does now.

- **Host processes: a SQLite database is no longer locked for good by a killed writer**: a host process killed (SIGKILL, SIGTERM) or a `worker_threads` thread terminated in a
  transaction left its `<db>.lock` directory, and every connection then failed with `database is
  locked` until it was removed by hand. The lock is now a symlink to its owner, taken over when the
  owner is gone, as lmdb's write lock (`docs/host-exec.md`, "Known gaps"); the next writer rolls the
  killed one's transaction back, as SQLite does after a crash.

- **WebKit: napi-rs wasm addons no longer run out of memory after 13 runs in a page**: a
  `worker_threads` thread's `workerData` went through the controller's realm (the page), which kept it until its
  garbage collection: the view of a wasm Memory that napi-rs loaders put there kept every Memory of every process that
  had run, and WebKit reserves a shared Memory's maximum (their 4 GiB) and refuses one more with 15 alive: oxlint and
  oxfmt failed with "Cannot find native binding" from the 14th run in a page on (Chromium: from the 124th). It now goes
  on the thread's environment port, its ports with the start; on Firefox (which delivers no message on a port on its
  way while its sender is blocked) as before. WebKit's limit on Memories alive at once stays (`docs/host-exec.md`,
  "Known gaps").

- **A guest agent that restarts no longer leaves the pod hanging**: when the agent's
  session ended (at a frame it could not read, as from an older SDK, or a crash), it killed the
  processes it ran, and its next session could not open the agent's port while a thread of the last
  one still held it: the pod answered no command again, silently. The agent now skips a frame it
  cannot read (above the 1 MiB limit, or one that does not decode) with an error and goes on, and
  closes the port when a session ends; the SDK takes a new session's hello for what it is: what
  waits on the old one, and every call after, fails with `AGENT_RESTARTED` (a new `WebPodError`
  code). The agent's part comes with this release's engine.

- **Host processes: electron's install**: electron 43 and later extract their
  download with @electron-internal/extract-zip, a napi-rs addon without a wasm build, which ended the
  install (`install-electron` in electron-vite's `postinstall`: "Cannot find native binding", npm
  exit 1). Host mode has its binding on the process's fs and zlib now: the same files, modes and
  links as the native one, its refusals (a name with `..`, a symlink out of the destination or
  through one, a bad CRC-32 or size) and its errors. electron-vite's template installs and builds on
  the host as natively (`npm ci` 42 s in Chromium, 18 s natively; the 297 MB of `dist` the same).
  The download needs a mirror with CORS headers (`docs/host-exec.md`, "Known gaps"). And a package's
  install script that loads a native addon without a substitute before anything visible happened
  now runs in the guest at once, whatever its loader catches.

- **Host processes: axios requests keep the process running**: a host process had the
  Worker's `XMLHttpRequest` as a global, which node has not: axios 1.x took its xhr adapter, whose
  requests kept nothing running, and a process waiting for one ended with exit 0 (gatsby build, after
  loading its config). There is no `XMLHttpRequest` now, as in node.

- **Host processes: a fallback after a large module runs the program again**: writing
  a rewritten module to the async context frames' cache counted as the program's side effect, so an
  unsupported addon required after one (lmdb's after msgpackr's) ended the process with exit 70 instead
  of running it again in the guest.

- **Host processes: watchers see a file renamed over another**: `sed -i` and editors
  that save through a temporary file rename it over the file. `fs.watch` of that file now reports it
  as inotify does (the watch was the old file's: `change`, then `rename`), node's recursive watch
  its change, and the @parcel/watcher substitute, now on the mount's events instead of node's
  recursive watch, a create of the file's name, as its native inotify backend: Angular 22's
  `ng serve` rebuilds after such an edit.

- **Host processes: yarn 1**: yarn 1 (classic) on the host said "You don't appear to have
  an internet connection" and skipped its cache folder at every command: host processes reported
  loopback alone for `os.networkInterfaces()`, and root's yarn cache, `/usr/local/share/.cache/yarn`,
  is the read-only tree's there (yarn took `/tmp/.yarn-cache-0`). Host processes now report the
  guest's interfaces (its `eth0`, with the address the net Worker's DHCP gives the guest), and yarn 1
  caches in `$HOME/.cache/yarn` unless its cache folder is configured. install, add, run, why and
  list give native yarn's output (`packages/host-exec/test/fixtures/pm/yarn1`).

- **Host processes: a name below a file is ENOTDIR**: `fs.statSync('index.js/x')` failed
  with EACCES, and `fs.openSync` and `fs.readFileSync` of such a path with ENOENT, when the file was not
  executable (for root's processes too): the workspace's 9P server checked a host session's permission
  to search the file before it found that the file is no directory. ENOTDIR comes first now, as in
  Linux's path walk (resolve's `isFile` takes ENOENT and ENOTDIR for "not there" and threw the EACCES).
  The fix is in the FS Worker.

- **Host processes: EACCES in a directory they may not search**: a process of a user
  other than root that opened or read a file in a directory it may not search (`fs.openSync`,
  `fs.readFileSync` of `dir/file` with `dir` 0700 and another user's) got ENOENT instead of EACCES
  (`fs.statSync` had it right): an open in one round trip took any error of its walk for "not there".

- **Host processes: microtasks between timers**: the timers due
  in the same round, and the immediates of a round, ran in one task of the browser's event loop, so
  the microtasks and `process.nextTick`s a callback queued ran after the whole round, not before the
  next callback as in node. next 16's prerendering with `cacheComponents` (create-next-app 16's
  default) failed with "Invariant: Cannot start capturing immediates again without finishing the
  previous task". The rest of a round now goes on in a task of its own after each callback (10,000
  timers due at once: 40 to 60 ms, 6 ms natively), and a microtask that clears the next timer or
  immediate clears it in time. After an uncaught exception in a timer that an `uncaughtException`
  handler took, the other timers no longer stop: the round goes on at once, as in node.

- **Host processes: napi-rs addons' threads list big directories at once** (cobalt; cinder): the WASI of a napi-rs wasm build's Web Worker threads (@tybys/wasm-util's) listed a directory
  again for each few entries and stat'ed all the rest each time, every call through the process's
  thread: rspack's build of a context module of 1000 files took 45 s in Chromium (3000: minutes, and
  no end in Safari). It lists it once and stats each entry once now: 8 s for 1000 files, 21 s for
  3000 (Safari 31 s, Firefox 41 s).

- **A guest command's own processes end with it when the agent's session ends**:
  when the guest agent's session ended (a Resume after a memory snapshot, a broken stream), it
  killed the processes it had started but not what they had started: behind the shell of
  `npm run dev`, node went on, holding its port. Their process groups end too now. And an agent
  process that died (killed, out of memory), which pod-init starts again a second later, left its
  processes running, and the data disk frozen when it died during a snapshot's freeze (every write
  to `/data` then waited for good): the next agent process ends those processes and thaws it
  first. With this release's engine.

- **SolidStart dev and other rolldown users on WebKit could stop for good**: the idle threads of
  a napi-rs substitute's wasm (rolldown's, oxc's) wait in `memory.atomic.wait32`, where JavaScriptCore keeps the
  thread's heap: a collection of it cannot end, the page's GC helper threads wait in it, and another heap's
  synchronous collection (a WebAssembly memory past JavaScriptCore's fast memories) then waits for ever. SolidStart
  2's `vite dev` never answered its first request in about half of the runs, its host process at 0 CPU. On WebKit
  such a module is rewritten when it is compiled: each wait goes in 100 ms slices with the module's `sched_yield`
  between them, which lets the collection end, as host-exec's own waits do since (`docs/host-exec.md`, "Known
  gaps").

- **mini-ide (webpod.top): a server slower than two minutes to start gets its preview**:
  the preview pane waited 120 s for port 3000 from the IDE's start and then showed "Preview of port
  3000 failed: nothing listens on port 3000" for good, which a first visit on a slow network takes
  longer than (the guest mode on the iOS 26 Simulator: its server listened at 240 s). The IDE shows
  the preview once the server says it listens (its "listening on", vite's "Local:"), and
  `<PodPreview>` (`@webpodjs/react`) has a Retry button after a failure.

- **Host processes: signals and `process.kill` as on Linux**: a host process's end
  killed everything below it, `detached` children too (a daemon a tool started ended with the tool); a detached child
  is adopted now, as by init, and goes on until it exits, is killed or the pod ends. A guest child's signals reach its
  process group, what it started too (`concurrently -k` of `sh -c "cd srv && node app.js"` left node running).
  `process.kill` of another pid answers as kill(2): ESRCH for none (`kill(pid, 0)` always said yes), a guest process
  gets the signal with the caller's uid (it got none), and a node child's parent hears of its end, also when it was
  killed before its Worker was up. The guest's part (the agent's `Kill`, a process group for each spawn without a pty;
  `docs/agent-protocol.md`) comes with this release's engine; with an older agent only the guest child itself gets a
  signal, as before.

- **Host processes: Angular's parallel TypeScript on WebKit and Firefox, and `ng serve`'s rebuilds**:
  piscina's worker waits for its tasks in `Atomics.wait` and takes them with `receiveMessageOnPort`, which has only
  the messages that carry no port or shared memory. On WebKit and Firefox the first task, which brings ports, never
  came (a message posted on a port still on its way to a thread is delivered there in a later event): `ng build`
  stopped at its first synchronous round trip. Such messages go with the message that carries the port now. And the
  task of each `ng serve` rebuild never came on any browser ("Changes detected. Rebuilding..." and nothing more):
  piscina's threads start with `PISCINA_DISABLE_ATOMICS=1` (not listed in their environment), so their tasks come in
  events, as in WebContainers.

- **Host processes: stack traces as V8's**: an anonymous function's CallSite had a
  name (Firefox's `outer/<`, a CommonJS module's `eval`), on WebKit the `bindings` package (node-gyp addons' loader:
  better-sqlite3 before 13, sqlite3) found no file in its callers' frames and threw, and deprecation warnings
  (punycode's, `Buffer()`'s) were printed for code under `node_modules` too, as node does not.

- **Host processes: npm's `node-gyp rebuild` of a `"gypfile": false` package**: npm 10 and 11 installing
  from a lockfile run the default install script, `node-gyp rebuild`, of a package with a `binding.gyp` whose
  package.json says `"gypfile": false` (the lockfile does not keep the field; npm/cli#9837): better-sqlite3 13's `npm
  ci` failed, as node-gyp needs Python and make, which the guest has not. A host process's `sh -c "node-gyp rebuild"`
  for npm's install event in such a package exits 0 at once now, as npm without a lockfile (`WEBPOD_COMPAT=0`: not;
  `docs/host-exec.md`, "Package adjustments").

## v0.2.7 (2026-12-04)

A fix release for host processes' renames and pipes. Two host processes that changed one directory at once (two npm
installs on one cache, a build's workers writing theirs) could have a rename look its source up in the destination's
directory: it failed with ENOENT or EBADF, or, the destination's directory having a file of the source's name,
reported success having renamed that file. A child that read its stdin synchronously could wait for good when its
stdin ended right after the last write, or get EOF before the last bytes. Only host-exec (`p9-vfs.js`, `pipe.js`) and
the SDK's `pipe.ts` change, as in 0.3.0; the sources of the engine, the FS Worker, the net Worker and the images are
0.2.6's. As every release, memory snapshots are bound to the engine's build (its id names the commit), so v0.2.6's do
not resume: such a pod boots cold and says why; disk snapshots restore as before.

### Fixed

- **Host processes: a read of stdin no longer waits for good after the end of its pipe**: a process
  that had read all of its stdin and looked for more just as its writer ended it slept on (the end does not change
  the word the wait looks at, and its wake-up came before the wait), now at most 100 ms: a child that reads its stdin
  synchronously (`fs.readSync(0)`, `node:wasi`), ended right after its last write (`child.stdin.end(data)`),
  sometimes never exited (26 such ends in 20000 in node).

- **Host processes: a pipe's last bytes before its end are no longer lost**: a host process
  reading its stdin, or a pipe at fd 3 and up from its parent, could get EOF with the writer's last bytes
  still unread, when they came in just as it looked (after its look at the data, before its look at the
  end). The e2e caught it once: a child at a socket on fd 3 got its parent's "a", then EOF, not "ab".

- **Host processes: a rename while other processes change the tree moves the file it names**: the 9P
  client looked the destination's directory up while it held the source's from its directory cache, and when another
  process had changed the tree meanwhile (any change: another npm install on the same cache) that lookup dropped the
  cache, the source directory's fid with it, which the walk to the destination's directory then took: the rename looked
  its source up in the destination's directory. It failed with ENOENT (npm's `EEXIST` for `rename
  …/_cacache/tmp/…`: cacache reports any failed rename so; two npm installs at once on one cache), or, the destination
  there already, "succeeded" without moving anything. A fid the cache lets go while a call holds it is now clunked once
  the call is done with it. An `open()` with `O_CREAT` and without `O_EXCL` (`appendFile`) that found the file another
  process made between its lookup and its create failed with EEXIST; it opens that file now, as open(2) does.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.6: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.

## v0.2.6 (2026-12-03)

A fix release for memory. In Chromium, a page that had started about 900 host processes (a shell's
loop of git commands, a test runner's or npm scripts' many processes) had no room left for
ArrayBuffers and started no more: the FS Worker kept every ended process's rings. On WebKit the
engine's Workers grew with the guest's work, the garbage of its vCPU threads never collected (three
`npm ci` of an Angular app: 1.35 GB, now 0.56 GB; in Safari a guest `npm install`'s peak is about
1.8 GB lower). And a data disk of 2 GiB in memory failed (0.2.5's known issue). The engine (its
wasm), the FS Worker and `@webpodjs/abi` change. Every image's boot snapshot is bound to this
engine; as every release, memory snapshots are bound to the engine build, so v0.2.5's do not
resume.

### Fixed

- **Chromium: "Array buffer allocation failed" after about 900 host processes in a page**: each of a
  host process's sessions with the FS Worker (one a share: three in node-fast, the workspace, `$HOME` and `/tmp`) has
  two rings in 4 MiB, and the FS Worker's pump slept on them in an `Atomics.waitAsync` that nothing woke once the
  process ended: the pending wait kept the rings for as long as the FS Worker lived. Chromium has a fixed room for
  ArrayBuffers (its V8 sandbox, about 11 GB), and past about 2700 sessions every new one failed: host processes did not
  start, and later ones waited (a script's loop of a thousand commands, a test runner's or npm scripts' many
  processes). The FS Worker now settles a session's waits when it ends (`releaseWaits`, `@webpodjs/abi`): its test
  attaches and detaches 3000 sessions (it failed at 2726).

- **WebKit: the engine's memory no longer grows with the guest's work**: a vCPU thread's garbage was never
  collected (JavaScriptCore counts the engine's shared wasm memory in each engine thread's heap size, so its collections
  were gigabytes of allocation apart), and it made plenty: TB regions were built in JavaScript arrays, and TCI's calls of
  the Int128 helpers (every 128-bit guest access, SSE loads and stores) went through libffi's JavaScript. Three `npm ci`
  of an Angular app in one pod (install scripts included) left the engine's Workers at 1.35 GB, now 0.56 GB (WebKit; three runs each), as fast.
  `tb-regions.js` writes into buffers it reuses (the modules are the same bytes), and
  `patches/0010-tci-direct-i128.patch` calls those helpers directly.

- **A data disk of 2 GiB in memory**: the FS Worker panicked ("RuntimeError: unreachable") when a pod's
  data disk was in memory and 2 GiB, the Vite plugin's default `dataSize` and every image's boot snapshot's: a second
  tab of the pod (`onConflict: "ephemeral"`), `dataBackend: "memory"`. It was one allocation of the whole size, past
  wasm32's limit (2^31 − 1 bytes), and a smaller one was zeroed whole before the boot. Such a disk is sparse now: memory
  for what the guest writes, in chunks of 64 KiB (a second tab's FS Worker: 6 MiB at boot, 45 MiB after 32 MiB
  written); one that cannot get more memory fails the write (an I/O error in the guest), not the Worker.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.5: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.

## v0.2.5 (2026-12-03)

A fix release for slow networks and for bytes from 0x80 in HTTP and in worker messages. A first
boot on a slow network failed while the engine downloaded (the host waited 60 s for its channels)
and booted cold while the boot snapshot did (one request with 30 s to answer), and a snapshot
download cut short started over; a boot now waits as long as its downloads make progress, and a
snapshot import goes on from what it stored. Host processes' HTTP parser read header values and
status lines with bytes from 0x80 to 0x9F as windows-1252 and passed a request target with a raw
byte from 0x80 to its handler, `v8.deserialize` changed such strings, a typed array over a
SharedArrayBuffer in a worker_threads message came as a copy (it still does on Firefox), and the
net Worker dropped header values with such bytes in `pod.fetch` and previews. The engine's
`engine-worker.js` (not its wasm), the FS Worker, the net Worker, the SDK and host-exec change. Every
image's boot snapshot is bound to this engine; as every release, memory snapshots are bound to the
engine build, so v0.2.4's do not resume.

### Fixed

- **A first boot on a slow network**: the engine's download (its wasm and guest package, 29 MB) counted
  in the 60 s the host waits for the engine's channels: at 0.45 MB/s a first boot failed with `ENGINE_UNAVAILABLE:
  engine did not report its channels`, and so did the next one, the download cut short having left nothing in the
  HTTP cache. The engine Worker downloads both itself now (the wasm compiled as it streams in) and reports their
  progress; the deadline counts from the end of the download, which fails only when it makes no progress for
  `engine.downloadStallMs` (default 30 s), saying how far it got: `downloading the engine (12.3 / 28.8 MB) made no
  progress for 30 s`. A download that fails says which asset and why (`engine wasm <url>: HTTP 503`). With this
  release's engine (`engine-worker.js`); with an older one the deadline counts from the boot, as before.

- **A boot snapshot on a slow network**: its import was one FS Worker request with 30 s to answer; the
  node image's (27 MB) takes 60 s at 0.45 MB/s, so the pod booted cold after 30 s, and the next visit downloaded it
  all again (or booted cold for good, the cold boot having written the data disk). The import fails now only when the
  FS Worker's downloads make no progress for `engine.downloadStallMs`, saying how much came (`fetch-boot-snapshot:
  its download made no progress for 30 s (12.3 MB downloaded)`), and one that has taken 5 s stores the RAM it
  downloaded as it arrives (in ranges of 1 MiB, the next one asked for as each comes in): an import cut short leaves
  it to the next one, which downloads only the rest. A cold boot's image reads counted in the 120 s the host waits for
  the agent's hello (`engine.bootTimeoutMs`); it waits on past them while the FS Worker downloads. The FS Worker
  reports its downloads as `{ type: "download", bytes }`.

- **Host processes: HTTP header values and status lines with bytes from 0x80 to 0x9F**:
  host mode's HTTP parser read the request and status lines and header values as windows-1252 (TextDecoder's
  "latin1"), not one char per byte as node does: a header value, a reason phrase or a Content-Disposition
  `filename=` with UTF-8 as it is ("€" e2 82 ac, "—" e2 80 94) came out as other chars and did not come back through
  `Buffer.from(v, 'latin1')`. Each byte is one char now, as in node.

- **Host processes: a request target with a raw byte from 0x80, a tab or a form feed gets 400, as from node**: node 22's HTTP parser (llhttp 9), and so the guest's node, refuses such a request
  (`clientError` with `HPE_INVALID_URL`; 400 Bad Request without a listener), with `insecureHTTPParser` too; a host
  process's server passed it to its handler, its URL garbled. It answers as node's now. Browsers, `fetch()`, undici
  and the usual clients percent-encode a URL and see no change; a client that sends raw UTF-8 in a path (an unencoded
  URL in curl, `http.request` with a latin1 path) gets the 400 any node 22 server gives it: percent-encode it
  (`encodeURI`).

- **Host processes: `v8.deserialize` gives strings back as they were**: a one-byte
  string's bytes from 0x80 to 0x9F came back as other chars (windows-1252: "\x80\x85\x9f" as "€…Ÿ") and a lone
  surrogate as U+FFFD, in every `v8.deserialize` of host processes: worker_threads messages, child_process's
  advanced serialization, `v8.deserialize` itself. They are the bytes' and code units' chars now, as V8's.

- **Host processes: a typed array over a SharedArrayBuffer in a worker_threads message is shared**:
  such a view (an `Int32Array` for `Atomics`, a `DataView`) came to the other thread as a copy of plain memory, so
  what one thread stored the other never saw. It shares the memory now, as node's, but on Firefox, where it is still
  a copy (Firefox delivers a SharedArrayBuffer over a MessagePort between Workers only sometimes).

- **`pod.fetch` and previews: header values and reason phrases with a byte from 0x80**: the net Worker
  decoded a guest server's header values as UTF-8, so one with a byte from 0x80 (a `Content-Disposition`'s
  `filename="..."` in UTF-8 as it is, a latin1 value) was no ByteString: `pod.fetch` and the preview worker dropped
  it without a word, and a reason phrase with one came as an empty `statusText`; a page's header value went to the
  guest as its chars' UTF-8, and so did the guest's HTTP clients' through `fetch()`. Values and reason phrases cross
  as ByteStrings now, one char per byte, as a browser's `fetch()` has them; a Chromium preview gets what Chromium's
  service worker makes of them.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.4: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.
- **A data disk of 2 GiB in memory fails**: with `dataBackend: "memory"`, or in a second tab
  with `onConflict: "ephemeral"`, a 2 GiB data disk (the Vite plugin's default size) is one
  allocation past wasm32's limit, and the FS Worker fails at its start. The default
  `onConflict: "fail"` is not affected; a smaller `dataSize` avoids it; 0.3.0 has the fix.

## v0.2.4 (2026-12-03)

A fix release for six bugs 0.2.3 has: the engine's wasm JIT computed x86's one-operand 32-bit
`MUL` / `IMUL` wrong, and with it V8's optimized divisions by constants (Pyodide in the guest's
node failed); a 1 GiB pod had all its guest RAM resident from the boot on (Safari's WebContent
process peaks about 1.1 GB lower now); a host `npm ci` while a guest process watches the project
could still fail behind a backlog of the guest's replays (0.2.3's known issue); a gzip response
through the browser's fetch was cut at its compressed length (pip); `hostExec` in a tab that does
not hold the pod's workspace ran node in the guest; and a full disk hung the pod. The engine (its
wasm, and the agent in its initramfs), the FS Worker, the net Worker and the SDK change; host-exec
is 0.2.3's. Every image's boot snapshot is bound to this engine; as every release, memory snapshots
are bound to the engine build, so v0.2.3's do not resume.

### Fixed

- **The guest's hot code multiplied wrong, and divisions by constants with it**: the engine's wasm
  JIT computed x86's one-operand `MUL` / `IMUL r32` (EDX:EAX = EAX * r/m32) from whole 64-bit registers, whose high
  halves are not the operands': EDX came out as a signed product's high half for an unsigned multiply, an unsigned
  one's for a negative signed one. Only code run often enough to be compiled to wasm was wrong, and V8's optimized
  code (JS and wasm) divides by constants that way (`(x / 7) | 0`, `i32.div_s` by a constant): Pyodide in the guest's
  node failed after about two minutes ("memory access out of bounds", or an `OverflowError` in zipimport), and any
  guest program could compute such a division wrong without a sign. Native QEMU 8.2 and the engine's interpreter
  had it right. Pyodide in the guest now prints what a real CPU does (in five to seven minutes). Earlier engines
  have the same bug.

- **A 1 GiB pod had all its guest RAM resident from the boot on**: the engine takes a pod's
  RAM and its TCG buffer from above its wasm memory's break, zero memory of which only the pages the guest touches
  count, but only up to 1 GiB with the alignment; a 1 GiB pod (node-fast's boot snapshot, the Vite plugin's cold boots)
  went through emscripten's anonymous `mmap`, which memsets it whole. Its page held about 925 MB more from the first
  second: node-fast resumed from its snapshot, the engine's memory has 269 MB resident instead of 1 195 and the page
  process 0.85 GB instead of 1.77 in Chromium (WebKit 1.07 instead of 1.98, Firefox 0.77 instead of 1.69). A boot is up
  to 1 s shorter (the memset). Any size comes from the break now.

- **Host processes: `npm ci` while a guest process watches the project, behind a backlog of its replays**: with the guest still replaying the removal of a big `node_modules` for a watcher there (@parcel/watcher
  in the guest, one started with `WEBPOD_NODE=guest`), a host `npm ci` could still fail with `ENOTEMPTY` (v0.2.3's
  known issue), or exit 0 with `node_modules` a file short: a host process writing a path again whose delete the guest
  was replaying wrote into the replay's file, which the agent then removed. A host request that reaches a path by name
  now waits for the guest's batch on its way and for the replay of the path's delete; a removal that fails with
  `ENOTEMPTY` because of one of the directory's entries, or a create with `EEXIST`, goes again after it; a host
  change's replay stays known as one while the guest goes on replaying those before it (it was given up after 60 s);
  and the agent leaves the replay's file once another process opened it to write or wrote to it (its part comes with
  this release's engine). Such an `npm ci` (Angular 22's 254 packages, Chromium) also takes 26–38 s instead of
  43–61 s, about as long as without the watcher: the FS Worker no longer looks through all the replays it expects at
  every change.

- **A gzip response cut at its compressed length**: a host process's or the guest's HTTP(S) through the
  browser's fetch got a body the browser had decoded, framed by the target's `Content-Length`, the coded body's,
  when the target did not expose `Content-Encoding` to the page (only safelisted headers are readable; PyPI's JSON
  API: 9,567 of 40,256 bytes, so pip failed). Such a response's `Content-Length` is dropped now and its body sent
  chunked, as for one whose coding the page sees; only a visible `identity` keeps it.

- **hostExec in a tab that does not hold the pod's workspace runs node in the guest**: of a
  pod in several tabs (`shareTabs`), only the tab that holds the workspace serves host sessions. In
  another one `pod.hostExec.status` said "on" and each node spawn first booted a host Worker the FS
  Worker refused, then ran in the guest (exit 127 with "webpod: ENOENT" where the guest has no node).
  There it is now "unavailable" with the reason, node runs in the guest at once, and once that tab takes
  the workspace over (the other one closed) it turns "on" for the processes started from then on.

- **A full disk no longer hangs the pod**: where the browser's
  storage is full, OPFS refuses a new directory or file with NotFoundError (Chromium), which the FS
  Worker took for "not there" and then stopped on (`RuntimeError: unreachable`): it answered nothing
  more, and the pod hung at the next chunk of the root image it downloaded. That chunk is now served
  without being cached, as when the origin's quota is used up, and what has to be kept fails as it
  should: a data disk write with EIO, a workspace file or a snapshot with ENOSPC (EIO when the
  origin's estimate does not say it is full).

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.3: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.

## v0.2.3 (2026-12-02)

A fix release for four bugs 0.2.0 has: with a process in the guest watching the project, a host
`npm ci` could fail (ENOTEMPTY, or exit 70 when its file system session failed); in Safari private
windows the snapshot store stopped working after the first boot snapshot's import; and a host
process's stat cache could keep a file another process made missing, or one through a symlink
stale. The FS Worker (its wasm too) and host-exec change. The engine is v0.2.2's, file for file,
but its manifest's build commit, and every image's boot snapshot is bound to this engine; as every
release, memory snapshots are bound to the engine build, so v0.2.2's do not resume.

### Fixed

- **Host processes: `npm ci` while a guest process watches the project**: for its
  watchers the guest replays a host process's deletes, each by making the deleted path again for a
  moment. The removal of their directory (`npm ci` replacing `node_modules`) could then fail with
  `ENOTEMPTY`, and a failed request whose file a later one of the same batch had closed ended the
  process's file system session (exit 70, "its file system session failed"). A directory's removal
  now waits for the replays under it, and a request that fails with `ENOTEMPTY` that way goes again
  after the replay, as one that met a replayed path with `ENOENT` already did.

- **The snapshot store after a boot in a Safari private window**: where the snapshot
  store is in IndexedDB (Safari private windows, WebKit temporary profiles: no OPFS sync handles),
  everything a FS Worker did with it after a boot snapshot's import failed with "The database
  connection is closing": a second import (another boot of the image), storing the downloaded RAM
  after the resume (a warning; the next boot downloaded it again), memory snapshots. Since v0.2.0 the import reads the RAM back on another handle of the store, and that handle closed the
  connection they share when it went. The connection is closed when its last handle goes now.

- **Host processes: a file another process made, or one seen through a symlink, could stay missing**: a host process's stat cache answered from what it had looked up
  before. A file a lookup had found missing stayed `ENOENT` for `open()`, `readFile` and streams
  after another process (a child) made it, until the process changed something itself
  (create-expo-app: "Something went wrong in downloading and extracting the project files:
  ENOENT"); and a path through a symlink kept what it stat'ed as (missing, its size) after the
  process made, wrote or removed the file under its directory's own name:
  `fs.existsSync('link/f')` stayed false after `fs.writeFileSync('dir/f')`, a read of `link/f`
  failed with `ENOENT` (pnpm's `node_modules` are links). Both follow those changes now.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.2: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.
- **A host `npm ci` can still fail while a guest process watches the project**: with a large
  backlog of the guest's replays (the removal of a big `node_modules` replayed for a watcher there,
  one started with `WEBPOD_NODE=guest`, @parcel/watcher in the guest), one host `npm ci` in several
  can fail with ENOTEMPTY (5 of 6 passed; 0.2.2: 1 of 6). Stopping the watcher for the install avoids
  it.

## v0.2.2 (2026-12-02)

A fix release for one bug of host processes: a host process that writes thousands of files at once
(`npm ci` replacing a large `node_modules`) could end the guest agent's session, which killed the
guest processes it ran (the shell running the command: killed by a signal), and the pod then ran no
command again. Only the SDK changed. The engine is v0.2.1's, file for file, but its manifest's
build commit, and every image's boot snapshot is bound to this engine; as every release, memory
snapshots are bound to the engine build, so v0.2.1's do not resume.

### Fixed

- **A host process writing thousands of files no longer ends the guest agent's session**:
  the workspace's changes go to the guest's replay in batches, and the one of `npm ci` replacing a
  large `node_modules` (16k paths, 1.6 MB) was above the agent's frame limit: the agent ended its
  session and killed the guest processes it had started (the shell running the command: killed by
  a signal), and the pod ran no command again, usually at a pod's second or third `npm ci` of such
  a project. The SDK sends a batch in parts within a frame now, and no message above one.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**, as in 0.2.1: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread): `react-router build` exits 1 with an incomplete
  `build/client`. 0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.
- **A host `npm ci` can fail while a guest process watches the project**: while
  the guest replays the removal of a large `node_modules` for a watcher there (one started with
  `WEBPOD_NODE=guest`, @parcel/watcher in the guest), the host process's `rmdir` can get ENOTEMPTY,
  or the process exits 70 ("its file system session failed"). Stopping the watcher for the install
  avoids it. Not new: 0.2.1 ended the agent's session at the first such batch instead.

## v0.2.1 (2026-12-02)

A fix release for host processes and the `node` images. In the guest, `next build` and `next dev`
no longer exit with code 9: the node wrapper's V8 flags stay out of `process.execArgv`, which tools
pass on in their children's `NODE_OPTIONS`. Several fast-mode fixes come with it:

- dev servers that restart by killing their old process (nodemon, `nest start --watch`) get their
  port back at once;
- `server.close()` of an http server ends at once instead of after the keep-alive timeout (a
  test's `afterAll(() => server.close())`);
- a copy from `/tmp` into the project works (create-react-router);
- vite 8.0 to 8.3 builds run in the guest instead of failing;
- a thread's ports close with it (Angular 21's `ng build` exits);
- an awaited WebAssembly compilation keeps its process alive (Angular 22 and vitepress exited 0
  without building), and in Safari it no longer waits for ever;
- paths with `//`, `.` or a `..` that leaves a mount name what they name on Linux
  (`react-router dev` in Safari and Firefox);
- an uncaught error ends a process as in node.

The engine is v0.2.0's, file for file, but its manifest's build commit (wasm `f697c3cf…`, the same
kernel and initramfs). The `node` and `node-fast` images are rebuilt with the new wrapper, and
every image's boot snapshot is bound to this engine; as every release, memory snapshots are bound
to the engine build, so v0.2.0's do not resume.

### Fixed

- **A killed host process's ports are free at once**: a dev server that
  restarts by killing its old process and starting a new one at its exit (`nest start --watch`,
  nodemon) got EADDRINUSE in fast mode, as the net Worker kept a killed process's listens until
  its last data came (its `bye`, which a killed process never sends) or a second. A process's
  listens now end with its host socket, as an exit closes a listening socket; the connections it
  accepted still get that second.
- **Each mount of a host process has an `st_dev` of its own**: `/workspace`,
  `/root` and `/tmp` all had one, while each numbers its inodes from 1, so a directory of `/tmp`
  could have the device and inode of one of the project's. `fs.cp` from `/tmp` into the project
  then failed with `ERR_FS_CP_EINVAL` (create-react-router, which unpacks its template in `/tmp`,
  exited 1), and tools that tell files apart by device and inode (tar, chokidar, webpack) could
  take one for another.
- **vite 8.0 to 8.3 in fast mode**: rolldown's wasm build before 1.3.4 (vite 8.0 to 8.3,
  and lockfiles of vite 8.4 from before 1.3.4) has a loader host mode does not run (it needs
  `@napi-rs/wasm-runtime`, which is not fetched with it), and `vite build` and `vite dev` failed with
  "Cannot find native binding". Such a process now runs in the guest, as one with a native addon
  does: vite 8.3's build of a small app takes about a minute there. To run vite on the host, update
  to vite 8.4 with rolldown 1.3.4 or later (`npm update rolldown` for a vite 8.4 lockfile); 0.3.0
  runs the older ones on the host too.
- **A thread's MessagePorts close as it ends**: the ports a host process
  gives a `worker_threads` thread (in `workerData`'s `transferList` or a message to it) now close
  as the thread ends, as in node: their peers get `close` and no longer keep the process alive
  once its work is done (`@angular/build` 21 compiles TypeScript in a piscina thread given such
  ports). And an asynchronous WebAssembly compilation holds the process until it settles, as in
  node: a process that only awaited one exited before it was done (`@angular/build` 22 awaits
  xxhash-wasm's before it builds). On WebKit `WebAssembly.compile` and `instantiate` run the
  synchronous constructors (in a microtask): an asynchronous instantiation could wait there for
  ever once a napi-rs substitute's threads were waiting (vite 8's es-module-lexer under rolldown's).
- **next build and next dev in the guest**: the `node` image's node wrapper, which
  is node-fast's guest node too, put V8's tier flags (`--no-maglev`,...; 0.1.3) in
  `process.execArgv`, and tools pass execArgv on in their children's `NODE_OPTIONS`, where node
  refuses V8 flags: next's build workers and dev server exited with code 9 (`--no-maglev is not
  allowed in NODE_OPTIONS`) in the guest, and in node-fast's fast mode, whose fallback table sends
  next there. The flags stay on node's command line, and a preload
  (`/usr/libexec/webpod/node-flags.cjs`) takes them out of `process.execArgv`, which keeps the
  preload: a child of `process.execPath` that preloads it (`fork()`, or such a `NODE_OPTIONS`)
  gets the flags from it. `WEBPOD_NODE_FLAGS` works as before. node-fast's fallback table also
  sends the node workers that a guest next's turbopack starts from `.next` to the guest
  (`**/.next/**`): on the host they loaded tailwind's native `@tailwindcss/oxide`, which 0.2's host
  processes have no wasm build of (`next build`: "Cannot find native binding").
- **`react-router dev` in Safari and Firefox**: a host process did not find
  a path with repeated slashes or `.` components (`//workspace/app`, `/workspace/./app`), as it
  chose the mount by the path as written, nor one whose `..` leaves a mount (`/workspace/../tmp/x`,
  which it looked up at `/`). react-router 7's vite plugin imports `file:///` and an
  absolute path, that is `file:////workspace/...`, whose path is `//workspace/...` in Safari and
  Firefox (Chromium's URL drops the extra slash), and `react-router dev` failed with
  ERR_MODULE_NOT_FOUND. Such paths now name what they name on Linux, for `fs` too.
- **`server.close()` of a host process's http server ends at once**: its
  list of connections was always empty, so `server.close()`, `closeIdleConnections()` and
  `closeAllConnections()` closed none of its keep-alive connections, and close waited for them to
  time out (`keepAliveTimeout`: 72 s with fastify 5, about 5 s with express, koa, hono and h3), as
  did the tests that close their server in `afterAll` (jest, vitest). It holds the server's
  connections as node's does now, and `headersTimeout` and `requestTimeout` apply as in node.
- **Uncaught errors in host processes**: an uncaught exception or an unhandled
  rejection ran the process's `exit` listeners twice. And on Firefox an unhandled rejection whose
  reason is an Error printed as "UnhandledPromiseRejection: This error originated..." without its
  stack and properties (node tells an error by its own `stack`, which SpiderMonkey's errors do not
  have), and one host mode cannot run (a native addon required in an async function: argon2,
  bcrypt) exited 1 instead of running the process in the guest.

### Known issues

- **Host processes: a react-router 7 build with tailwind 4 fails**: tailwind's
  `@tailwindcss/oxide` scans in napi-rs threads, whose wasm 0.2's host processes do not start
  ("Invalid wasm source" in a thread), in Chromium, Firefox and Safari: `react-router build` exits
  1 with an incomplete `build/client` (0.2.0's exited 0, its CSS without the utility classes).
  0.3.0 runs it; `WEBPOD_NODE=guest` runs the build in the guest.

## v0.2.0 (2026-12-02)

Host processes: `node`, `npm` and `npx` can run in the browser's own JavaScript engine instead of
in the pod's emulated Linux (`hostExec`, experimental). A 154-package `npm install` takes 3 to 8 s
(Firefox: about 20 s) instead of 2 to 10 minutes, and `vite dev` answers in 2 s and updates in 40
to 150 ms, in Chromium, Safari and Firefox; host processes use the pod's files, network and ports,
and every other program still runs in the guest (`docs/host-exec.md`). The new `node-fast` image
runs a `node` started in the guest on the host too. A pod with host processes runs in an execution
origin, a cross-origin frame on a site of its own (`webpodexec.top` by default), and previews now
default to the SDK's own preview origins. Boots start sooner: a first boot imports the boot
snapshot while the engine starts, and a second pod of an image downloads no boot snapshot again
(the pods of an origin share their snapshot chunks). The engine is rebuilt with two fixes to
emscripten's threads (WebKit's garbage collections, a race at boot); as every release, memory
snapshots are bound to the engine build, so v0.1.4's do not resume.

### Added

- **Execution origin**: `Pod.boot({ executionOrigin })` runs the pod (engine,
  FS and net Workers, agent) in a hidden cross-origin, cross-origin isolated iframe on a site of
  its own (the SDK's `exec-frame.html`); the app's `Pod` keeps its API and talks to it over one
  MessagePort. What runs there cannot read the app's OPFS, IndexedDB, Cache Storage, cookies or
  DOM, sends no request to the app (the guest is denied the app's origin), and the app's page
  compiles no wasm. Optional: without it nothing changes. `engine.fs` / `engine.net` are passed
  as data there (`{ url, init, options }` / `{ url, options }`). The vite plugin's
  `executionOrigin` serves it in development and writes `dist-exec/`. Pods' storage is then
  partitioned by the embedding site, and WebKit gives the frame a tenth of the quota
  (`docs/deploy.md`, "Execution origin").

- **Host processes** (experimental;: meadow, cinder, flint, finch, amber, teal, fennel,
  cobalt, aspen, sparrow, otter, garnet): `Pod.boot({ hostExec: { node: true } })` runs the `node`,
  `npm` and `npx` of `pod.spawn` and `pod.exec` in Workers next to the pod (in its execution origin
  by default), on Node's own library (v22.23.5, the image's node) and webpod's bindings
  (`@webpodjs/host-exec`): a 154-package `npm install` takes 3 to 8 s (Firefox: about 20 s) instead
  of 2 to 10 minutes. Host processes see `/workspace` live through the FS Worker, connect through
  the net Worker (its routes, deny rules and relay), listen in the guest's port space (previews,
  `pod.fetch` and the guest's `localhost` reach them), and start node children, `fork()` children
  with IPC, `worker_threads` threads and unix sockets as host processes too; esbuild, rollup,
  rolldown and lightningcss run as their wasm builds, and any other program runs in the guest with
  its stdio, exit code and signals. A process that meets something host mode cannot do runs again in
  the guest when nothing visible happened yet, else exits with code 70 (`pod.hostExec`'s `fallback`
  event); `pod.hostExec` has its `status` and an `enabled` switch. Release assets
  `webpodjs-host-exec-<version>.tgz` and `webpod-npm-tree-<version>.bin` (`docs/host-exec.md`:
  options, differences from node, known gaps, numbers).

- **The `node-fast` image**: the `node` image with host mode.
  With `hostExec`, a `node` started in the guest (a terminal, an npm script, a `#!/usr/bin/env
  node` bin) runs on the host through the image's node shim, with its terminal, stdin, signals and
  exit code; `$HOME` and `/tmp` are host shares that both sides see (`webpod-home` in OPFS,
  `webpod-tmp` in memory, at most 512 MiB); fallback tables (the image's, the project's
  `.webpod/host-exec.json`, the SDK's) send programs by name to the guest's node. Without
  `hostExec` it behaves as `node`.

- **A default execution origin for host processes**: with
  `hostExec.node` and no `executionOrigin`, the pod runs in `Pod.defaultExecutionOrigin`,
  `https://webpodexec.top/webpod/v<version>/sdk/exec-frame.html`, which serves this version's
  engine, Workers, host-exec with npm's tree and the built-in images. Host processes' Workers may
  send no request themselves (`connect-src 'none'`). `executionOrigin: false` runs them in the
  app's page, with its privileges: only for code you trust.

- **The vite plugin's `hostExec`**: serves host-exec's Worker and npm's tree in the
  app and in the execution origin (`dist-exec/`); `bootPod` shares the whole workspace with host
  processes and gives the FS Worker the image's host shares.

- **Host mode in the agent protocol**: `HostSpawn` for the node
  shim, `HostListen` / `HostUnlisten` to hold a host process's port in the guest,
  `HostOutputClosed` (`docs/agent-protocol.md`, "Host mode").

- **mini-ide's fast mode**: `node-fast`, `hostExec` and the execution origin by
  default; `?mode=guest` boots the regular way.

### Changed

- **A first boot from a boot snapshot starts sooner**: the engine starts (QEMU up to
  its channels) while the FS Worker imports the image's boot snapshot and restores the data disk
  from it, and attaches its devices once that is done; the FS Worker starts while `boot.json` loads,
  and opens the volumes with the image manifest's fetch, the OPFS probe and the pod lock at once. A
  first visit from node-fast's boot snapshot reaches the agent about 0.45 s sooner in Playwright's
  Chromium (median 4.47 s before, 4.03 s after) and 0.5 s in its WebKit (5.55 s, 5.03 s). WebKit's
  one-time OPFS cost on a page's first pod (0.3–0.55 s on the iOS simulators, about a second in
  Playwright's WebKit, whatever the origin's OPFS holds) stays: with `engine.fs` as a factory the
  engine starts meanwhile (`docs/deploy.md`, "Storage").

- **Pods of an origin share their snapshot chunks**: with OPFS, the chunks of
  snapshots (data disk, workspace, RAM, device state) go to one store per origin,
  `webpod-snapshot-chunks`, instead of each pod's `webpod-snapshots/<pod>/chunks`. Another pod of
  an image resumes from its boot snapshot without downloading it again: node image, 0.4 MB fetched
  instead of 27.4 MB and 40 MB more storage instead of 81 MB; with 40 ms and 100 Mbit/s per request
  its boot takes 1.8 s instead of 4.5-4.9 s in Playwright's Chromium, 2.4 s instead of 3.2 s in its
  WebKit. A sweep under the Web Lock `webpod:snapshot-chunks` deletes the chunks no pod's snapshot
  refers to: after `delete-snapshot`, a minute after the FS Worker starts when the pod is quiet, and
  on `sweep-snapshot-chunks`. Existing pods' chunks stay readable and move with their next
  snapshot.

- **WebKit counts new files at their size**: WebKit counts every OPFS file written
  through a sync access handle as at least 1 MiB of quota for as long as the page lives. Where
  it has `createWritable` (Safari 27, iOS 26; not iOS 18), the FS Worker now writes new files with
  it: workspace files past 16 KiB once closed (or fsynced), image cache chunks and snapshot blobs.
  In Playwright's WebKit, a host-mode `npm ci` of 154 packages after booting node-fast counts
  190 MB instead of 880 MB, the boot 22.6 MB instead of 47 MB, and a cross-origin frame's 100 MB
  takes 383 small files instead of 23 before `ENOSPC`. Other browsers are unchanged.

- **Previews default to the SDK's own preview origins**: `pod.net.expose` (and
  `<PodPreview>`, the vite plugin's `preview`) without `relay` show each preview on an origin of
  its own, `https://{id}.webpodsandbox.top/v<version>/preview-relay.html`
  (`Pod.defaultPreviewRelay`, `DEFAULT_PREVIEW_RELAY`), where the guest's pages reach neither the
  app nor other previews. Before, they ran on the app's origin, as the app. `relay: false` (or
  `Pod.defaultPreviewRelay = false`, the plugin's `previewOrigin: false`) keeps previews on the
  app's origin; unreleased builds (`VERSION` 0.0.0) default to it.

- **The engine needs no `'unsafe-eval'` in the CSP**: the engine Worker ran the
  emscripten file packager output (`webpod-guest-load.js`) with `new Function`, so sites and apps
  had to allow `'unsafe-eval'` for `/engine/`. The engine dist now also has it as an ES module,
  `webpod-guest-load.mjs` (`engine-manifest.json` key `dataLoaderModule`), which the Worker
  imports; `'wasm-unsafe-eval'` is enough. The new `engine-worker.js` needs that key: an engine
  dist built before is refused with an error naming the fix, `engines/qemu-wasm/guest-load-module.sh
  <dist>` (`build.sh` runs it; no engine rebuild).

- **WebKit: the engine's idle threads let garbage collections end**: JavaScriptCore
  keeps a thread's heap access while it waits in `memory.atomic.wait` or `Atomics.wait`, so a
  collection of its heap cannot end, and the page's GC helper threads (one fewer than the cores)
  wait with it. Engine threads idle in a futex in the middle of one held them all, and a host
  process that then waited for a collection of its own (a new `WebAssembly.Memory`, a Worker
  exiting) never got it: in Playwright's WebKit, `vite dev` in host mode never listened in 34 of
  73 runs, three at once. A futex wait of the engine that times out (at least every 100 ms) now
  lets the thread end its collection (`engines/qemu-wasm/emsdk-futex-gc.patch`, an engine
  rebuild), and host processes' blocking waits go in slices of 100 ms: 0 of 24, and 20 runs of 20
  in a row. Chromium and Firefox are unchanged; reproduces it
  without webpod.

### Fixed

- **A snapshot taken after its base was deleted**: the data disk's next snapshot
  after a restore reused the chunks of the restored snapshot that were not written since; when that
  snapshot had been deleted (its chunks freed), restoring the new one failed. Those chunks are
  read again now.
- **The vite plugin's 304s had no COOP / COEP**: Vite adds `server.headers` to its
  200s only, so a file it revalidated (a `public/` file, a module) came back as a 304 without the
  isolation headers, and in a page a service worker controls (the plugin's preview service worker,
  or the app's own) WebKit refused a Worker started from it again ("Worker load was blocked by
  Cross-Origin-Embedder-Policy"; pnpm's threads in host mode). The plugin's dev and preview
  servers set them on every response.
- **The engine could stop at boot with "Out of bounds memory access"**: a race in emscripten
  3.1.50's synchronous proxied calls (the caller's context freed before the call was signalled done)
  made WebKit's engine stop now and then under a full CPU (twice in 0.2.0-rc.0's e2e; the race is in
  every engine so far); signalled before the unlock now, as emscripten does since PR (an
  engine rebuild, `engines/qemu-wasm/emsdk-proxy-finish.patch`).

### Known issues

- **Host processes: what runs in the guest's node instead** (`docs/host-exec.md`, "Known gaps"):
  node-fast's fallback table sends `next` (`AsyncLocalStorage` does not follow `await`), native
  builds (`**/node-gyp/**`), `oxlint` (no wasm build of its binding) and jest (`jest`,
  `jest-worker`: its test files run in `vm` contexts) to the guest; `AsyncLocalStorage` across
  `await` and ES module graphs with an import cycle fall back to it too. Host processes have no `vm`
  contexts before 0.3.0, and a tool that catches the error does not fall back: vitest's `jsdom`
  environment fails on the host (its `happy-dom` one works), so use `happy-dom`; listing `vitest` in
  the project's `.webpod/host-exec.json` runs it in the guest, where a `jsdom` worker can take
  longer to start than vitest's 60 s (`Timeout waiting for worker to respond`). Host processes and
  the guest's processes cannot connect to each other's unix sockets.
- **Host processes: sass-embedded runs its compiler in the guest**: its compiler is a native
  program (Dart Sass on the Dart VM), which a host process starts in the guest, so sass-embedded
  works more slowly than `sass` (Playwright's Chromium: a vite build with one SCSS file takes
  7.7 s, 3.7 s with `sass`; each start of the compiler, as a `compileString` does, about 4.5 s).
  0.3.0 loads `sass` in place of `sass-embedded` on the host.
- **Host processes in Safari and Firefox: V8's stack trace API is emulated**:
  `Error.prepareStackTrace` gets CallSites and `Error.captureStackTrace` works there too (depd,
  callsites, source-map-support; pnpm), but the CallSites know no receiver (`getTypeName()` is
  null), and in Safari the frames of code under `node_modules` and of node's library have no file
  or line (`docs/host-exec.md`, "Differences from node in the guest").
- **Playwright's WebKit: a cross-site frame holds about 100 MB**: WebKit gives the execution
  origin a tenth of the quota, so in Playwright's WebKit a large `npm ci` there ends with `ENOSPC`,
  and a host process started after it may hang. Safari and iOS give the frame gigabytes.

## v0.1.4 (2026-12-01)

A fix release for the FS Worker. A pod that writes many small files into a full origin (npm in a
pod that runs in WebKit's cross-site frame, whose quota is a tenth of the top origin's) no longer
leaves the guest's writes hanging and its processes unkillable: they fail with `ENOSPC` at once, and
`/workspace` goes on working. The FS Worker also logs where its start goes. The engine is v0.1.3's,
file for file (wasm `8e4cad01…`, the same kernel and initramfs) but its manifest's build commit, and
the images are rebuilt for it; as every release, memory snapshots are bound to the engine build, so
v0.1.3's do not resume.

### Fixed

- **A full origin no longer stalls the workspace**: writing many small files into a
  full origin (npm in a pod in WebKit's cross-origin frame, 100 MB in Playwright) left the guest's
  writes waiting for good, its processes unkillable. WebKit refuses a new sync access handle there
  with `InvalidStateError`, which the FS Worker retried for 7.6 s per file; its periodic syncs,
  each that long, queued up ahead of every request; and the bytes of files whose object could not
  be made were held without end. Now an OPFS failure in a full origin (by
  `navigator.storage.estimate()`) is `ENOSPC` at once, a create or write that finds no room gets
  it, syncs no longer pile up, and the workspace goes on working; a file that could not leave the
  inline store keeps its contents.

### Added

- **The FS Worker logs where its start goes**: one `info` line per init with the
  whole time, when its wasm was ready, the volumes by step (image manifest, OPFS probe, chunk cache,
  pod lock, data disk), the workspace, the snapshot store, and the `createSyncAccessHandle` calls Safari
  refused and were retried, with the time waited. It showed why 0.1.3's FS Worker started
  200–400 ms later than 0.1.2's on iOS: not the code, WebKit's one-time cost per page load for the
  OPFS files of the origin, 0.3–0.4 ms each.

## v0.1.3 (2026-12-01)

A performance release, above all for Safari and iOS. The engine's JIT settings apply now (since
v0.1.0 they never had), and on JavaScriptCore the modules the JIT evicts are collected: `npm
install` in a pod is 2.6x faster in Safari 27.2 (383-424 → 153 s), about 9% faster on iOS 26, and
long builds no longer run Safari's Web process out of memory. node in the node image runs V8 with
fewer tiers (`npm install` 0.80x the time, vite HMR 6.5 → 1.7 s), `/workspace` is faster for the
guest, and Safari's fresh-origin EIO errors on `/workspace` and the data disk are gone. The
front-end compatibility suite gives the same results as v0.1.2's, 1.3-1.5x faster. The engine
wasm is `8e4cad01…`; as every release, memory snapshots are bound to the engine build, so
v0.1.2's do not resume, and the images' boot snapshots are made for this one.

### Changed

- **node in the node image runs V8 with fewer tiers**: `node` is a wrapper
  that starts it with `--no-maglev --no-sparkplug --invocation-count-for-turbofan=30000
  --invocation-count-for-osr=8000`, so that the guest's JIT translates far less code. With this
  release's JIT threshold: `npm install` of vite + react 0.80x the time
  (543/577 → 433/460 s), vite HMR 6.4–6.6 → 1.7 s, CPU-bound code unchanged, `node -e 1` 0.1–0.3 s
  slower; every case of the front-end compatibility suite gives the same results with and without
  it. `WEBPOD_NODE_FLAGS` replaces the flags, set and empty turns them off
  (`images/README.md`).
- **`/workspace` is faster for the guest**: the FS Worker creates new
  files' OPFS objects in the background (their bytes held in memory meanwhile, up to 64 MiB, 32
  MiB on phones and tablets), keeps files up to 16 KiB inline in its metadata (was 4 KiB) and
  answers most 9P requests without a promise: 3.7 µs a message instead of 37. `npm install` of
  154 packages on `/workspace`: 6.40 → 4.78 s with an empty cache, 5.45 → 3.59 s with a
  warm one (Chromium); Safari 27.2 warm 1.7–2.8 → 1.3 s. Durability is unchanged: `fsync`,
  `pod.fs.sync()` and durable writes wait for the objects.

### Fixed

- **Previews keep loading their modules after the preview service worker restarts** (Firefox, also Chromium): a preview document's absolute-path requests (`/@vite/client`,
  `/src/main.jsx`) are routed by the document's client id, which the worker remembered from the
  navigation, or by their Referer. A worker that had stopped and started again (after 30 s idle,
  or, in Firefox, once a fetch event outlasted its extended timeout, such as a guest's first, slow
  vite response) had forgotten the client, and a module imported by another module has that
  module as its Referer: those requests went to the app's server (vite dev: 404 or its
  `index.html`), and a vite app in the preview never rendered (Firefox, after a long `npm
  install`). The worker now asks such a client for its URL, once per client and worker run; and
  pages that serve previews (and the preview origin's relay) send it an event every 10 s, so it
  keeps running.
- **The engine's JIT options apply**: the engine read
  `jitThreshold`, `jitMaxModules` and `tbRegions` when its runtime started, before the boot
  message set them, so a pod that `Pod.boot()` had prepared ahead (the default) always ran with
  the built-in values. They are now read when the machine is built: a TB is compiled after 4000
  runs instead of 1500 (npm and vite a few percent faster, otter's A/B), Firefox keeps at most
  5000 modules (with 15000 it ran out of memory) and WebKit 3000 (below). Memory snapshots taken
  before are unaffected (the settings are not bound).
- **Safari and iOS: long builds in a pod no longer run the Web process out of memory**. JavaScriptCore did not count the code of the wasm modules the JIT compiles
  toward its garbage collection, so the ones it evicts were not collected: about 0.7 MB each,
  until WebKit ended the Web process at its memory limit (Playwright WebKit on Linux: `npm install`
  killed at 8 GiB after about 10k modules). On JavaScriptCore each module now also allocates about
  1 MiB of short-lived memory that the collector does count, and the engine keeps at most 3000
  modules alive (1000 on iPhone and iPad; Firefox 5000). An iPad asking for desktop pages has a
  Mac's user agent in the engine's Worker: the SDK tells the engine (`constrained` in the boot
  message, `docs/host-engine.md`). Playwright WebKit, `npm install --offline express`: 177-191 s,
  peak 5.1-5.5 GB (was killed).
- **Safari: removing a file on `/workspace` no longer fails with EIO**: WebKit sometimes
  refuses to remove a file whose sync access handle was just closed; the removal is now retried
  in the background (an object still left is collected on the next open), and opens it refuses
  under load or on a fresh origin are retried, for up to about 8 s while a new file's bytes wait
  in memory (otter: Safari 27.2 and iOS 26, 33 npm rounds on fresh origins after the fix, 1
  failure, then none with the longer retries).
- **Safari: the data disk no longer fails with EIO on a fresh origin**: the data disk's
  OPFS files get the same retries when Safari refuses a sync access handle, and a discarded chunk
  WebKit refuses to remove is emptied instead.
- **A full origin is ENOSPC on `/workspace`, not EIO**: OPFS writes refused with
  `QuotaExceededError` (the origin's quota used up; WebKit gives a cross-origin frame a tenth of the
  top origin's) or that make no progress reach the guest as ENOSPC ("No space left on device") and
  `pod.fs` as `WebPodError` code `ENOSPC` (new), so `npm` and other tools report a full disk. The
  data disk is unchanged: virtio-blk has only one error status, which the guest reports as EIO.
- **A `/workspace` operation that fails to be recorded has no effect**: when
  the metadata log could not be written (a full origin, an I/O error), the change stayed in memory
  without being persisted, e.g. a file whose create failed with ENOSPC made the next create of the
  name fail with EEXIST. Every structural operation is now undone when its record fails, a
  shrinking truncate cuts the data only once recorded, and files whose sync fails are synced
  again later.

## v0.1.2 (2026-11-30)

A fix release: tools that need Wasm SIMD in the guest run (vite 8, vitest 5, today's
create-vite template), Ctrl-C stops commands in a terminal again, Safari and iOS no longer keep
memory for every `pod.fetch()`, and a first boot with `/workspace` is about 0.4 s faster. The guest
CPU model changed (x86-64-v2), so memory snapshots taken with v0.1.1 do not resume; the engine is
the build the release gate tested (wasm `b973e60f…`) and the images' boot snapshots are made for it.

### Fixed

- **Wasm SIMD in the guest: vite 8, vitest 5 and other tools that need it run.** The guest CPU
  was QEMU's `qemu64`, without SSSE3, SSE4.1, SSE4.2 and POPCNT, so node's V8 had no Wasm SIMD
  (`es-module-lexer`: "Wasm SIMD unsupported"). The engine now passes `-cpu
  qemu64,+ssse3,+sse4.1,+sse4.2,+popcnt` (x86-64-v2), and V8's code is faster with it too (about
  10 % on node workloads); the first `node` after a boot may take about 0.3-0.5 s longer (0.8 s
  after a cold boot). Memory snapshots record the model (binding key `cpu`): boot snapshots have to
  be made again with this engine.
- **Ctrl-C and `kill("SIGINT")` stop commands again** (since v0.1.0; poppy): every process
  the agent started ignored SIGINT and SIGQUIT, inherited from the background subshell the
  guest's init starts the agent in, so ^C in a terminal did not stop `sleep`, `tail -f`, shell
  loops or python scripts (node resets them itself: npm and vite stopped). The agent now gives
  every process it starts the default action. Needs the engine of this release (its initramfs
  has the agent).
- **A first boot with `/workspace` is about 0.4 s faster again**: the agent
  binds a shared folder's local paths itself (Mount with fstype `bind`, agents with
  `mount-bind`) instead of a busybox script whose commands are slow in a guest whose JIT is still
  cold (Chromium, cold boot: 430–490 ms → 65–85 ms for `node_modules`). Needs the engine of this
  release (its initramfs has the agent); older agents keep the script.
- **Safari and iOS: `pod.fetch()` no longer keeps memory**: WebKit never
  collected a `pod.fetch()` Response, its body stream or its MessagePort (about 10 KB a request
  on iOS 26), because the stream's callbacks could reach the Response through the promise that
  returned it and WebKit holds a Response's body stream from native code. The SDK now drops the
  promise's resolvers once used; the preview service worker had the same cycle for every preview
  request. Safari 27.2, 5 min of inbound soak: 0 of 11424 Responses left after a collection, the
  content process flat after the first minute (was +13 to 25 MB a minute); iOS 26 Simulator,
  14 min (about 50,000 requests): 285 to 324 MB (was +23 to 35 MB a minute); Linux WebKit: 2 of
  1272 (was all of them).

### Known issues

- **The engine's JIT options from the SDK have no effect** (since v0.1.0; lotus): `Pod.boot()`
  prepares the engine ahead, and the engine reads `jitThreshold`, `jitMaxModules` and `tbRegions`
  when its runtime starts, before the boot message sets them. Engines therefore run with their
  built-in values (a TB is compiled after 1500 runs, up to 15000 modules, 16 TBs per region), not
  the 4000 (and 5000 modules in Firefox) that v0.1.0's notes and the engine's README give; every
  published measurement was taken that way. In Firefox a heavy JIT workload can therefore run out
  of memory (tansy: "out of memory" after one round of a node workload with 15000 modules,
  none with 5000). A later release applies them.
- **Safari and iOS: long builds in the guest take a lot of memory** (as in v0.1.1; otter): WebKit's
  content process grows much faster with the engine's compiled code than other browsers'. Linux
  WebKit, `npm ci` in a 1 GiB node pod: 3.4 to 7.6 GB in 4.5 min, then the process ended (Chromium:
  1.6 to 3.4 GB, done in 392 s). On a real iPhone such a build may be ended by the system. WebKit
  gets no lower limit on compiled modules than the engine's 15000; one is being measured with.

## v0.1.1 (2026-11-30)

A fix release: long `npm install`s finish (the engine no longer recompiles code over and over),
iOS 26 networking no longer slows down, page writes are durable, `/workspace` changes reach the
guest reliably and are shared across tabs; previews can run on an origin of their own (optional).
The engine is the build the release gate tested (wasm `c3a42e20…`); the images' boot snapshots
are made for it.

### Fixed

- **iOS 26: pod networking no longer slows down in long sessions** (the v0.1.0 known issue
  "guest egress through `fetch()` gets slower"). Every idle wait of the net Worker, and of the FS
  Worker and the SDK's ring pumps, made a new `Atomics.waitAsync` with a 50 ms timeout; iOS 26's
  WebKit got slower with each one (a connection-churn soak went from 0.5 s to 4.8 s per round in
  15 min; a minimal page-to-Worker ping,, from 0.25 ms to 4 ms in 5 min).
  Rings now keep one waitAsync per word, without a timeout, and reuse it until a notify ends it; a
  timer still bounds each wait, and Workers settle their waits before they are terminated.
- **Long-running pods no longer recompile code over and over**. TB regions
  only take TBs that already ran often and the table of compiled code holds four entries per module,
  so code that keeps changing (V8 in the guest) no longer fills it; when it is full the engine evicts
  an eighth at a time and keeps what ran since the last sweep, and evicted code warms up in the
  interpreter again before it is compiled. Helpers called from the interpreter skip libffi, and
  invalidating a block no longer flushes the jump caches. `npm install --offline express`
  (Chromium) takes about 150-170 s instead of 209 s; busybox and node workloads stay flat for
  12 min. `jitThreshold` stays 4000 (1500 is slower on every workload measured).
- **Watchers in the guest see changes on `/workspace`** (inotify: vite, nodemon, watchdog). The
  guest kernel's 9p client made a new inode for every lookup without a cache, so a watch never saw
  an event. The kernel changes: boot snapshots have to be made again.
- **A JavaScript error in the engine Worker no longer hangs the pod.** A syscall that QEMU proxies to
  the engine Worker (pipes of its event loop) and that threw left the calling thread waiting
  forever, and the guest stopped answering. It now fails with `EIO` and the engine log has the
  error and its stack; the engine Worker also logs uncaught errors and a main loop that stops for
  3 s.
- **Page writes are on storage when `writeFile` resolves** (v0.1.0 known issue "unflushed
  writes"): the guest fsyncs the file and its directory (agents with `fs-sync`), `/workspace`
  syncs, `{ durable: false }` opts out; `pod.fs.sync()` is a barrier after such writes. On the
  data disk that costs about 37 ms per file under emulation (1000 files of 1 KiB, Chromium: 48 s
  durable, 11.5 s with `durable: false`, 14 s with `durable: false` and one `sync()` at the
  end), so write many files with `durable: false`, then `sync()` once; `importTar` does
  (1000 files in 34 s instead of 65). `/workspace` writes are cheap either way (1000 files in
  1.3 s). The page flushes the guest and the FS Worker on `pagehide` and when hidden, and
  `pod.dispose()` returns once the FS Worker has flushed.
- **Page changes to `/workspace` reach the guest reliably**: they are replayed in the guest
  (inotify) without racing its own writes, a spawn waits for the replays of earlier page writes,
  `node_modules` stays on the guest's data disk (`localPaths`), and `writeFile` no longer fails
  with ENOENT while a replay runs.
- **Connections the guest resets no longer leak in the net Worker**: a reset relay stream (and an
  exchange or WebSocket finished early) is released with its connection; the stack's `streams`
  gauge stayed above zero after Firefox soaks.
- **HTTPS clients in the guest start faster**: OpenSSL-based clients (busybox wget, `openssl`,
  Python's `ssl`) load the Pod CA alone and look up public roots in `/etc/webpod/certs`, by hash,
  instead of parsing the whole bundle at each start (wget https 2.4 s → 0.95 s under emulation).
  Tools that only take a bundle file (`CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE`,...) keep the full
  one (`docs/deploy.md`, "Guest networking").

### Security

- **Relay**: WebSocket messages and frames are capped at 128 KiB before a client authenticates
  (tungstenite's 64 MiB default let any connection make the relay buffer that much), the handshake
  must finish within `hello_timeout`, and a stream's tenant slot is released only once.

### Added

- **Previews on an origin of their own (optional)**: `pod.net.expose(port, { relay })` and the
  vite plugin's `previewOrigin` run previews on a separate origin, served by the SDK's relay page
  and that origin's preview service worker, so the guest's pages cannot reach the app's DOM, pods,
  tokens or storage (v0.1.0's known issue "Previews run on the app's origin"). `{id}` in the
  relay URL gives each preview (pod and port) an origin of its own; `<PodPreview>` sandboxes such
  frames. Without `relay` / `previewOrigin` previews work as in 0.1.0. `docs/deploy.md`,
  "Previews and isolation", covers hosting a preview origin (`deploy/webpodsandbox-top` hosts
  them on `webpodsandbox.top`); `examples/mini-ide` uses one under `vite dev`.
- **A pod's other tabs share its `/workspace`**: the tab holding it serves it to the others over a
  `BroadcastChannel` (each its own 9P session, live changes both ways) and the next tab takes it
  over when the holder closes (`docs/design/workspace-fs.md` §4; `workspace.shareTabs: false` to
  keep phase 1's in-memory copy).

### Known issues

- **A first boot from a boot snapshot with `/workspace` takes about 0.5 s longer** (iOS 18.6:
  1.1 → 2.0 s to the agent; iOS 26: 1.2 → 1.7 s): keeping `node_modules` on the data disk
  (`localPaths`) binds it with a few busybox commands before `Pod.boot()` resolves, each slow on
  a guest whose JIT is still cold. Pods without `/workspace` are not affected. 0.1.2 moves this
  into the agent (one round trip, no commands).
- **Safari and iOS: memory grows with `pod.fetch()` calls** (as in 0.1.0): WebKit keeps about
  10 KB per `pod.fetch()` until the pod is disposed (iOS 26 Simulator: +35 MB a minute at about 55
  requests a second, released after `dispose()`; Safari's content process reached 2.8 GB in a
  60 min soak). Guest egress (bulk transfers, many short connections) does not grow. Fixed in
  0.1.2.

## v0.1.0 (2026-11-30)

The first release: Linux pods in a browser tab, from the npm packages, a GPL engine distributed
separately and prebuilt images. The engine is the build the release gate tested (wasm `7855faea…`),
with `engine-worker.js` defaulting `jitThreshold` to 4000.

### What is in it

- **Pods in the page**: an x86-64 Linux guest on QEMU-Wasm (TCG with a wasm JIT), booted by
  `Pod.boot()` (`@webpodjs/sdk`): `spawn` with or without a PTY, `exec`, `pod.fs` over the guest
  agent, `exportTar` / `importTar`, snapshots (`pod.snapshot()`, export and import, restore).
- **Images**: `base` (Alpine 3.24), `node` (Node.js 22, npm, yarn, pnpm via corepack), `python`
  (Python 3.12, pip). EROFS root disks loaded lazily by HTTP Range, verified chunk by chunk, cached
  in OPFS; `webpod-build` turns any OCI image into one (`images/README.md`).
- **Boot snapshots**: each image ships one for the release's engine, so a pod's first boot resumes
  it instead of booting Linux (`node`: a ready pod in 3.4 to 3.7 s in headless Chromium in the
  release smoke test; `base`: about 1 s to the agent on iOS Simulators).
- **Storage**: the data disk and caches in the origin's OPFS (IndexedDB where OPFS does not work),
  stored in chunks so the quota follows what the guest wrote; a shared `/workspace` (9P) the page
  reads and writes directly.
- **Networking**: guest HTTP(S) through the browser's `fetch()` with TLS interception by a per-pod
  CA the guest trusts, WebSockets, npm and PyPI without a proxy; a CORS proxy and an L4 relay
  for everything else, self-hosted (TCP and UDP) or on Cloudflare (`edge/cloudflare`, TCP only); routes and
  allow lists; a page LAN between pods; previews of guest servers in an iframe (`pod.net.expose`,
  HMR WebSockets included), `pod.fetch`, `pod.net.connect`.
- **Dev kit**: `@webpodjs/vite-plugin` (isolation headers, assets, `bootPod()`, a dev relay token
  signer) and `@webpodjs/react` (`PodProvider`, `PodTerminal`, `PodPreview`, `PodFileTree`,
  `useProcess`); examples `examples/mini-ide` and `examples/agent-sandbox`.

### Packages and assets

npm: `@webpodjs/sdk`, `@webpodjs/react`, `@webpodjs/vite-plugin`, `@webpodjs/fs-worker`,
`@webpodjs/net-worker`, `@webpodjs/abi` (Apache-2.0; the `@webpod` scope on npm belongs to another
project). Release assets: `webpod-engine-qemu-wasm-0.1.0.tar.zst`
(GPL-2.0), `webpod-image-{base,node,python}-0.1.0.tar.zst`, the npm tarballs, `release.json`,
`SHA256SUMS` (`docs/deploy.md`, "Release assets").

| Asset | Size |
|---|---|
| engine | 11.8 MB |
| image `base` (8.4 MiB root) | 14.6 MB |
| image `node` (167 MiB root, 60 MB packed for transport) | 130 MB |
| image `python` (51.6 MiB root) | 39 MB |

### Tested on

Linux, Playwright headless: Chromium 159, Firefox 159, WebKit 27.2 (end-to-end suite: 122 passed,
4 skipped). Safari 27.2 on macOS and iOS 18.6 / 26.0 in the Simulator: cold boot (1.7 to 2.4 s to a
shell), warm resume from a memory snapshot (0.5 to 0.7 s), first visit from a boot snapshot (0.9 to
1.2 s to the agent), guest networking, two pods on a page LAN. Details:.

### Known issues

- **Previews run on the app's origin.** `pod.net.expose` URLs and `<PodPreview>` are served by the
  preview service worker under the app's own origin, in an iframe without `sandbox`. A page the
  guest serves therefore runs with the app's privileges: it can script the app through
  `window.parent`, use its pods and tokens, and read or write its cookies, localStorage, IndexedDB
  and OPFS (which holds each pod's interception CA key). Do not preview untrusted code on an origin
  that holds anything sensitive; until previews get an origin of their own, deploy apps that preview
  untrusted code on a dedicated origin (`docs/deploy.md`, "Previews and isolation").
- **Guest egress is not filtered by destination.** The guest's HTTP and WebSocket traffic goes
  through the page's `fetch()` and `WebSocket`, so it can reach the app's own origin (readable,
  without cookies), `localhost` and the user's local network, with the app's `Origin`. For untrusted
  code use `mode: "none"` with explicit routes (`docs/deploy.md`, "Guest networking").
- **Long-running pods recompile code.** When the JIT cache is full, the engine evicts half of it
  and evicted code is compiled again when it next runs, so long varied workloads slow down over
  time. v0.1.0's engine compiles less eagerly (`jitThreshold` 4000 instead of 1500): busybox
  workloads stay flat for about 12 min in Chromium and Firefox, node workloads recompile about a
  fifth as much as before, but a node pod still spends about 4 % of its time compiling and
  `npm --version; npx --version; node --version` take 36 to 49 s together. Firefox limits
  executable memory per content process: no warning in a 12 min node workload with this engine;
  if it runs out, the engine falls back to smaller modules.
- **iOS 26: guest egress through `fetch()` gets slower in long sessions** (about +35 ms per round
  of a connection-churn soak, 0.5 s to 4.8 s in 15 min); inbound (`pod.fetch`, previews) stays
  flat, and iOS 18.6 is flat. Not yet understood.
- **Not yet verified on real devices**: DNS with fake IPs and HTTPS interception (the pod CA) were
  tested in desktop browsers only; iOS was tested in the Simulator.
- **Guest programs start slowly** under emulation (Chromium, Linux, 4 vCPUs): `node -e` takes
  about 8 to 9 s, and the first `fetch()` in a node process about 20 s more (later ones on the
  same connection 1 to 2 s); plan timeouts for that.
- **Writes reach the data disk when the guest flushes them**, every few seconds (ext4). A file
  written with `pod.fs.writeFile` (or in the guest) just before the page reloads or closes can be
  lost; run `sync` in the pod (`pod.exec("sync", [])`) after writes that must survive.
- **Safari and WebKit run the guest much slower** than Chromium and Firefox, and Safari freezes a
  background tab's JavaScript after about 7 s: the pod pauses until the tab is visible again.
- **Boot snapshots are bound to one engine build** and to bootPod's default configuration (1 GiB,
  2 GiB data disk, `/workspace`, networking). Anything else boots cold, which works but takes
  about 20 s; a data disk smaller than the snapshot's is reported as an `EIO` from the restore
  before the cold boot.
- Requests from the guest carry the browser's `User-Agent`, not the guest tool's, unless they go
  through the CORS proxy (`docs/deploy.md`, "Guest networking").
