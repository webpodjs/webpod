// /proc for host processes (src/proc-vfs.js): the tree, its links through the mount table (P9Escape), the text of its
// files as Linux has it, and /proc/net/tcp and tcp6 as VS Code's port finder parses them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { procVfs } from "../src/proc-vfs.js";

const td = new TextDecoder();
const boot = Date.now() - 60_000;
const me = { pid: 32768, ppid: 1, uid: 0, gid: 0, umask: 0o22, argv: ["/usr/local/bin/node", "server.js", "a b"], env: { HOME: "/root", X: "1" }, cwd: "/workspace/app", start: boot + 1000 };
const other = { pid: 32770, ppid: 32768, uid: 1000, gid: 1000, argv: ["/usr/local/bin/node", "out/server-main.js"], env: {}, cwd: "/workspace" };
const sockets = [
  { address: "127.0.0.1", port: 3999, pid: 32770, uid: 1000, inode: 1048577 },
  { address: "::", port: 5173, pid: 32768, uid: 0, inode: 1048578 },
  { address: "0.0.0.0", port: 80, pid: 32768, uid: 0, inode: 1048579 },
  { address: "::1", port: 8080, pid: 32768, uid: 0, inode: 1048580 },
  { address: "::ffff:127.0.0.1", port: 8081, pid: 32768, uid: 0, inode: 1048581 },
  { address: "localhost", port: 8082, pid: 32768, uid: 0, inode: 1048582 },
];
const queries = [];
const query = (m) => { queries.push(m.op); return m.op === "pids" ? { pids: [32768, 32770] } : m.op === "get" ? (m.pid === other.pid ? { proc: other } : {}) : { sockets }; };
const proc = (q = query) => procVfs({ self: () => me, query: q, os: () => ({ cpus: 3, boot, release: "6.6.0", version: "#1 SMP", totalmem: 2 ** 31, freemem: 2 ** 30 }), mounts: () => ["/", "/dev", "/proc", "/workspace"] });
const read = (v, p) => { const fd = v.open(p, 0); try { return td.decode(v.readAll(fd)); } finally { v.close(fd); } };
const escape = (path) => (e) => e.constructor.name === "P9Escape" && e.path === path;

test("self is a link to the pid; a link in a path or followed goes on at its target", () => {
  const v = proc();
  assert.equal(v.readlink("/proc/self"), "32768");
  assert.equal(v.stat("/proc/self", false).mode & 0o170000, 0o120000);
  assert.throws(() => v.stat("/proc/self", true), escape("/proc/32768"));
  assert.equal(v.readlink("/proc/self/cwd"), "/workspace/app");
  assert.throws(() => v.stat("/proc/self/cwd", true), escape("/workspace/app"));
  assert.throws(() => v.open("/proc/self/cwd/package.json", 0), escape("/workspace/app/package.json"));
  assert.throws(() => v.stat("/proc/32770/exe", true), escape("/usr/local/bin/node"));
  assert.equal(v.realpath("/proc/self/stat"), "/proc/32768/stat");
  assert.equal(v.readlink("/proc/32770/cwd"), "/workspace");
});

test("the listings: /proc's files, net, self and the host processes; a process's files and links", () => {
  const v = proc();
  assert.deepEqual(v.readdir("/proc").map(([n]) => n), ["cpuinfo", "loadavg", "meminfo", "mounts", "stat", "uptime", "version", "net", "self", "32768", "32770"]);
  assert.deepEqual(v.readdir("/proc/32770"), [["cmdline", "file"], ["cwd", "link"], ["environ", "file"], ["exe", "link"], ["fd", "dir"], ["mounts", "file"], ["stat", "file"], ["status", "file"]]);
  assert.deepEqual(v.readdir("/proc/net"), [["tcp", "file"], ["tcp6", "file"]]);
  assert.ok(v.stat("/proc/32770", true).isDir);
  assert.equal(v.stat("/proc/32770/cmdline", true).uid, 1000);
  assert.equal(v.stat("/proc/32770/environ", true).mode & 0o777, 0o400);
  assert.equal(v.stat("/proc/meminfo", true).size, 0);
});

test("what is not there is ENOENT, a path under a file ENOTDIR; nothing is written or made", () => {
  const v = proc(), code = (c) => (e) => e.code === c;
  for (const p of ["/proc/1", "/proc/32771/stat", "/proc/self/fd/99", "/proc/self/fd/x", "/proc/sys", "/proc/net/udp", "/proc/0"]) assert.throws(() => v.stat(p, true), code("ENOENT"), p);
  assert.throws(() => v.stat("/proc/self/cmdline/x", true), code("ENOTDIR"));
  assert.throws(() => v.open("/proc/self/cmdline", 1), code("EACCES"));
  assert.throws(() => v.open("/proc/self/oom_score_adj", 0o101), code("EACCES"));
  assert.throws(() => v.mkdir("/proc/x"), code("EACCES"));
  assert.throws(() => v.mkdir("/proc/net"), code("EEXIST"));
  assert.throws(() => v.unlink("/proc/meminfo"), code("EACCES"));
  assert.throws(() => v.open("/proc/net", 2), code("EISDIR"));
});

