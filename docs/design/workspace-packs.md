# Workspace packs: format, versions, migration and rollback

webpod, 2026-12-04, for 0.3.x. [opfs-quota.md](opfs-quota.md) §5.3 proposed packing small
files: WebKit charges every OPFS file a sync access handle (SAH) wrote at least 1 MiB of the origin's quota, which on
iOS 18 (no `createWritable`) is every content object, and on Safari 27 / iOS 26 every object written again after its
creation. This page settles what §5.3 left open before any code: the on-disk format, how a release tells it apart,
how a workspace gets there, and what an older release does when it opens one (a rollback). §6 has otter's
decisions; §7 what is implemented (`feat/t367-packs`) and measured.

## 1. The constraint: what 0.3.0 does with a workspace it does not know

A workspace store is `<store>/<pod>/` in OPFS (`webpod-ws`, and `webpod-home` for host processes' `$HOME`): the
metadata log `meta.a` / `meta.b` (`workspace/log.rs`: `"WPWS"`, u32 version 1, u64 generation, 16 reserved bytes,
then records `u32 len | u32 crc32 | payload`) and `blobs/<ino>`, one content object per regular file past the
inline limit (files up to 16 KiB live in the log while the inline budget, 64 MiB, lasts). Every release so far reads
version 1, and nothing else:

- **A log file whose header is not version 1 does not parse.** When neither does, `LogPair::open` sees a fresh
  store: `Workspace::open` writes an empty root as a new generation and its orphan pass then removes every object in
  `blobs/` without a file inode, that is all of them. A version 2 log under the same names would make 0.3.0, and
  every release before it, wipe the workspace.
- **An op it does not know ends the log there.** `read_record` fails on an unknown op tag as on a torn record, and
  `open` truncates the file to the last record it read. A new op in a version 1 log loses that record and every one
  after it.
- **A packed file reads as zeros.** With the log unchanged and the contents elsewhere, 0.3.0 finds no object for the
  file and zero-fills it to its size; it would let a user commit, edit or rebuild from those zeros.
- **What 0.3.0 refuses without touching anything:** a version 1 log whose snapshot's root is not a directory. `open`
  returns EIO right after the replay (`workspace/fs.rs`, `open_pins`), before the orphan pass and before any write
  but cutting a torn tail; the FS Worker's init fails with `EIO: <pod>` and the pod does not boot (a host share's
  store, `webpod-home`, fails when it is first opened). That is the only non-destructive outcome older releases
  allow, so a workspace with packs must look like that to them (§2.3).

## 2. Format

### 2.1 Packs

- `<store>/<pod>/packs/<n>`, `n` from 1. A pack starts with a 32-byte header: `"WPPK"`, u32 version 1, u32 `n`, 20
  reserved bytes. Then extents, each `u64 ino | u32 len | u32 crc32(data) | data`, padded to 8 bytes: self-describing,
  so that a pack can be checked on its own.
- One pack is appended to at a time, up to 64 MiB (`PACK_SIZE`), written through a sync access handle and not
  presized: WebKit charges it the next power of two above its last byte, at most twice what it holds, and 64 MiB when
  full (an extent that would pass 64 MiB starts the next pack, so the last byte stays below it). Appends continue,
  after a restart, past the last extent a file points to in the last pack; bytes beyond it are unused.
- **What goes in:** a regular file whose contents at its last 9P close (the guest's, a host process's) are past the
  inline limit (or the inline budget) and at most 256 KiB (`PACK_MAX`), written whole: the FS Worker already holds a
  new object's bytes until its close on WebKit (`Creating`), and its object is then never made. A packed file written
  again (or truncated) gets an object again, with its contents, and goes back into the pack at its close (its old
  extent becomes garbage); one that grows past `PACK_MAX` keeps its object. Larger files: `blobs/` as today. The
  page's `writeFile` closes the file at its last write; an older SDK's page writes
  close nothing and keep objects.
