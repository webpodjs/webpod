// Named pipes (FIFOs) on the 9P mounts, between host processes: an open of one (MountVfs, p9-vfs.js) meets the other
// processes' at the controller (fifo-open, keyed by the mount and the inode), which keeps one pipe for the FIFO while
// any end of it is open, as Linux keeps a FIFO's pipe with its inode; what is in it when the last end closes is gone.
// The pipes are slots of the pod's pool (boot's fifos: { sab, slot }, one SharedArrayBuffer every host Worker has):
// FIFO_WORDS Int32s, then a pipe (pipe.js). Words: [0] the writers' lock, [1] the readers' lock (the id of the end that
// holds it, 0: none; a write or a read is one end's at a time, as a pipe's PIPE_BUF writes are not interleaved), [2]
// the reading opens so far, [3] the writing ones, [4] the readers now, [5] the writers now; the controller counts them
// (it ends what a process that went had open). The pipe's own words: its EOF while there is no writer, its reader gone
// (EPIPE) while there is no reader.
// open(2) as Linux's: read-only waits for a writer (O_NONBLOCK: not), write-only for a reader (O_NONBLOCK: ENXIO
// without one), read-write neither. openAsync waits without holding the thread (the host shell's redirections: its
// jobs run in the process).
import { PipeReader, PipeWriter, waitGC } from "./pipe.js";

const FIFO_WORDS = 8, O_NONBLOCK = 0o4000, S_IFIFO = 0o010000;
const realmSetTimeout = globalThis.setTimeout;
const fail = (code, errno) => { throw { code, errno: -errno }; };
const ERR = { 6: "ENXIO", 23: "ENFILE", 95: "EOPNOTSUPP" };

/** Whether st is a FIFO's. */
export const isFifo = (st) => (st.mode & 0o170000) === S_IFIFO;

/**
 * The FIFOs' "mount" for MountVfs: its fds are ends. pool: boot's fifos ({ sab, slot }); call(msg) the controller's
 * synchronous answer (ctlCall), post(msg) a message to it.
 */
