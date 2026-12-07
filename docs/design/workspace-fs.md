# Shared /workspace: transport and storage design

Goal: the page (SDK `pod.fs`) and the guest see the same `/workspace` tree, persistently,
with changes on either side visible to the other within 200 ms (FS-040/041/042), full POSIX
metadata (FS-030/031), acceptable metadata-heavy performance (FS-020/021), and no corruption with
several tabs (FS-043/050).

## 1. Guest transport: 9P2000.L, raw PDUs forwarded to a Rust server

| Option | Verdict |
|---|---|
| **virtio-fs** (FUSE over virtio) | QEMU's `vhost-user-fs-pci` needs a vhost-user backend: a UNIX socket, eventfds and the guest RAM fd shared with another process. None of that exists under emscripten. Also, Linux has no upstream virtio-fs notification queue, so host-side changes still need `cache=none`; DAX needs a host mmap of the backing files, impossible on OPFS. **Not feasible for QEMU-Wasm**; revisit for the Rust JIT engine (virtqueue mode), where the host runs the queues itself. |
| QEMU `virtio-9p` + its built-in 9p server + a custom `fsdev` driver (C) | The server is QEMU's, our backend would implement QEMU's `FileOperations` (open/pread/readdir with `telldir`/`seekdir`, fds, xattrs) as RPCs over a ring: a wide, C-shaped, synchronous interface run from QEMU worker coroutines. Doable but couples us to QEMU internals and is useless for the JIT engine. |
| **QEMU `virtio-9p` transport only, PDUs forwarded to a Rust 9P2000.L server** | **Proposed.** A small QEMU patch: an fsdev driver `webpod` that makes `virtio-9p-device` push each request PDU (`size[4] type[1] tag[2]...`) to an ABI ring and complete the virtqueue element when the reply with the same tag comes back on the reverse ring. QEMU's 9p server is not used. The Rust server owns the protocol, so the same code serves the JIT engine later through a generic virtqueue adapter. |

Ring payload: one 9P message per ring message, unchanged. Tags give concurrency and out-of-order
replies for free; `Tflush` is honoured. Guest mount (by the agent's `Mount`, which the host sends
after `Hello` or `Resume`; not at boot, so that boot snapshots hold no 9P state):

```text
mount -t 9p -o trans=virtio,version=9p2000.L,msize=1048576,cache=none,access=client,posixacl webpod-ws /workspace
```

`msize` 1 MiB needs a 2 MiB ring (max payload = capacity/2 - 4). `cache=none` because the page
can change files behind the guest's back; reads and `getattr` then always reach the host, which
answers from memory (section 2), so this is cheap.

## 2. Host storage: inode store on OPFS, not a mirrored OPFS directory tree

OPFS has only files and directories: no modes, owners, symlinks, hardlinks, xattrs, device
nodes, and directory rename is not portable (`FileSystemHandle.move()` on directories is missing
or partial in some engines; the fallback is a recursive copy). Mirroring the guest tree into an
OPFS tree would make `mv dir`, `ln` and `chmod` slow or impossible. Proposed instead
(`crates/webpod-fs`, module `workspace`):

- **Metadata**: the whole tree in memory (inode table: type, mode, uid, gid, times, size, nlink,
  xattrs, symlink target; directory entries). Persisted as an append-only operation log plus
  periodic snapshot in one OPFS file through a sync access handle; replayed on open, a torn
  tail record is dropped (FS-052). 100k files take about 20 MB of RAM.
