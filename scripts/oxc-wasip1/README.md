# @webpodjs/oxlint-binding-wasm32-wasi, @webpodjs/oxfmt-binding-wasm32-wasi

oxlint and oxfmt are napi-rs bindings (`@oxlint/binding-<platform>`, `@oxfmt/binding-<platform>`) for which oxc
publishes no wasm32-wasi build; host mode loads these instead, of the same versions (`packages/host-exec/src/substitutes.js`,
`NAPI_RS_OURS`). Both come from one oxc tag, `oxlint_vX.Y.Z` (oxfmt's version is the one in that tree):

```sh
scripts/oxc-wasip1/build.sh oxlint_v1.96.0 out   # out/webpodjs-oxlint-binding-wasm32-wasi-1.96.0.tgz, ...-oxfmt-...-0.81.0.tgz, SHA256SUMS, build-info.json
```

- The source is the upstream tag (github.com/oxc-project/oxc) with two patches:
  - `oxc.patch`: the apps build their library only (no binary target, which does not link for wasm); a WASI
    process starts in `/`, so `lint` and `runCli` change to `PWD`, which the package's loader sets to the process's
    working directory (`package.mjs`); oxlint follows no symbolic links on WASI (same-file has no handles there, so a
    link loop could not be detected); the workspace's `[patch.crates-io]` takes the patched ignore crate.
  - `ignore.patch`: the ignore crate (the lockfile's version, copied from the registry into `vendor/ignore`) makes
    its directory entries on WASI as on Windows, from the entry's file type and metadata (upstream returns
    "unsupported platform" there, and every walk finds nothing).
- The build is napi-rs's CLI and emnapi of the versions oxc's pnpm catalog pins, `napi build --release --target
  wasm32-wasip1-threads` in `apps/oxlint` and `apps/oxfmt`, with `RUSTFLAGS=--cfg tokio_unstable` (tokio's
  multi-threaded runtime on wasi threads, which the CLIs use and napi-rs's async functions need), the Rust toolchain
  of the tree's `rust-toolchain.toml`; the registry's paths in the wasm are `/cargo/...` (`--remap-path-prefix`), so
  two builds of a tag are the same bytes on any machine. It builds from a commit of this directory only (the packages
  name it): commit a change first.
- Each package: the loader (`<app>.wasi.cjs`, `<app>.wasi-browser.js`), the wasm, the thread scripts, oxc's
  `LICENSE` (MIT) and `THIRD-PARTY-LICENSE` (the code oxc took from other projects: TypeScript's, ESLint's, ...), a `package.json` (dependencies on `@napi-rs/wasm-runtime` and emnapi at oxc's catalog versions,
  exactly) and a `README.md` naming the tag, its commit, the patches and the toolchain.
- Not as oxc's native builds: no JS plugins (oxc has them on 64-bit platforms only), no symbolic links followed.
- A version once published cannot be replaced: a rebuild (only if this recipe changes) is `<version>-webpod.<N>`, and
  host mode keeps asking for `<version>` until `NAPI_RS_OURS` says otherwise.

`.github/workflows/oxc-wasip1.yml` runs it every day for the `oxlint_v*` tags from 1.96.0 on that npm has no build of
yet, and by hand for a given tag; the tarballs are the run's artifact. Publishing is by hand:
`npm publish <tarball> --access public` for each.
