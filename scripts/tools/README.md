# Tool packages: @webpodjs/tool-<name>

Native command-line tools built for wasm32-wasip1 from their upstream source, published to npm as
`@webpodjs/tool-<name>` and run by webpod's host mode (wpm installs them; the `webpod` field of their package.json is
the manifest its runner reads, docs/host-exec.md). Each tool is a directory here:

| Tool | Package | Commands | Upstream | License |
|---|---|---|---|---|
| ripgrep | `@webpodjs/tool-ripgrep` | `rg` | 16.0.0 (git tag) | Unlicense OR MIT |
| jq | `@webpodjs/tool-jq` | `jq` | 1.8.2 (release tarball) | MIT, ICU, BSD-2-Clause |
| sqlite | `@webpodjs/tool-sqlite` | `sqlite3` | 3.54.1 (sqlite-autoconf) | public domain, Zlib |
| coreutils | `@webpodjs/tool-coreutils` | `ls`, `cat`, `sort`, `sha256sum`, ... (uutils, multicall) | 0.13.0 (git tag) | MIT |
| cpython | `@webpodjs/tool-cpython` | `python3.15`, `cpython` (CPython with zlib, bz2, lzma, sqlite3, decimal; `python3` and `pip` are the Pyodide package's) | 3.15.2 (git tag) | PSF-2.0 and the libraries' |
| git | `@webpodjs/tool-git` | `git` (local commands; no processes, so no remotes, hooks or editors) | 2.56.1 (release tarball) | GPL-2.0-only and the libraries' |
| valkey | `@webpodjs/tool-valkey` | `valkey-server`, `valkey-cli` (also as `redis-server`, `redis-cli`) | 9.1.1 (valkey-wasm tag) | BSD-3-Clause, MIT |
| postgres | `@webpodjs/tool-postgres` | `postgres`, `initdb`, `psql`, `pg_isready` (PGlite) | 19.0 (PGlite 0.6.1, npm) | Apache-2.0 OR PostgreSQL |
| php | `@webpodjs/tool-php` | `php` (CLI, `php -S`), `composer` (abi "node": php-wasm) | 8.4.28 (php-wasm 3.1.67, npm) | GPL-2.0-or-later, PHP-3.01 and the libraries' |

```sh
scripts/tools/build.sh <tool> <out> [--native]   # <out>/webpodjs-tool-<name>-<version>.tgz, <out>/SHA256SUMS
node scripts/tools/common/test.mjs <tool> <out>  # its test.json: the packed tarball's wasm against the native build (--native)
```

## A tool's directory

- `tool.json`: the package's name (`@webpodjs/tool-<name>`), the upstream version and the recipe's revision (the
  package's version is `<version>-wp.<revision>`), the upstream source (a git tag and its commit, or a tarball and its
  sha256), what it bundles, its license (SPDX), how it differs from upstream's builds (`notes`, into its README) and
  the manifest (`webpod`: abi, commands, needs, shadow; wpm's, docs/host-exec.md "Tools (wpm)"), and `testRunner:
  "wasmtime"` when node's own WASI cannot run the wasm (it crashes on some of CPython's work) for the native tests.
- `build.sh`: sourced by `build.sh` with the toolchain set up (`common/toolchain.sh`): it fetches the source (checked
  against the pinned commit or sha256), builds it and puts the package's files in `$PKG`: `bin/*.wasm` and
  `licenses/` (upstream's license files, the bundled libraries', and for Rust tools `THIRD-PARTY.md`, the linked crates
  and their license texts, `common/rust-notice.mjs`). With `--native` it also builds the same source for this machine
  into `$NATIVE` (the tests' reference).
- `*.patch`: what the WASI build needs that upstream does not have, each named in the tool's notes.
- `test.json`: the cases (`common/case.mjs`): files, a command, its stdin, commands to run before it, the environment
  (`env`, the spec's and the case's; `${dir}` is the case's directory); each is run by the wasm and by the native build
  and must give the same exit code and output. `verify`: commands of the native build run afterwards in both work
  directories, which must succeed and print the same (git fsck of the repository the wasm wrote).
- For GPL software, `build.sh` calls `source_offer` with the upstream tarballs it unpacked: the package's complete
  source next to it (Releasing, below).

`common/pack.mjs` writes the package.json, README.md and SOURCES.md (the sources, the recipe at webpod's commit, the
toolchain, each wasm's sha256) and runs npm pack. Our packages have no npm dependencies.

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
  sys/wait.h, termios.h), and gets `webpod-posix-ext.c` from the same library: one user (root, `HOME`), temporary
  files, its own signals; fork, exec, kill of others, timers and terminals fail; chdir to the real path (wasi-libc
  keeps `..` in getcwd).
- The build tree's paths are kept out of the output (`-ffile-prefix-map`, `--remap-path-prefix`): two builds of a
  recipe give the same wasm.

## Releasing

A version once published cannot be replaced: a change of the recipe is a new revision (`-wp.<n+1>`), an upstream
update a new version (`-wp.1`). `.github/workflows/tools.yml` builds and tests every tool (by hand, or on a change of
`scripts/tools/`) and keeps the tarballs as the run's artifact; publishing is by hand,
`npm publish <tarball> --access public --tag latest` for each (`-wp.<n>` is a prerelease to npm, so the tag is needed).

GPL software (git, pandoc, ...) is only ever a package of its own, downloaded at run time, with its complete source
(SOURCES.md, `webpod.source`), never part of webpod's Apache-2.0 packages. Its build.sh calls `source_offer`
(common/toolchain.sh) with the upstream tarballs it unpacked: `<out>/sources/webpodjs-tool-<name>-<version>-source.tar`
has them (as fetched, sha256-checked) and the recipe (scripts/tools' build.sh, common/ and the tool's directory, with
its patches); `TOOLS_CACHE=<its upstream/> scripts/tools/build.sh <name> <out>` rebuilds the same wasm from it. The
workflow keeps it in the run's artifact with the package, and publishing the package publishes it too: the tar is
attached to a release of webpod's GitHub repository (`tools/<name>-<version>`), kept as long as that version is on npm.

## Later

- Processes for WASI programs: wasix-lite's `proc_spawn` and `fd_pipe` (R3-B §3.2) would let git's start_command run
  what it cannot now (remotes, hooks, editors, credential helpers, stash, gc); until then those fail as git reports
  them, and the commands that always need them go to the guest's own git (`guestRun: "path"`), when it has one.
