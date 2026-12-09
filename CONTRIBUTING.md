# Contributing to webpod

Thank you for your interest in contributing to **webpod**!

## Workflow

1. Fork the repository and create a branch from `develop` (pull requests go into `develop`; `main` moves at releases) using a descriptive prefix such as `feat/<topic>`, `fix/<topic>`, `docs/<topic>`, `perf/<topic>`, or `chore/<topic>`.
2. Keep pull requests focused and include tests for new behavior or bug fixes.
3. A pull request into `develop` with a change users see (a feature, a fix, a change of behavior, something new a deployment must serve) adds its entry to the next release's notes, `docs/release-notes/X.Y.Z.md` and `docs/release-notes/X.Y.Z.zh-CN.md` (0.5.0's while `develop` is headed for it), under Added, Changed or Fixed, and to the upgrade guide (`docs/upgrade-X.Y.md` and its `.zh-CN.md`) when an app must change something. A fix also cherry-picked onto `release/X.Y` adds its entry to that patch release's notes there too.
4. Follow the licensing boundary: `webpod` host crates and packages are Apache-2.0, while `engines/qemu-wasm` is GPL-2.0 and kept strictly decoupled via `webpod-abi`.

## Local Checks

Before opening a pull request, run the workspace checks:

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm install && npm run build
npm test
```

`npm run build` includes `@webpodjs/host-exec`, which downloads the pinned Node.js source tarball once (about 50 MB, SHA-256 verified) into `~/.cache/webpod/node-src/`. When building offline, you can pass `NODE_SRC=/path/to/node-src` or let that package skip with a warning (see [docs/contributing/development.md](docs/contributing/development.md) for details).

## Documentation

The docs are indexed in [docs/README.md](docs/README.md):

- `docs/`: user documentation, for app authors. Every page has a Chinese version beside it (`<name>.zh-CN.md`); a change to one updates the other in the same pull request.
- `docs/design/`: design documents and protocol specifications, for contributors (English only). Keep them in step with the code they describe.
- `docs/contributing/`: building from source ([development.md](docs/contributing/development.md)) and making a release ([release.md](docs/contributing/release.md)).

Write one paragraph or list item per line and let the Markdown renderer wrap it; do not insert manual line breaks.