test("fd: the controller's fds of a process (its stdio, its listening sockets), and this process's own files", () => {
  const fds = { 32768: [{ fd: 0, target: "pipe:[1]" }, { fd: 1, target: "pipe:[2]" }, { fd: 2, target: "pipe:[3]" }, { fd: 3, target: "socket:[1048578]" }], 32770: [{ fd: 0, target: "pipe:[5]" }, { fd: 3, target: "socket:[1048577]" }] };
  const q = (m) => (m.op === "fds" ? { fds: fds[m.pid] ?? [] } : query(m));
  const v = procVfs({ self: () => me, query: q, fds: () => [{ fd: 100, target: "/workspace/app/log.txt" }, { fd: 1, target: "/dev/null" }] });
  assert.deepEqual(v.readdir("/proc/32770/fd"), [["0", "link"], ["3", "link"]]);
  assert.equal(v.readlink("/proc/32770/fd/3"), "socket:[1048577]");
  assert.equal(v.stat("/proc/32770/fd", true).mode & 0o7777, 0o500);
  assert.equal(v.stat("/proc/32770/fd/3", true).mode & 0o170000, 0o120000);
  // (its own: the controller's, and its files over them)
  assert.deepEqual(v.readdir("/proc/self/fd").map(([n]) => n), ["0", "1", "2", "3", "100"]);
  assert.equal(v.readlink("/proc/self/fd/1"), "/dev/null");
  assert.throws(() => v.open("/proc/self/fd/100", 0), escape("/workspace/app/log.txt"));
  assert.equal(v.readlink("/proc/32768/fd/3"), "socket:[1048578]");
  // How VS Code finds a port's process: the inode in /proc/net/tcp, then the pid whose fd links to socket:[inode].
  const inode = read(v, "/proc/net/tcp").split("\n").find((l) => l.includes(":0F9F "))?.trim().split(/\s+/)[9];
  const owner = v.readdir("/proc").map(([n]) => n).filter((n) => /^\d+$/.test(n)).find((pid) => v.readdir(`/proc/${pid}/fd`).some(([fd]) => v.readlink(`/proc/${pid}/fd/${fd}`) === `socket:[${inode}]`));
  assert.equal(owner, "32770");
});

test("cmdline, environ, stat and status as Linux's", () => {
  const v = proc();
  assert.equal(read(v, "/proc/self/cmdline"), "/usr/local/bin/node\0server.js\0a b\0");
  assert.equal(read(v, "/proc/self/environ"), "HOME=/root\0X=1\0");
  const stat = read(v, "/proc/32770/stat").trim().split(" ");
  assert.equal(stat.length, 52);
  assert.deepEqual(stat.slice(0, 5), ["32770", "(node)", "S", "32768", "32770"]);
  assert.equal(read(v, "/proc/self/stat").split(" ")[21], "100"); // starttime: 1 s after boot, in ticks
  const status = Object.fromEntries(read(v, "/proc/32770/status").trim().split("\n").map((l) => l.split(/:\t/)));
  assert.equal(status.Pid, "32770");
  assert.equal(status.PPid, "32768");
  assert.equal(status.Uid, "1000\t1000\t1000\t1000");
  assert.equal(status.Cpus_allowed_list, "0-2");
});

test("stat on a host terminal: its group, session, terminal and the terminal's foreground group, the controller's", () => {
  // (a shell, 32768, on its terminal; its job, 32770, in a group of its own that has the terminal)
  const tty = (136 << 8) | 0x00 | ((32768 & ~0xff) << 12);
  const on = { sid: 32768, tty, tpgid: 32770 };
  const job = { ...other, pgid: 32770, ...on };
  const q = (m) => (m.op === "get" ? { proc: m.pid === job.pid ? job : { ...me, pgid: 32768, ...on } } : query(m));
  const v = proc(q);
  const fields = (p) => read(v, p).trim().split(" ").slice(4, 8);
  assert.deepEqual(fields("/proc/32770/stat"), ["32770", "32768", String(tty), "32770"]);
  assert.deepEqual(fields("/proc/self/stat"), ["32768", "32768", String(tty), "32770"]);
  // (not on one: its own group and session, no terminal)
  assert.deepEqual(read(proc(), "/proc/32770/stat").trim().split(" ").slice(4, 8), ["32770", "32770", "0", "-1"]);
});

