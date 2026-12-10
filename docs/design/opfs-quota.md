# OPFS and the origin's quota: what a pod's files cost, and storing small files together

Status: the changes proposed in §5 are implemented: npm's packuments kept compressed (§5.1: gzip on WebKit in 0.3.1, zstd in every browser from 0.3.2), the data disk's chunks presized (§5.2, 0.3.1), small files packed (§5.3, opt-in in 0.3.1, by default in Safari, iOS and Firefox from 0.3.2, in Chromium from 0.5; the format is [workspace-packs.md](workspace-packs.md)) and room kept for the metadata log (§5.4, 0.3.2). The measurements below were taken with 0.3.1 pre-releases (dev.6, rc.0) in December 2026.

A nuxt `npm install` used about 1 GB of WebKit/Linux's quota for a 204 MB `node_modules`, and a benchmark install took +441 MB on iOS 18.6 against +101 MB on iOS 26.0. This page says how the FS Worker lays out a pod in OPFS, how each browser charges OPFS files (measured), where an install's quota goes (measured in a pod, and modelled for iOS 18), and what was changed, with the expected gains. The probes are `packages/e2e/fixtures/opfs-quota`, `packages/e2e/scripts/opfs-quota.mjs` and `packages/e2e/scripts/opfs-usage.mjs`.

## Summary

