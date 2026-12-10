# Upgrade check

Pods made by one release (*old*), opened by the next (*new*), then by the old one again (a rollback), on one origin and one browser profile, as a user who comes back after a deploy. Run before a release, against the last one.

## Stage the two releases

`stage.sh` unpacks a release's assets into the layout `run.mjs` serves. A release's assets are the files of its GitHub release, or what `scripts/release/build-assets.sh` wrote:

```sh
gh release download v0.2.4 --repo webpodjs/webpod -D /tmp/rel-0.2.4
sh packages/e2e/scripts/upgrade-check/stage.sh /tmp/rel-0.2.4 /tmp/old
sh packages/e2e/scripts/upgrade-check/stage.sh dist/release /tmp/new
```

Each staged directory has `sdk/`, `fs-worker/`, `net-worker/`, `host-exec/` (with the npm tree as `tree.bin`), `engine/` and `images/<name>/`. The `base` image is required. `node-fast` is optional, and its cases are skipped unless both releases have it. Any release can be staged this way, a candidate's too.

## Run

```sh
cd packages/e2e && node scripts/upgrade-check/run.mjs --old /tmp/old --new /tmp/new --out /tmp/upgrade-results
```

Options:

- `--browsers chromium,firefox,webkit` (the default) runs the browsers in parallel. Each gets a fresh persistent profile, and WebKit also an ephemeral context, which has no OPFS: that is the IndexedDB path.
- `--no-npm` leaves out the host `npm install`. It needs the npm registry.
- `--mx-data <bytes>` sets the data disk size for the two-tab cases. The default is 2 GiB, the images' size. Before the second tab's FS Worker panicked with it: with an old release before, pass 1 GiB.

Both releases are served at once on `http://localhost:4173` (`PORT`), under `/old/` and `/new/`, so the origin and its storage stay the same throughout. `fixtures/upgrade.html` boots a pod of either release.

## What it checks

Three phases: A on the old release, B on the new one, C on the old one again. Each pod is booted, checked and disposed in its own page.

- **b**: a new pod resumes from the old release's boot snapshot of `base`; later boots resume too on a release whose snapshot was taken before the data disk (`boot.json` `point` `pre-root`, 0.5 on), else they are cold, with its files either way. On the new release the pod's first boot is cold, its store having only the old release's snapshot; a pre-root one is fetched in the background ("fetched for the next boot" in the log), and the pod's next boot resumes from it.
- **u1** (host mode): files written by the page (nested directories, 8 MiB checked by sha256) and by the guest (a symbolic link, the data disk, `$HOME`), and `node_modules` from a host `npm install` (require, `npm ls`). They are read in B and C, along with what B wrote. Whether `AsyncLocalStorage` follows `await` is recorded (0.3 changed it).
- **m**, **s**: the old release's memory snapshot and disk snapshot, opened by the new one.
  - A memory snapshot is bound to the engine build: it resumes if both releases have the same engine, else the boot falls back to a cold boot that says why. The disks come from the snapshot either way.
  - A disk snapshot is bound to the image: it is restored if the image is the same, else `Pod.boot` is refused with "taken on another image".
- **u2**, **nf2**: new pods made by the new release from its boot snapshots, opened by the old one.
- **nf** (`node-fast`, host mode with its host shares, as webpodexec.top's fast mode, its `build.json`'s): its files, the learned fallback table, node from the guest shell; its PATH and `wpm` are recorded. On the new release, as **b**: cold, then from the store. Also the old release's disk snapshot of it.
- **r**: the new release's disk and memory snapshots, opened by the old one (a rollback).
- **mx**: one pod in two tabs at once, one on each release (a deploy while a tab stays open). Each release holds it in turn and the other joins: both read and write the workspace, the second tab takes over when the holder closes, and every file is there when the pod is opened alone again.
- **pk**, **pk2**, **mx-pk**: pods the new release packed (`workspace: { packs: true }`, docs/design/workspace-packs.md), opened by the old one: one with packs (0.3.1 on) reads them, one without refuses them (EIO, nothing changed) and the new one opens them again; `pk2` went back with `packs: false` first, which every release opens. The new release packs by default in Safari, iOS and Firefox: against a release without packs, any pod it packed there is refused in C, so run it against the last release.
- **e** (WebKit's ephemeral context): a disk snapshot kept in IndexedDB, restored by both releases.

The engines' and images' ids (`engine-manifest.json`, `images/<name>/boot/boot.json`) decide what is expected of the snapshots, a boot snapshot's `point` what is expected of a pod's later boots, and whether the old release's FS Worker knows packs what is expected of `pk`; the first line of output says which apply.

## Results

`<out>/<browser>.json` has every step (its phase, the release, whether it passed, the values it saw). `<out>/summary.md` is a table of steps by browser. The script exits 1 if a step failed, and lists the failed steps.