test("cpuinfo, meminfo, uptime, version, mounts, loadavg as os.* report", () => {
  const v = proc();
  assert.equal(read(v, "/proc/cpuinfo").match(/^processor\t: \d+$/gm).length, 3);
  assert.match(read(v, "/proc/meminfo"), /^MemTotal: +2097152 kB$/m);
  assert.match(read(v, "/proc/meminfo"), /^MemFree: +1048576 kB$/m);
  assert.ok(Math.abs(parseFloat(read(v, "/proc/uptime")) - 60) < 2);
  assert.equal(read(v, "/proc/version"), "Linux version 6.6.0 (webpod) #1 SMP\n");
  assert.match(read(v, "/proc/mounts"), /^none \/ rootfs ro,relatime 0 0\n.*^webpod \/workspace 9p rw,relatime 0 0$/ms);
  assert.match(read(v, "/proc/loadavg"), /^0\.00 0\.00 0\.00 1\/2 32770\n$/);
});

// VS Code's own parsing (src/vs/workbench/api/node/extHostTunnelService.ts: loadConnectionTable, loadListeningPorts,
// parseIpAddress), as it reads /proc/net/tcp and tcp6 for the ports to forward.
function loadConnectionTable(stdout) {
  const lines = stdout.trim().split("\n");
  const names = lines.shift().trim().split(/\s+/).filter((name) => name !== "rx_queue" && name !== "tm->when");
  return lines.map((line) => line.trim().split(/\s+/).reduce((obj, value, i) => { obj[names[i] || i] = value; return obj; }, {}));
}
function parseIpAddress(hex) {
  let result = "";
  if (hex.length === 8) {
    for (let i = hex.length - 2; i >= 0; i -= 2) { result += parseInt(hex.substr(i, 2), 16); if (i !== 0) result += "."; }
  } else {
    for (let i = 0; i < hex.length; i += 8) {
      const word = hex.substring(i, i + 8);
      let subWord = "";
      for (let j = 8; j >= 2; j -= 2) {
        subWord += word.substring(j - 2, j);
        if (j === 6 || j === 2) { subWord = parseInt(subWord, 16).toString(16); result += subWord; subWord = ""; if (i + j !== hex.length - 6) result += ":"; }
      }
    }
  }
  return result;
}
const listening = (...stdouts) => [].concat(...stdouts.map(loadConnectionTable)).filter((row) => row.st === "0A").map((row) => { const a = row.local_address.split(":"); return { socket: parseInt(row.inode, 10), ip: parseIpAddress(a[0]), port: parseInt(a[1], 16) }; });

test("/proc/net/tcp and tcp6: the listening sockets, as VS Code's port finder reads them", () => {
  const v = proc();
  const tcp = read(v, "/proc/net/tcp"), tcp6 = read(v, "/proc/net/tcp6");
  assert.match(tcp, /^ {2}sl {2}local_address rem_address {3}st tx_queue rx_queue tr tm->when retrnsmt {3}uid {2}timeout inode\n {3}0: 0100007F:0F9F 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000 {8}0 1048577 1 0000000000000000 100 0 0 10 0\n/);
  assert.deepEqual(listening(tcp, tcp6), [
    { socket: 1048577, ip: "127.0.0.1", port: 3999 },
    { socket: 1048579, ip: "0.0.0.0", port: 80 },
    { socket: 1048582, ip: "127.0.0.1", port: 8082 },
    { socket: 1048578, ip: "0:0:0:0:0:0:0:0", port: 5173 },
    { socket: 1048580, ip: "0:0:0:0:0:0:0:1", port: 8080 },
    { socket: 1048581, ip: "0:0:0:0:0:ffff:7f00:1", port: 8081 },
  ]);
  assert.match(tcp6, / {3}1: 00000000000000000000000001000000:1F90 /);
  assert.match(tcp6, / {3}2: 0000000000000000FFFF00000100007F:1F91 /);
});

test("without a controller that answers proc: this process only, and no sockets", () => {
  const v = procVfs({ self: () => me, query: null });
  assert.deepEqual(v.readdir("/proc").filter(([n]) => /^\d+$/.test(n)), [["32768", "dir"]]);
  assert.throws(() => v.stat("/proc/32770", true), (e) => e.code === "ENOENT");
  assert.equal(read(v, "/proc/net/tcp").split("\n").filter(Boolean).length, 1);
});

test("a file's text is made when it is opened: an fd reads what was so then, at its offset", () => {
  let cwd = "/a";
  const v = procVfs({ self: () => ({ ...me, argv: ["node", cwd] }), query: null });
  const fd = v.open("/proc/self/cmdline", 0);
  cwd = "/bb";
  const b = new Uint8Array(4);
  assert.equal(v.read(fd, b, 0, 4, -1), 4);
  assert.equal(td.decode(b), "node");
  assert.equal(v.read(fd, b, 0, 4, -1), 4);
  assert.equal(td.decode(b), "\0/a\0");
  assert.equal(v.read(fd, b, 0, 4, -1), 0);
  v.close(fd);
  assert.equal(read(v, "/proc/self/cmdline"), "node\0/bb\0");
});