1. **On WebKit/Linux the nuxt install's gigabyte is mostly npm's own cache, not the per-file rule.** In a node-fast pod (dev.6, host `npm install nuxt`), OPFS held 847 MiB: `webpod-home` (host processes' `$HOME`) **604 MiB**, `webpod-ws` (the workspace: `node_modules`) 193 MiB, the data disk 37 MiB, snapshot chunks 12 MiB. The 604 MiB is `~/.npm/_cacache`: npm 10's arborist fetches every package's *full* packument (`fullMetadata: true`), and nuxt's 620 packuments are 576 MB (`@prisma/client` alone 69 MB, `drizzle-orm` 65 MB), its tarballs 54 MB. Chromium holds the same files; only WebKit's 1 GB quota makes it fail. The workspace is charged at its size there: since the FS Worker writes new objects with `createWritable` on WebKit where it exists.
2. **WebKit charges a file a sync access handle (SAH) wrote by its capacity, not its size**: at least 1 MiB, then the next power of two *above* the furthest byte written (1 MiB written in one call: 2 MiB; 4 MiB: 8 MiB), for as long as the page lives; truncating or removing it gives nothing back until the page is gone. `createWritable` files are charged at their size. Chromium and Firefox charge bytes either way. (WebKit 27.2 on Linux, Safari 27.2 on macOS, iOS 26.0 and 18.6 alike.)
3. **iOS 18 has no `createWritable`**, so every object goes through a SAH there. Modelled with WebKit's rule, nuxt's `node_modules` costs 1276 MB on iOS 18 against 211 MB of bytes, its npm cache 1475 MB against 631: **2.75 GB for an 841 MB install**; gatsby's `node_modules` (10954 objects past the inline budget) **11.9 GB for 442 MB**.
4. Changes, by gain for the effort (all implemented, see the status above):
   - **npm's packuments kept compressed in the persisted `$HOME`** (every browser, zstd, from 0.3.2; 0.3.1: gzip, WebKit only, §5.1): nuxt's npm cache 629 → 154 MiB in a pod (Chromium), and the install that filled WebKit's 1 GB passes (648 MiB), the largest single gain, and a small change (§5.1).
   - **The data disk's chunk files presized** to `4 MiB - 1` (WebKit): a chunk written to its end, as most of ext4's are, costs 4 MiB instead of 8 (measured). A few lines in `opfs_chunked.rs` (§5.2).
   - **Small files packed** (iOS 18, and any later SAH write on WebKit): content objects up to 256 KiB appended to 64 MiB pack files instead of one OPFS file each; nuxt's `node_modules` on iOS 18 1276 → 301 MB, gatsby's 11.9 GB → 672 MB. A new content store behind the existing `ContentStore` trait, with compaction and a format version (§5.3).
   - With all three, nuxt's install on iOS 18 **2.75 GB → about 375 MB**; on Safari 27 / iOS 26 **841 → 265 MB** (modelled with the packuments out of the cache; kept gzipped, they add their 78 MB).

## 1. How a pod is laid out in OPFS

| OPFS path | What | Written with | Size of a file |
|---|---|---|---|
| `webpod-ws/<pod>/meta.a`, `meta.b` | the workspace's metadata log, two halves (generations): every inode and entry, and the bytes of files up to 16 KiB (`INLINE_MAX`) while their total stays under 64 MiB (`INLINE_BUDGET`) | SAH (appends; compaction writes the other half); in WebKit kept `2^k - 1` bytes long ahead of its records (§5.4) | grows with the tree: 25 MiB for nuxt's |
| `webpod-ws/<pod>/blobs/<inode>` | a workspace file's contents past the inline limit, one OPFS file per inode | new: `createWritable` at close on WebKit where it exists and the quota is small (`writable_create`), else SAH; later writes SAH | the file's |
| `webpod-home/<pod>/...` | host processes' `$HOME` (`/root`), the same store as the workspace | as `webpod-ws` | |
| (memory) | host processes' `/tmp` (`webpod-tmp`, at most 512 MiB) | — | |
| `webpod-pods/<pod>/data/<i>` | the data disk (the guest's ext4), chunk `i` of 4 MiB (`DATA_CHUNK`), made when first written | SAH | up to 4 MiB |
| `webpod-chunks/<hh>/<hash>` | the root image's chunk cache, content-addressed, every image and pod of the origin | `createWritable` (WebKit with a small quota) or SAH | the image's chunk size |
| `webpod-snapshots/...`, `webpod-snapshot-chunks/...` | snapshots and their 256 KiB chunks (boot snapshot imports too), shared by the origin's pods | `createWritable` (WebKit with a small quota; the chunks wherever it exists but on WebKit with a large one) or SAH | 256 KiB |
| `webpod-snapshot-chunks/packs/<manifest id>` | a RAM's pack: its chunks' stored bytes in one file, which a warm boot reads in one ([snapshot.md](snapshot.md), "RAM packs"); a cache, written once the pod is up | `createWritable` (as the chunks) or SAH (its header last) | the RAM's stored chunks: 39 MB for `node-fast`'s |

The guest sees none of this: `/workspace` and the shares are 9P from the metadata layer ([workspace-fs.md](workspace-fs.md)), the data disk a block device. A workspace snapshot or export reads files through the `Workspace` API (`workspace/dump.rs`), not OPFS files.

## 2. How browsers charge OPFS files

`fixtures/opfs-quota` writes n files per case in a directory of its own (a SAH, `createWritable`, or created only), reads `navigator.storage.estimate()` until it settles, removes the directory and reads again; `scripts/opfs-quota.mjs` runs it in each Playwright browser's persistent profile, top-level and in a frame of another site. KiB charged per file, top-level (Linux, Playwright 1.65.1's Chromium and Firefox, WebKit 27.2):

| Case (n files) | Chromium | Firefox | WebKit |
|---|---|---|---|
| create only (0 B) (64) | 0.1 | 0.0 | 0.0 |
| SAH opened, 0 B (64) | 0.1 | 0.0 | 0.0 |
| SAH 1 KiB (64) | 1.1 | 1.0 | 1024 |
| writable 1 KiB (64) | 1.1 | 1.0 | 1.0 |
| SAH 4 KiB (32) | 4.1 | 4.0 | 1024 |
| SAH 16 KiB (32) | 16 | 16 | 1024 |
| SAH 64 KiB (32) | 64 | 64 | 1024 |
| writable 64 KiB (32) | 64 | 64 | 64 |
| SAH 256 KiB (16) | 256 | 256 | 1024 |
| SAH 1 MiB (8) | 1024 | 1024 | 2048 |
| SAH 1 MiB + 1 (8) | 1024 | 1024 | 2048 |
| writable 1 MiB + 1 (8) | 1024 | 1024 | 1024 |
| SAH 1.5 MiB (8) | 1536 | 1536 | 2048 |
| SAH 4 MiB (4) | 4096 | 4096 | 8192 |
| SAH 1 B at 8 MiB (sparse) (4) | 8192 | 8192 | 16384 |
| SAH 4 MiB, truncated to 1 KiB (4) | 1.1 | 1.0 | 8192 |
| SAH 64 KiB x 16 appends (4) | 1024 | 1024 | 1024 |
| SAH truncate(1.5 MiB), then write it (8) | 1536 | 1536 | 2048 |
| SAH truncate(4 MiB), then write it (4) | 4096 | 4096 | 8192 |
| SAH truncate(5 MiB), then write it (4) | 5120 | 5120 | 8192 |
| SAH truncate(20 KiB), then write it (32) | 20 | 20 | 1024 |
| SAH truncate(4 MiB - 1), then write 4 MiB (4) | 4096 | 4096 | 4096 |
| SAH truncate(1 MiB - 1), then write 1 MiB (8) | 1024 | 1024 | 1024 |
| SAH 4 KiB at 4 MiB - 4 KiB after truncate(4 MiB - 1) (4) | 4096 | 4096 | 4096 |
| SAH 4 KiB at 0, then 4 KiB at 4 MiB - 4 KiB (4) | 4096 | 4096 | 8192 |
| SAH 1 KiB in 1 file x 64 dirs (64) | 1.3 | 1.0 | 1024 |
| **removed: given back at once** | all | all | none |
| quota of the origin (MiB) | 10240 | 10240 | 1000 |

- **Chromium, Firefox**: the bytes (Chromium about 100 bytes more per entry), whatever wrote them; a removal is given back at once.
- **WebKit (27.2, Linux)**: a SAH-written file costs its capacity: 1 MiB at the first write, and when a write needs more, the smallest power of two above what it needs (so one 1 MiB write takes 2 MiB, appends that end exactly at 1 MiB stay at 1 MiB). `truncate(n)` first reserves the same (4 MiB: 8 MiB), but `truncate(n - 1)` reserves the power of two at or above `n`, which a write up to `n` then fits: 4 MiB costs 4 MiB. Truncating to less keeps the capacity. `createWritable` files cost their bytes. **Nothing removed is given back while the page lives**; a new page (the old one closed) or a restart reads the real usage. A frame of another site gets 100 MiB, which the probe's SAH cases overrun (its readings past that are not meaningful).
- **Safari 27.2 (macOS)**: every row as WebKit's on Linux, `truncate(n - 1)` included; nothing given back while the page lives (614 MiB at its end), 0 once it is closed. Its quota is 78643 MiB top-level, 7864 MiB in a frame of another site.
- **iOS 26.0, iOS 18.6 (the Simulators)**: every SAH row as above, `truncate(n - 1)` included; iOS 26.0's `createWritable` costs bytes, iOS 18.6 has none (its "writable" rows: "no createWritable"); nothing given back while the page lives, 0 once it is closed. Quota 39322 MiB top-level, 3932 MiB in a frame (a tenth, as Safari's). The numbers (iOS 18.6 4.4 times iOS 26.0's) are iOS 18 having no `createWritable`.
- **`createWritable` with more than one `write()`**: WebKit counts each write the file's size after it (a 100 KiB file in three writes: 260 KiB; a 64 MiB one in four of 16 MiB: 160 MiB) until it measures the origin's files again, which it does before it refuses a request: as many files fit as in one write each (Linux: 15 of 64 MiB in a quota of 1000 MiB, in writes of 4 MiB too), and Safari and iOS, whose quota is tens of GB, raise it themselves (×4, no prompt). Only `estimate()` shows the count, until WebKit measures (Linux) or while the page lives (Safari, iOS). One write of a large Blob costs WebKit's network process a copy of it, which it keeps a while: a new 180 MiB file +283 MB on Safari, +548 on iOS 26 (in writes of 16 MiB +13, +21), a 64 MiB one through the FS Worker on Linux +233 (in writes of 16 MiB +138). So the FS Worker writes a new object in one write up to 16 MiB, past it in writes of a quarter of it (16 to 64 MiB) with the rest first: counted at most 2.5 times its size up to 256 MiB. On Linux 15 files of 64 MiB fit a quota of 1000 MiB so in three runs out of three (0.3.1: 14, 14, 15). Every stream also leaves a copy of the whole file in the browser's temporary directory however many writes it has.
- **A new file still open when the workspace syncs** (every second): it gets its object then, with `createWritable` and the bytes so far, which the FS Worker keeps and writes whole again at the file's close when they changed (until 0.3.2 its later bytes went through a sync access handle: 16 MiB + 4 KiB written across a sync, 40 MiB of the estimate; 16 since). The page's `writeFile` says which write is the file's last, its close. A file that changed at more than three syncs while open (a log) goes through a sync access handle, as one past the bytes the FS Worker holds for creations (`BUFFERED_MAX`, 64 MiB) does past them: **a known limitation** where `createWritable` is used, WebKit counting those bytes the next power of two above the file's last byte while its handle is open (the FS Worker closes it at the file's close: a quota of 1000 MiB on Linux holds 9 new files of 100 MiB so, 7 with the handles left open).
- **Safari and iOS: sync access handles for every file**: every `createWritable` stream leaves a copy of the whole file in the browser's temporary directory, which WebKit never removes (it copies the swap file over the file at `close`; macOS clears files unused for three days, iOS when it needs the room): the team's Mac had 39 GB of them after four days of test runs. A SAH's grants (1 MiB a file at least) are no limit where the quota is large, as WebKit measures the origin's files before it refuses a request: in a frame of another site (reported 7864 MiB on Safari, 3932 on iOS, growing with the usage up to 56955 on the team's Mac) 100,000 new files through SAHs on Safari, 60,000 on iOS (100 and 60 GB of grants, 3.8 and 2.3 GB on disk), went in without an error, the estimate falling back to the disk each time WebKit measured. So the FS Worker writes new files with `createWritable` only where `estimate().quota` is under 2 GiB as it starts (Playwright's WebKit on Linux: 1000 MiB, 100 MiB in such a frame; Safari reports 82 GB, iOS 41 GB, a tenth of it in such a frame), and through a SAH otherwise, snapshot chunks too (`createWritable` made them whole for another tab's reads: one SAH write, which WebKit grants before it writes, and chunks are verified when read); a full estimate is no full origin there (it counts the grants since WebKit last measured: nuxt's 13,236 files, 139 MiB, 1111 MiB a round while the page lives). nuxt's files through SAHs on Safari / iOS took 308 / 442 ms, with `createWritable` 509 / 741 (2066 copies, 228 MiB, after two rounds); a 512 MiB snapshot's chunks 580 / 781 ms, 1068 / 1474 (512 MiB of copies).

## 3. Where an install's quota goes

`scripts/opfs-usage.mjs` boots a pod of a staged release (node-fast, host processes, `pod-live`) in a persistent profile, runs `npm install nuxt` in `/workspace/app` on the host, reads `estimate()`, the FS Worker's workspace stats and, once the pod is disposed, what OPFS holds (dev.6, Linux):

| | WebKit | Chromium |
|---|---|---|
| `npm install nuxt` (469 packages) | 116 s | 52 s |
| usage booted / after the install | 27.5 / **993.9 MiB** (quota 1000) | 23.8 / 1003.5 MiB |
| usage after dispose / a new page / the browser restarted | 5.0 / 5.0 / 846.6 MiB | 873.6 / 873.6 / 26.7 MiB |
| `webpod-home` (`~/.npm`) | 754 files, **603.7 MiB** | 754 files, 603.9 MiB |
| `webpod-ws` | 1049 files, 192.5 MiB: 1047 objects, 167.8 MiB (727 up to 64 KiB, 308 up to 1 MiB, 12 above: 96.3 MiB); log 24.7 MiB | the same, log 26.1 MiB |
| data disk, snapshot chunks, chunk cache | 36.8, 12.1, 1.0 MiB | 36.8, 37.2, 1.0 MiB |

WebKit's in-page usage (994 MiB) is the files (847 MiB) plus the SAH capacities above their sizes (data disk chunks, the log, objects written again after their creation); WebKit's reading after dispose and Chromium's after a restart are the browsers' lazy recounts, not the files.

The same installs natively, each with an empty npm cache, give the files' sizes; with the FS Worker's layout (inline up to 16 KiB while 64 MiB lasts, an OPFS file each above) and WebKit's rule, a model of each browser (`createWritable`: Safari 27, iOS 26, Chromium, Firefox; SAH: iOS 18; MB):

| Project | Part | Bytes (OPFS files) | `createWritable` | SAH (iOS 18) | SAH, objects up to 256 KiB packed |
|---|---|---|---|---|---|
| nuxt (469 packages) | `node_modules` | 211 (1047) | 211 | 1276 | 301 |
| | npm cache: packuments | 576 (576) | 576 | 1245 | 921 |
| | npm cache: tarballs, index | 54 (175) | 54 | 229 | 92 |
| | **the install** | **841** | **841** | **2750** | **1296** |
| | without packuments | 265 | 265 | 1505 | **375** |
| vite + React (create-vite's template) | `node_modules` | 64 (291) | 64 | 351 | 93 |
| | npm cache: packuments | 146 (200) | 146 | 363 | 236 |
| | npm cache: tarballs, index | 13 (48) | 13 | 59 | 22 |
| | **the install** | **224** | **224** | **774** | **347** |
| | without packuments | 77 | 77 | 411 | **128** |
| gatsby | `node_modules` | 442 (10954) | 442 | 11878 | 672 |
| | npm cache: packuments | 695 (990) | 695 | 1757 | 1019 |
| | npm cache: tarballs, index | 114 (317) | 114 | 434 | 167 |
| | **the install** | **1251** | **1251** | **17771** | **1832** |
| | without packuments | 556 | 556 | 15826 | **815** |

The model's workspace objects for nuxt are the pod's (1047), and its cache files the pod's `webpod-home` (754).

## 4. What it means

- **Everywhere**: npm's packuments are most of an install's quota (nuxt 576 of 841 MB, vite + React 146 of 224, gatsby 695 of 1251), persisted in `webpod-home` with the pod, so that a later install revalidates them (a 304) rather than downloads them again. On WebKit an install that fills the quota cannot be helped by `npm cache clean` or `rm -rf node_modules` until the page is reloaded.
- **iOS 18**: every object costs 1 MiB or more. 1047 objects for nuxt, 10954 for gatsby (many small files past the 64 MiB inline budget): `node_modules` costs 6 to 27 times its bytes.
- **WebKit, any version**: what a SAH writes still costs its capacity: the data disk (every full 4 MiB chunk 8 MiB), the metadata log, an object written again after its creation (an edited file, a rewritten `package-lock.json`).

## 5. Changes

### 5.1 npm's packuments not kept in `$HOME` as they are (all browsers)

**Chosen (0.3.1): option 4 below, packuments kept gzipped.** What host processes' npm keeps in `~/.npm/_cacache` is persisted with the pod (`webpod-home`). On WebKit only, at level 1: host processes' gzip is pako, JavaScript, and at level 6 in every browser (0.3.1-rc.0 and rc.1) it made nuxt's install 12.5 s slower on Chromium, kit's 3.7 s; Chromium's and Firefox's quotas are not the tight ones. Level 1 halves its time; nuxt's packuments take 91 MB instead of 78 (natively: the cache 156 MB instead of 143). `WEBPOD_NPM_PACKUMENT_GZIP=1` gzips them in any browser, `=0` in none.

**0.3.2: zstd at level 1, in every browser**, under the packument's key with ` webpod-zstd` after it (the suffix is the format: 0.3.1's npm reads ` webpod-gzip` and the plain key only), its metadata `webpodZstd`. It costs an install little or nothing where gzip, even zlib's own deflate as wasm, costs 5 to 8 s: nuxt's in host-exec's harness (an in-memory workspace) 21.3 s instead of 23.2 not compressed in Chromium, 32.1 instead of 34.4 in WebKit, 39.8 instead of 37.8 in Firefox (wasm gzip: 30.0, 41.5, 49.2; pako's: 38.4, 48.1, 67.7), again from its cache 16.4 s instead of 18.8 (Chromium); its 600 MB of packuments take 118 MB (gzip: 141), kit's 170 MB 39 (its install 4.7 s instead of 4.9 in Chromium, 7.1 instead of 7.0 in WebKit, 7.9 instead of 8.1 in Firefox). A lookup takes zstd's entry, then gzip's (0.3.1's), then the plain one; an invalidation (a PUT, a cached body's EINTEGRITY) removes all three. A process that has no zstd (its page could not fetch zstd.wasm, 482 KB, which host-exec fetches when it is first used) keeps them gzipped and does not look for zstd's. `WEBPOD_NPM_PACKUMENT_GZIP=0` keeps them as npm does.

The options, as first listed and as measured:

1. **Packuments not stored**: host processes' npm with make-fetch-happen's `cache: "no-store"` for registry metadata requests (tarballs still cached): a patch of npm's files when its read-only tree is made (build-assets.sh's `npm-tree.mjs` step). A later install downloads each packument again (nuxt: 576 MB) unless the browser's HTTP cache has it: the net Worker's `fetch` goes through it, it revalidates with the registry's ETags, and it is not the origin's storage quota (whether browsers keep 60 MB entries there is to check). Saves 576 of 841 MB for nuxt.
2. **Abbreviated packuments** (`application/vnd.npm.install-v1+json`): npm 10's arborist asks for full metadata (`#fetchManifest`: `fullMetadata: true`); the abbreviated documents are a fraction of the size. A change of npm's behaviour, with more to check (what of the full documents an install uses) than 1.
3. **Pruned after an install**: drop the packument entries when npm exits. Helps the next page load on WebKit only (nothing is given back in the page), Chromium and Firefox at once.
4. **Kept gzipped**: make-fetch-happen stores a packument's body gzipped and gunzips it when it answers from the cache, under the packument's key with ` webpod-gzip` after it (the guest's npm, unchanged, does not read those; the changed one still reads the entries an unchanged npm kept). nuxt's 618 packuments, 576 MB, take 78 MB gzipped (-6; 5 s to compress natively).

Why npm fetches full packuments: arborist's `#fetchManifest` asks for them unconditionally (npm 10.9.9), not for a configuration or a command. With the abbreviated ones (2, natively, nuxt in a new project) the cache is 298 MB instead of 618 and the install 34 s instead of 52, but the lockfile loses its 576 `license` fields and `node_modules` gets musl's native packages on glibc too (`@rolldown/binding-linux-x64-musl`: the abbreviated documents have no `libc`, which npm filters optional dependencies by). 4 natively, nuxt: the cache 618 → 143 MB, the install 50 s, the lockfile and `node_modules` those of npm unchanged, and `npm ci --offline`, a new project's `npm install --offline` (from this npm's cache and from one an unchanged npm kept), `--prefer-online` (304s) then `--offline`, and `npm cache verify` all work.

