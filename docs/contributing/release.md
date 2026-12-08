# Making a release

[English](release.md) | [简体中文](release.zh-CN.md)

This page is for maintainers. Contributors only need [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Versions and repositories

All packages share one version (lockstep): the tag `vX.Y.Z` releases `@webpodjs/*@X.Y.Z` and the engine (this repository's GitHub release). The built-in images with their boot snapshots, which are bound to that release's engine (`docs/design/snapshot.md` §2), are the release `vX.Y.Z` of [webpodjs/webpod-images](https://github.com/webpodjs/webpod-images), built from this one.

The sites a release needs are repositories of their own, deployed by Cloudflare Workers Builds:

| Repository | Site |
|---|---|
| [webpodjs/webpod-exec](https://github.com/webpodjs/webpod-exec) | webpodexec.top, the execution origin |
| [webpodjs/webpod-sandbox](https://github.com/webpodjs/webpod-sandbox) | webpodsandbox.top, the preview origins |
| [webpodjs/webpod-examples](https://github.com/webpodjs/webpod-examples) | webpod.top, the demo |

## Branches

`main` is the only long-lived branch. Every change, release preparation included, is a pull request into `main` from a topic branch (`feat/...`, `fix/...`, `docs/...`; see CONTRIBUTING.md), and releases are tags on `main`.

A patch release for an older line, once `main` has moved on to the next minor version, comes from a branch `release/X.Y` cut from the line's latest tag: the fixes are merged into `main` first and cherry-picked onto `release/X.Y`, which is tagged as below.

## Steps

1. **Release notes.** Open a pull request that adds `docs/release-notes/X.Y.Z.md` and `docs/release-notes/X.Y.Z.zh-CN.md`: highlights, what an app has to change (link to the upgrade guide when there is one) and known issues, against the previous release. Merge it into `main`.
2. **Release candidate (optional).** For a release with engine or storage changes, tag `vX.Y.Z-rc.N` on `main` (step 3 below, with the `-rc.N` suffix: a GitHub pre-release, npm dist-tag `next`) and tag webpod-images the same. Run the gate on the two releases' assets: `scripts/release/gate-linux.sh <assets dir> <out dir>` (checksums, the sites' versions, the tree's own tests, the browser harnesses and the e2e suites in the three browsers; the script's header lists the items). A fix goes into `main` as usual and takes a new rc; so does any change of the engine (`engine-worker.js` too), since the boot snapshots are bound to it.
3. **Tag.** `git tag -a vX.Y.Z -m vX.Y.Z <commit> && git push origin vX.Y.Z`.
4. **This repository's release.** `.github/workflows/release.yml` runs on the tag (when Actions cannot run, the same scripts run locally, below): `scripts/release/build-assets.sh <version> dist/release` (the engine with Docker, the FS and net Worker wasm, `scripts/release/version.mjs` for the versions and the packages' references to each other, `npm pack` of every package, `release.json`, `SHA256SUMS`), `scripts/release/changelog.mjs <tag>` (the release's notes: `docs/release-notes/X.Y.Z.md` as of the tag, its relative links made absolute, or without one the `feat`, `fix` and `perf` commit subjects since the previous tag; then the list of assets), `npm publish --dry-run`, and the GitHub release with the assets and those notes.
5. **Preview origins.** Once the release is out, in webpod-sandbox: `sh build.sh X.Y.Z <the release's SDK dist>` and `CLOUDFLARE_ENV=production sh deploy.sh`, then commit its `versions` (Workers Builds deploys every later push; webpod-sandbox's README). The images' smoke test below checks the preview on them.
6. **Images.** Tag webpod-images' `main` `vX.Y.Z` (`git tag vX.Y.Z && git push origin vX.Y.Z` there). Its `release.yml` checks out this repository's tag, builds the images with boot snapshots for this release's engine and npm's tree for host processes, runs `scripts/release/smoke.sh` against the two releases and makes its release. The smoke test follows `docs/quickstart.md` in a fresh Vite + React app that installs the tarballs, builds and previews it; headless Chromium boots the node pod from its boot snapshot, runs node and opens the preview: for a release on the SDK's default preview origin `https://{id}.webpodsandbox.top/vX.Y.Z/` (deployed in step 5), for a release candidate, whose preview origin is never deployed, on the app's own origin (`SMOKE_PREVIEW=relay` or `app` chooses).
7. **Execution origin.** Add `X.Y.Z` to webpod-exec's `versions` and push; Workers Builds rebuilds webpodexec.top from the releases and uploads the new version's images to R2 (webpod-exec's README). Every version stays listed: its `deploy.sh` refuses a list that lacks a published version (`check-versions.mjs`: every SDK version on npm from the oldest one listed on), which the site would otherwise stop serving.
8. **npm.** Run `.github/workflows/publish.yml` by hand (version, publish), which publishes the release's tarballs, and only now: an SDK published before its execution origin `https://webpodexec.top/webpod/vX.Y.Z/` is up fails every pod with `hostExec.node` and no `executionOrigin` (`ENGINE_UNAVAILABLE`: the frame does not answer). It publishes with npm trusted publishing (OIDC, npm 11.5.1 or later, with provenance), no token: each published package (`@webpodjs/abi`, `sdk`, `fs-worker`, `net-worker`, `react`, `vite-plugin`) has, in its settings on npmjs.com, a trusted publisher of GitHub Actions with the organization `webpodjs`, the repository `webpod` and the workflow `publish.yml` (no environment). A package's `repository.url` must stay `github.com/webpodjs/webpod`.
9. **Demo.** Move webpod-examples' `@webpodjs/*` dependencies to `X.Y.Z` and push; Workers Builds rebuilds webpod.top (its `site/README.md`).

## Without a tag, and locally

`workflow_dispatch` of release.yml (version) and of webpod-images' release.yml (version) build and test the same without a tag or a GitHub release; the assets are workflow artifacts.

Locally: `scripts/release/build-assets.sh 0.1.0-rc.0 /tmp/assets` (needs what the workflow installs: Docker, Rust with the wasm32 and musl targets, wasm-bindgen-cli, clang, node 22, zstd), then in webpod-images `ENGINE_DIST=<the engine unpacked> WEBPOD=<this checkout> sh release.sh 0.1.0-rc.0 /tmp/images` (erofs-utils, qemu-system-x86 8.2; webpod-images' README), and `scripts/release/smoke.sh` on a directory with both (Playwright's Chromium). `STEPS` and `ENGINE_DIST` rerun single steps. `version.mjs` rewrites the packages' `package.json` and the `VERSION` constants of the SDK (`packages/sdk/src/version.ts`), host-exec's Workers (`packages/host-exec/src/worker.js`, `wasi-worker.js`) and the net Worker (`packages/net-worker/src/worker.js`), which the SDK compares with its own at their boot: do not commit that (the repository stays at `0.0.0`). `index.mjs` and `SHA256SUMS` take only the given version's files from OUT.
