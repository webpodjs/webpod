// @electron-internal/extract-zip's binding (index.<platform>.node: napi-rs, no wasm32-wasi build), on the process's fs
// and zlib. electron's postinstall extracts its download (electron-v<version>-<platform>-<arch>.zip) with it. As the
// native one (its README.md and SECURITY.md; the errors are its, GenericFailure): extract(zipPath, { dir }) ->
// Promise. A name's leading "/" is dropped, one with ".." refused before anything is written; no existing symlink is
// traversed; existing files are overwritten; the archive's mode bits (& 0o777) and MS-DOS times (as UTC) are kept;
// symlinks are made last, none absolute or leading out of dir (through the links already there too). An entry is read and inflated in chunks, never whole, its size
// and CRC-32 checked against the archive's directory (a zip bomb stops at its declared size). No zip64: an archive that
// needs it (4 GiB, 65535 entries) is refused.

const CHUNK = 1 << 20;
const S_IFMT = 0o170000, S_IFDIR = 0o040000, S_IFLNK = 0o120000;
const OS_ERRORS = { ENOENT: "No such file or directory (os error 2)", EACCES: "Permission denied (os error 13)", EISDIR: "Is a directory (os error 21)", ENOTDIR: "Not a directory (os error 20)" };

export function extractZipBinding(ctx) {
  const fs = ctx.requireBuiltin("fs"), path = ctx.requireBuiltin("path"), zlib = ctx.requireBuiltin("zlib");
  const { Transform } = ctx.requireBuiltin("stream");
  const { pipeline } = ctx.requireBuiltin("stream/promises");
  const td = new TextDecoder();
  const failure = (message) => Object.assign(new Error(message), { code: "GenericFailure" });

  // The central directory's entries: { name, kind: "file" | "dir" | "link", mode, mtime, method, crc, csize, size, offset }.
  const directory = (fd, size, zipPath) => {
    const bad = (why) => failure("failed to read archive '" + zipPath + "': invalid Zip archive: " + why);
    const tail = Buffer.alloc(Math.min(size, 22 + 0xffff));
    fs.readSync(fd, tail, 0, tail.length, size - tail.length);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    if (eocd < 0) throw bad("Could not find EOCD");
    const count = tail.readUInt16LE(eocd + 10), cdSize = tail.readUInt32LE(eocd + 12), cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw failure("failed to read archive '" + zipPath + "': a zip64 archive, which host mode does not extract");
    if (cdOffset + cdSize > size - tail.length + eocd) throw bad("Invalid CDFH offset in EOCD");
    const cd = Buffer.alloc(cdSize);
    if (fs.readSync(fd, cd, 0, cdSize, cdOffset) !== cdSize) throw bad("Invalid CDFH offset in EOCD");
    const out = [];
    for (let p = 0, i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw bad("Invalid Central Directory header");
      const made = cd.readUInt16LE(p + 4) >> 8, flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10);
      const time = cd.readUInt16LE(p + 12), date = cd.readUInt16LE(p + 14);
      const n = cd.readUInt16LE(p + 28), m = cd.readUInt16LE(p + 30), k = cd.readUInt16LE(p + 32);
      const raw = cd.subarray(p + 46, p + 46 + n);
      const name = (flags & 0x800 ? td.decode(raw) : raw.toString("latin1")).replaceAll("\\", "/");
      // Unix attributes (made on Unix: 3) in the high half; else a directory's MS-DOS bit, or its name's slash.
      const unix = made === 3 ? cd.readUInt32LE(p + 38) >>> 16 : 0;
      const kind = (unix & S_IFMT) === S_IFLNK ? "link" : (unix & S_IFMT) === S_IFDIR || name.endsWith("/") || (!unix && cd.readUInt32LE(p + 38) & 0x10) ? "dir" : "file";
      if (flags & 1) throw failure("failed to read archive '" + zipPath + "': " + name + " is encrypted");
      if (method !== 0 && method !== 8 && kind !== "dir") throw failure("failed to read archive '" + zipPath + "': " + name + ": compression method " + method + " not supported");
      const mtime = new Date(Date.UTC(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2));
      out.push({ name, kind, mode: unix & 0o777, mtime, method, crc: cd.readUInt32LE(p + 16), csize: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), offset: cd.readUInt32LE(p + 42) });
      p += 46 + n + m + k;
    }
    return out;
  };

  // Where target leads from the directory from, through the symlinks already there (as the kernel would: a ".." after a
  // link is the parent of where the link leads), missing parts taken as they are; null for an absolute link on the way.
  const leads = (from, target, hops = 0) => {
    let at = from;
    for (const part of target.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") { at = path.dirname(at); continue; }
      const next = at + "/" + part;
      let link = null;
      try { if (fs.lstatSync(next).isSymbolicLink()) link = fs.readlinkSync(next); } catch {}
      if (link === null) { at = next; continue; }
      if (path.isAbsolute(link) || hops > 40) return null;
      at = leads(at, link, hops + 1);
      if (at === null) return null;
    }
    return at;
  };

  const extract = async (zipPath, opts) => {
    const dir = path.resolve(opts.dir);
    let fh;
    try {
      fh = await fs.promises.open(zipPath, "r");
    } catch (e) {
      throw failure("failed to open archive '" + zipPath + "': " + (OS_ERRORS[e.code] ?? e.message));
    }
    try {
      const entries = directory(fh.fd, (await fh.stat()).size, zipPath);
      // Every name first: one with ".." leaves nothing written. A leading "/" (or drive) is dropped.
      const targets = entries.map((e) => {
        const parts = e.name.split("/").filter((s) => s && s !== ".");
        if (/^[a-z]:$/i.test(parts[0] ?? "")) parts.shift();
        if (parts.includes("..") || e.name.includes("\0") || !parts.length) throw failure("refusing to extract '" + e.name + "': path escapes destination");
        return path.join(dir, ...parts);
      });
      fs.mkdirSync(dir, { recursive: true });
      // p's directories, made where missing; an existing symlink among them is not traversed.
      const made = new Set([dir]);
      const directories = (p) => {
        if (made.has(p)) return;
        directories(path.dirname(p));
        let st = null;
        try { st = fs.lstatSync(p); } catch {}
        if (st?.isSymbolicLink()) throw failure("refusing to traverse symlink at '" + p + "'");
        if (st && !st.isDirectory()) throw failure("cannot create directory '" + p + "': a file already exists there");
        if (!st) fs.mkdirSync(p);
        made.add(p);
      };
      // The entry's bytes, inflated as they are read, through a check of their size and CRC-32.
      const stream = (e, p) => {
        const header = Buffer.alloc(30);
        fs.readSync(fh.fd, header, 0, 30, e.offset);
        if (header.readUInt32LE(0) !== 0x04034b50) throw failure("failed to read archive '" + zipPath + "': invalid Zip archive: Invalid local file header");
        const start = e.offset + 30 + header.readUInt16LE(26) + header.readUInt16LE(28);
        let n = 0, crc = 0;
        const check = new Transform({
          transform(chunk, _, cb) {
            n += chunk.length;
            if (n > e.size) return cb(failure("failed to write '" + p + "': File is larger than its declared uncompressed size"));
            crc = zlib.crc32(chunk, crc);
            cb(null, chunk);
          },
          flush(cb) {
            cb(crc !== e.crc ? failure("failed to write '" + p + "': Invalid checksum") : n !== e.size ? failure("failed to write '" + p + "': File is smaller than its declared uncompressed size") : null);
          },
        });
        const src = async function* () {
          for (let off = 0; off < e.csize; ) {
            const want = Math.min(CHUNK, e.csize - off);
            const { bytesRead, buffer } = await fh.read(Buffer.allocUnsafe(want), 0, want, start + off);
            if (!bytesRead) throw failure("failed to read archive '" + zipPath + "': invalid Zip archive: " + e.name + " is cut short");
            off += bytesRead;
            yield buffer.subarray(0, bytesRead);
          }
        };
        return e.method === 8 ? [src, zlib.createInflateRaw({ chunkSize: 64 * 1024 }), check] : [src, check];
      };
      const run = async (p, stages) => {
        try {
          await pipeline(...stages);
        } catch (e) {
          throw e.code === "GenericFailure" ? e : failure("failed to write '" + p + "': " + e.message);
        }
      };
      const dirs = [], links = [];
      for (const [i, e] of entries.entries()) {
        const p = targets[i];
        if (e.kind === "link") { links.push([p, e]); continue; }
        directories(path.dirname(p));
        if (e.kind === "dir") { directories(p); dirs.push([p, e]); continue; }
        // Overwritten: a file there, a symlink too (not written through).
        let st = null;
        try { st = fs.lstatSync(p); } catch {}
        if (st?.isDirectory()) throw failure("cannot create file '" + p + "': a directory already exists there");
        if (st?.isSymbolicLink()) fs.unlinkSync(p);
        await run(p, [...stream(e, p), fs.createWriteStream(p, { mode: 0o600 })]);
        fs.chmodSync(p, e.mode || 0o644);
        fs.utimesSync(p, e.mtime, e.mtime);
      }
      for (const [p, e] of links) {
        const chunks = [];
        await run(p, [...stream(e, p), async function* (src) { for await (const c of src) chunks.push(c); }]);
        const target = Buffer.concat(chunks).toString("utf8");
        if (!target || path.isAbsolute(target) || target.includes("\0")) throw failure("refusing to create symlink '" + p + "' -> '" + target + "': target is absolute or empty");
        directories(path.dirname(p));
        const to = leads(path.dirname(p), target);
        if (to === null || (to !== dir && !to.startsWith(dir + "/"))) throw failure("refusing to create symlink '" + p + "' -> '" + target + "': target escapes destination");
        let st = null;
        try { st = fs.lstatSync(p); } catch {}
        if (st?.isDirectory()) throw failure("cannot create symlink '" + p + "': a directory already exists there");
        if (st) fs.unlinkSync(p);
        fs.symlinkSync(target, p);
      }
      // Directories' modes and times last (what was written into them changed their times).
      for (const [p, e] of dirs.reverse()) {
        if (e.mode) fs.chmodSync(p, e.mode);
        fs.utimesSync(p, e.mtime, e.mtime);
      }
    } finally {
      await fh.close();
    }
  };
  return { extract: (zipPath, opts) => extract(zipPath, opts) };
}