The guest's own npm (without host processes) keeps its cache on the data disk, which 1 and 3 would not reach.

Measured in a node-fast pod, `opfs-usage.mjs --steps` (`steps-npm.json`; "offline": the browser's requests to registry.npmjs.org aborted), MiB of the origin's usage after each step. Today: dev.6's npm tree (Chromium), rc.0's (WebKit); 1: a first version of `packages/host-exec/scripts/npm-patches.mjs` (`no-store`) appended to dev.6's tree; 4: the 0.3.1 `npm-patches.mjs` appended to rc.0's tree, as `build-assets.sh` does. Chromium:

| Step | Today | 1: not kept | 4: gzipped |
|---|---|---|---|
| `npm install nuxt` in a new project | 1032, 90 s | 513, 105 s | **546**, 90 s |
| `rm -rf node_modules && npm ci` | 1177 | 650 | 693 |
| the same offline | 1223: works | 670: works | 749: works |
| `rm -rf node_modules && npm install` offline (the lockfile's packages) | 1226: works | 672: works | 749: works |
| another project, `npm install nuxt` offline | E502 (npm revalidates) | E502 | E502 |
| the same with `--offline` | **works** (469 packages from the cache), 1429 | **ENOTCACHED** (no packument) | **works**, 952 |
| the same online (5 more packages) | 1542 | — | 1065 |
| OPFS at the end: `webpod-home` (npm's cache) | 629 (763 files) | — | **154** (594 files) |

WebKit (Playwright's, a persistent profile; the origin's quota 1000 MiB):

| Step | Today | 4: gzipped |
|---|---|---|
| `npm install nuxt` in a new project | **nospc** (the packuments fill the quota) | **648**, 95 s |
| `rm -rf node_modules && npm ci` | fails (no lockfile), and so does each step after | 757 |
| the same offline | | 963 |
| `rm -rf node_modules && npm install` offline | | 803 |
| another project, `npm install nuxt` offline | | E502 |
| the same with `--offline` | | works, 921 |
| the same online | | nospc (921 before it; 772 after the browser's restart: what the `rm -rf`s removed is not all given back in the page) |
| after the browser's restart | 655 (`webpod-home` 604) | 772 (`webpod-home` 155, the two projects' `node_modules` 539) |

What 1 changes, and 4 does not: an install that must resolve packages (a new project, a new dependency) needs the network, even with `--offline`; a project's own lockfile installs (`npm ci`, `npm install` with nothing new) work offline as before, from the cached tarballs. Each such resolving install downloads the full packuments again (nuxt: 576 MB), where npm revalidated its cached ones. With 4 the install takes as long as today's (Chromium 90 s), and everything works offline as today. (The `rm -rf` steps' time is the guest's `rm` of 11,700 files over 9P: about 110 s.)

### 5.2 The data disk's chunks presized (WebKit)

`OpfsChunkedDevice` makes a chunk file at its first write; the write that reaches the chunk's end (4 MiB) makes WebKit reserve 8 MiB. `truncate(DATA_CHUNK - 1)` when a chunk file is made (or before a write that extends a chunk to its end) makes it 4 MiB (measured: "SAH truncate(4 MiB - 1), then write 4 MiB" and "4 KiB at 4 MiB - 4 KiB after truncate(4 MiB - 1)" both 4 MiB). A chunk then costs 4 MiB from its first write (a sparse one: a write at its start cost 1 MiB), which ext4's chunks are mostly not. Other browsers: the file reads as zeros to its end, already the semantics of a short chunk. The same `n - 1` reservation helps any SAH file whose size is a power of two.

### 5.3 Small files packed (iOS 18; SAH writes on WebKit)

Implemented, with a different format: [workspace-packs.md](workspace-packs.md) settled it (extents recorded in the metadata log, version 2, rather than a pack index of their own; packs not presized; compaction during the session as well as at open; a guard that older releases refuse). The proposal as first written:

[workspace-fs.md](workspace-fs.md) planned it as a second step ("pack files under 64 KiB into a log-structured pack file"). A store `PackedContent` behind the `ContentStore` trait (`workspace/content.rs`), the workspace's metadata and 9P unchanged:

- **Packs**: `webpod-ws/<pod>/packs/<n>`, append-only, up to 64 MiB each, presized as 5.2 (on iOS 18 a pack costs its capacity: one 64 MiB pack holds what 1000 objects of 64 KiB cost 1 GB for). A file whose contents at its close are up to 256 KiB (`PACK_MAX`) is appended whole to the open pack: the FS Worker already holds a new object's bytes until its close for `createWritable` (`Creating`), the same moment. Larger files keep an OPFS file of their own.
- **Index**: `packs/index`, an append-only log of `(inode, pack, offset, length)` records with a CRC, the pack flushed before its record is written (a torn tail is dropped, as the metadata log's; bytes in a pack past its last record are unused). In memory: inode → extent, pack → live bytes.
- **Writes after the close**: an extent is never written in place. A packed file opened for writing is read into the `Creating` buffer and re-appended at its close (its old extent becomes garbage); one that grows past `PACK_MAX` gets an object of its own.
- **Removal and compaction**: a removed file's extent is garbage. A pack mostly garbage (over half) has its live extents appended to the open pack and is removed. On WebKit a removal is not given back while the page lives, so compaction runs at open (`Workspace::open`, before the guest writes) rather than when space is short.
- **Reads**: `read(ino, off)` is a read at `extent.offset + off` through the pack's SAH (in the LRU, few packs); `list()` (orphan collection) gives the index's inodes and the objects'.
- **Snapshots, export, tabs, 9P**: unchanged. `dump`/`restore` and tar export read and write through the `Workspace` API; the holder tab's FS Worker is the store's only writer (`shareTabs`); the guest's view comes from the metadata.
- **Existing workspaces**: objects in `blobs/` stay readable and are moved into packs only when written again (no migration pass). **A rollback** to a release without packs would see packed files as objects missing (their content gone after the orphan collection): the store needs a format version that older FS Workers refuse (open in memory, saying why) — the upgrade check's rollback phase would show it.
- **Costs**: an extra read and re-append for a small file written again after its close (an edited source file: small, and its bytes were being written anyway); a pack's garbage until compaction (bounded by the "over half" rule: at most twice the live bytes); a new store to test (crash at each step, compaction, tabs, the quota on a full origin).
- **Gain** (model, iOS 18): nuxt's `node_modules` 1276 → 301 MB, vite + React's 351 → 93 MB, gatsby's 11878 → 672 MB; Safari 27, iOS 26 and the other browsers about the bytes either way (fewer OPFS files: faster creation).

The image chunk cache and the snapshot chunks are content-addressed 256 KiB files written with `createWritable` on WebKit where it exists; on iOS 18 they cost 1 MiB each too, but a root image's chunks are read far less than a project's files are written. The chunk cache taking the quota a pod's files need was a known issue of 0.3.0 ([release notes](../release-notes/0.3.0.md)); the cache now gives way to the pods' files ([storage.md](storage.md)).

### 5.4 Room for the metadata log on a full origin (WebKit)

Found on a full origin in a 100 MB frame of another site (Linux WebKit): `rm -rf` of the files a host process had written in `$HOME` failed with ENOSPC at its 21st file, every try, also after a reload, and nothing could be removed. Every unlink is a record in the store's metadata log, whose file a SAH writes: at 2 MiB of records the next one needs the next power of two, 2 MiB more, which a full origin has not got. Files kept in the log free nothing when removed, and WebKit gives back nothing a SAH wrote while the page lives. Measured there: a SAH file `truncate(4 MiB - 1)` while the origin had room takes writes up to 4 MiB on the full origin, also after a reload (truncated to less and back, after a reload it is charged again: refused).

So in WebKit (`setLogReserve`) `OpfsLogFile` keeps room after its records, zeros: once less than an eighth of the file (256 KiB at least, some 4,000 unlinks) is left after them, it is made `2^k - 1` bytes long for the next power of two that leaves it (`workspace::log::reserve_to`), while there is room; refused on a full origin, it is tried again a little later. A record of length 0 ends a log for every release (it is torn), and reading stops at a whole zero MiB (no record holds that many zeros). At open a torn tail is zeroed rather than cut, so the file keeps its size and charge. A compaction, which writes the other file, may find no room on a full origin: the records are flushed first, and it is tried again once the log has grown an eighth more. The cost: the log charged the next power of two from seven eighths of the one before (nuxt's 25 MiB: 32 MiB as before; from 28 MiB of records, 64).

Two more things a full origin did, found with it. A sync stopped at the first file whose contents it could not make durable (its object not made) and logged nothing, not even flushing the records logged since the last one: it now logs the others' (inline, or with their objects made) and flushes the log. And a new page's stores opened in memory: the OPFS probe makes a new file, which WebKit refuses there (`InvalidStateError`), so `$HOME` was empty to the pod's processes after a reload; a full origin is OPFS that works now (`OpfsProbe::Full`), a store that is there opens from it, one not made yet in memory.

## 6. The probe on Safari and iOS

Measured (§2): Safari 27.2, iOS 26.0 and 18.6. To measure again, each with its website data removed first:

```sh
cd packages/e2e/fixtures && python3 -m http.server 4190
# Safari 27.2, and Safari on the iOS 18.6 and iOS 26.0 Simulators:
# http://127.0.0.1:4190/opfs-quota/index.html (top-level)
# http://127.0.0.1:4190/opfs-quota/index.html?frame (a frame on localhost:4190: another site)
# then, the page closed, http://127.0.0.1:4190/opfs-quota/index.html?usage (and ?usage-frame): what is left
```

The page prints its table (and keeps it in `window.__opfsQuota`, for the Web Inspector). What to read: whether the SAH rows cost 1 MiB and powers of two above, whether the "writable" rows cost their bytes (iOS 18: "no createWritable"), whether "truncate(4 MiB - 1)" costs 4 MiB, and whether "given back" stays 0.

## 7. What shipped

1. 5.1: npm's packuments kept gzipped on WebKit in 0.3.1, as zstd in every browser from 0.3.2 (`packages/host-exec/scripts/npm-patches.mjs`).
2. 5.2: presized data disk chunks in 0.3.1 (`crates/webpod-fs/src/web/opfs_chunked.rs`); Safari and iOS have the rule (§2).
3. 5.3: packs, with their format version and the upgrade check's rollback phase ([workspace-packs.md](workspace-packs.md)): opt-in in 0.3.1, by default in Safari, iOS and Firefox from 0.3.2, in Chromium from 0.5.
4. 5.4: the metadata log's reserve in WebKit (`workspace::log::reserve_to`), 0.3.2.
