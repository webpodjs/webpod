// /proc for host processes: a read-only subset of Linux's, made from what host mode knows, for the programs that read it
// without a guest behind them. /proc/self is a link to the process's pid; /proc/<pid> is there for each host node
// process (the controller's table: query) with cmdline, environ (its environment at its start, as Linux's), stat,
// status and mounts, the links cwd and exe, and fd (links: its stdio and listening sockets as the controller knows
// them, socket:[inode] as /proc/net/tcp's; this process's own open files too); /proc/net/tcp and tcp6 list the host processes' listening sockets
// (state 0A, an inode of their own each; VS Code's extension host reads them to find the ports to forward); cpuinfo,
// meminfo, stat, uptime, loadavg, version and mounts say what os.cpus(), os.totalmem(), os.freemem(), os.uptime() and
// os.release() say. Anything else is ENOENT, as a file this kernel does not have (a guest's own processes and sockets
// are not here: its kernel's /proc is the guest's). Nothing is written or made here: EACCES (ENOENT where the parent
// is not there either). A file's text is made when it is opened, as Linux's seq files are: a read of an fd sees what
// was so then. Its size is 0, as in Linux, so a reader reads until the end.
import { P9Escape } from "./p9-vfs.js";

const S_IFDIR = 0o040000, S_IFREG = 0o100000, S_IFLNK = 0o120000;
const E = (code, errno) => { throw { code, errno }; };
const te = new TextEncoder();
// As impl-os.js's defaults: what os.* report where the controller said nothing.
const OS = { release: "6.6.0", version: "#1 SMP", totalmem: 2 ** 31, freemem: 2 ** 30 };
// What a host process's memory is reported as: process.memoryUsage().rss's (impls.js), in kB.
const RSS_KB = 64e6 / 1024, VSIZE_KB = 1 << 20;
const HZ = 100;
const TOP_FILES = ["cpuinfo", "loadavg", "meminfo", "mounts", "stat", "uptime", "version"];
const PID_FILES = ["cmdline", "environ", "mounts", "stat", "status"];
const PID_LINKS = ["cwd", "exe"];
// (fd: a directory of links, one per open file: Linux's /proc/<pid>/fd)
const PID_DIRS = ["fd"];
const NET_FILES = ["tcp", "tcp6"];

const hex = (n, w) => (n >>> 0).toString(16).toUpperCase().padStart(w, "0");
const kb = (name, n) => (name + ":").padEnd(16) + String(Math.round(n)).padStart(8) + " kB";

// An address of a listen as /proc/net's: IPv4 as its u32 in host order (127.0.0.1 is 0100007F), IPv6 as four of them
// (::1 is 00000000000000000000000001000000). A name (not an IP literal) is what host processes resolve it to:
// localhost the loopback, another any address.
function v6Words(a) {
  let tail = [];
  const v4 = /(?:^|:)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  if (v4) {
    const b = v4[1].split(".").map(Number);
    tail = [(b[0] << 8) | b[1], (b[2] << 8) | b[3]];
    a = a.slice(0, a.length - v4[1].length);
    if (a.endsWith(":") && !a.endsWith("::")) a = a.slice(0, -1);
  }
  const words = (s) => (s ? s.split(":").map((x) => parseInt(x, 16) || 0) : []);
  if (!a.includes("::")) return [...words(a), ...tail].slice(0, 8);
  const [l, r] = a.split("::"), left = words(l), right = [...words(r), ...tail];
  return [...left, ...new Array(Math.max(0, 8 - left.length - right.length)).fill(0), ...right].slice(0, 8);
}
function addrHex(address) {
  if (!address.includes(":")) {
    const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(address === "localhost" ? "127.0.0.1" : address);
    const b = m ? m.slice(1).map(Number) : [0, 0, 0, 0];
    return { v6: false, hex: hex((b[3] << 24) | (b[2] << 16) | (b[1] << 8) | b[0], 8) };
  }
  const w = v6Words(address.replace(/^\[|\]$/g, "").replace(/%.*$/, ""));
  let out = "";
  for (let i = 0; i < 8; i += 2) out += hex(((w[i + 1] & 0xff) << 24) | ((w[i + 1] >> 8) << 16) | ((w[i] & 0xff) << 8) | (w[i] >> 8), 8);
  return { v6: true, hex: out };
}

