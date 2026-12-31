// landlock-run (@deepseek-ai/node-addon-system's launcher: a static Linux executable that confines a command's file
// system access with Landlock) for host processes. A host process's spawn of it is no process of its own: the route
// (spawn-route.js) answers --probe and its usage errors, and runs the command after its -- with one more layer of
// rules; the controller keeps each process's layers (its parent's and its spawn's), which its children and threads
// inherit, and passes them to its Worker's start, whose VFS checks every access by path (confine below). Its
// semantics are Landlock's (docs/host-exec.md, "landlock-run"): rules are allow-lists, a layer's rights at a path
// are those of the rules on the path and on the directories above it, an access needs every layer's; making and
// removing an entry are rights of its directory; already open files keep their access; metadata (stat, chmod,
// utimes) is not governed. A denial is EACCES. The checks are of the process's own VFS, against the path resolved
// as the access would resolve it: they keep a program to its grants, they are no boundary against code that sets
// out to get around them. Guest children of a confined process run under its layers in the guest (the guest
// kernel's Landlock), which the agent applies (or, an older agent, the real launcher with their rules).

// Landlock's file system rights (ABI 1 to 5).
export const A = {
  EXECUTE: 1, WRITE_FILE: 2, READ_FILE: 4, READ_DIR: 8, REMOVE_DIR: 16, REMOVE_FILE: 32, MAKE_CHAR: 64, MAKE_DIR: 128,
  MAKE_REG: 256, MAKE_SOCK: 512, MAKE_FIFO: 1024, MAKE_BLOCK: 2048, MAKE_SYM: 4096, REFER: 8192, TRUNCATE: 16384, IOCTL_DEV: 32768,
};
const RO = A.EXECUTE | A.READ_FILE | A.READ_DIR, RW = 65535;
// A rule on a file (not a directory) keeps these only (--rw /dev/null).
const FILE_RIGHTS = A.EXECUTE | A.WRITE_FILE | A.READ_FILE | A.TRUNCATE | A.IOCTL_DEV;

/** The launcher's path in the platform packages (the entry package's launcherPath()). */
export const LANDLOCK_RUN = /(?:^|\/)@deepseek-ai\/node-addon-system-linux-(?:x64|arm64)\/bin\/landlock-run$/;
/** --probe's report: what the guest's half of a confined tree has (Linux 6.6, Landlock ABI 3). */
export const PROBE = "landlock: partially enforced (older ABI)\n";
/** A confined run's line on stderr under a partial ABI, as the launcher prints it. */
export const NOTICE = "landlock-run: partial enforcement (older Landlock ABI)\n";
const FAILURE = 125;
/** host.podInstall's exit when it would not install (worker.js): not a package the pod has to download for the caller. */
export const NOT_POD = 250;

/**
 * A spawn of landlock-run (args: its argv): null when path is not the launcher; { answer } for --probe and for a
 * launcher failure (usage, a grant root that is not there: exit 125 with its one line); else { layer, argv }: the
 * rules (each grant's resolved path, whether a directory, its rights) and the command.
 * fs: spawn-route.js's route fs (realpath, kind).
 */
export function landlockRun(path, real, args, fs, cwd = "/") {
  if (!LANDLOCK_RUN.test(path) && !LANDLOCK_RUN.test(real)) return null;
  const fail = (msg) => ({ answer: { code: FAILURE, stdout: "", stderr: "landlock-run: " + msg + "\n" } });
  const a = args.slice(1);
  if (a.length === 1 && a[0] === "--probe") return { answer: { code: 0, stdout: PROBE } };
  const rules = [];
  let i = 0;
  for (; i < a.length && a[i] !== "--"; i += 2) {
    if ((a[i] !== "--ro" && a[i] !== "--rw") || i + 1 >= a.length) return fail("usage: landlock-run [--ro <path>]... [--rw <path>]... -- <argv>... | --probe");
    const p = norm(fs.realpath(a[i + 1].startsWith("/") ? a[i + 1] : (cwd === "/" ? "" : cwd) + "/" + a[i + 1]));
    if (!p) return fail("cannot open " + a[i + 1] + ": No such file or directory");
    const dir = fs.kind(p) === "dir";
    rules.push({ path: p, dir, rw: a[i] === "--rw", rights: (a[i] === "--rw" ? RW : RO) & (dir ? RW : FILE_RIGHTS) });
  }
  if (i >= a.length || i + 1 >= a.length) return fail("usage: landlock-run [--ro <path>]... [--rw <path>]... -- <argv>... | --probe");
  return { layer: { rules, launcher: real }, argv: a.slice(i + 1) };
}

/** Whether layer lets the resolved path p be executed. */
export const executable = (layer, p) => (rightsAt(layer, p) & A.EXECUTE) !== 0;

