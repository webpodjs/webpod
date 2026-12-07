# Contributing to webpod

Thank you for your interest in contributing to **webpod**!

## Workflow

1. Fork the repository and create a branch from `main` using a descriptive prefix such as `feat/<topic>`, `fix/<topic>`, `docs/<topic>`, `perf/<topic>`, or `chore/<topic>`.
2. Keep pull requests focused and include tests for new behavior or bug fixes.
3. Follow the licensing boundary: `webpod` host crates and packages are Apache-2.0, while `engines/qemu-wasm` is GPL-2.0 and kept strictly decoupled via `webpod-abi`.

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

- User-facing guides: `docs/guide.md` (English) and `docs/guide.zh-CN.md` (Chinese).
- Developer documentation: `docs/contributing/development.md` (English) and `docs/contributing/development.zh-CN.md` (Chinese).
