# The tool store: wpm's packages once per origin

wpm installs each tool package into the pod's `$HOME/.webpod/pkgs/` (docs/tools.md). With `node-fast` and `hostExec`, `$HOME` is a host share kept in OPFS for each pod, so every pod downloaded its own copy of each package and each copy counted against the origin's quota: a Python setup (CPython 21 MB unpacked, Pyodide 14 MB, ruff, ty) again in every project of an IDE. The tool store keeps a package once in the origin, for every pod, as the image chunk cache keeps an image's chunks.

## Layout

The store is the FS Worker's share `webpod-tools` (`packages/fs-worker/src/tools.js`), at `/run/webpod/tools` for host processes and the guest. Its files are in the origin's OPFS, next to `webpod-chunks/`:

| Path (OPFS) | Content |
|---|---|
| `webpod-tools/<hex>/...` | a package's files, as wpm unpacks its tarball (the tarball's first directory stripped, files and directories only, executables 0755 and the rest 0644). `<hex>`: the hex of the tarball's sha512 |
| `webpod-tools/<hex>/.store.json` | its index, written last: `{ format: 1, name, version, integrity, bytes, files: { <path>: [size, mode] }, dirs, published }`. An entry without it is not complete and is not served |
| `webpod-tools/<hex>/.used` | when an FS Worker last used it (ms since the epoch, at most one write a Worker) |

The share's root has, besides the entries:

- `.webpod-store.json`: `{ version: 1, writable }`, wpm's sign that the pod has a store, and whether it takes packages.
- `.incoming/`: the one place a process writes.

## Publishing

wpm downloads a package's tarball through the pod's network and checks its sha512 as before. With a store that takes packages it writes the tarball to `/run/webpod/tools/.incoming/<name>`. That file's last close (Tclunk) publishes it: the FS Worker computes the tarball's sha512 itself, and if the store has no complete entry of it, unpacks it under the Web Lock `webpod:tools:publish:<hex>` into `webpod-tools/<hex>/`, its index last. The close answers once the entry is complete, or with why it is not: `EINVAL` for what the store does not take, `EFBIG` past 1 GiB of tarball or 2 GiB unpacked, `ENOSPC`, `EIO`. The file goes either way.

The store takes a package that needs nothing of wpm's own: a `package.json` with a valid name and version, a `webpod` manifest of its own (not one of wpm's recipes, which wpm writes next to the package), and no `dependencies` (wpm installs those into the package). The tool packages of webpod-tools are all such. Any other package wpm installs into `pkgs/` as before, and so it does when the store refuses a tarball or the pod has no store.

Since an entry's name is the sha512 of the bytes the FS Worker unpacked, no process can put anything else under a name: a pod's processes cannot change the files another pod runs. Outside `.incoming/` the share is read-only (`EROFS`).

## Linking

`$HOME/.webpod/pkgs/<name>@<version>` is a symbolic link to `/run/webpod/tools/<hex>`, and the package's state entry in `state.json` has `store: "<hex>"`. The launchers do not change: they name `../pkgs/<name>@<version>`, which the link leads on from, on the host and in the guest alike. A package of the store has no `.wpm-files.json`: its files are as the FS Worker unpacked them from bytes it checked, and nothing in the pod can write them, so the launchers do not check them.

`wpm remove` removes the link only. The entry stays for other pods, until the store gives it back.

## Locks and eviction

- Each FS Worker that serves an entry's files holds the Web Lock `webpod:tools:use:<hex>` shared from then on, until it ends (the pod's dispose, the page's end), and writes the entry's `.used`.
- An entry is removed only under that lock, taken exclusively and `ifAvailable`: one that an FS Worker of the origin uses is never removed.
- Before a publish, where `navigator.storage.estimate()` says the origin has less than a tenth of its quota free, or less than twice the new package, the store removes the entries no FS Worker uses, least recently used first, until there is room. There is no limit of its own: it only makes room under pressure, as the image chunk cache does, for its own publishes (the image cache's eviction is its own: [storage.md](storage.md)). A package it gave back is installed again without the user doing anything (below).
- Other tabs hear of an entry published or removed on the BroadcastChannel `webpod:tools`; their host sessions of the share are told of it as a change (their metadata caches start again).

A pod whose package the store gave back has a link that leads nowhere. Its launcher then finds the package missing and runs `wpm repair`, which downloads it again and publishes it (or installs it into `pkgs/` where the store does not take it now), before the command runs. Without the network the command exits 69 and says why, as for a package registered for its first use.

## Accounting and deleting

- `Pod.listStorage` counts a pod's own stores: a package of the store is not in its `$HOME`, so not in its bytes.
- `Pod.listSharedStorage({ executionOrigin?, sizes? })` lists what the origin's pods share: `tools` (`{ name, version, integrity, bytes, lastUsed, inUse }` for each entry), and with `sizes` the bytes of `webpod-chunks` (`imageChunks`) and `webpod-snapshot-chunks` (`snapshotChunks`). In an execution origin the frame answers (`storage.listShared`).
- `Pod.deleteSharedStorage({ executionOrigin?, tools })` deletes entries (`tools: true`, or their integrities) that no FS Worker uses, each under its use lock: `{ removed, inUse }` by integrity (`storage.deleteShared` in an execution origin).
- `Pod.deleteStorage` and `pod.dispose({ deleteStorage: true })` leave the store, as they leave the image cache.
- Safari's tracking prevention, which deletes a cross-site execution origin's storage, deletes the store with it: the pods' links lead nowhere, and their packages are downloaded again as above.

## Where there is a store

The FS Worker serves `webpod-tools` when `init.shares` names it: the images that declare it in their `build.json` (`webpod-build build --share webpod-tools`, from 0.6's `node-fast`), whose boot snapshot has its device, and host-only pods booted with the Vite plugin. The SDK mounts it in the guest at `/run/webpod/tools` with `hostExec`, as the other host shares; the page has no view of it (`pod.fs` does not see it).

The share is there but has no store (`writable: false` in its sign, nothing in it) for an ephemeral pod with `cache: false` (nothing of it goes to the origin's storage) and where OPFS does not work. wpm then installs into `pkgs/`. An ephemeral pod with the origin's caches (the default) uses the store as other pods do.

Pods of images without the share, and the `node` image (no host shares: wpm runs in the guest, on its data disk), install into `pkgs/` as before. A pod's packages from before the store stay in its `pkgs/`.