/** A layer's rights at the resolved path p: its rules' on p and on the directories above it. */
export function rightsAt(layer, p) {
  let r = 0;
  for (const x of layer.rules) if (x.path === p || (x.dir && (x.path === "/" || p.startsWith(x.path + "/")))) r |= x.rights;
  return r;
}
const allowed = (layers, p, need) => layers.every((l) => (rightsAt(l, p) & need) === need);
// The rights that change what is at a path: its bytes, or its entry or a directory's above it (made, removed, renamed).
const CHANGES = [A.WRITE_FILE, A.TRUNCATE, A.MAKE_REG, A.REMOVE_FILE, A.MAKE_DIR, A.REMOVE_DIR, A.MAKE_SYM, A.REFER];

/**
 * Whether a process under layers could change the file at the resolved path p: write it, or make, remove or rename
 * an entry on its way (its directory's, or one above). False without layers is not meant: call it for a confined one.
 */
export function changeable(layers, p) {
  if (CHANGES.some((r) => allowed(layers, p, r))) return true;
  for (let d = dirname(p); ; d = dirname(d)) {
    if (CHANGES.some((r) => r !== A.WRITE_FILE && r !== A.TRUNCATE && allowed(layers, d, r))) return true;
    if (d === "/") return false;
  }
}

const S_IFMT = 0o170000, S_IFDIR = 0o40000, S_IFCHR = 0o20000, S_IFBLK = 0o60000, S_IFIFO = 0o10000, S_IFLNK = 0o120000, S_IFSOCK = 0o140000;
const makeRight = (mode) => {
  const t = mode & S_IFMT;
  return t === S_IFDIR ? A.MAKE_DIR : t === S_IFCHR ? A.MAKE_CHAR : t === S_IFBLK ? A.MAKE_BLOCK : t === S_IFIFO ? A.MAKE_FIFO : t === S_IFSOCK ? A.MAKE_SOCK : t === S_IFLNK ? A.MAKE_SYM : A.MAKE_REG;
};
const removeRight = (st) => (st && st.isDir ? A.REMOVE_DIR : A.REMOVE_FILE);
const O_ACCMODE = 3, O_CREAT = 0o100, O_EXCL = 0o200, O_TRUNC = 0o1000, O_DIRECTORY = 0o200000, O_NOFOLLOW = 0o400000;
// The process's own open files again (its stdio, its fds): no new access of a file system.
const OWN_FDS = /^\/(?:dev\/(?:std(?:in|out|err)|fd\/\d+)|proc\/(self|\d+)\/fd\/\d+)$/;
const denied = () => { throw { code: "EACCES", errno: -13 }; };
// (a mount's root is its prefix and a slash: P9Vfs.realpath)
const norm = (p) => (p && p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p);
const dirname = (p) => p.slice(0, p.lastIndexOf("/")) || "/";
const basename = (p) => p.slice(p.lastIndexOf("/") + 1);

/**
 * vfs (a MountVfs) confined to layers ([{ rules }]), for good: its path operations check their rights first. A
 * no-op without layers. Returns vfs.
 */