- **Recovery semantics** (implemented, `workspace::log`): the log is two files A/B with a
  generation number; compaction writes the snapshot as generation g+1 into the inactive file,
  flushes it, and only then switches and truncates the old one, so a crash leaves one intact
  generation. A sync compacts once the log has grown past 4 MiB and its snapshot's size, or when
  the store has fewer than half the nodes of the log's snapshot, the log past 4 MiB (after a
  guest's `rm -rf` of nuxt's `node_modules` the log kept the 31 MiB snapshot of its files, 64 MiB
  of quota on WebKit with the room kept after the records). Each structural operation (create,
  link, unlink, rename, setattr, xattr) is one CRC-protected transaction, applied entirely or not
  at all; a torn tail is cut on open. File writes update size/mtime in memory only; `fsync`/`sync`
  flush the content first, then log the attributes, so after a crash a file's logged size never
  exceeds its content (unsynced data may be lost, as on ext4 without `fsync`). Deletion logs `Del`
  before removing content, which the OPFS store then removes in the background (`removeEntry` took 0.7 ms a file in Chromium and WebKit and 6.9 ms in Firefox, which a guest's
  `rm -rf` waited for); an object made or opened again for the same inode meanwhile (a packed file
  written again, a dump restored, an orphan's number given out again after an open) has its
  removal done or waited for first. Content objects without an inode and inodes left
  unlinked-but-open are garbage-collected on open (their objects in the background too).
- **Content**: files up to 4 KiB keep their bytes inline in the inode (logged with it, 64 MiB
  budget); larger ones get one OPFS file per inode, `webpod-ws/<pod>/blobs/<inode>`, with an LRU
  of open sync handles. Inline cut 500 x 1 KiB create+write / read from 3.0 / 0.9 ms to
  1.1 / 0.013 ms each on Chromium and from 11.0 / 5.7 ms to 0.96 / 0.12 ms on Firefox. Rename and hardlink are metadata-only. Phase 2, if measurements
  show per-file OPFS creation dominating `npm install`: pack files under 64 KiB into a log-structured
  pack file.
- **Semantics** come from `mapped-xattr`-style metadata kept by us, so `chmod`, `chown`, `ln -s`,
  `ln`, `setfattr` work and persist (FS-030), and the page's `pod.fs.chmod` is the same
  operation (FS-031).
- **9P server**: `p9` module, 9P2000.L over a `Vfs` trait (Tversion, Tattach, Twalk, Tlopen,
  Tlcreate, Tread, Twrite, Tclunk, Tgetattr, Tsetattr, Treaddir, Tmkdir, Tunlinkat, Trenameat,
  Tsymlink, Treadlink, Tlink, Tmknod, Tstatfs, Tfsync, Txattrwalk, Txattrcreate, Tlock,
  Tgetlock, Tflush). Native tests drive it with encoded PDUs; `crates/webpod-fs/tests/p9-go`
  runs an independent client (`github.com/hugelgupf/p9`) against the `p9_serve` example.

## 3. Change notification

- **guest -> page** (FS-041): the server knows every mutation. It emits `create`, `modify` and
  `delete` events, coalesced per file (a write burst becomes one `modify` at `Tclunk`/`Tfsync` or
  after 50 ms), to the SDK's `pod.fs.watch()`.
- **guest inotify** on the share: with `cache=none`, Linux 6.6's v9fs made a new inode for every
  lookup and deletes unused dentries, so an inotify watch sat on an inode no later operation used
  and never saw an event, not even for the guest's own changes (vite, nodemon, watchdog saw nothing
  on `/workspace`; only a directory pinned by some process's cwd worked). The guest kernel is
  patched (`engines/qemu-wasm/guest/patches/0001-9p-reuse-inodes-without-cache.patch`): a lookup
  uses the inode already in memory for that qid, its attributes refreshed from the lookup's getattr.
  Safe with this server: a qid path is an inode number it never reuses, and the version is 0.
  A watcher that adds a file's watch only once it learns of the file misses what changed before:
  tsx watch watches each import when its child reports it over a socket, which the child does once
  its event loop first turns, after the run's first output. In the guest that is about a second
  later (natively a few milliseconds), so an edit right after the first output is never seen and
  nothing reruns; a later edit does.
- **page -> guest** (FS-040/042): page writes go into the same store (the FS Worker is the only
  writer), so the next guest access sees them (`cache=none`). Watchers need inotify events,
  which a remote change does not produce. The host sends the agent a batch of changed paths and
  the agent replays them through the guest VFS, the technique notify-forwarder uses:
  - modify: `utimensat` with the file's current times -> `IN_ATTRIB` (libuv reports `change`,
    chokidar/vite/nodemon re-stat and see the new mtime);
  - create of a file (or symlink,...): `rename(p, p.~wp)`, `link(p.~wp, p)`, `unlink(p.~wp)` ->
    `IN_MOVED_FROM`, then `IN_CREATE` (seen as add). Linking back never replaces: if `p` was
    written again meanwhile (by the page or a guest process), that newer version stays and the
    renamed-away one is dropped. 9P has no `RENAME_NOREPLACE` (v9fs refuses rename flags with
    `EINVAL`), but `link` fails with `EEXIST` in the FS Worker; without hard links the agent
    falls back to `renameat2(RENAME_NOREPLACE)`, then to `rename`;
  - create of a directory: an empty one (the usual case: files come after its replay) is removed
    and made again with its mode and owner -> `IN_DELETE`, `IN_CREATE | IN_ISDIR`, on which
    recursive watchers (watchdog, notify, `inotifywait -r`) add a watch for it. One that already
    has entries is touched in place (`IN_ATTRIB`): renaming or removing it would hide its whole
    tree for a moment. Trade-off: watchers that rescan a directory on any event (chokidar, so vite;
    watchpack) find it and its entries, but those that add watches only on `IN_CREATE`/
    `IN_MOVED_TO` do not watch its tree. So the SDK's `mkdir(p, { recursive: true })` makes one
    level at a time when there is a replay consumer, each replayed while still empty;
  - delete: `open(p, O_CREAT|O_EXCL)` + `unlink(p)` -> `IN_CREATE` + `IN_DELETE`; only the file
    the replay made is unlinked, still as it was made (one made at `p` meanwhile stays, and so does
    this one once another process opened it to write or wrote to it: a host process writing `p`
    again, which the FS Worker holds back while the replay is on).
  The agent replays the batches in order, on one thread: replays of related paths (a directory and
  a file in it, a create and a later delete) neither overlap nor swap. Agent message (@kite):
  `FsNotify { changes: [(kind u8, path str)] }`, host -> guest, no reply.
  - The FS Worker tracks each page create and delete until the guest's own events for that path
    (`packages/fs-worker/src/replays.js`): for a file, `create p` and the removal of `p.~wp`;
    for a directory, `create` or `modify`; for a delete, `delete`. As the agent replays in
    order, one replay done means the ones before it are done too (or were skipped: their path had
    changed). Pending replays are given up after 2 s without progress (nothing mounted, or no
    agent replaying). The guest's replay events, and every name ending in `.~wp`, are not
    reported to `pod.fs.watch()`.
  - A replay hides the file for a moment. Page operations on a path being replayed (the path,
    under it or above it) wait for that replay first, so a page write never lands in the gap, and
    each level of a `mkdir -p` waits for its parent's replay. Reads wait only for a replay of the
    path itself (a replay hides no tree), and a listing of its directory shows the page's view
    meanwhile: a created entry under its own name rather than `<name>.~wp`, a deleted one not
    back. So a file tree refreshed after a burst of page creates shows them at once, while the
    guest is still replaying them. A guest process the SDK starts
    waits for the replays of the page changes made before it: `beforeSpawn` in the agent
    backend runs the workspace's `settle()` (the `settle` RPC: the ops sent before it, then
    their replays), and the spawn and its stdin are sent after it. Page changes themselves
    resolve at once: 300 sequential `writeFile`s take 0.8 s instead of 26 s (Chromium); the next
    `exec` then waits for the replays, about 45-65 ms each under TCG (4 9P operations), so ~30 s
    for those 300. Older SDKs send mutating RPCs with `settle: true`, answered after the replays.
  - Agents with `fs-replay` answer each batch (`FsReplay`, docs/design/agent-protocol.md) once it is
    replayed, and skip it while no process in the guest has an inotify mark on that file system:
    the SDK tells the FS Worker (`{ op: "replayed", args: [seq] }`, the seq its event broadcast
    reached), which then needs no guest event. Without watchers, the exec after 300 writes waits
    2.8 s instead of 30 s; with one, every change is replayed as before. The guest kernel lists
    the file systems with a mark in `/proc/fs/fsnotify_watched`
    (`engines/qemu-wasm/guest/patches/0002-fsnotify-watched.patch`), read for each batch, and
    skipped batches are answered 50 ms apart: reading every process's inotify fdinfo instead (again
    each 50 ms) and answering at once, the engine compiled about 1 150 more JIT modules during a
    host `npm install` of an Angular 22 app on WebKit, about 560 now (its memory about 250 MB
    less). With a watcher, the agent replays only what an inotify watch can see: a
    change in a directory with a watch, or a modify of a file with one; the others make no event a
    watcher could read (a watch is on an inode, and `IN_*` events of an entry go to its directory's
    watches). Replays only make events: with `cache=none` every guest stat, listing and read asks
    the FS Worker, so a skipped one leaves nothing stale. A directory the batch made in a watched
    one gets up to 250 ms to be watched too, as a recursive watcher adds a watch when it reads the
    create (a native one misses what is made in it before that too). What is skipped after that is
    what the watcher's own scan of the directory finds when it adds the watch, as natively; under
    TCG a watcher in JavaScript (chokidar, node's `fs.watch`) may take longer than 250 ms to add
    it. A host `npm ci` into a
    node_modules the guest's watcher ignores (@parcel/watcher's `ignore`, chokidar's `ignored`)
    was four 9P round trips per file, about 50 ms each under TCG; now a batch of 1024 changes is a
    stat of each directory in it, 0.7-6 s instead of 17-55 s.
  - The SDK sends one batch at a time (`packages/sdk/src/fs/workspace.ts`) and queues what comes
    meanwhile by path, in the order of each path's last change: a create or delete of a queued path
    replaces it at the end of the queue, a modify of a queued one adds nothing (a replay replays the
    path as it then is), and a modify of one whose delete waits is a create (it was made again). A batch takes 1024 changes at most, so that later changes to the paths of a
    long backlog merge in the queue, and is acknowledged up to the last seq none of whose changes
    still waits (the queue is in seq order: each change keeps the seq of its events message). A
    host `npm ci` of an Angular app (16k files) makes about 57k changes, 20k replays now, and
    replacing node_modules (a delete, then a create and modifies of each file) one per file; while
    a guest watcher kept the guest replaying, two of them in a row queued 134k changes, and queue
    17k (the paths) now.

## 4. SDK and tabs

- The FS Worker exposes `PodFs` for `/workspace` directly from the store (works while the pod is
  stopped); kite mounts it with `createAgentBackend({ mounts: { "/workspace": fs } })`.
- One writer per pod: the Web Lock `webpod:ws:<pod>`. Phase 1: other tabs get a read-only or
  error `PodFs` (FS-050). Phase 2 (below): the lock holder serves the workspace to the pod's other
  tabs.

### Other tabs of the pod

A second tab of a pod gets an in-memory data disk (the pod lock, docs/design/storage.md), but the same
`/workspace`, live, for its page and its guest (`packages/fs-worker/src/tabs.js`):

- The FS Worker holding the workspace lock (the holder) serves it on the `BroadcastChannel`
  `webpod:ws:<pod>`. An FS Worker that finds the lock held says hello there and, once the holder
  answers, forwards its guest's 9P messages and its page's `PodFs` calls to it
  (`ephemeral.workspace` `"shared"`). No answer within 3 s (a holder that does not share): the
  workspace is in memory there, `"locked"`, as in phase 1. `workspace.shareTabs: false` turns
  sharing off.
- The holder serves each tab with its own 9P session on the one workspace (`forClient`): fids
  are per session, pins add up. Every change is broadcast with its origin, `page:<tab>` or
  `guest:<tab>`; each tab treats those of its own guest as `guest` and all others as `page`
  (changes behind its guest: replayed in it, §3). A call is answered after its events, so a
  tab's replay tracking knows of its own changes when they resolve.
- Each tab holds a lock of its own while it lives (`webpod:ws:<pod>:tab:<id>`); the holder waits
  on it and ends the tab's 9P session when the tab goes, without a goodbye too (crash).
- Takeover: the other tabs queue for the workspace lock. When the holder goes (closed or
  crashed), the next one opens the workspace from OPFS, goes on with its guest's 9P session and
  serves the rest, which re-attach their own sessions to it. Each tab keeps the fids of its
  guest's session from the 9P requests it sends and their answers (`FidTracker`: `Tattach`,
  `Twalk`, `Tlopen`, `Tlcreate`, `Tclunk`, `Tremove`, the xattr walks; the inode is the qid's
  path); the holder sends each tab its session at most every 300 ms after its 9P calls, for what
  the answers do not tell (the listing a `Treaddir` goes on with, an xattr transfer's bytes).
  Until the push was all a takeover had, and fids made or clunked in its last ~300 ms were
  `EBADF` (one the guest's dentry had, a number it used again). So on a takeover:
  - a listing begun in the last ~300 ms before it is taken again from the directory (its
    offsets the new one's), and so is one whose fid number had just opened the same directory
    again (the push's older listing goes on: an entry may be missed or seen twice); an xattr
    transfer then is `EBADF`;
  - files the old holder had not synced (it syncs every second) are lost, as when a single tab
    crashes, and so are the fids on them (`EBADF`); files unlinked while open in another tab
    may be gone;
  - calls in flight to the old holder fail with `EIO`, whether or not they ran (not retried:
    a create could run twice); the guest gets that answer (until it got none, and its
    `/workspace` stopped).
- The tab that is not the holder cannot snapshot or restore the workspace (`EBUSY`): memory
  snapshots of its pod fail. Its durable writes and its flush when the page goes away have the
  holder sync.
- Cost: a `BroadcastChannel` delivers every call and answer (each 9P message of a tab's guest) to
  every FS Worker of the pod, which drop those not addressed to them: fine for a few tabs, but it
  grows with their number under heavy I/O (`npm install` in a second tab).
- Security: every same-origin document can join the channel and act as a tab, as it can open the
  OPFS workspace or take its lock directly. The workspace is only as isolated as the origin: serve
  untrusted content (previews of the pod's services, user code pages) from another origin than the
  page that boots the pod.

## 5. Local paths: kept on the data disk

`node_modules`, `.venv`, `target/` and other build output do not need to be visible to the page.
`workspace.localPaths` (FS Worker init; default `["node_modules"]`, `[]` for none) lists such
directories, relative to the mount point:

- The FS Worker reports them with the 9p volume (`localPaths`), leaves them out of the page's
  directory listings and drops their events (the mount point the guest creates included).
- After mounting the share, the SDK has the agent bind mount `/data/.webpod/local<mount
  point>/<path>` (created owned like the mount point) over `<mount point>/<path>`, in one busybox
  `sh` run as root, skipping paths already mounted (a resumed guest keeps its mounts; after a
  remount they are bound again). The guest reads and writes them at ext4 speed; they persist on
  the data disk and are part of its snapshots.
- `pod.fs` routes `<mount point>/<path>` to the agent (a `null` mount in the fs router), so the
  page can still read and write them, through the guest.
- Only those exact paths: `/workspace/app/node_modules` is not covered by `"node_modules"` (list
  `"app/node_modules"`).

Offline `npm install express` (65 packages, 566 files; node image, Chromium): 300 s with
`node_modules` local vs 325 s on the share (npm's own JavaScript dominates under TCG), then
`require("express")` 40 vs 66 s and `rm -rf node_modules/*` 5.5 vs 16 s: the more files and
lookups, the larger the difference.

## 6. Plan and measurements

1. `feat/fs-workspace-store`: inode store + op log, `Vfs` trait, native tests.
2. `feat/fs-workspace-p9`: 9P2000.L server over `Vfs`, PDU-level tests.
3. `feat/fs-workspace-web`: OPFS content store, `PodFs` binding in the FS Worker, watch events.
4. With lark: the QEMU `webpod` fsdev forwarding patch; with kite: `FsNotify` in the agent.

Requested from: (a) 9P round-trip latency through the SAB ring with QEMU-Wasm (small
`Tgetattr` and 1 MiB `Tread`); (b) OPFS file create + first write + close cost on the three
engines, which decides whether the small-file pack is needed.