- **Garbage:** at open, a pack no file points into is removed, and one other than the last whose files hold less than
  half of `PACK_SIZE` has them appended to the last one (or a new one), logged, and is then removed (WebKit gives back
  nothing removed while the page lives). This runs whenever the store is at version 2, `packs` unset too: unset makes
  no pack for new files, but moves packed ones. In between, a sync after a packed file went (unlinked, or out of its
  pack to be written again) removes the packs no file points into any more, once the log it flushed says so, the one
  appended to too (the next file packed starts a new one):, where a guest's `rm -rf` of nuxt's `node_modules`
  left 148 MiB of packs until the next open, against 31 MiB of metadata log without packs.
- **A pack mostly garbage, the one appended to too** (until then that one kept its garbage while a file was
  left in it, at an open too: 62.5 MiB of packs after that `rm -rf` in Linux WebKit with packs on, the pack's last
  files another project's, 11.7 MiB now): one whose garbage (its length in storage past its header and its files'
  extents) is more than its files take, and at least a sixteenth of `PACK_SIZE` (4 MiB), is compacted in the
  session, by the FS Worker's sync of every second (`Workspace::periodic_sync`; not a close's nor a page hide's,
  which no later sync follows to log a step). The pack appended to is sealed first, new files going into a new one.
  A sync moves 4 MiB of its files at most (one file at least) into the pack appended to, the next sync logs them
  after that pack's flush, and the pack goes once no file is left in it, at the sync after the one that logged the
  last of them (as above). Until then the log has every file where it was: a crash leaves the new extents
  unreferenced, or the old pack without a file, and the open removes either. The first syncs after an open look at
  every pack, the last one too; one pack at a time; none starts at a sync that saw a packed file go (an `rm -rf` may
  be removing the files a step would move). Not while the origin has no room for twice a step, or what the pack it
  goes into costs more when it passes a power of two (`estimate()`, where it tells: WebKit charges a sync access
  handle's file the next power of two above its last byte), nor after a move that failed, until the next open. The
  format is the same: 0.3.1 and 0.3.2 open such a store as their own. 32 MiB of files moved in 8 to 9 s, a 9P
  request waiting 50 ms at most meanwhile in Linux WebKit and Firefox, 81 in Chromium (in one sync: 74, 215 and
  757 ms).
- **Where:** by default in WebKit where new files go through sync access handles (a quota of 2 GiB or more: Safari,
  iOS 26; iOS 18, without `createWritable`), where the quota is per SAH file, and in Firefox, which makes an OPFS file
  slowly. Not in WebKit with a smaller
  quota (Linux: Playwright, GNOME Web), which charges `createWritable`'s files their bytes (23 s instead of 27 there,
  for room the garbage keeps), nor in Chromium (22 s against 23). `workspace: { packs: true }` packs in every browser,
  `false` in none (§6).
- **No object before the close:** with packs, a new object waits for its file's close (or a flush) before it is made,
  on iOS 18 too (without `createWritable` it was made at once through a sync access handle, its 1 MiB charged before
  the file went into a pack); one that grows past `PACK_MAX` is made then. A file packed whose object was made already
  (before packs, or flushed) keeps it until a sync has logged the extent: the log may have the file as that object
  until then. Written again meanwhile, it takes that object back.

### 2.2 Where an extent is recorded: the metadata log, version 2

