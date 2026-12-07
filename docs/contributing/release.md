# Making a release

All packages share one version (lockstep): the tag `vX.Y.Z` releases `@webpodjs/*@X.Y.Z` and the engine
(this repository's GitHub release), and the built-in images with their boot snapshots, bound to that release's
engine (`docs/design/snapshot.md` §2), are [webpodjs/webpod-images](https://github.com/webpodjs/webpod-images)'
release `vX.Y.Z`, built from this one. The sites a release needs are repositories of their own, deployed by
Cloudflare Workers Builds: [webpodjs/webpod-exec](https://github.com/webpodjs/webpod-exec) (webpodexec.top, the
execution origin) and [webpodjs/webpod-sandbox](https://github.com/webpodjs/webpod-sandbox) (webpodsandbox.top, the
preview origins); the demo, webpod.top, is [webpodjs/webpod-examples](https://github.com/webpodjs/webpod-examples)'.

1. Cut `release/X.Y.Z` from `develop`; work for later releases goes on into `develop`. A patch release's branch
   starts from the previous release's tag instead.
2. Release candidates come from the release branch (`scripts/release/build-assets.sh X.Y.Z-rc.N`, then
   webpod-images' `release.sh X.Y.Z-rc.N` with that engine, below) and go through the gate
   (`scripts/release/gate-linux.sh` on the two together: Linux e2e in the three browsers, real devices, the
   compatibility suite). A fix is a branch from `release/X.Y.Z`, merged there and then the release branch into
   `develop`; a change of the engine (`engine-worker.js` too) needs a new rc, since the boot snapshots are bound to it.
3. The release: on the release branch, `chore(release): vX.Y.Z` turns `CHANGELOG.md`'s `## Unreleased`
   into `## vX.Y.Z (date)` with a summary; merge the branch into `main` (`--no-ff`) and tag `main`:
   `git tag -a vX.Y.Z && git push origin main vX.Y.Z` (`-rc.N` for a pre-release: npm dist-tag `next`,
   GitHub pre-release); merge the branch back into `develop` (its own entries under a new `## Unreleased`).
4. `.github/workflows/release.yml` runs on the tag (when Actions can run; otherwise the same scripts run locally,
   below): `scripts/release/build-assets.sh <version> dist/release` (engine with Docker, FS/net Worker wasm,
   `scripts/release/version.mjs` (versions and the packages' references to each other), `npm pack` of every
   package, `release.json`, `SHA256SUMS`), `scripts/release/changelog.mjs <tag>` (the release notes: the tag's
   section of `CHANGELOG.md`, or without one the `feat`, `fix`, `perf` commit subjects since the previous tag),
   `npm publish --dry-run`, and the GitHub release with the assets and the notes.
5. The preview origins: once the release is out, `webpod-sandbox`'s `sh build.sh X.Y.Z <the release's SDK dist>`
   and `CLOUDFLARE_ENV=production sh deploy.sh`, then commit its `versions` (Workers Builds deploys every later
   push; webpod-sandbox's README). The images' smoke test below shows the preview on them.
6. The images: tag webpod-images' `main` `vX.Y.Z` (`git tag vX.Y.Z && git push origin vX.Y.Z` there). Its
   `release.yml` checks out this tag, builds the images with boot snapshots for this release's engine and npm's tree
   for host processes, runs `scripts/release/smoke.sh` against the two releases (`docs/quickstart.md` in a fresh
   Vite + React app installing the tarballs, built and previewed; headless Chromium boots the node pod from its boot
   snapshot, runs node and sees the preview: for a release on the SDK's default preview origin
   `https://{id}.webpodsandbox.top/vX.Y.Z/`, deployed in step 5; for a release candidate, whose relay is never
   deployed, on the app's own origin; `SMOKE_PREVIEW=relay` or `app` to choose), and makes its release.
7. The execution origin: add `X.Y.Z` to webpod-exec's `versions` and push; Workers Builds rebuilds webpodexec.top
   from the releases and uploads the new version's images to R2 (webpod-exec's README). Every version stays listed:
   its `deploy.sh` refuses a list that lacks a published version (`check-versions.mjs`: every SDK version on npm
   from the oldest one listed on), which the site would otherwise stop serving.
8. npm: `.github/workflows/publish.yml` by hand (version, publish) publishes the release's tarballs, only now: an
   SDK published before its execution origin `https://webpodexec.top/webpod/vX.Y.Z/` is up fails every pod with
   `hostExec.node` and no `executionOrigin` (`ENGINE_UNAVAILABLE`, the frame does not answer), safely but for
   everyone. It needs the `NPM_TOKEN` secret.
9. The demo: move webpod-examples' `@webpodjs/*` dependencies to `X.Y.Z` and push; Workers Builds rebuilds webpod.top
   (its `site/README.md`).

`workflow_dispatch` of release.yml (version) and of webpod-images' release.yml (version) build and test the same
without a tag or a GitHub release; the assets are workflow artifacts.

Locally: `scripts/release/build-assets.sh 0.1.0-rc.0 /tmp/assets` (needs what the workflow installs: Docker, Rust
with the wasm32 and musl targets, wasm-bindgen-cli, clang, node 22, zstd), then in webpod-images
`ENGINE_DIST=<the engine unpacked> WEBPOD=<this checkout> sh release.sh 0.1.0-rc.0 /tmp/images` (erofs-utils,
qemu-system-x86 8.2; webpod-images' README), and `scripts/release/smoke.sh` on a directory with both
(Playwright's Chromium). `STEPS` and `ENGINE_DIST` rerun single steps. `version.mjs` rewrites the packages'
`package.json` and the SDK's `VERSION` constant (`packages/sdk/src/version.ts`): do not commit that (the repository
stays at `0.0.0`). `index.mjs` and `SHA256SUMS` take only the given version's files from OUT.
