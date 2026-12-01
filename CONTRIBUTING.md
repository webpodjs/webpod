# Contributing

## Branches

- `main`: releases and milestones. Only the main project manager merges `develop` into `main`.
- `develop`: integration branch. Group managers review and merge feature branches here.
- `feat/<area>-<desc>`, `fix/<desc>`: one branch per agent and topic, cut from `develop`.
- `exp/<topic>`: experiments (webpod). Adopted results go through a `feat/` branch.

Merges use merge commits: no squash, no history rewriting on shared branches.

## Commits

Every commit ends with the trailer:

```
Co-authored-by: mirrorange <orange@icedeer.net>
```

## Checks

```sh
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
npm install && npm run build
```

`npm run build` includes `@webpodjs/host-exec`, which needs Node's source of its pinned version: downloaded once
(about 50 MB, sha256 checked) into `~/.cache/webpod/node-src/`. Offline, that package is skipped with a warning
that says how to provide the source by hand (`NODE_SRC=...`); see packages/host-exec/README.md "Build".