- A file node's contents become one of: an object (as today), inline (as today), or `packed { pack: u32, off: u64,
  len: u32 }`. In the log, `Put` gets a third tag (today 1, object; 5, inline) for a packed file, followed by its
  extent. Written in the same transaction as the file's size and times, after the extent's bytes are flushed: a crash
  in between leaves unreferenced bytes in a pack (garbage), never a node pointing at bytes that are not there.
- Header: `"WPWS"`, u32 version 2, u64 generation, **u64 features** (bit 0: packs), 8 reserved bytes. A reader refuses
  a version, or a feature bit, it does not know (EIO, saying which), so that the next change does not repeat §1.
- In new files, `meta2.a` / `meta2.b`: `meta.a` / `meta.b` hold the guard (§2.3). The guard and the real log never
  share a file, and a crash in the switch (§3) leaves one or the other whole.
- **Considered: a pack index of its own** (`packs/index`, records `(ino, pack, off, len)` with a CRC) and the
  metadata log unchanged. It keeps the log at version 1, but needs the guard all the same (§1: 0.3.0 would read packed
  files as zeros), and then two logs must agree (a file's size in one, its extent in the other) and be compacted
  together. The extent in the node is one source of truth.

### 2.3 The guard

`meta.a` and `meta.b` become version 1 files of generation `u64::MAX` with one record: a snapshot whose root (ino 1) is
a regular file of size 0, with the xattr `user.webpod.format` = `workspace v2 (packs): open it with a WebPod release
that knows it, or its workspace option packs: false`. At a version 2 open, a `meta.*` that is not the guard (a
version 1 file left by a switch cut short) is written as the guard again.
Releases that read version 1 stop at EIO (§1) and change nothing. A release that knows version 2 reads `meta2.*`
first; the guard tells it they must be there (missing or corrupt: EIO, "the workspace's version 2 metadata is
missing").

## 3. Migration (an upgrade)

- **A version 1 workspace opens as today**, its log appended to as before: nothing is converted until a file is
  packed, and until then 0.3.0 opens it as it always did.
- **The first pack, in this order**: (1) `meta2.a` gets a version 2 snapshot of the store, flushed; (2) appends go to
  `meta2.*`; (3) the guard is written to `meta.a`, then `meta.b`, each flushed; (4) only then the first extent goes to
  `packs/1` and its node to the log. A crash before (3) ends leaves `meta.*` a version 1 log of the store as it was
  at (1), nothing packed: 0.3.0 opens it, the new release opens `meta2.*` (or `meta.*` when `meta2.a` did not get
  whole). After (3) both see the guard.
- **Existing objects stay in `blobs/`**; a file moves into a pack when it is written again and closed. No pass over
  the workspace: on iOS 18 copying every object would cost its quota a second time while the page lives.
- Each store on its own: `webpod-home` (npm's cache, many small files) migrates when it first packs, like the workspace.

## 4. Rollback (an older release opens the pod)

- **0.3.0 and earlier**: the guard, EIO; the pod does not boot (`EIO: <pod>`) and nothing in OPFS changes. The new
  release opens it again as it left it. Only pods with a packed file have the guard.
- **Going back on purpose**: an init option of the new release, `workspace: { packs: false }`, writes every packed
  file back into an object of its own at open, then returns the store to version 1 (`meta.*` a version 1 snapshot,
  `meta2.*` and `packs/` removed, in that order). An app that must go back to 0.3.0 ships that first; 0.3.0 then opens
  every pod it opened. On iOS 18 the objects cost their 1 MiB each again.
- **Export** (`pod.fs.exportTar`) and **snapshots** (memory and disk: workspace dumps, `"WPWD"` version 1, carry the
  files' bytes, not where they are stored) are the same in both formats, either way.
- **Two tabs on two releases** (the upgrade check's `mx-pk`): while the new tab holds a packed workspace, the older
  one's 9P session through it is unaffected; when the holder goes, the older one's takeover fails at the guard (EIO)
  and its requests get no answer, nothing lost.
- **upgrade-0.3.md** ("Workspace packs") and the release's notes say it: pods a release with packs wrote need that
  release or a later one; to go back, ship `packs: false` first, or export.

## 5. Tests

- `workspace` (cargo, in memory): the switch with a crash at each step (log files as `MemoryLogFile`s, as the log
  tests tear them); version 1 code against the guard: EIO, no write, `blobs/` untouched (the version 1 `open` is the
  same crate's, kept as a test function); a packed file written again, grown past `PACK_MAX`, removed; compaction;
  `packs: false` back to version 1, then opened by the version 1 path with every file.
- FS Worker (`test/browser.mjs`, WebKit with a profile): quota of N packed files against N objects; restart; the guard.
- **Upgrade check**: C (the old release again) expects EIO for the pod the new one packed (`pk`), which the new
  release then opens with every file; the one that went back with `packs: false` in B (`pk2`) C opens whole.
  `mx-pk`: the old tab's takeover fails, the files intact.

## 6. Decided

1. Extents in the metadata log, version 2; no pack index of their own (§2.2).
2. Older releases refuse a packed pod with EIO, the guard (§2.3), and `packs: false` (back to version 1) ships with the
   first release that packs. 0.3.0 cannot say more than `EIO: <pod>`: the release notes and upgrade-0.3.md say what it
   means and what to do.
3. WebKit only: `packs: true` makes no pack in Chromium and Firefox, which charge bytes.
4. Off by default, `workspace: { packs: true }` opts in, in 0.3.x; when it is on by default on WebKit is decided at a
   release, with the user.
5. After 0.3.1: on by default in Firefox and in WebKit through
   sync access handles (Safari, iOS), off in WebKit with a quota under 2 GiB (Linux) and in Chromium; `packs: true`
   packs in every browser, `false` in none. Before it, a sync removes the packs no file is left in (§2.1).

## 7. Implemented (`feat/t367-packs`)

- `webpod-fs`: `workspace/log.rs` (versions 1 and 2, features, the guard, a later version refused rather than taken
  for an empty store, `LogPair::init`), `workspace/pack.rs` (the format), `workspace/fs.rs` (`PackMode`,
  `Workspace::open_v2` and its switches, packing at the last close, `unpack`, `unpack_all`, `collect_packs`), the
  content store's pack calls (`MemoryContent::with_packs`; `OpfsContent::with_packs`: `packs/` and its sync access
  handles, made at the first pack), version 2's log files made when first written (`LazyOpfsLogFile`); dumps (pod
  snapshots) as version 1, a restore at version 1.
- FS Worker: `init.workspace.packs` (`true`: `"on"` on WebKit, `"off"` elsewhere; `false`: `"unpack"`; after
  unset is `"on"` in Firefox and in WebKit without `createWritable` for new files (`packsByDefault`), `"off"` elsewhere,
  and `true` `"on"` everywhere), for the workspace and
  the host shares (`webpod-home`), and a tab that takes the workspace over.
- Tests: `cargo test -p webpod-fs` (`workspace/pack_tests.rs`: packing and a restart and a crash, version 1 until a
  file is packed, the guard against version 1's open (EIO, nothing changed), a switch cut short both ways, a packed
  file written again, truncated and grown past `PACK_MAX`, `packs: false` then version 1's open, compaction, a dump
  restored, a later version refused); the FS Worker's browser test (`packs()` in `test/page.js`).
- Measured (Linux WebKit 27.2, a persistent profile, 40 files of 40000 bytes through 9P, one request at a time 5 ms
  apart): without `createWritable` (`test/ios18-worker.js`, as iOS 18) as objects 40 to 42 MiB of the quota, in a
  pack 5 to 6 MiB, 7 to 8 once each was written again in place; with `createWritable`, written again 2 MiB more.
- The upgrade check (`packages/e2e/scripts/upgrade-check`, old v0.2.6, new this branch): `pk`, `pk2` and `mx-pk`.
  WebKit: the old release's boot of a packed pod fails `EIO: init: EIO: pk`, the new one opens it again with every
  file; after `packs: false` the old one opens every file; an old tab that joins a new one holding a packed pod is
  served, and when the holder goes its requests get no answer (its takeover fails at the guard), nothing lost.
  Chromium and Firefox: nothing packed, every step as before. 137 steps × 3 browsers, 0 failed.
