# Making a release

All packages share one version (lockstep): the tag `vX.Y.Z` releases `@webpodjs/*@X.Y.Z`, the engine,
the built-in images and their boot snapshots, all built in one run so that the boot snapshots are
bound to the engine of the same release (`docs/design/snapshot.md` §2).

1. Cut `release/X.Y.Z` from `develop`; work for later releases goes on into `develop`. A patch release's branch
   starts from the previous release's tag instead: pick that release's deploy-versions commit (`chore(deploy):
   webpodexec.top and webpodsandbox.top serve vX.Y.Z`, made on `develop` after its deploy) into it first. The sites
   are rebuilt from `deploy/*/versions`, and a version missing there stops being served: `deploy.sh` refuses to
   deploy then (`deploy/check-versions.mjs`: every SDK version on npm from the oldest one listed on).
2. Release candidates come from the release branch (`scripts/release/build-assets.sh X.Y.Z-rc.N`, below)
   and go through the gate (Linux e2e in the three browsers, real devices,
   the compatibility suite). A fix is a branch from `release/X.Y.Z`, merged there and then the release
   branch into `develop`; a change of the engine (`engine-worker.js` too) needs a new rc, since the boot
   snapshots are bound to it.
3. The release: on the release branch, `chore(release): vX.Y.Z` turns `CHANGELOG.md`'s `## Unreleased`
   into `## vX.Y.Z (date)` with a summary; merge the branch into `main` (`--no-ff`) and tag `main`:
   `git tag -a vX.Y.Z && git push origin main vX.Y.Z` (`-rc.N` for a pre-release: npm dist-tag `next`,
   GitHub pre-release); merge the branch back into `develop` (its own entries under a new
   `## Unreleased`). The final assets are built from the tag. Before anything is published, this
   version's sites are deployed from them: its execution origin `https://webpodexec.top/webpod/vX.Y.Z/`
   (`deploy/webpodexec-top`; the SDK's `Pod.defaultExecutionOrigin`, where pods with host processes
   run by default) and its preview relay files (`deploy/webpodsandbox-top/deploy.sh X.Y.Z`). Then
   npm and the GitHub release: an SDK published before its execution origin is up fails every pod
   with `hostExec.node` and no `executionOrigin` (`ENGINE_UNAVAILABLE`, the frame does not answer),
   safely but for everyone.
4. `.github/workflows/release.yml` runs on the tag (when Actions can run; otherwise the same scripts
   run locally, below):
   - `scripts/release/build-assets.sh <version> dist/release`: engine (Docker), FS/net Worker wasm,
     `scripts/release/version.mjs` (versions and the packages' references to each other), `npm
     pack` of every package, the images with `ENGINE=` (boot snapshots with native QEMU 8.2; `base`,
     `node`, `node-fast`, `python`) and npm's tree from the node image (`webpod-npm-tree-<version>.bin`),
     `release.json` (fails if a boot snapshot is bound to another engine), `SHA256SUMS`;
   - `scripts/release/smoke.sh dist/release`: `docs/quickstart.md` in a fresh Vite + React app
     installing the tarballs, built and previewed; headless Chromium boots the node pod from its
     boot snapshot, runs node and sees the preview: for a release on the SDK's default preview
     origin (`https://{id}.webpodsandbox.top/vX.Y.Z/`, deployed in step 3), for a release candidate,
     whose relay is never deployed, on the app's own origin (`SMOKE_PREVIEW=relay` or `app` to
     choose);
   - `scripts/release/changelog.mjs <tag>`: the release notes, the tag's section of `CHANGELOG.md`
     (`## vX.Y.Z`), or without one the `feat`, `fix`, `perf` commit subjects since the previous tag;
   - npm: `npm publish --dry-run` unless the repository variable `NPM_PUBLISH` is `true` (then it
     publishes with the `NPM_TOKEN` secret);
   - a GitHub release with the assets and the notes.
5. `workflow_dispatch` (version, publish) builds and tests the same without a tag or a GitHub
   release; the assets are a workflow artifact.

Locally: `scripts/release/build-assets.sh 0.1.0-rc.0 /tmp/assets && scripts/release/smoke.sh
/tmp/assets` (needs what the workflow installs: Docker, Rust with the wasm32 and musl targets,
wasm-bindgen-cli, clang, node 22, erofs-utils, qemu-system-x86 8.2, zstd, Playwright's Chromium).
`STEPS` and `ENGINE_DIST` rerun single steps. `version.mjs` rewrites the packages' `package.json`
and the SDK's `VERSION` constant (`packages/sdk/src/version.ts`): do not commit that (the repository
stays at `0.0.0`). `index.mjs` and `SHA256SUMS` take only the given version's files from OUT.