export function fifoVfs({ pool, call, post }) {
  const ends = new Map();
  let next = 1;
  const end = (fd) => { const e = ends.get(fd); if (!e) fail("EBADF", 9); return e; };
  const lock = (w, k, id) => { for (let cur; (cur = Atomics.compareExchange(w, k, 0, id)) !== 0; ) waitGC(w, k, cur, 50); };
  const unlock = (w, k) => { Atomics.store(w, k, 0); Atomics.notify(w, k); };
  // What a waiting open waits for: the other side's opens past what they were at its own.
  const waiting = (e) => e.wait !== undefined && Atomics.load(e.words, e.wait) === e.seen;
  const sleep = (ms) => new Promise((r) => realmSetTimeout(r, ms));
  const until = async (ready, w, k) => {
    // (raced by a short sleep: WebKit sometimes never settles a waitAsync)
    while (!ready()) { const v = Atomics.load(w, k), x = Atomics.waitAsync(w, k, v, 50); if (x.async) await Promise.race([x.value, sleep(20)]); }
  };
  return {
    /**
     * An end of the FIFO key (its stat st, at path) for flags; wait false: an open that would wait does not (whenOpen's then).
     * Its errors: ENXIO (write-only, O_NONBLOCK, no reader), ENFILE (the pool is full).
     */
    open(key, st, flags, wait = true, path = null) {
      const acc = flags & 3, nonblock = !!(flags & O_NONBLOCK);
      if (acc === 3) fail("EINVAL", 22);
      const r = call({ type: "fifo-open", key, acc, nonblock });
      if (r.errno) fail(ERR[r.errno] ?? "EIO", r.errno);
      const at = r.slot * pool.slot, words = new Int32Array(pool.sab, at, FIFO_WORDS), pipe = [pool.sab, at + FIFO_WORDS * 4, pool.slot - FIFO_WORDS * 4];
      const e = {
        id: r.id, words, nonblock, acc, path, st: { ...st, size: 0, blocks: 0 },
        reader: acc !== 1 ? new PipeReader(...pipe) : null, writer: acc !== 0 ? new PipeWriter(...pipe) : null,
        ...(r.wait !== undefined ? { wait: r.wait, seen: r.seen } : {}),
      };
      const fd = next++;
      ends.set(fd, e);
      if (wait) while (waiting(e)) waitGC(words, e.wait, e.seen, 100);
      return fd;
    },
    /** A promise of fd's open done (its other side there), or null: done. */
    whenOpen(fd) { const e = end(fd); return waiting(e) ? until(() => !waiting(e), e.words, e.wait) : null; },
    /** A promise of fd readable (bytes, or no writer: EOF), or null: it is now, or fd is no reader. */
    whenReadable(fd) {
      const e = end(fd), p = e.reader;
      return !p || p.available() > 0 || p.closed() ? null : until(() => p.available() > 0 || p.closed(), p.i, 0);
    },
    /** A promise of room in fd's pipe (or no reader: EPIPE), or null: there is now, or fd is no writer. */
    whenWritable(fd) {
      const e = end(fd), p = e.writer;
      return !p || p.free() > 0 || p.readerClosed() ? null : until(() => p.free() > 0 || p.readerClosed(), p.i, 1);
    },
    read(fd, buf, off, len) {
      const e = end(fd);
      if (!e.reader) fail("EBADF", 9);
      if (!len) return 0;
      lock(e.words, 1, e.id);
      let n;
      try { n = e.reader.read(buf.subarray(off, off + len), e.nonblock); } finally { unlock(e.words, 1); }
      if (n < 0) fail("EAGAIN", 11);
      return n;
    },
    readAll(fd) {
      const parts = [];
      let size = 0;
      for (;;) { const b = new Uint8Array(65536), n = this.read(fd, b, 0, b.length); if (!n) break; parts.push(b.subarray(0, n)); size += n; }
      const out = new Uint8Array(size);
      let o = 0;
      for (const p of parts) { out.set(p, o); o += p.length; }
      return out;
    },
    write(fd, buf, off, len) {
      const e = end(fd);
      if (!e.writer) fail("EBADF", 9);
      if (!len) return 0;
      lock(e.words, 0, e.id);
      let n;
      try { n = e.writer.writeSync(buf.subarray(off, off + len), e.nonblock); } finally { unlock(e.words, 0); }
      if (n === -1) fail("EAGAIN", 11);
      if (n === -2) fail("EPIPE", 32);
      return n;
    },
    writeBehind(fd, buf, off, len) { return this.write(fd, buf, off, len); },
    close(fd) {
      const e = ends.get(fd);
      if (!e) return;
      ends.delete(fd);
      // At once, as close(2)'s: the last reader's is EPIPE for the writers, the last writer's EOF for the readers (each
      // looked at again after: an open meanwhile); the controller lets go of the end (and does this for a process that
      // went with ends open).
      const p = (e.reader ?? e.writer).i, w = e.words;
      if (e.reader && Atomics.sub(w, 4, 1) === 1) { Atomics.store(p, 3, 1); if (Atomics.load(w, 4) > 0) Atomics.store(p, 3, 0); Atomics.notify(p, 1); }
      if (e.writer && Atomics.sub(w, 5, 1) === 1) { Atomics.store(p, 2, 1); if (Atomics.load(w, 5) > 0) Atomics.store(p, 2, 0); Atomics.notify(p, 0); }
      post({ type: "fifo-close", id: e.id });
    },
    fstat(fd) { return end(fd).st; },
    // (a detached child's stdio of an end opens the FIFO again: worker.js's fileStdio)
    tell() { return 0; },
    // (/proc/<pid>/fd's link: MountVfs's openFiles)
    pathOf: (fd) => ends.get(fd)?.path ?? null,
    reopen(fd) { const e = end(fd); return e.path === null ? null : { path: e.path, flags: e.acc | (e.nonblock ? O_NONBLOCK : 0) }; },
    // (fd_fdstat_set_flags and fcntl's F_SETFL: the end's own O_NONBLOCK)
    setNonblock(fd, on) { end(fd).nonblock = !!on; },
    fsync() { fail("EINVAL", 22); }, ftruncate() { fail("EINVAL", 22); },
    fchmod() {}, fchown() {}, futimes() {},
  };
}
