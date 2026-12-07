# Tool packages: @webpodjs/tool-<name>

Native command-line tools built for wasm32-wasip1 from their upstream source, published to npm as
`@webpodjs/tool-<name>` and run by webpod's host mode (wpm installs them; the `webpod` field of their package.json is
the manifest its runner reads, docs/host-exec.md). Each tool is a directory here:

| Tool | Package | Commands | Upstream | License |
|---|---|---|---|---|
| ripgrep | `@webpodjs/tool-ripgrep` | `rg` | 16.0.0 (git tag) | Unlicense OR MIT, BSD-3-Clause WITH PCRE2-exception |
| jq | `@webpodjs/tool-jq` | `jq` | 1.8.2 (release tarball) | MIT, ICU, BSD-2-Clause |
| sqlite | `@webpodjs/tool-sqlite` | `sqlite3` | 3.54.1 (sqlite-autoconf) | public domain, Zlib |
| coreutils | `@webpodjs/tool-coreutils` | `ls`, `cat`, `sort`, `sha256sum`, ... (uutils, multicall) | 0.13.0 (git tag) | MIT |
| cpython | `@webpodjs/tool-cpython` | `python3.15`, `cpython` (CPython with zlib, bz2, lzma, sqlite3, decimal, ssl; abi "wasix-lite": subprocess, sockets; `python3` and `pip` are the Pyodide package's) | 3.15.2 (git tag) | PSF-2.0 and the libraries' |
| git | `@webpodjs/tool-git` | `git` (abi wasix-lite: local commands, hooks, aliases, stash, gc; http(s) remotes through a JS remote helper, local and ssh ones) | 2.56.1 (release tarball) | GPL-2.0-only and the libraries' |
| valkey | `@webpodjs/tool-valkey` | `valkey-server`, `valkey-cli` (also as `redis-server`, `redis-cli`) | 9.1.1 (valkey-wasm tag) | BSD-3-Clause, MIT |
| postgres | `@webpodjs/tool-postgres` | `postgres`, `initdb`, `psql`, `pg_isready` (PGlite) | 19.0 (PGlite 0.6.1, npm) | Apache-2.0 OR PostgreSQL |
| php | `@webpodjs/tool-php` | `php` (CLI, `php -S`), `composer` (abi "node": php-wasm) | 8.4.28 (php-wasm 3.1.67, npm) | GPL-2.0-or-later, PHP-3.01 and the libraries' |
| pyodide | `@webpodjs/tool-pyodide` | `python`, `python3`, `python3.14`, `pip`, `pip3`, `pip3.14` (Pyodide: CPython for emscripten, a node program, abi `node`; venv, pip) | 314.0.8 (npm's tarball) | MPL-2.0, PSF-2.0, MIT |
| duckdb | `@webpodjs/tool-duckdb` | `duckdb` (abi "node": DuckDB's CLI on duckdb-wasm) | 1.4.3 (duckdb-wasm 1.32.0, npm) | MIT and the libraries' |

```sh
scripts/tools/build.sh <tool> <out> [--native] # <out>/webpodjs-tool-<name>-<version>.tgz, <out>/SHA256SUMS
node scripts/tools/common/test.mjs <tool> <out> # its test.json: the packed tarball's wasm against the native build (--native)
```

## A tool's directory

- `tool.json`: the package's name (`@webpodjs/tool-<name>`), the upstream version and the recipe's revision (the
  package's version is `<version>-wp.<revision>`), the upstream source (a git tag and its commit, or a tarball and its
  sha256), what it bundles, its license (SPDX), how it differs from upstream's builds (`notes`, into its README) and
  the manifest (`webpod`: abi, commands, needs, shadow; wpm's, docs/host-exec.md "Tools (wpm)"), and `testRunner:
  "wasmtime"` when node's own WASI cannot run the wasm (it crashes on some of CPython's work) for the native tests.
- `build.sh`: sourced by `build.sh` with the toolchain set up (`common/toolchain.sh`; none for a package whose tool.json
  says `"toolchain": "none"`: upstream's files as they are, with webpod's runtime from `src/`): it fetches the source (checked
  against the pinned commit or sha256), builds it and puts the package's files in `$PKG`: `bin/*.wasm` and
  `licenses/` (upstream's license files, the bundled libraries', and for Rust tools `THIRD-PARTY.md`, the linked crates
  and their license texts, `common/rust-notice.mjs`). With `--native` it also builds the same source for this machine
  into `$NATIVE` (the tests' reference).
- `*.patch`: what the WASI build needs that upstream does not have, each named in the tool's notes.
- `test.json`: the cases (`common/case.mjs`): files, a command, its stdin, commands to run before it, the environment
  (`env`, the spec's and the case's; `${dir}` is the case's directory, `${tests}` the tests' own); each is run by the
  wasm (a node program's main, as wpm's runner runs it) and by the native build and must give the same exit code and
  output. A command with a `/` is a file a case made (a virtual environment's `bin/python`), run as it is in both.
  `verify`: commands of the native build run afterwards in both work directories, which must succeed and print the
  same (git fsck of the repository the wasm wrote). `hostOnly`: a case only host mode can give as natively (its host
  processes with the wasm: their locks), run by `--project`'s harness only. A tool of abi `wasix-lite` (git) runs on
  host mode's runner only (node's WASI has no `wasix_32v1`): `test.mjs` runs its cases on the native build alone, and
  `--project` compares the wasm with it, with each mode's own build running the verify commands (`case.mjs --verify`).
  `hostTlsServer`: a case whose wasm does TLS with the case's own server (an https `serve` of node): host mode's
  harness leaves it out, a host node's https server taking plaintext alone there (TLS ends at the page or the relay),
  so the wasm's own handshake with it fails (curl's, CPython's ssl); their TLS is the pod's e2e (`curl-pod`).
  `threads`: a case of a threads build (below), whose wasm imports wasi-threads' `thread-spawn`: left out for a
  build without.
- `build.sh` calls `source_offer` where its wasm's part ends (before `--native`'s): what it fetched until then is the
  package's complete source (Releasing, below).

`common/pack.mjs` writes the package.json, README.md and SOURCES.md (the sources, the recipe at webpod's commit, the
toolchain, each wasm's sha256) and runs npm pack. Our packages have no npm dependencies.

## Python (Pyodide)

`pyodide/` is the one package of a prebuilt runtime: Pyodide's npm release (CPython 3.14.2 for emscripten) as it is,
with webpod's runtime in `src/`, run as a node program (abi `node`; in host mode a host process, whose files and
ports are the pod's).

- `bin/python.mjs` (`lib/runtime.mjs`): loads Pyodide with the files at their own paths (NODEFS) and runs CPython's own
  main (Pyodide's `run_main`: -c, -m, scripts, stdin, -i, the REPL, its tracebacks and exit codes); node's signals to
  the program's handlers; outside host mode node 22 runs it again with `--experimental-wasm-jspi` (stack switching:
  asyncio.run, time.sleep, the servers' loops). `lib/webpod_py/setup.py` runs before the program: the environment's
  site-packages, the streams' buffering, `compat.py` (what Pyodide lacks) and the import hooks.
- `python -m venv` is CPython's venv module (`lib/stdlib/venv`, from the tag) with node launchers for `bin/python` and
  `bin/pip`; `pip` (`lib/webpod_py/pip.py`) resolves with micropip and installs as pip does into the environment it
  runs in, `--target`, `--prefix`, else `~/.local`: PyPI's wheels and the packages of Pyodide's lock as their wheels
  from Pyodide's CDN (sha256 of the lock), console scripts as node launchers, a cache by sha256.
- Servers: asyncio's on node:net (`nodeloop.py`: uvicorn, FastAPI, aiohttp, websockets), WSGI's on node's http server
  (`wsgi.py`, `hooks.py`: werkzeug, Django's runserver, wsgiref, waitress, gunicorn), their reloaders a node
  supervisor (`lib/reload.mjs`) that keeps the port while the program starts again.
- `test.json` compares it with python-build-standalone's CPython 3.14.2 (`--native`), its pip included; a case's
  `serve` runs a server, `prepare` its virtual environment.

## Haskell (pandoc)

- `common/toolchain.sh`'s `setup_ghc_wasm`: GHC's WebAssembly backend as ghc-wasm-meta sets it up, from its bindists
  (GHC 9.14 for wasm32-wasi, the wasi-sdk and libffi it is built with, a static node for Template Haskell's splices,
  binaryen) and cabal-install, each sha256-pinned, installed once into `$TOOLS_CACHE` (about 3.3 GB);
  `wasm32_wasi_cabal` runs cabal with its GHC. x86_64 Linux only.
- A Haskell tool's dependencies are its build plan's, fixed in its directory: `hackage.txt` (each Hackage package's
  version, its sdist's sha256 and the revision of its.cabal the plan took, made by `hackage.py` from a plan and
  Hackage's index) becomes a local no-index repository, cabal's only one: the build needs no index and no network for
  cabal, and the source has every sdist. The build tools packages run (alex, happy) are the plan's, built for
  wasm32-wasi first and run on node's WASI (`pandoc/wasm-run.mjs`); `-fobject-determinism` keeps GHC's objects the same
  from build to build.
- `tool.json`'s `ghc: true` gives package.json and SOURCES.md the GHC toolchain. pandoc's build takes about 20 minutes
  on 4 cores and 3 GB of its work directory beside the toolchain.

## What every build shares

- **wasi-sdk** (34.0, the release's linux tarball, sha256-pinned) for C, **Rust** (1.100.1 from rustup, target
  wasm32-wasip1) for Rust tools, and **wasmtime** (51.0.0, sha256-pinned) where a build runs its own wasm (CPython's,
  which also needs a python3 >= 3.11 to drive it); downloads are cached in `$TOOLS_CACHE` (`~/.cache/webpod-tools`) and
  checked at every use.
- **`common/crt-cwd.c`**, linked into every program: WASI preview 1 has no working directory (wasi-libc starts in
  "/"), so the program changes to `$PWD`, which the runner sets, before `main` (manifest `cwd: "chdir"`).
- **`common/webpod-posix.c`**: what wasi-libc lacks that the tools call, answered as a system that cannot do it
  (`system()` fails with ENOSYS: a script must see that its command did not run). A program that calls more of POSIX
  (git) is built with `$WEBPOD_POSIX_CFLAGS`, the declarations of `common/include/` (webpod-posix.h, pwd.h, grp.h,
  sys/wait.h, termios.h), and gets `webpod-posix-ext.c` and `webpod-posix-sig.c` from the same library: one user
  (root, `HOME`), temporary files, its own signals; fork, exec, kill of others, timers and terminals fail; chdir to
  the real path (wasi-libc keeps `..` in getcwd).
- **`common/webpod-wasix-*.c`** (`libwebpod-wasix.a`, `$WEBPOD_WASIX_LIBS`): for a program of wasix-lite (host-exec's
  runner of WASIX's `wasix_32v1` subset, docs/design/wasix-lite.md), what WASI preview 1 lacks on its imports:
  `dup`, `dup2`, `dup3`, `pipe`, `pipe2`, `fcntl`'s fd flags and `F_DUPFD`; `getpid`, `getppid`, `getuid` and the
  other ids (root's), a `chdir` the runner follows; `signal`, `sigaction`, `sigprocmask`, `pthread_sigmask`, `raise`,
  `kill`, `alarm`, `setitimer` (the runner calls the export `__wasm_signal`); `poll` (a pipe without a reader is
  POLLOUT | POLLERR) and sleeping (EINTR) as Linux;
  `posix_spawn`, `posix_spawnp` (the child starts in `getcwd()`; its file actions; what is ignored stays ignored),
  `waitpid`, `wait`, `system` and `popen` (`/bin/sh -c`: the guest's shell) on the runner's spawn route;
  `socket`, `bind`, `listen`, `accept`, `accept4`, `connect`, `send`, `recv`, `sendto`, `recvfrom`, `shutdown`,
  `getsockname`, `getpeername`, `setsockopt`, `getsockopt` (TCP and UDP over the net Worker, AF_UNIX between host
  processes; SIGPIPE unless MSG_NOSIGNAL) and `getaddrinfo`, `freeaddrinfo`, `gai_strerror`, `getnameinfo` (musl's:
  /etc/hosts, then the runner's resolve; names of addresses from /etc/hosts alone); `stat`, `lstat` and `fstat`'s
  mode bits and `access`'s `X_OK` (root's: a file with an x bit) where host mode's runner gives them, in preview 1's
  filestat, which has no mode: the u32 at offset 20, in the padding after `filetype`, is `0x80000000 | (st_mode &
  07777)` (host mode's own extension, not WASIX's; 0 from another runner, Wasmer's or node's, which leaves
  wasi-libc's answers: no mode bits, `X_OK` granted); `mmap`, `munmap`, `mprotect` and `msync` (wasi-libc's emulation,
  a copy in the heap, with `msync`, and a shared writable mapping's writes written back to its file by `msync` and
  `munmap`: not at once; a program includes `sys/mman.h` with `_WASI_EMULATED_MMAN` defined). Built with `$WEBPOD_WASIX_CFLAGS`
  (`common/wasix-include/`: wasi-libc's headers with what its wasip1 target leaves out: spawn.h, sys/wait.h, popen,
  netdb.h, the socket functions and options; sigset_t as musl's, a nonzero O_CLOEXEC, sockaddr_un's path) and linked
  before `$WEBPOD_POSIX` and `$WASI_LIBS`, whose answers for these it replaces.
  `packages/host-exec/test/fixtures/wxprobe` is its test program.
- **Threads** (wasix-lite's step 4, docs/design/wasix-lite.md §2.4): `$WASI_CC_THREADS` (wasm32-wasip1-threads, `-pthread`:
  wasi-libc's pthread on wasi-threads' `wasi.thread-spawn`) and `$WASI_THREADS_LDFLAGS` (the memory imported, shared
  and exported, at most 1 GiB: a tool that needs more gives its own `-Wl,--max-memory` after), and `setup_common_threads`
  (after `setup_common`): `$CRT_CWD_THREADS`, `$WEBPOD_POSIX_THREADS`, `$WEBPOD_WASIX_THREADS` and
  `$WEBPOD_WASIX_THREADS_LIBS`, the same sources built for it (a shared memory takes no object without atomics), with
  `_REENTRANT`'s state: the dispositions, the timer, popen's children, mmap's mappings and the cwd under locks; the
  signal mask, the signals held and `h_errno` a thread's, and a new thread's mask its creator's
  (`common/webpod-wasix-thread.c`, `-Wl,--wrap=pthread_create`). The single-threaded objects are what they were.
  wasi-libc's threads have no `pthread_exit` (no unwinding without Wasm exceptions): a thread ends by returning. Its
  futex waits are in slices of 100 ms, between two a `sched_yield` where the runner gives the thread its signals, and a
  wait in which a handler ran answers EINTR (`sem_wait`'s), as on Linux; wasix-include's `<unistd.h>` says
  `_POSIX_SEMAPHORES`, which wasi-libc's leaves out, so that what looks for it (CPython's locks) waits on semaphores
  (docs/design/wasix-lite.md §2.4). CPython is the threads build.
- The build tree's paths are kept out of the output (`-ffile-prefix-map`, `--remap-path-prefix`): two builds of a
  recipe give the same wasm.

## Releasing

A version once published cannot be replaced: a change of the recipe is a new revision (`-wp.<n+1>`), an upstream
update a new version (`-wp.1`). `.github/workflows/tools.yml` builds and tests every tool (by hand, or on a change of
`scripts/tools/`) and keeps the tarballs as the run's artifact; publishing is by hand,
`npm publish <tarball> --access public --tag latest` for each (`-wp.<n>` is a prerelease to npm, so the tag is needed).

Every package's complete source is in the tool sources repository, https://github.com/mirrorange/webpod-tool-sources,
at `<name>/<version>/` (where `webpod.source` and SOURCES.md link): in `upstream/` what the recipe fetched before its
`source_offer` (`fetch`, `unpack`: as fetched, sha256-checked; a `fetch_git` tag as its git archive; not the
toolchains), the recipe (scripts/tools' build.sh and README.md, common/ and the tool's directory, with its patches)
and the package's SOURCES.md. The build makes it, `<out>/sources/webpodjs-tool-<name>-<version>-source.tar`
(common/toolchain.sh's `source_tar`: an upstream file over 100 MiB, GitHub's limit for a repository's file, is in
parts of 95 MiB, `<file>.part-00`, `-01`,..., with `<file>.sha256`: `cat <file>.part-* > <file>`; any other file
over it fails the build), and `TOOLS_CACHE=<its upstream/> scripts/tools/build.sh <name> <out>` builds the same wasm from it again (a git
tag is cloned again: its archive is that tree). The workflow keeps it in the run's artifact with the package; it is
committed to the repository before the package is published, and stays there as long as that version is on npm. GPL
software (git, php, pandoc,...) is only ever a package of its own, downloaded at run time, never part of webpod's
Apache-2.0 packages; its SOURCES.md says where its complete corresponding source is.

### Publishing

The packages that go to npm are built at the develop commit that has them, not taken from the tasks that reviewed
them (the tarball has the commit it was built at):

1. Build every tool there: `.github/workflows/tools.yml` (its run's artifact), or `scripts/tools/build.sh <name> <out>`
   for each, then `sha256sum webpodjs-tool-*.tgz > SHA256SUMS`.
2. Compare each with the one its task reviewed: `node scripts/tools/content-digest.mjs <tgz>...` gives a digest of the
   package's files with the webpod commit taken out (package.json's `build.webpod`, which `build.script` and
   SOURCES.md repeat); a recipe unchanged since gives the same one. `--files` lists each file's sha256, to see what
   differs when one does not.
3. Put each package's sources in the sources repository (`https://github.com/mirrorange/webpod-tool-sources`), in
   `<name>/<version>/` (`<version>` the package's, `-wp.<n>` included): its `webpod.source` names that directory.
4. `scripts/tools/publish.sh --dry-run SHA256SUMS <tgz>...`, then without `--dry-run` (`--otp <code>` with npm's
   two-factor authentication), logged in to npm as a publisher of `@webpodjs` (`npm whoami`; the script reads no
   token). It checks every tarball before it publishes any: its sha256 (its line in SHA256SUMS), its name and version
   (`@webpodjs/tool-*`, the file's), its webpod manifest, no install scripts, its directory in the sources repository
   (a partial clone, `TOOL_SOURCES_REPO` for another) and `webpod.source` naming it. Then each that npm has not got at
   its version is published (`--access public --tag latest`) and npm's `dist.shasum` and `dist.integrity` checked
   against the tarball; a version npm has with another tarball stops it, one with the same is skipped.

## Later

- Sockets and threads for WASI programs (wasix-lite's third and fourth steps, docs/design/wasix-lite.md): git://
  remotes, and a sideband for git's local and ssh remotes (their server's messages as "remote: ", protocol v2).
