# @webpodjs/typescript-wasip1

TypeScript 7's `tsc` is a Go program, which host mode runs as a wasip1/wasm build of the same version
(`packages/host-exec/src/substitutes.js`, EXEC). TypeScript publishes its own, `@typescript/typescript-wasip1-wasm`,
from 7.1 on; for the 7.0 releases this directory makes ours, `@webpodjs/typescript-wasip1`, of the same version and
layout (`lib/tsc.wasm`, the lib files embedded):

```sh
scripts/typescript-wasip1/build.sh v7.0.2 out          # out/webpodjs-typescript-wasip1-7.0.2.tgz, SHA256SUMS, build-info.json
```

- The source is the upstream tag's `tsc/` directory (github.com/microsoft/TypeScript), unmodified; the build is
  `GOOS=wasip1 GOARCH=wasm CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' ./cmd/tsgo` with the Go toolchain its
  `go.mod` names (fetched through `GOTOOLCHAIN`), the version the tag's `internal/core/version.go` has.
- It is built twice, from empty build caches: the two must be the same bytes (their sha256 goes into the package's
  `package.json`, `typescript["lib/tsc.wasm"]`, and `SHA256SUMS`).
- The package: `lib/tsc.wasm`, TypeScript's `LICENSE` and `NOTICE.txt`, a `package.json` and a `README.md`
  (`package.mjs`).

`.github/workflows/typescript-wasip1.yml` runs it every day for the `v7.0.*` tags npm has no build of yet (ours or
TypeScript's), and by hand for a given tag; the tarball is the run's artifact. Publishing is by hand:
`npm publish webpodjs-typescript-wasip1-<version>.tgz --access public`. Once TypeScript publishes its own for every
release, this stops.
