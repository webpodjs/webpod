# Tool packages and wpm

[English](tools.md) | [简体中文](tools.zh-CN.md)

From 0.3.0 WebPod runs command-line tools built for WebAssembly in its pods: ripgrep, jq, SQLite's shell, coreutils, git, curl, CPython, Python with pip (Pyodide), PostgreSQL, Valkey, PHP with Composer, DuckDB and (from 0.3.1) pandoc. Each is an npm package, `@webpodjs/tool-<name>`. `wpm`, which the `node` and `node-fast` images carry, installs them and puts their commands on `PATH`; with host mode they run in the page's own JavaScript engine instead of the pod's emulated CPU.

This page is for app authors and for anyone who types commands in a pod. How it works inside is in `docs/host-exec.md` ("Tools (wpm)"); how a package is built and released is in webpod-tools' `scripts/tools/README.md` (https://github.com/webpodjs/webpod-tools).

## What a tool package is

- An npm package `@webpodjs/tool-<name>`: the program, either built from its upstream source for `wasm32-wasip1` (ripgrep, jq, sqlite3, coreutils, git, CPython) or an upstream WebAssembly build with a node program around it (Pyodide, PGlite, valkey-wasm, php-wasm, duckdb-wasm); its licenses (`licenses/`), `SOURCES.md`, and in its `package.json` a `webpod` field, the manifest: its commands and what they need.
- `wpm install <name>` unpacks it into `$HOME/.webpod/pkgs/` and writes a launcher for each command into `$HOME/.webpod/bin/`, which the images' `PATH` has before their own programs. The launcher, a small node script, decides where the program runs:
  - **On the host** (host mode, `hostExec: { node: true }`): a WebAssembly program on a light WASI Worker of the page (about 4 MB, 25 to 50 ms to start, its compiled module shared by the page's processes), a node program as a host node process. Either has the pod's files, network and ports.
  - **In the guest** (no host mode, or something the host cannot give it): the image's own program of that name if there is one (`apk add git`), else what the package's manifest says: the guest's node runs the same wasm, or the command exits 127 or 126 ("Where a command runs").
- Tools need 0.3.0's `node` or `node-fast` image (`/usr/local/bin/wpm`), or a host-only pod (`guest: false`, from 0.6.0) with a home share. `base` and `python` have no wpm, nor do 0.2.x's images.

Where a tool runs, by who starts it:

| | Started in the guest: a terminal, a shell script | Started by the app: `pod.spawn("rg", ...)` | Started by a host process: an npm script, `execSync` |
|---|---|---|---|
| `node-fast` with `hostExec: { node: true }` | host (the node shim hands the launcher to the host, which starts its program on the WASI runner) | host (the SDK finds the launcher on `PATH` as the guest would: `docs/host-exec.md`, "From the app"; `runner` is `"host"`) | host |
| `node-fast` without `hostExec` | guest | guest | (there are none) |
| `node`, with or without `hostExec` | guest | guest | guest |
| a host-only pod (`guest: false`) | (there is none) | host | host |

The `node` image does not share `$HOME` with host processes (it is read-only to them): wpm, `pod.tools`'s and the shell's, runs itself in the guest there, its tools are in the guest's `/root/.webpod`, and they run in the guest even when a host process starts them, as without host mode. For tools on the host, use `node-fast` with host mode.

## Quick start

In a pod's terminal:

```sh
wpm install jq rg sqlite3 # @webpodjs/tool-jq, tool-ripgrep, tool-sqlite: their latest versions
jq -r .version package.json
rg -n TODO src
wpm list
```

From the app, with the Vite plugin (or `Pod.boot` with the same options):

```js
import { bootPod } from "virtual:webpod";

const pod = await bootPod({ image: "node-fast", hostExec: { node: true } });
await pod.tools.install(["jq", "rg"]);
const r = await pod.exec("jq", ["-r", ".version", "package.json"], { cwd: "/workspace/app" });
```

Pinned in a project, so that everyone runs the same versions:

```sh
cd /workspace/app
wpm install --save jq git # installs them and pins them in .webpod/tools.json: commit it
wpm install # in another pod: what .webpod/tools.json pins
```

## wpm

```
wpm install [<spec>...] [--save] [--force] [--shadow] [--commands a,b] [--integrity sha512-...] [--quiet]
wpm install --lazy '<json>'
wpm list
wpm remove <name | command | name@version>...
wpm which <command>
wpm repair <name@version>
```

`--json`, with any of them, prints one line of JSON: `{ "<command>": ... }`, or `{ "error": { "message": ... } }` and exit code 1.

| Spec | Installs |
|---|---|
| `git`, `jq`, `postgres`, ... | `@webpodjs/tool-git`, ...: the version the nearest `.webpod/tools.json` pins, else the `latest` dist-tag |
| `rg`, `sqlite3` | `@webpodjs/tool-ripgrep`, `@webpodjs/tool-sqlite` (a command's name for its package) |
| `git@2.56.1-wp.1`, `git@latest` | that version, or dist-tag (where the project pins another too) |
| `@scope/name`, `npm:name` | another npm package with a `webpod` manifest, as it is |
| `pandoc-wasm`, `@yowasp/clang` | packages without a manifest that wpm has a recipe for |
| `./tool.tgz` | a tarball |
| (none) | what the nearest `.webpod/tools.json` pins |

| Option | |
|---|---|
| `--save`, `-S` | pin what was installed (version and integrity) in the nearest `.webpod/tools.json`, else `./.webpod/tools.json` |
| `--commands a,b` | launchers for these of its commands only |
| `--shadow` | its commands that come after the image's programs (coreutils') go before them too |
| `--force`, `-f` | take a command that another package has (refused otherwise); download it again |
| `--integrity sha512-...` | the tarball must have this sha512 (one spec) |
| `--quiet`, `-q` | print nothing |

- A version is `<upstream version>-wp.<n>`: `n` is webpod's revision of the build. A new recipe of the same upstream version is the next `-wp.<n>`; a published version never changes.
- Several versions of a package can be installed. The last one installed is its commands' default, and a project can pin another (".webpod/tools.json"). `wpm remove git@2.56.1-wp.1` removes one version, `wpm remove git` (or a command's name) all of them; a command goes back to another installed version when there is one.
- `wpm list` shows each package with its commands (`(after the image's)` for coreutils'), `(not downloaded yet)` for one registered for its first use, `(not the default)`, its license and its source. `wpm which git` says what `git` runs in this directory: its launcher (`/root/.webpod/bin/git`, what to run), the package, the version, the abi and the file the launcher runs (a `.wasm` or a node program: not one to run itself; the guest's shell takes a `.wasm` for a script), and the `.webpod/tools.json` that pins it.
- `node`, `npm`, `npx`, `corepack`, `pnpm`, `pnpx`, `yarn`, `wpm`, `sh`, `bash`, `dash`, `ash` and `env` are never a tool's command.
- wpm downloads from `npm_config_registry` (npm's registry by default) through the pod's network, as `npm install` does, checks each tarball's sha512 and runs no package script.
- What runs is as wpm installed it. wpm records each file of a package, its size and sha512, as it installs it (`.wpm-files.json` in the package). A launcher checks its program's file against the record at every run (its size) and every file once per boot (size and sha512), and again when the program's file changed size. A package whose files do not match, as one whose install was cut off when the page went, is downloaded again before it runs, with one line on stderr: `wpm: @webpodjs/tool-git@2.56.1-wp.2: bin/git.wasm is not as installed: downloading the package again`. Without the network it exits 69 and says why. `wpm repair <name@version>` does the same by hand. A package installed before 0.4.4 has no record and is not checked; `wpm install --force` installs it again with one. An install's launchers and its entry in `state.json` are made durable (fsync) before wpm records it, so a page gone right after the install still has the command at the next boot.

## On first use

Tools can be registered before they are downloaded: their launchers only, each package downloaded the first time one of its commands runs and checked against the integrity it was registered with.

```js
const pod = await bootPod({
  image: "node-fast",
  hostExec: { node: true },
  tools: [
    {
      name: "@webpodjs/tool-jq",
      version: "1.8.2-wp.1",
      integrity: "sha512-fv1jyeS0H+fuMM+An6QWiz5U1j3EDKPz1VNgR7W3ZRWaMZ49DJq+TeFyxhAXJom712clKL+kKYdS1oYb2pVbKQ==",
      commands: ["jq"],
    },
  ],
});
```

- `Pod.boot({ tools })` and `bootPod({ tools })` register them once the pod is up (`pod.tools.register`, which is `wpm install --lazy`). An image can name tools too (its build.json's `tools`, "An image's tools"), which `bootPod` passes unless its own `tools` replaces them. `wpm install --json <spec>` prints entries of this form; `npm view @webpodjs/tool-jq dist.integrity` prints the integrity.
- The first run waits for the download, without a word about it (jq's is 0.5 MB, DuckDB's 11 MB: "Packages"). Without the network it exits 69: `jq: @webpodjs/tool-jq@1.8.2-wp.1 is not downloaded yet, and downloading it failed (it needs the network): ...`. An app that must work offline downloads them while it can: `await pod.tools.install(tools)`.
- A process that a sandbox confines (landlock-run's layers, as DeepSeek Harness's `workspace-write`: [host-exec.md](host-exec.md), "landlock-run") runs registered tools as well: their download is the pod's, not under its layers, and the process itself still cannot write `$HOME/.webpod`. A package that only a project pins is downloaded under its layers, as any write of the process's.
- A registered command goes before the image's programs, unless its entry's `low` lists it (`ToolLock.low`: coreutils' commands, which come after the image's, as `wpm install --json coreutils` prints its entry).
- A version that a project pins with its integrity is downloaded on its first run in the same way.
- Nothing else installs itself: a command no package registered is not a tool's (the shell says `not found`, or the image's program runs).

## A project's tools: .webpod/tools.json

```json
{
  "tools": {
    "jq": { "version": "1.8.2-wp.1", "integrity": "sha512-fv1jyeS0H+fuMM+An6QWiz5U1j3EDKPz1VNgR7W3ZRWaMZ49DJq+TeFyxhAXJom712clKL+kKYdS1oYb2pVbKQ==" },
    "git": "2.56.1-wp.1"
  }
}
```

- It holds for commands run in the directory that has the `.webpod/` and below it: the nearest one from the working directory up.
- A key is a spec's name (`jq`, `rg`, `@webpodjs/tool-jq`, `npm:<name>`), a value a version or `{ version, integrity }` (what `--save` writes).
- A pinned command runs the pinned version, whichever version is the default. When that version is not installed it is downloaded on its first run if the pin has its integrity, else the command exits 127: `jq: @webpodjs/tool-jq@1.8.2-wp.1 is not installed (/workspace/app/.webpod/tools.json pins it); run wpm install`. `wpm install` with no spec installs all that the file pins, `wpm install jq` the version it pins of jq (`jq@latest`: the registry's latest).
- A pin chooses among the versions of the package whose launcher runs: some version of it must be installed or registered (the launcher), and a pin cannot make a command another package's.
- Commit `.webpod/tools.json` (and `.webpod/host-exec.json`, host mode's fallback table); leave `/workspace/.webpod/cache/`, host mode's caches, out. The tools themselves are in `$HOME/.webpod`, not in the project.

## Files and PATH

| Path | |
|---|---|
| `$HOME/.webpod/pkgs/<name>@<version>/` | an installed package (with the origin's tool store, below: a link to its entry there) |
| `$HOME/.webpod/pkgs/<name>@<version>/.wpm-files.json` | its files as installed, each one's size and sha512 ("wpm", above) |
| `$HOME/.webpod/bin/<command>` | its commands' launchers |
| `$HOME/.webpod/bin-low/<command>` | the launchers of commands that come after the image's programs (coreutils') |
| `$HOME/.webpod/state.json` | what is installed and registered, and each command's default version |

- `PATH` in the `node` and `node-fast` images, and host processes' default: `/usr/local/sbin:/root/.webpod/bin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/root/.webpod/bin-low`. An installed `git` or `sqlite3` is the one that runs, not the image's; coreutils' `ls` or `sort` is not, the image's (busybox's) is, unless coreutils was installed with `--shadow`.
- A login shell (`sh -l`: webpod.top's terminal, `<PodTerminal command="sh" args={["-l"]} />`) reads `/etc/profile`, which sets `PATH` anew; the images' `/etc/profile.d/webpod.sh` puts the two directories back, as above. On 0.3.0 such a shell had neither, and no `HOME` either: `export HOME=/root PATH="/root/.webpod/bin:$PATH:/root/.webpod/bin-low"` in it, or, for an app's terminal, `<PodTerminal command="sh" env={{ HOME: "/root" }} />` (no login shell: the image's `PATH`).
- `WPM_HOME` replaces `$HOME/.webpod`.
- With `node-fast` and `hostExec`, `$HOME` is a host share kept in OPFS for each pod: the guest and host processes see the same tools, and they stay with the pod across reloads. The same pod booted without `hostExec` has another `/root` (its data disk), and other tools.
- **The origin's tool store** (from 0.6's `node-fast`, and host-only pods): a package is kept once in the origin, for every pod, at `/run/webpod/tools/<hex>/` (the hex of its tarball's sha512), and a pod's `$HOME/.webpod/pkgs/<name>@<version>` is a link there. The first pod downloads it; the next pods' installs of the same version download it again only to check it (the store does not keep tarballs), and their `$HOME` holds none of its files. The store takes the packages that need nothing of wpm's own (a webpod manifest of their own, no dependencies: all of webpod-tools'); others, and pods of images without the store, go into `$HOME/.webpod/pkgs/` as before. When the origin's storage is nearly full the store gives back the packages no tab uses, least recently used first, and a pod whose package went installs it again on its next run (exit 69 without the network). `wpm remove` removes the link, not the store's copy. `Pod.listSharedStorage` lists the store's packages and `Pod.deleteSharedStorage` deletes them ([User Guide](guide.md), "Listing and Deleting Pods"); `Pod.deleteStorage` leaves them. An ephemeral pod with `cache: false` has no store. Design: [design/tool-store.md](design/tool-store.md).
- Removing `$HOME/.webpod` removes them all.

## From the app: pod.tools

```ts
pod.tools.install(specs?: string | Array<string | ToolLock>, options?: { cwd?: string; save?: boolean; force?: boolean }): Promise<ToolPackage[]>;
pod.tools.register(locks: ToolLock[], options?: { force?: boolean }): Promise<ToolPackage[]>;
pod.tools.list(): Promise<ToolPackage[]>;
pod.tools.remove(names: string | string[]): Promise<string[]>;
pod.tools.which(command: string, options?: { cwd?: string }): Promise<ToolCommand | null>;
```

```js
await pod.tools.install(["git", "rg"]); // their latest versions
await pod.tools.install(["jq"], { cwd: "/workspace/app", save: true }); // and pinned in /workspace/app/.webpod/tools.json
await pod.tools.install([], { cwd: "/workspace/app" }); // what /workspace/app/.webpod/tools.json pins
await pod.tools.which("git", { cwd: "/workspace/app" }); // { command, launcher, package, version, abi, file, installed, pinnedBy? }
await pod.tools.remove("rg");
```

- It runs wpm in the pod as `node` would run there: on the host with `hostExec`, else by the guest's node; in `/workspace` unless `cwd` says otherwise (the `.webpod/tools.json` that it reads and `save` writes). Its downloads are the pod's, through its net Worker under its routes and deny rules: the page sends no request of its own.
- `install([])` installs what the nearest `.webpod/tools.json` pins; a `ToolLock` (`{ name, version, integrity, commands }`) installs that version, checked against its integrity, and downloads a registered one now.
- `register(locks)` writes launchers only ("On first use"); `Pod.boot({ tools })` calls it.
- `ToolLock`: `name`, `version`, `integrity`, `commands`, and `low`, the commands that come after the image's programs. `ToolPackage`: `name`, `version`, `integrity`, `abi` (`wasip1`, `wasix-lite` or `node`; null until downloaded), `commands`, `low`, `default` (one of its commands runs this version), `size` (bytes unpacked; 0 until downloaded), `license`, `source`, `lazy` (registered, not downloaded yet). `ToolCommand`: `command`, `launcher` (what runs it), `package`, `version`, `abi`, `file` (what the launcher runs), `installed`, `pinnedBy`; `which` is null for a command that is no tool's.
- Errors are `WebPodError`s: `UNSUPPORTED` when the pod's image has no wpm, else `EINVAL` with wpm's message (`wpm install: @webpodjs/tool-nope@latest: not in the registry (https://registry.npmjs.org)`).
- With the `node` image and host mode, wpm finds `$HOME` read-only on the host and runs itself again in the guest (`WEBPOD_NODE=guest`, its exit code passed on): `install`, `list` and `which` are the guest's packages, whose tools run in the guest ("What a tool package is").

## An image's tools

An image of your own can give its pods launchers for some tools: `<name>/tools` in webpodjs/webpod-images (or `webpod-build build --tools <file>`), a JSON list of `{ name, version, integrity, commands }` as `wpm install --json` prints them, becomes its build.json's `tools`, which the Vite plugin's `bootPod` passes to `Pod.boot` ("On first use"). The built-in images name none.

## Packages

| Package | Version | Commands | Kind | `memoryMB` | `needs` | Without host mode | Download (unpacked) |
|---|---|---|---|---|---|---|---|
| `@webpodjs/tool-ripgrep` | 16.0.0-wp.1 | `rg` | wasm | 112 | stdin | the guest's node runs the wasm | 1.2 MB (3.9) |
| `@webpodjs/tool-jq` | 1.8.2-wp.1 | `jq` | wasm | 128 | stdin | the image's `jq` only (exit 127) | 0.5 MB (1.6) |
| `@webpodjs/tool-sqlite` | 3.54.1-wp.1 | `sqlite3` | wasm | 96 | stdin | the guest's node runs the wasm | 1.0 MB (2.7) |
| `@webpodjs/tool-coreutils` | 0.13.0-wp.1 | `coreutils` and 73 utilities, after the image's | wasm | 112 | stdin | the image's only (exit 127) | 3.7 MB (11.4) |
| `@webpodjs/tool-git` | 2.56.1-wp.2 | `git` | wasm (wasix-lite) | 96 | stdin, spawn | the image's `git` only (exit 127) | 1.7 MB (4.6) |
| `@webpodjs/tool-curl` | 8.23.0-wp.1 | `curl` | wasm (wasix-lite) | 80 | stdin, net | the image's `curl` only (exit 127) | 1.5 MB (4.3) |
| `@webpodjs/tool-cpython` | 3.15.2-wp.6 | `python3.15`, `cpython`, `pip3.15` | wasm (wasix-lite) | 144 | stdin, threads | the image's `python3.15` only (exit 126) | 18.1 MB (34.7) |
| `@webpodjs/tool-pyodide` | 314.0.8-wp.4 | `python`, `python3`, `python3.14`, `pip`, `pip3`, `pip3.14` | node | 220 | (JSPI, checked by itself) | the guest's node | 6.9 MB (14.4) |
| `@webpodjs/tool-postgres` | 19.0.0-wp.1 | `postgres` and `initdb` (800 each), `psql` and `pg_isready` (48 each), `pg_dump` (208) | node | per command | stdin, net | the guest's node | 7.9 MB (19.7) |
| `@webpodjs/tool-valkey` | 9.1.1-wp.1 | `valkey-server` and `redis-server` (144 each), `valkey-cli` and `redis-cli` (48 each) | node | per command | stdin, net | the guest's node | 1.0 MB (2.9) |
| `@webpodjs/tool-php` | 8.4.28-wp.1 | `php` (160), `composer` (320) | node | per command | stdin, net | the guest's node | 10.7 MB (30.9) |
| `@webpodjs/tool-duckdb` | 1.4.3-wp.1 | `duckdb` | node | 544 | stdin, net | the guest's node | 11.3 MB (47.2) |
| `@webpodjs/tool-pandoc` | 3.14.0-wp.1 | `pandoc` | wasm | 192 | stdin | the image's `pandoc` only (exit 127) | 17.5 MB (63.1) |

- **Kind**: *wasm* is a `wasm32-wasip1` program, run on the host's WASI: of abi `wasip1`, or *(wasix-lite)* of abi `wasix-lite` (WASI with WASIX's process, socket and signal calls, which only host mode's runner has: `docs/design/wasix-lite.md`); *node* a node program (abi `node`) around an upstream WebAssembly build, run as a host node process.
- **`memoryMB`**: what the program holds, which host mode's memory budget counts ("Memory and concurrency").
- **`needs`**: what a wasm program needs of the host; host mode gives `stdin`, and `spawn`, `net` and `threads` to programs of abi `wasix-lite`. A node program has node's own stdin and network, so its `needs` are not checked on the host.
- **Without host mode**: what runs the command in the guest (the manifest's `guestRun`). In every case the image's own program of the same name further on `PATH` comes first; the guest's node is the image's node 22, on the emulated CPU, so much slower than the host. "Why jq, coreutils, git and pandoc need the image's program in the guest" says why some do not run their wasm there.

### ripgrep (`rg`)

Built as upstream's release binaries are (the `release-lto` profile, PCRE2).

- PCRE2 has no JIT on wasm: `-P` patterns run in its interpreter.
- With no path, stdin is searched when it is a pipe, a file or a socket, as on Unix (upstream's WASI build never searches it); `-L` checks for loops by device and inode.
- No `--pre` preprocessors and no `-z` / `--search-zip` (they run other programs), no `--one-file-system`. Errors give WASI's error numbers (`os error 44` is ENOENT).

### jq

Built from the release tarball as upstream's static builds are (its Oniguruma and decNumber).

- Local time is UTC (`localtime`, `strflocaltime`, `mktime` agree with a native jq run with `TZ=UTC`).
- In the guest only the image's own jq runs (`apk add jq`), else `jq` exits 127.

### sqlite (`sqlite3`)

The release's shell with the options its configure gives it (FTS4, FTS5, R-Tree, DBSTAT, the bytecode and statement tables, `.archive` with zlib); single-threaded, no loadable extensions.

- Locking is SQLite's dot-file lock (`<db>.lock`): no WAL mode (it needs shared memory). Host processes' `node:sqlite` and better-sqlite3 take the same lock and wait for each other; a native `sqlite3` in the guest locks with POSIX locks and does not see it, so do not write one database from both.
- No line editing; no `.system`, `.shell`, `.once -e` or `.excel` (no processes: they say that they failed).

### coreutils

uutils coreutils, the utilities upstream builds for WASI, as one program: `coreutils <utility>` and these commands: b2sum, base32, base64, basename, basenc, cat, cksum, comm, cp, csplit, cut, date, dd, dir, dircolors, dirname, echo, expand, expr, factor, false, fmt, fold, head, join, link, ln, ls, md5sum, mkdir, mktemp, mv, nl, numfmt, od, paste, pathchk, pr, printenv, printf, ptx, pwd, readlink, realpath, rm, rmdir, seq, sha1sum, sha224sum, sha256sum, sha384sum, sha512sum, shred, shuf, sleep, sort, split, sum, tac, tail, tee, test, touch, tr, true, truncate, tsort, unexpand, uniq, unlink, vdir, wc, yes.

- They come after the image's programs on `PATH` (`$HOME/.webpod/bin-low`): busybox's `ls`, `cat` or `sort` stay, and these run where the image has none (`numfmt`, `b2sum`, ...). `wpm install --shadow coreutils` puts them first.
- Not there: what needs users, permissions, processes or file system statistics (chmod, chown, id, du, df, stat, env, nice, timeout, kill, ...). `arch`, `hostid`, `nproc`, `tty` and `uname` are in the program but not commands (they would describe the WASI runtime, not the pod).
- No file modes or owners: `ls -l` shows what the runtime reports, `cp -p` keeps no modes. Local time is UTC.
- In the guest only the image's own program of a name runs, else it exits 127.

### git

git 2.56.1 with zlib, without curl, expat, OpenSSL, Perl, Python, Tcl/Tk, translations, iconv, threads or mmap, a program of abi `wasix-lite`: its local commands (init, add, commit, status, diff, log, branch, switch, checkout, merge, rebase, cherry-pick, revert, reset, tag, grep, blame, archive, ...) and its remotes give what a native git of the same source does.

- **Its children** start as natively (`posix_spawn`, `waitpid`): hooks (a node hook on the host, a shell script hook such as husky's in the guest's sh), `!` aliases, `stash`, `gc`, `repack`, `worktree`, merge's and rebase's own git commands, textconv and auto maintenance. A child gets pipes, never the terminal: the output is not paged, and with no editor named (`GIT_EDITOR`, `core.editor`, `VISUAL`, `EDITOR`) git says to use `-m` or `-F`.
- **Remotes**: `http://` and `https://` through a remote helper in JavaScript (`git-remote-https`, a node program) over the pod's network: smart HTTP's protocol v0 (no dumb HTTP, no v2), `http.extraHeader`, `userAgent`, `followRedirects` and `sslVerify` (no proxies, cookies or client certificates); credentials from `git credential` (its helpers, `GIT_ASKPASS`, the URL's user and password), sent to their URL's origin alone, as curl does. Local paths, `file://` and `ssh://` (the guest's ssh) without a sideband: a server's messages (its hooks') come as they are, without "remote: " and without its progress. `git://` on the pod's sockets.
- **Run in the guest's own git** (`apk add git` there; else these exit 127 and say so): `submodule`, `maintenance`, `credential`, `send-email`, `request-pull`, `difftool`, `mergetool`, `filter-branch`, `subtree`, `instaweb`, `help`, `lfs`, `--help`, signing (`commit -S`, `merge -S`, `tag -s` / `-u`) and `rebase -i`. External clean and smudge filters fail. Without host mode git is always the image's (the guest's node has no `wasix_32v1`).
- **Mode bits**: WASI cannot change them. The index's modes are kept, as with `core.filemode=false` (a new executable is added as 100644; `git update-index --chmod=+x` sets it), and a 100755 file that a checkout, `git apply` or `git am` creates is not executable (`chmod +x` it). A hook without its x bit is left out, as natively.
- After the guest's git wrote the index, plumbing that does not refresh it (`git diff-files`, `git diff-index --quiet HEAD`) reports files as changed until a `git status` or `git update-index --refresh`.
- `/etc/gitconfig` is not read. Local time is UTC.

### curl

curl 8.23.0 with OpenSSL 3.5 and zlib (`--compressed`), a program of abi `wasix-lite` on host mode's sockets: HTTP, HTTPS, FTP and FTPS, WebSocket (`ws`, `wss`), `file` and IPFS (through a gateway); not HTTP/2 or HTTP/3, IDN, brotli, zstd, SSH (`scp`, `sftp`), LDAP or the mail protocols.

- TLS verifies with the guest's CA bundle (`/etc/ssl/certs/ca-certificates.crt` and `/etc/ssl/certs`, with the pod's CA), as Alpine's curl does; `--cacert`, `--capath`, `CURL_CA_BUNDLE`, `SSL_CERT_FILE` and `SSL_CERT_DIR` as curl reads them.
- Names are resolved synchronously (no threads): `--connect-timeout` and `--max-time` do not bound a lookup, and IPv4 and IPv6 are tried one after the other.
- `.curlrc` and `.netrc` are `$HOME`'s. Without host mode curl is the image's (exit 127 without one).

### cpython (`python3.15`, `cpython`, `pip3.15`)

CPython's own WASI build with zlib, bz2, lzma, sqlite3, decimal's C implementation and OpenSSL 3.5, a program of abi `wasix-lite`: a light interpreter for scripts (0.2 s to start), with its own pip (`pip3.15`, from 3.15.2-wp.6). `python`, `python3` and `pip` are Pyodide's (below).

- **Host mode only**: in the guest an image's own `python3.15` runs, else it exits 126.
- **The REPL** (3.15.2-wp.4, with host mode 0.3.2, whose processes' children have their parent's terminal): `python3.15` on a terminal is CPython's line REPL (its banner, `>>>`, ^D to leave; not PyREPL, which needs termios, which WASI has not). `PYTHON_BASIC_REPL` is set for CPython's main only (the standard library's `sitecustomize`), not in the program's `os.environ` (its children's environment has it); one your environment has is kept. Not with `-S`, `-E` or `-I`, nor with a `sitecustomize` of your own first on `sys.path`: the warning then comes first. ^C at `>>>`, in `input()`, in a wait (a sleep, a child, a socket) and in a computation (`while True: pass`: the eval loop makes a system call every 1024 of its checks, where host mode delivers a signal) is a KeyboardInterrupt.
- **Processes**: `subprocess` (its children on `posix_spawn`: the pod's programs, as a node process's, with pipes, cwd, env, exit codes and signals), `os.system` and `os.popen` (the guest's `sh -c`), `os.posix_spawn`, `os.waitpid` and `os.kill`. No fork: `pass_fds` raises `ValueError`, and there is no `os.fork` or `multiprocessing`. `preexec_fn` is not run (3.15.2-wp.6; before, `RuntimeError`): a `RuntimeWarning` says so once. Each process is a process group of its own already, which is what most `preexec_fn` make with `setsid` or `setpgrp`, and `os.killpg` signals the group's process (3.15.2-wp.6). `os.umask` keeps the mask it is given (0o022 at first), which no file's creation applies (3.15.2-wp.6; before, `AttributeError`).
- **Sockets**: TCP, UDP, IPv6 and unix sockets (between host processes, and with the guest's programs when the agent has `host-unix`), `select.poll`, `socket.getaddrinfo` and `ssl` over the pod's network, as a node process's: `urllib` and `http.client` with http and https URLs, `http.server`'s `HTTPServer`. `ssl` verifies with the guest's CA files at `/etc/ssl`, where host mode puts the pod's CA; `SSL_CERT_FILE` and `SSL_CERT_DIR` as OpenSSL reads them.
- **Threads** (3.15.2-wp.3): `threading`, `queue`, `concurrent.futures`' thread pools, `socketserver`'s `ThreadingMixIn` and `http.server`'s `ThreadingHTTPServer` (`python -m http.server`), a thread's sockets, subprocesses and files as the process's. A thread is a Worker on the process's shared memory: it takes 50–80 ms to start and about 5 MB of the page (Chromium; WebKit's is within its memory's noise), its 8 MiB stack within the memory's 1 GiB (about 120 threads at once; `threading.stack_size()` for more). Ctrl-C and `kill` reach a script that waits in a join, a lock or a queue within 100 ms (a `KeyboardInterrupt`, SIGTERM's end). With threads every file call of the program goes through its process's Worker: WebKit starts it in about 0.8 s (0.65 s without), Chromium as before. No `pthread_exit`, `threading.get_native_id`, `signal.pthread_kill` or `sigwait`; no `ProcessPoolExecutor` or `multiprocessing` (no fork). No `compression.zstd`; no `pwd`, `grp` or `fcntl`.
- **ctypes** (3.15.2-wp.6) has no foreign function interface: CPython's WASI build has no `_ctypes`, because libffi has no WASI port. `import ctypes` works, with its types (`c_int` and the others, `Structure`, `POINTER`, `sizeof` of wasm32's sizes).
  - Loading a library raises `OSError`, as for a library that is not there (`CDLL`, `cdll.<name>`; `ctypes.util.find_library` finds none).
  - So do the calls that need memory or a function (`addressof`, `cast`, `memmove`, `create_string_buffer`, a `CFUNCTYPE`'s callback).
  - A symbol of `pythonapi` raises `AttributeError`.
  - Programs that fall back on those errors run: debugpy and its pydevd, VS Code's Python debugger, which before stopped at its launcher's `import ctypes`. Before, `import ctypes` itself failed (`ModuleNotFoundError: _ctypes`).
- **pip** (3.15.2-wp.6): CPython's own (the wheel ensurepip has, pip 26.2.2), in the package's `site-packages`. `pip3.15 install <name>` (or `python3.15 -m pip`) downloads from PyPI through the pod's network, whose TLS `ssl` trusts (above; in a host-only pod too, from 0.6.0). The package's directory is read-only, so pip installs into the user site directory, `~/.local/lib/python3.15/site-packages`: both commands set `PYTHONUSERBASE` to `~/.local` (a WASI build has no user site directory without it). `--target <dir>` and `--user` work, and so does a venv (`python3.15 -m venv .venv`, with its own pip: its `bin/python` is a link to the package's `python.wasm`). Pure-Python packages only: a package with C extensions has no wheel for WASI, and building one from its source needs a compiler.
- The standard library is one zip, without the tests, IDLE and Tk. Your own packages go on `PYTHONPATH`, or in the user site directory. `sys.platform` is `"wasi"`; local time is UTC.

### pyodide (`python`, `python3`, `pip`)

Pyodide 314.0.8, CPython 3.14.2 for emscripten, as a node program: CPython's own command line (`-c`, `-m`, scripts, `-`, `-i`, the REPL), tracebacks and exit codes; `sys.platform` is `"emscripten"`, errno numbers are emscripten's (ENOENT is 44).

- **It needs JSPI** (WebAssembly's JavaScript Promise Integration): Chrome 137+, Firefox 153+, Safari 27+. In a browser without it `python` and `pip` say so and exit 126. In the guest the image's node 22 runs it with `--experimental-wasm-jspi`.
- **The REPL**: `python` on a terminal is CPython's line REPL (its banner, `>>>`, ^D to leave; not 3.13's PyREPL, which needs a terminal in raw mode). ^C while a statement waits (`time.sleep`, a child process, a socket, a server, `asyncio.run`) is a KeyboardInterrupt out of that wait, as CPython's blocking calls raise it: the statement ends there and the prompt comes (in other waits, Pyodide's own `run_sync` ones such as `pyodide.http.pyfetch`, the KeyboardInterrupt is said and the statement goes on). ^C while it waits for a line (at `>>>`, in `input()`) and in a computation that does not wait (`while True: pass`) needs webpod 0.3.2's host mode, where a signal reaches Python while it reads or computes; before, it shows as `^C` only (and one at `>>>` does not interrupt the next statement). Up to 314.0.8-wp.3 a ^C there could end `python` instead, with an uncaught KeyboardInterrupt (the signal's check fell inside the stdin read's callback); from 314.0.8-wp.4 it is the read's KeyboardInterrupt, at the prompt or in `input()`.
- **`sys.executable`** is the command's launcher on `PATH` (`~/.webpod/bin/python`, a venv's `bin/python`), which VS Code's Python extension takes for an interpreter (314.0.8-wp.3; before, the package's `bin/python.mjs`).
- **venv and pip**: `python -m venv` is CPython's; `pip` resolves with Pyodide's micropip and installs into the environment it runs in, `--target`, `--prefix`, else `~/.local`: PyPI's pure-Python wheels, Pyodide's builds of binary packages (numpy, pydantic-core, ...: its lock's, from Pyodide's CDN, sha256-checked), and pure-Python sdists and projects (`pip install .`, `-e .`) built by their PEP 517 backend; not C extensions or other platforms' wheels. Downloads are cached in `~/.cache/webpod-python`.
- **Servers**: asyncio's on node's sockets (uvicorn, FastAPI, aiohttp, websockets), blocking sockets (requests, urllib3, redis-py, `http.client`) with node's TLS for clients; WSGI servers on node's http server, a request at a time: `flask run`, Django's `runserver`, wsgiref, waitress, gunicorn (one sync worker), `python -m http.server`. Their reloaders (`flask run --debug`, `uvicorn --reload`) keep the port while the program restarts. No TLS servers, UDP or Unix sockets.
- **Processes**: `subprocess`, `os.system` and `os.popen` run the pod's programs (node's `child_process`); no `preexec_fn`, `pass_fds` or process groups. No threads: `threading.Thread.start` raises `RuntimeError`, multiprocessing fails.

### postgres (`postgres`, `psql`, `pg_dump`)

PGlite 0.6.1 (PostgreSQL 19.0) served on a TCP port: psql, pg, Prisma, Drizzle or Django in the pod connect to it as to a postgres. `postgres -D <dir>` initializes a missing or empty data directory itself; `-D memory://` keeps the database in memory.

- **One backend for all connections**: their transactions do not interleave, and a long one stalls every other connection (a client that waits for another connection inside a transaction waits forever; the server warns after 5 s). What a session holds is everyone's: `SET`, temporary tables, `LISTEN` / `NOTIFY`, SQL's `PREPARE`. One database (those `CREATE DATABASE` makes cannot be connected to). The session stays UTF8 and UTC, whatever a client's startup asks.
- Extensions are PGlite's (pgcrypto, hstore, pg_trgm, uuid-ossp, ...: `CREATE EXTENSION`).
- No Unix sockets, replication, TLS or `pg_hba.conf`: any user and password are accepted. It is for the pod's own clients (with `-h '*'`, those of the pods on the page's LAN too).
- `psql` is a JavaScript one: `-c`, `-f`, scripts on stdin, a prompt, its output formats (aligned, `-A`, `-t`, `-x`, `--csv`), variables, `COPY` and `\copy`, and the meta-commands `\d`, `\dt`, `\di`, `\dv`, `\ds`, `\dn`, `\du`, `\l`, `\x`, `\i`, `\set`, ...; not `\if`, `\gset`, `\o` or `\c`.
- `pg_dump` is PostgreSQL 19's, plain text only (no `pg_restore`: restore with `psql -f`). PostgreSQL 16's own pg_dump does not dump this server.
- The server and `initdb` declare 800 MB: on a phone (a 768 MB budget) the server runs alone; `psql` and `pg_isready` (48) start next to it in the memory kept for small processes, other tools wait for it ("Memory and concurrency").

### valkey (`valkey-server`, `valkey-cli`)

Valkey 9.1.1 (also as `redis-server` and `redis-cli`): a Redis client anywhere in the pod connects to its port. Lua scripting, streams, blocking commands, pub/sub and transactions are Valkey's own.

- RDB persistence as valkey-server's, in its working directory (`dump.rdb`); a save blocks the server (no fork). No AOF (`appendonly yes` is turned off, with a warning), no threads, TLS, cluster or replication; the log is stdout. With no `maxmemory` it sets 3 GB (a 32-bit build).
- `valkey-cli` is a JavaScript one: a command on the command line, commands on stdin, a prompt, its options (`-h` `-p` `-a` `--user` `-n` `-u` `-r` `-i` `-x` `-e` `-2` / `-3` `--raw`); not its modes (`--scan`, `--bigkeys`, `--pipe`, `--cluster`, `--eval`).

### php (`php`, `composer`)

PHP 8.4.28 as php-wasm 3.1.67 (WordPress Playground's build) with the pod's files, environment and exit codes, and Composer 2.11.3.

- Extensions: bcmath, calendar, ctype, curl, date, dom, exif, fileinfo, filter, gd, hash, iconv, imagick, json, libxml, mbstring, mysqli, mysqlnd, openssl, pcre, PDO, pdo_mysql, pdo_sqlite, Phar, random, Reflection, session, SimpleXML, soap, SPL, sqlite3, standard, tokenizer, xml, xmlreader, xmlwriter, zip, zlib and OPcache; not intl, xdebug, redis, memcached, pcntl, posix, sockets, sodium, gmp, bz2 or ftp.
- `php -S` and `stream_socket_server` listen on the pod's ports; `proc_open`, `exec`, `system` and `shell_exec` run the pod's programs; `PHP_BINARY` is this php (Laravel's `artisan serve`, Composer's scripts). PHP's own ini defaults (`-c`, `-d` and `PHP_INI_SCAN_DIR` work).
- Not as a native PHP: no Fibers (a script that starts one stops, exit 255); a server and its client in one PHP process do not reach each other; `popen()` for reading only; `putenv()` is not seen by child processes; file locks (`flock`, SQLite's) hold within one process only, so two PHP processes writing one SQLite database are not kept apart.
- Its libraries are php-wasm's, some of them old (OpenSSL 1.1.1t, libxml2 2.9.10: `SOURCES.md` lists them).
- `composer` installs from Packagist and path repositories; vcs repositories and dist zips need git and unzip, which run in the guest when it has them.

### duckdb

DuckDB 1.4.3 as duckdb-wasm 1.32.0, with the json, parquet and icu extensions, and DuckDB's own CLI (its options, dot commands, `~/.duckdbrc`, output modes): its output is the native CLI's.

- One thread: what DuckDB does in parallel takes longer.
- A database and its WAL are files DuckDB writes itself, as natively; they are not synced to disk. A query's working memory is what a WebAssembly memory holds (about 2 GB): no spilling to disk.
- Processes of this package lock a database as DuckDB does natively (a `<db>.lock` directory); a native `duckdb` in the guest does not see those locks.
- Remote files (`https://`, `s3://`) load the httpfs extension on first use (into `~/.duckdb/extensions`); on the host they need the server's CORS headers, or the pod's relay.
- No line editing or history; no `.excel`, `.once -e`, `.backup` / `.restore` / `.save`.

### pandoc

pandoc 3.14 built from its tag for wasm32-wasi by GHC's WebAssembly backend, as pandoc's own wasm build is: its readers and writers, templates, defaults files, citeproc, Lua filters and custom Lua writers, its data files in the wasm. Its output is the native release's (the recipe's tests: 27 cases, docx, ODT and EPUB read back).

- No other programs: PDF output (its engines are programs), `--filter` with an executable and Lua's `pandoc.pipe` fail (`runInteractiveProcess: unsupported operation`). No network: remote resources are not fetched (a warning). No `pandoc server` or `pandoc lua` (`Features: -server -lua`).
- A small document takes 0.2–0.4 s a run (natively 0.05 s); the first run in a page compiles its 63 MB module, 0.7 s more in Chromium, 1.1 s in Firefox, 1.3 s in WebKit. Its memory: 45–115 MB for documents of some pages.
- On WebKit (Safari, iOS) the page holds about 0.5–0.6 GB more once the module is compiled (Safari 27.2, iOS 26 and 18.6; Chromium about 130 MB): on a phone with little memory, which a pod already takes 1.4–2 GB of, the system may end the page.
- In the guest only the image's own pandoc runs (`apk add pandoc-cli`), else `pandoc` exits 127.

## Where a command runs

On the host (host mode), in order:

1. **The version**: the package of the launcher, or the version the nearest `.webpod/tools.json` pins. One that is not there is downloaded now when its integrity is known (a pin with it, a registration), else the command exits 127.
2. **The manifest's guest arguments** (git's `submodule`, `commit -S`): the command runs in the guest from the start.
3. **`needs`** that the host cannot give a wasm program (`stdin`, `net`, `spawn`, `threads`; the wasix-lite abi on a host without its runner): in the guest from the start. A program that needs JSPI where the browser has none exits 126 (the guest's node has none either).
4. **Memory**: a command whose manifest declares `memoryMB` waits until host mode's budget (or, for a small one, its reserve) has room for it, and exits 75 if it waited too long ("Memory and concurrency").
5. **It runs**: a `wasip1` program on a light WASI Worker (a host node process runs it instead when the launcher must do more first: a download, or with `WEBPOD_WASI=0` in its environment), a node program as a host node process.

In the guest (no host mode, or one of the cases above):

1. A program of the same name further on `PATH` that is not a launcher runs instead: the image's, or what `apk add` installed (`WPM_NATIVE=0` in the environment skips it).
2. Else the manifest's `guestRun`: `wasm` (the default) runs the same wasm on the guest's node; `path` exits 127 with `jq: this runs in the guest, which has no jq of its own on PATH; install the guest's (apk add jq)`; `none` exits 126 with `python3.15: @webpodjs/tool-cpython runs on webpod's host only, ...`. A node program runs on the guest's node.
   - Both messages say why the command runs in the guest when the manifest's `guest` fields do not. The guest's node shim (the 0.5 images' agent) passes its reason in `WEBPOD_GUEST_REASON`: `jq: this runs in the guest because its directory / is not in a host share (/workspace, /root, /tmp), and the guest has no jq of its own on PATH; cd into a host share, or install the guest's (apk add jq)`. Other reasons are what the host could not run (`jq's needs (spawn) is not supported in host mode`) and a pod without host mode.

`WEBPOD_NODE=guest <command>` runs a tool in the guest in a `node-fast` pod with host mode, as it does node. A command that went to the guest from the host is a `fallback` event (`pod.hostExec.on("fallback", ...)`), with the reason.

| Exit code | |
|---|---|
| 69 | its package is not downloaded yet, and downloading it failed (no network) |
| 70 | a node program met something host mode cannot do after its first visible effect, so it could not start again in the guest (`docs/host-exec.md`, "`pod.hostExec`") |
| 75 | it waited `hostExec.memoryWaitMs` for its memory |
| 126 | it cannot run here: host mode only (CPython), no JSPI (Pyodide), the wasix-lite abi without host mode |
| 127 | its pinned version is not installed and has no integrity (`wpm install`), or the guest has no program of its own for a `guestRun: "path"` command (`apk add` it) |
| 134 | its wasm trapped (`<command>: wasm trap: ...`; SIGABRT on the light WASI runner) |

## Memory and concurrency

- **Processes**: each tool process is a host process, and `hostExec.maxProcesses` (8, 6 on phones and small devices) are alive at once; more wait for one to end. A shell pipeline of three tools is three processes.
- **Memory**: a command whose manifest declares `memoryMB` takes that much of `hostExec.memoryBudgetMB` (2048 MB, 768 on phones and small devices, for each pod) while it runs. One that does not fit waits, first come first served; one alone gets what it asks, even more than the budget. Node processes (npm, vite) declare none: `maxProcesses` alone limits them.
- **Small processes**: one that declares 64 MB or less (`psql`, `pg_isready`, `valkey-cli` and `redis-cli`: 48) and finds no room in the budget starts in `hostExec.memoryReserveMB` (128 MB kept apart from the budget; 0: none), and waits only when that is full too. What runs there holds none of the budget: a process larger than the whole budget waits for nothing else to hold the budget, not for the small ones.
- **Waiting**: past `hostExec.memoryWaitMs` (120 s) a command exits 75 with `webpod: <command> needs <n> MB of host memory, and host processes' <budget> MB (hostExec.memoryBudgetMB) were taken for 120 s: <n> MB by <k> other processes` (a small one's adds `, and the 128 MB kept for small ones (hostExec.memoryReserveMB): <n> MB by <k>`).
- **Servers hold theirs while they run**: postgres' 800 MB, valkey-server's 144, `php -S`'s 160, a Python server's 220. On a phone a postgres server takes the whole budget: `psql` and `pg_isready` run next to it, in the reserve, but `git` and `sqlite3` (96), `rg` and coreutils (112) or `jq` (128) wait for it to stop. To use those while it runs, raise the budget if the device has the memory:

  ```js
  const pod = await bootPod({ image: "node-fast", hostExec: { node: true, memoryBudgetMB: 1024 } });
  ```

- **What a process costs**: about 4 MB for a wasm program on the light WASI Worker, about 48 MB for a host node process, plus the program's own memory. Each tool's module is compiled once (60 to 150 ms on its first start) and shared by the page's processes.
- **A package's first run at each boot**: its launcher checks the package's files first ("wpm", above), on host node: about 0.5 s more for git (4.6 MB unpacked), about 1 s for pandoc (63 MB). The runs after it start on the light WASI Worker as before.

### Many processes in Chromium (0.2.5 and earlier)

Up to 0.2.5 the FS Worker kept 4 MiB for each session of a host process that had ended (a wait it left pending), as long as the pod ran: Chromium, whose ArrayBuffers share one limit (about 11 GB), then failed to start the next process after about 900 host processes on `node-fast` (three sessions each: the workspace, `$HOME`, `/tmp`) or 2,700 on `node` ("Array buffer allocation failed"), and the processes after it hung. Each tool command is a host process: 0.2.6 and 0.3.0 release a process's sessions as it ends, and a shell loop of 1,000 `git rev-parse` in a `node-fast` pod runs to its end in Chromium, Firefox and WebKit.

## Why jq, coreutils, git and pandoc need the image's program in the guest

The guest's node is the image's node 22, whose V8 (12.4) crashes (SIGSEGV) running some wasm programs once their code is optimized: a bug in walking wasm frames, fixed in node 24. It hits jq on JSON of 3 MB and more, coreutils' `sort` of a 16 MB file, git's `log -p` of a hundred commits and `fsck`, CPython on scripts that hold some MB of data, and pandoc's DocBook writer on a document of a page. So in the guest these packages run only the image's own program (`guestRun: "path"`; CPython `"none"`), not their wasm: `apk add jq git coreutils pandoc-cli` there gives the guest its own. On the host the browser's engine runs them and does not crash. ripgrep and sqlite3 still run their wasm in the guest. git, curl and CPython, of abi `wasix-lite`, could not anyway: the guest's node has no `wasix_32v1`.

## Security

- wpm runs in the pod, a host process or the guest's node: its requests go through the pod's network, under its routes and deny rules, to `npm_config_registry`.
- Each tarball's sha512 is checked against the registry's, and against a pin's or a registration's integrity; no package script runs; a package unpacks only under its own directory, at most `WPM_MAX_SIZE` bytes (1 GiB); names and versions that are not npm's and semver's are refused.
- A tool's wasm sees its process's files and stdio, nothing else; a node program is a host process like any other (`docs/host-exec.md`, "Security").

## Licenses and sources

- Each package's `license` (an SPDX expression: the program's and the libraries it bundles), shown by `wpm list` and `ToolPackage.license`; the texts are in its `licenses/`.
- Its `SOURCES.md` lists what it is built from: each upstream source (a release tarball's URL and sha256, or a git tag and commit), the recipe at webpod-tools' commit, the toolchain (wasi-sdk 34.0, Rust 1.100.1, wasmtime 51.0.0 where a build runs its own wasm), and each wasm's size and sha256.
- The complete source of every version is a release of **https://github.com/webpodjs/webpod-tools**, `<tool>-<version>` (`git-2.56.1-wp.1`), where the package's `webpod.source` and `SOURCES.md` link, for as long as the version is on npm. Its asset `webpodjs-tool-<tool>-<version>-source.tar` (its sha256 in the release's `SHA256SUMS`) has:
  - `upstream/`: the upstream sources as fetched, byte for byte (release tarballs, a git tag as its `git archive`).
  - `scripts/tools/`: the recipe of that version (`build.sh`, `common/` and the tool's directory, with its patches).
  - `SOURCES.md`. In the tar's directory, `TOOLS_CACHE=$PWD/upstream scripts/tools/build.sh <tool> <out>` builds the same package again from it alone.
- git (GPL-2.0-only) and PHP (GPL-2.0-or-later, php-wasm) are GPL. Like every tool, they are packages of their own, downloaded by the pod from npm, never part of webpod's Apache-2.0 packages; their releases above are their complete corresponding source.
