# Changelog

All packages, the engine and the built-in images share one version (`docs/release.md`). A
release's notes on GitHub are its section here (`scripts/release/changelog.mjs`); `git log` has
every commit.

## Unreleased

### Changed

- **The built-in images, the sites and the examples are repositories of their own**:
  [webpod-images](https://github.com/webpodjs/webpod-images) (`images/`: the image definitions and `build.sh`, built
  in its CI; each version's images with their boot snapshots, npm's tree for host processes and `images.json` are its
  release `vX.Y.Z`, built for this repository's release of the same version, whose engine they are bound to),
  [webpod-exec](https://github.com/webpodjs/webpod-exec) and [webpod-sandbox](https://github.com/webpodjs/webpod-sandbox)
  (`deploy/webpodexec-top`, `deploy/webpodsandbox-top`) and [webpod-examples](https://github.com/webpodjs/webpod-examples)
  (`examples/` and `deploy/webpod-top`, on the npm packages). The sites deploy with Cloudflare Workers Builds and have
  Deploy to Cloudflare buttons. This repository's release has the engine and the packages (`release.json` without
  images); `scripts/release/build-assets.sh` has no images step, and npm publishing is `publish.yml`, by hand after
  the sites are deployed (`docs/release.md`). `scripts/release/gate-linux.sh` takes the images' release in its assets
  directory (`SHA256SUMS.images`) and the sites' checkouts from `WEBPOD_SANDBOX` and `WEBPOD_EXEC`.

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

[Showing lines 1-541 of 2586 (50.0KB limit). Use offset=542 to continue.]