export function confine(vfs, layers, pid = null) {
  if (!layers?.length) return vfs;
  // (the process's own fds again, /proc/<its pid>/fd's too; another process's are a path as any)
  const ownFd = (p) => { const m = OWN_FDS.exec(p); return !!m && (m[1] === undefined || m[1] === "self" || Number(m[1]) === pid); };
  const orig = {};
  for (const k of ["open", "openAhead", "readFile", "readdir", "mkdir", "mknod", "rmdir", "unlink", "symlink", "rename", "link", "copyFile", "begin"]) orig[k] = vfs[k].bind(vfs);
  // Rights every path has (the layers' rules on /): nothing to resolve for those.
  const everywhere = layers.reduce((r, l) => r & rightsAt(l, "/"), RW);
  // p as the access resolves it, its last component followed or not: { path, st } (st: lstat of what is there, null
  // for nothing); a part that is not there is the rest of the path below its nearest directory that is.
  const resolve = (p, follow) => {
    let real = null;
    if (follow) { try { real = norm(vfs.realpath(p)); } catch {} }
    if (real === null) {
      let dir = dirname(p), rest = basename(p);
      for (;;) {
        try { real = norm(vfs.realpath(dir)); break; } catch {}
        if (dir === "/") { real = ""; break; }
        rest = basename(dir) + "/" + rest;
        dir = dirname(dir);
      }
      real = (real === "/" ? "" : real) + "/" + rest;
    }
    let st = null;
    try { st = vfs.stat(real, false); } catch {}
    // (followed, a link whose target is not there: that target, where an O_CREAT makes the file)
    for (let hops = 0; follow && st && (st.mode & S_IFMT) === S_IFLNK && hops < 40; hops++) {
      let target;
      try { target = vfs.readlink(real); } catch { break; }
      const next = target.startsWith("/") ? target : dirname(real) + "/" + target;
      const r = resolve(next, false);
      real = r.path;
      st = r.st;
    }
    return { path: real, st };
  };
  const check = (p, need, follow = true) => {
    if ((everywhere & need) === need || ownFd(p)) return null;
    const r = resolve(p, follow);
    if (!allowed(layers, r.path, need)) denied();
    return r;
  };
  // An entry made (make: none may be there) or removed (one must be): its directory's right. (Linux's EEXIST and
  // ENOENT come first: the operation's own.)
  const inDir = (p, need, make) => {
    if ((everywhere & need) === need) return;
    const r = resolve(p, false);
    if (make ? r.st : !r.st) return;
    if (!allowed(layers, dirname(r.path), need)) denied();
  };
  const openNeeds = (p, flags) => {
    const acc = flags & O_ACCMODE;
    let need = acc === 0 ? 0 : acc === 1 ? A.WRITE_FILE : A.WRITE_FILE | A.READ_FILE;
    if (flags & O_TRUNC) need |= A.TRUNCATE;
    if (ownFd(p)) return;
    const all = need | (acc === 0 ? A.READ_FILE : 0) | (flags & O_CREAT ? A.MAKE_REG : 0);
    if ((everywhere & all) === all) return;
    const r = resolve(p, !(flags & O_NOFOLLOW));
    if (r.st && flags & O_CREAT && flags & O_EXCL) return;
    if (!r.st && !(flags & O_CREAT)) return;
    if (!r.st && flags & O_CREAT) { if (!allowed(layers, dirname(r.path), A.MAKE_REG)) denied(); }
    // (reading: a directory's listing, a file's bytes)
    if (acc === 0) need |= flags & O_DIRECTORY || r.st?.isDir ? A.READ_DIR : A.READ_FILE;
    if (!allowed(layers, r.path, need)) denied();
  };
  const renameNeeds = (a, b, link) => {
    const ra = resolve(a, false), rb = resolve(b, false);
    if (!ra.st) return;
    const make = ra.st.isDir ? A.MAKE_DIR : makeRight(ra.st.mode ?? 0);
    const da = dirname(ra.path), db = dirname(rb.path), refer = da !== db ? A.REFER : 0;
    if (!link && !allowed(layers, da, removeRight(ra.st) | refer)) denied();
    if (link && refer && !allowed(layers, da, refer)) denied();
    if (!allowed(layers, db, make | refer | (rb.st ? removeRight(rb.st) : 0))) denied();
  };
  Object.assign(vfs, {
    open: (p, flags, mode) => { openNeeds(p, flags); return orig.open(p, flags, mode); },
    openAhead: (p, flags) => { openNeeds(p, flags); return orig.openAhead(p, flags); },
    readFile: (p) => { check(p, A.READ_FILE); return orig.readFile(p); },
    readdir: (p) => { check(p, A.READ_DIR); return orig.readdir(p); },
    mkdir: (p, m) => { inDir(p, A.MAKE_DIR, true); return orig.mkdir(p, m); },
    mknod: (p, m, d) => { inDir(p, makeRight(m), true); return orig.mknod(p, m, d); },
    rmdir: (p) => { inDir(p, A.REMOVE_DIR, false); return orig.rmdir(p); },
    unlink: (p) => { inDir(p, A.REMOVE_FILE, false); return orig.unlink(p); },
    symlink: (t, p) => { inDir(p, A.MAKE_SYM, true); return orig.symlink(t, p); },
    rename: (a, b) => { renameNeeds(a, b, false); return orig.rename(a, b); },
    link: (a, b) => { renameNeeds(a, b, true); return orig.link(a, b); },
    copyFile: (a, b, mode) => { check(a, A.READ_FILE); openNeeds(b, 1 | O_CREAT | O_TRUNC); return orig.copyFile(a, b, mode); },
    // (the two-phase ones MountVfs.begin does itself: checked when they begin; its others call the ones above)
    begin: (op, a0, a1, a2) => {
      if (op === "open") openNeeds(a0, a1);
      else if (op === "readdir") check(a0, A.READ_DIR);
      else if (op === "mkdir") inDir(a0, A.MAKE_DIR, true);
      // (the directories it makes are below the nearest one that is there: the right of the first's directory)
      else if (op === "mkdirp") inDir(a0, A.MAKE_DIR, true);
      else if (op === "rename") renameNeeds(a0, a1, false);
      return orig.begin(op, a0, a1, a2);
    },
  });
  vfs.landlock = { layers, exec: (p) => check(p, A.EXECUTE) };
  vfs.landlock.executable = (p) => { try { check(p, A.EXECUTE); return true; } catch { return false; } };
  return vfs;
}