/**
 * self(): this process: { pid, ppid, uid, gid, umask, argv, env (its start's), cwd, start (epoch ms), cpuMs }.
 * query(msg): the controller's answer (ctl) to { type: "proc", op: "pids" } -> { pids }, { op: "get", pid } -> { proc }
 * (as self's, with pgid, sid, tty and tpgid on a host terminal; or none), { op: "tcp" } -> { sockets: [{ address, port,
 * pid, uid, inode }] }, { op: "fds", pid } -> { fds: [{ fd, target }] } (what the controller knows of a process's fds:
 * its stdio, its listening sockets); null: no controller that answers (then only this process is there, and no
 * socket). os(): host.os (cpus, release, version, totalmem, freemem, boot: the epoch ms uptime counts from). mounts(): the mount points, "/" first. execPath: node's.
 * fds(): this process's own open files, [{ fd, target }] (its path), over what the controller says of its fds.
 */
export function procVfs({ self, query = null, os = () => ({}), mounts = () => ["/"], execPath = "/usr/local/bin/node", fds: ownFds = () => [] }) {
  const sys = () => ({ ...OS, ...os() });
  const cpus = () => Math.max(1, sys().cpus ?? (globalThis.navigator?.hardwareConcurrency || 1));
  const boot = () => sys().boot ?? Date.now();
  const uptime = () => Math.max(0, (Date.now() - boot()) / 1000);
  const inos = new Map();
  const ino = (p) => { let n = inos.get(p); if (!n) inos.set(p, (n = 0x1000 + inos.size)); return n; };
  const proc = (pid) => {
    const me = self();
    if (pid === me.pid) {
      // (its terminal's: the controller's, as for another's)
      const c = query?.({ type: "proc", op: "get", pid })?.proc;
      return { ...me, ...(c?.sid !== undefined ? { pgid: c.pgid, sid: c.sid, tty: c.tty, tpgid: c.tpgid } : {}), me: true };
    }
    return query?.({ type: "proc", op: "get", pid })?.proc ?? null;
  };
  // A process's fds: the controller's, and this process's own files (its fds of the same numbers win).
  const fdList = (pr) => {
    const out = new Map();
    for (const x of query?.({ type: "proc", op: "fds", pid: pr.pid })?.fds ?? []) out.set(x.fd, x.target);
    if (pr.me) for (const x of ownFds()) out.set(x.fd, x.target);
    return [...out].sort((a, b) => a[0] - b[0]);
  };
  const pids = () => {
    const own = self().pid, list = query?.({ type: "proc", op: "pids" })?.pids ?? [];
    return [...new Set([own, ...list])].sort((a, b) => a - b);
  };

  // ---- the files' text ----
  const cmdline = (p) => (p.argv.length ? p.argv.join("\0") + "\0" : "");
  const environ = (p) => Object.entries(p.env ?? {}).map(([k, v]) => k + "=" + v + "\0").join("");
  const comm = (p) => String(p.argv[0] ?? execPath).split("/").pop().slice(0, 15) || "node";
  const ticks = (ms) => Math.max(0, Math.round((ms * HZ) / 1000));
  const stat = (p) => {
    const cpu = ticks(p.cpuMs ?? 0);
    // Linux's 52 fields: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt utime stime
    // cutime cstime priority nice num_threads itrealvalue starttime vsize rss rsslim, the addresses and signals (0),
    // exit_signal 17, ... On a host terminal pgrp, session, tty_nr and tpgid are its (the controller's); else its own
    // group and session, no terminal.
    const f = [p.pid, "(" + comm(p) + ")", p.me ? "R" : "S", p.ppid, p.pgid ?? p.pid, p.sid ?? p.pid, p.tty ?? 0, p.tpgid ?? -1, 4194560, 0, 0, 0, 0, cpu, 0, 0, 0, 20, 0, p.threads ?? 1, 0,
      ticks((p.start ?? boot()) - boot()), VSIZE_KB * 1024, RSS_KB / 4, "18446744073709551615", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 17, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    return f.join(" ") + "\n";
  };
  const status = (p) => {
    const n = cpus(), caps = p.uid === 0 ? "000001ffffffffff" : "0000000000000000", z = "0000000000000000";
    return [
      "Name:\t" + comm(p), "Umask:\t" + (p.umask ?? 0o22).toString(8).padStart(4, "0"), "State:\t" + (p.me ? "R (running)" : "S (sleeping)"),
      "Tgid:\t" + p.pid, "Ngid:\t0", "Pid:\t" + p.pid, "PPid:\t" + p.ppid, "TracerPid:\t0",
      "Uid:\t" + [p.uid, p.uid, p.uid, p.uid].join("\t"), "Gid:\t" + [p.gid, p.gid, p.gid, p.gid].join("\t"), "FDSize:\t64", "Groups:\t",
      "NStgid:\t" + p.pid, "NSpid:\t" + p.pid, "NSpgid:\t" + p.pid, "NSsid:\t" + p.pid,
      kb("VmPeak", VSIZE_KB), kb("VmSize", VSIZE_KB), kb("VmLck", 0), kb("VmPin", 0), kb("VmHWM", RSS_KB), kb("VmRSS", RSS_KB),
      kb("RssAnon", RSS_KB), kb("RssFile", 0), kb("RssShmem", 0), kb("VmData", RSS_KB), kb("VmStk", 132), kb("VmExe", 0), kb("VmLib", 0), kb("VmPTE", 0), kb("VmSwap", 0),
      "Threads:\t" + (p.threads ?? 1), "SigQ:\t0/" + 4096, "SigPnd:\t" + z, "ShdPnd:\t" + z, "SigBlk:\t" + z, "SigIgn:\t" + z, "SigCgt:\t" + z,
      "CapInh:\t" + z, "CapPrm:\t" + caps, "CapEff:\t" + caps, "CapBnd:\t000001ffffffffff", "CapAmb:\t" + z, "NoNewPrivs:\t0", "Seccomp:\t0",
      "Cpus_allowed_list:\t" + (n > 1 ? "0-" + (n - 1) : "0"), "voluntary_ctxt_switches:\t0", "nonvoluntary_ctxt_switches:\t0",
    ].join("\n") + "\n";
  };
  const mountsText = () => mounts().map((m) =>
    m === "/" ? "none / rootfs ro,relatime 0 0" : m === "/proc" ? "proc /proc proc ro,nosuid,nodev,noexec,relatime 0 0" : m === "/dev" ? "devtmpfs /dev devtmpfs ro,nosuid,relatime 0 0" : "webpod " + m + " 9p rw,relatime 0 0",
  ).join("\n") + "\n";
  const cpuinfo = () => {
    const n = cpus(), out = [];
    for (let i = 0; i < n; i++) {
      out.push(["processor\t: " + i, "vendor_id\t: WebPod", "cpu family\t: 6", "model\t\t: 0", "model name\t: WebPod vCPU", "stepping\t: 0", "cpu MHz\t\t: 0.000", "cache size\t: 0 KB",
        "physical id\t: 0", "siblings\t: " + n, "core id\t\t: " + i, "cpu cores\t: " + n, "fpu\t\t: yes", "flags\t\t: fpu tsc cx8 cmov mmx fxsr sse sse2 lm", "bogomips\t: 0.00",
        "address sizes\t: 48 bits physical, 48 bits virtual", ""].join("\n"));
    }
    return out.join("\n") + "\n";
  };
  const meminfo = () => {
    const s = sys(), total = s.totalmem / 1024, free = Math.min(total, s.freemem / 1024);
    return [kb("MemTotal", total), kb("MemFree", free), kb("MemAvailable", free), kb("Buffers", 0), kb("Cached", 0), kb("SwapCached", 0), kb("Active", total - free), kb("Inactive", 0),
      kb("SwapTotal", 0), kb("SwapFree", 0), kb("Dirty", 0), kb("Shmem", 0), kb("Slab", 0), kb("CommitLimit", total), kb("Committed_AS", total - free)].join("\n") + "\n";
  };
  const statText = () => {
    const n = cpus(), idle = ticks(uptime() * 1000), cpu = (name, id) => name + " 0 0 0 " + id + " 0 0 0 0 0 0";
    const list = pids();
    return [cpu("cpu ", idle * n), ...Array.from({ length: n }, (_, i) => cpu("cpu" + i, idle)), "intr 0", "ctxt 0", "btime " + Math.floor(boot() / 1000),
      "processes " + list.length, "procs_running 1", "procs_blocked 0", "softirq 0 0 0 0 0 0 0 0 0 0 0"].join("\n") + "\n";
  };
  const loadavg = () => { const list = pids(); return "0.00 0.00 0.00 1/" + list.length + " " + list[list.length - 1] + "\n"; };
  const uptimeText = () => { const u = uptime(); return u.toFixed(2) + " " + (u * cpus()).toFixed(2) + "\n"; };
  const version = () => { const s = sys(); return "Linux version " + s.release + " (webpod) " + s.version + "\n"; };
  const tcp = (v6) => {
    const head = v6
      ? "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
      : "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
    const rows = [];
    for (const s of query?.({ type: "proc", op: "tcp" })?.sockets ?? []) {
      const a = addrHex(s.address ?? "::");
      if (a.v6 !== v6) continue;
      const zero = v6 ? "0".repeat(32) : "00000000";
      rows.push(String(rows.length).padStart(4) + ": " + a.hex + ":" + hex(s.port, 4) + " " + zero + ":0000 0A 00000000:00000000 00:00000000 00000000 " +
        String(s.uid ?? 0).padStart(5) + "        0 " + s.inode + " 1 0000000000000000 100 0 0 10 0\n");
    }
    return head + rows.join("");
  };

  // ---- the tree ----
  // A path's node: { type: "dir" | "file" | "link", text?(), target?, pid?, uid?, gid?, start? }; a link in the middle
  // of the path, or at its end when followed, goes on at its target (P9Escape).
  const node = (p, follow) => {
    const parts = p === "/proc" ? [] : p.slice(6).split("/");
    if (parts[0] === "self" && parts.length > 1) parts[0] = String(self().pid);
    const [a, b, ...more] = parts;
    const notDir = () => E("ENOTDIR", -20);
    if (a === undefined) return { type: "dir" };
    if (a === "self") return follow ? escape("/proc/" + self().pid) : { type: "link", target: String(self().pid) };
    if (TOP_FILES.includes(a)) return b === undefined ? { type: "file", text: { cpuinfo, loadavg, meminfo, mounts: mountsText, stat: statText, uptime: uptimeText, version }[a] } : notDir();
    if (a === "net") {
      if (b === undefined) return { type: "dir" };
      if (!NET_FILES.includes(b)) E("ENOENT", -2);
      return more.length ? notDir() : { type: "file", text: () => tcp(b === "tcp6") };
    }
    if (!/^[1-9]\d*$/.test(a)) E("ENOENT", -2);
    const pr = proc(Number(a));
    if (!pr) E("ENOENT", -2);
    const own = { pid: pr.pid, uid: pr.uid ?? 0, gid: pr.gid ?? 0, start: pr.start };
    if (b === undefined) return { type: "dir", ...own };
    if (b === "fd") {
      if (!more.length) return { type: "dir", mode: 0o500, ...own };
      const [c, ...rest] = more;
      const target = /^\d+$/.test(c) ? fdList(pr).find(([fd]) => fd === Number(c))?.[1] : undefined;
      if (target === undefined) E("ENOENT", -2);
      // (a path's: followed there; a pipe's or a socket's is no path, as Linux's anon inodes: the link itself)
      if (target.startsWith("/") && (rest.length || follow)) escape(target + (rest.length ? "/" + rest.join("/") : ""));
      if (rest.length) notDir();
      return { type: "link", target, mode: 0o700, ...own };
    }
    if (PID_LINKS.includes(b)) {
      const target = b === "cwd" ? pr.cwd ?? "/" : execPath;
      if (more.length || follow) escape(target.replace(/\/$/, "") + (more.length ? "/" + more.join("/") : "") || "/");
      return { type: "link", target, ...own };
    }
    if (!PID_FILES.includes(b)) E("ENOENT", -2);
    if (more.length) notDir();
    const text = { cmdline: () => cmdline(pr), environ: () => environ(pr), mounts: mountsText, stat: () => stat(pr), status: () => status(pr) }[b];
    return { type: "file", text, mode: b === "environ" ? 0o400 : 0o444, ...own };
  };
  const escape = (to) => { throw new P9Escape(to); };
  const names = (p) => {
    const n = node(p, true);
    if (n.type !== "dir") E("ENOTDIR", -20);
    if (p === "/proc") return [...TOP_FILES.map((x) => [x, "file"]), ["net", "dir"], ["self", "link"], ...pids().map((x) => [String(x), "dir"])];
    if (p === "/proc/net") return NET_FILES.map((x) => [x, "file"]);
    const parts = p.slice(6).split("/");
    if (parts[1] === "fd") return fdList(proc(parts[0] === "self" ? self().pid : Number(parts[0]))).map(([fd]) => [String(fd), "link"]);
    return [...PID_FILES.map((x) => [x, "file"]), ...PID_DIRS.map((x) => [x, "dir"]), ...PID_LINKS.map((x) => [x, "link"])].sort((x, y) => (x[0] < y[0] ? -1 : 1));
  };
  const statOf = (p, n) => {
    const now = Date.now(), t = n.start ?? boot();
    const base = { dev: 4, ino: ino(p), uid: n.uid ?? 0, gid: n.gid ?? 0, rdev: 0, blksize: 1024, size: 0, blocks: 0, atimeMs: now, mtimeMs: t, ctimeMs: t, birthtimeMs: t };
    if (n.type === "dir") return { ...base, mode: S_IFDIR | (n.mode ?? 0o555), nlink: 2, isDir: true };
    if (n.type === "link") return { ...base, mode: S_IFLNK | (n.mode ?? 0o777), nlink: 1, size: n.target.length, isDir: false };
    return { ...base, mode: S_IFREG | (n.mode ?? 0o444), nlink: 1, isDir: false };
  };
  const fds = new Map();
  let next = 10;
  // (a name that is there: EEXIST; one in a directory here: EACCES; else the lookup's error)
  const deny = (p) => {
    try { node(p, false); } catch (e) { if (e?.code !== "ENOENT") throw e; const i = p.lastIndexOf("/"); node(p.slice(0, i) || "/proc", false); E("EACCES", -13); }
    E("EEXIST", -17);
  };
  const change = (p) => { node(p, false); E("EACCES", -13); };
  return {
    stat: (p, through) => statOf(p, node(p, through === true)), fstat: (fd) => statOf(fds.get(fd).path, node(fds.get(fd).path, true)), access: (p) => void node(p, true),
    open: (p, flags) => {
      let n;
      try { n = node(p, true); } catch (e) { if (e?.code === "ENOENT" && flags & 0o100) deny(p); throw e; }
      if (n.type === "dir" && flags & 3) E("EISDIR", -21);
      if (flags & 3 || flags & 0o1000) E("EACCES", -13);
      const fd = next++;
      fds.set(fd, { path: p, pos: 0, data: n.type === "file" ? te.encode(n.text()) : null });
      return fd;
    },
    close: (fd) => void fds.delete(fd),
    pathOf: (fd) => fds.get(fd)?.path ?? null,
    read: (fd, buf, off, len, pos) => {
      const h = fds.get(fd);
      if (!h.data) E("EISDIR", -21);
      const at = pos < 0 || pos == null ? h.pos : pos, n = Math.max(0, Math.min(len, h.data.length - at));
      buf.set(h.data.subarray(at, at + n), off);
      if (pos < 0 || pos == null) h.pos += n;
      return n;
    },
    readAll: (fd) => { const h = fds.get(fd); if (!h.data) E("EISDIR", -21); return h.data.slice(); },
    tell: (fd) => fds.get(fd).pos, seek: (fd, pos) => { fds.get(fd).pos = pos; },
    readdir: names,
    realpath: (p) => { const n = node(p, true); return n.pid !== undefined && p.startsWith("/proc/self") ? "/proc/" + n.pid + p.slice(10) : p; },
    readlink: (p) => { const n = node(p, false); return n.type === "link" ? n.target : E("EINVAL", -22); },
    mkdir: deny, mknod: deny, symlink: (t, p) => deny(p), link: (a, p) => deny(p), copyFile: (a, p) => deny(p),
    unlink: change, rmdir: change, chmod: change, chown: change, utimes: change, rename: (a) => change(a),
    write: () => E("EBADF", -9), fchmod: () => E("EACCES", -13), fchown: () => E("EACCES", -13), futimes: () => E("EACCES", -13), ftruncate: () => E("EINVAL", -22), fsync() {},
  };
}
