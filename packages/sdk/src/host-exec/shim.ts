import type { HostModeChannel } from "../agent/backend.js";
import { DEFAULT_WINDOW, type GuestHostModeMsg, type HostModeMsg, type HostSpawnMsg, MAX_CHUNK, STDIO_KIND } from "../agent/protocol.js";
import { markSignal, outCredit, outTaken } from "./protocol.js";
import { type PodFs, SIGNAL_NUMBERS } from "../types.js";
import { type HostExecController, type HostWorker, agentLandlock } from "./controller.js";
import { PipeWriter, createPipe } from "./pipe.js";
import { globalCommand } from "./route.js";
import type { WorkerToPage } from "./protocol.js";

/**
 * The guest's node shim (docs/design/agent-protocol.md "Host mode", e4-integration.md §1.1): node started anywhere in the
 * guest (a terminal, an npm script, a shebang) reaches the host as HostSpawn; it runs in a host node Worker of the
 * controller, with the shim's stdio, signals and terminal, or falls back to the guest's node.
 */

const SIGKILL = 9;
/** Signals that do nothing to a node process without a handler for them: SIGCHLD, SIGCONT, SIGURG, SIGWINCH (their
 * default action), SIGPIPE (node ignores it). */
const IGNORED = new Set([13, 17, 18, 23, 28]);
/** Linux's signals by name, their numbers (host-exec's wasix-lite.js SIGNAL_NAMES): a host process may end by any
 * (SIGPIPE, SIGALRM, a WASI program's trap SIGABRT, a WASIX program's raise), the shim dies by it too (it took
 * SIGTERM for one that is no deliverable Signal). */
const EXIT_SIGNALS = new Map(
  ["SIGHUP", "SIGINT", "SIGQUIT", "SIGILL", "SIGTRAP", "SIGABRT", "SIGBUS", "SIGFPE", "SIGKILL", "SIGUSR1", "SIGSEGV", "SIGUSR2", "SIGPIPE", "SIGALRM", "SIGTERM", "SIGSTKFLT", "SIGCHLD", "SIGCONT", "SIGSTOP", "SIGTSTP", "SIGTTIN", "SIGTTOU", "SIGURG", "SIGXCPU", "SIGXFSZ", "SIGVTALRM", "SIGPROF", "SIGWINCH", "SIGIO", "SIGPWR", "SIGSYS"].map((n, i) => [n, i + 1]),
);
const EXIT_FALLBACK = 70;
const te = new TextEncoder();

export interface HostExecInfo {
  runners: string[];
  mounts: string[];
  excludes: string[];
}

/** HostExecInfo and the HostSpawn processes of one agent connection. */
export class ShimBridge {
  readonly #c: HostExecController;
  readonly #ch: HostModeChannel;
  readonly #procs = new Map<number, ShimProcess>();
  #info = "";
  /** Fallback tables being written, one at a time. */
  #learning: Promise<void> = Promise.resolve();

  constructor(c: HostExecController, ch: HostModeChannel) {
    this.#c = c;
    this.#ch = ch;
    ch.listen((m) => this.#on(m));
    void ch.closed.then(() => this.close());
    // The agent's new session: the shims of the last are gone (its HostExecInfo goes to the new one).
    ch.onSession?.(() => this.#endAll());
  }

  /** Sends HostExecInfo when it changed (and the first time). */
  update(info: HostExecInfo): void {
    const key = JSON.stringify(info);
    if (key === this.#info) return;
    this.#info = key;
    void this.#ch.send({ type: "hostExecInfo", ...info }).catch(() => {});
  }

  /** The connection is over: host processes end (the agent ends their shims as by SIGHUP). */
  close(): void {
    this.#ch.listen(null);
    this.#endAll();
  }

  #endAll(): void {
    for (const p of [...this.#procs.values()]) p.gone();
    this.#procs.clear();
  }

  /** @internal */
  _send(msg: HostModeMsg): void {
    void this.#ch.send(msg).catch(() => {});
  }

  /** @internal */
  _done(id: number): void {
    this.#procs.delete(id);
  }

  /** @internal Records the entry's package in $HOME/.cache/webpod/host-exec-fallback.json, which the shim reads. */
  _learn(m: HostSpawnMsg, entry: string): void {
    this.#learning = this.#learning.then(() => learn(this.#c, m, entry)).then(() => this.#c._reloadTables()).catch((e) => this.#c._log("warn", `host-exec: fallback table: ${(e as Error).message}`));
  }

  #on(m: GuestHostModeMsg): void {
    if (m.type === "hostSpawn") {
      if (this.#procs.has(m.id)) return;
      this.#procs.set(m.id, new ShimProcess(this.#c, this, m));
      return;
    }
    this.#procs.get(m.id)?.handle(m);
  }
}

/** One HostSpawn: a host node Worker with the shim's stdio. */
class ShimProcess {
  readonly #c: HostExecController;
  readonly #b: ShimBridge;
  readonly #m: HostSpawnMsg;
  readonly #id: number;
  #state: "starting" | "running" | "done" = "starting";
  /** HostStarted sent: from then on there is no HostFallback. Sent lazily, before what the shim must see. */
  #started = false;
  #worker: HostWorker | null = null;
  #slot = false;
  #size: { cols: number; rows: number };
  /** Output not sent yet, per stream; bytes sent and not acknowledged. */
  readonly #out: [Uint8Array[], Uint8Array[]] = [[], []];
  readonly #unacked = [0, 0];
  readonly #closed = [false, false];
  #exit: { code: number | null; signal: number | null } | null = null;
  readonly #pipe: SharedArrayBuffer;
  /** Its StartMessage.outCredit: what the guest's side took of its output (hostOutputAck), or dropped. */
  readonly #credit = outCredit();
  readonly #stdin: PipeWriter;
  readonly #cap: number;
  #granted = 0;
  #received = 0;
  #writes: Promise<void> = Promise.resolve();
  #handled = new Set<number>();
  #entry: string | null;
  /** A wpm launcher's program on the WASI runner (its plan), instead of host node running the launcher. */
  #wasm = false;

  constructor(c: HostExecController, b: ShimBridge, m: HostSpawnMsg) {
    this.#c = c;
    this.#b = b;
    this.#m = m;
    this.#id = m.id;
    this.#size = m.size;
    this.#cap = c._options().stdinBytes ?? 1 << 16;
    this.#pipe = createPipe(this.#cap);
    this.#stdin = new PipeWriter(this.#pipe);
    this.#entry = entryOf(m.argv, m.cwd);
    void this.#start();
  }

  async #start(): Promise<void> {
    const c = this.#c;
    const m = this.#m;
    if (!c._on()) return this.#fallback("host mode is off");
    const argv = await this.#argv();
    if (this.#exit) return;
    if (typeof argv === "string") return this.#fallback(argv);
    // A wpm launcher that node runs as it is (#!/usr/bin/env node, no option of node's: a tool's command in a terminal or
    // a script): its program on the WASI runner where its plan can be, as pod.spawn's, without a host node for the
    // launcher; else that node, whose runner does what the plan says.
    const env = Object.fromEntries(m.env);
    const plan = this.#entry && argIndex(m.argv) === 1 && c._isLauncher(this.#entry) ? await c._toolPlan(this.#entry, m.argv.slice(2), env, m.cwd).catch(() => null) : null;
    if (this.#exit) return;
    this.#wasm = plan !== null;
    try {
      await c._acquire();
      this.#slot = true;
      if (this.#state !== "starting" || this.#exit) return this.#end();
      const identity = { uid: m.uid, gid: m.gid, groups: m.groups };
      const w = plan ? await c._wasiWorker(true, identity) : await c._worker(identity);
      if (this.#state !== "starting" || this.#exit) {
        c._retire(w);
        return this.#end();
      }
      this.#worker = w;
      // (its children that inherit its stdin ask for it here too:; and its terminal's raw mode)
      w.stdinWant = (bytes) => {
        if (this.#state === "running" && !this.#exit) this.#want(bytes);
      };
      w.tty = (x) => this.#onReport(x);
    } catch (e) {
      if (this.#state === "starting" && !this.#exit) this.#fallback(`host start failed: ${(e as Error).message}`);
      else this.#end();
      return;
    }
    const w = this.#worker;
    w.pid = m.pid;
    w.ppid = m.ppid;
    w.report = (x) => this.#onReport(x);
    // (another process's kill of it by number: its handler, ignored, or its end by that signal)
    // (a confined guest process's node: its layers, the agent's cgroup says them; its children inherit them)
    const landlock = agentLandlock(m.landlock);
    c._register({ pid: m.pid, ppid: m.ppid, kill: (sig) => this.#signal(SIGNAL_NUMBERS[sig] ?? SIGKILL), signal: (signum) => (this.#signal(signum), true), ...(landlock.length ? { landlock } : {}) });
    this.#state = "running";
    w.w.postMessage({
      type: "start",
      ...(plan ? { argv: plan.argv, env: plan.env, wasm: plan.module, ...(plan.memoryMB ? { memoryMB: plan.memoryMB, what: plan.what } : {}) } : { argv, env }),
      cwd: m.cwd,
      pid: m.pid,
      ppid: m.ppid,
      uid: m.uid,
      gid: m.gid,
      umask: m.umask,
      // A guest's `< /dev/null` is no stdin, as spawn's "ignore": a read ends at once, and a WASI program finds
      // /dev/null there (rg searches the cwd); the agent's other fd 0 comes through the pipe as it is read.
      stdin: m.stdio?.[0] === STDIO_KIND.null ? null : this.#pipe,
      tty: m.tty,
      size: this.#size,
      stdinDemand: true,
      guest: c._guestTable(),
      outCredit: this.#credit,
      ...(landlock.length ? { landlock } : {}),
      ...c._startFields(w),
    });
  }

  /**
   * The Worker's argv: node's path, then the shim's arguments. A script outside the workspace must be in the
   * read-only tree; one the tree has as a link (the image's in /usr/local/bin), or a command of the image's bin
   * directory, is what the guest's link leads to, which the host must have too, else its script there
   * (hostExec.commands). A package manager's command on its global packages is the guest's (globalCommand). A string:
   * why it cannot run on the host.
   */
  async #argv(): Promise<string[] | string> {
    const c = this.#c;
    const exec = c._execPath();
    const argv = [exec, ...this.#m.argv.slice(1)];
    const entry = this.#entry;
    if (entry === null) return argv;
    const i = argIndex(this.#m.argv);
    const env = Object.fromEntries(this.#m.env);
    const run = (script: string, as: string[]) => globalCommand(script, this.#m.argv.slice(i + 1), env) ?? as;
    const ws = c._backend().hostSessions?.workspace ?? "/workspace";
    const shared = (p: string) => [ws, ...c._sharePrefixes()].some((d) => inside(p, d));
    if (shared(entry)) return run(entry, argv);
    const files = mergedEntries(await c._trees().catch(() => []));
    if (files.get(entry) === null) return run(entry, argv);
    const bin = exec.slice(0, exec.lastIndexOf("/") + 1);
    if (files.has(entry) || entry.startsWith(bin)) {
      // A link of the image's, or a command of its bin directory the tree has not got (an older tree's): the guest's
      // may lead elsewhere by now (corepack enable's yarn), and the guest's node would run that file. As it is
      // when it leads where the tree's does, else that file, the host's too.
      const real = await realEntry(c._backend().fs, entry, (p) => files.get(p) === null || shared(p));
      if (files.get(real) === null || shared(real)) return run(real, real === treeReal(files, entry) ? argv : [...argv.slice(0, i), real, ...argv.slice(i + 1)]);
      if (files.has(entry)) return `${entry} leads to ${real}, which is not on the host`;
    }
    const prefix = entry.startsWith(bin) ? c._options().commands?.[entry.slice(bin.length)] ?? DEFAULT_COMMANDS[entry.slice(bin.length)] : undefined;
    if (prefix && prefix.length > 0 && files.has(prefix[0])) return run(prefix[0], [...argv.slice(0, i), ...prefix, ...argv.slice(i + 1)]);
    return `${entry} is not on the host`;
  }

  handle(m: GuestHostModeMsg): void {
    switch (m.type) {
      case "hostStdin":
        this.#received += m.data.length;
        if (this.#state === "done") return;
        this.#writes = this.#writes.then(() => this.#stdin.write(m.data)).catch(() => {});
        return;
      case "hostCloseStdin":
        this.#writes = this.#writes.then(() => this.#stdin.close());
        return;
      case "hostSignal":
        return this.#signal(m.signal);
      case "hostResize":
        this.#size = m.size;
        if (this.#state === "running") this.#worker?.w.postMessage({ type: "resize", cols: m.size.cols, rows: m.size.rows });
        return;
      case "hostOutputAck":
        this.#unacked[m.stream - 1] -= m.bytes;
        outTaken(this.#credit, m.bytes);
        return this.#pump();
      case "hostOutputClosed": {
        const i = m.stream - 1;
        this.#closed[i] = true;
        // What it had not sent goes nowhere, and what was sent and not acknowledged will not be: taken.
        outTaken(this.#credit, this.#out[i].reduce((t, b) => t + b.length, 0) + this.#unacked[i]);
        this.#unacked[i] = 0;
        this.#out[i] = [];
        if (this.#state === "running") this.#worker?.w.postMessage({ type: "out-closed", fd: m.stream });
        return this.#pump();
      }
    }
  }

  /** The agent connection is gone. */
  gone(): void {
    if (this.#state === "done") return;
    this.#state = "done";
    this.#end();
    this.#c._unregister(this.#m.pid);
  }

  #signal(sig: number): void {
    if (this.#state === "done" || this.#exit) return;
    if (sig !== SIGKILL && this.#handled.has(sig) && this.#state === "running") {
      // (its signal word first: a read of stdin that waits ends with EINTR)
      markSignal(this.#worker?.sigWord, sig);
      this.#worker?.w.postMessage({ type: "signal", signal: sig });
      return;
    }
    if (IGNORED.has(sig)) return;
    // The default action: the process is gone, killed by sig.
    this.#ended({ code: null, signal: sig });
  }

  #onReport(x: WorkerToPage): void {
    if (this.#state !== "running" || this.#exit) return;
    switch (x.type) {
      case "out":
        if (this.#closed[x.fd - 1]) return outTaken(this.#credit, x.data.length);
        this.#begin();
        this.#out[x.fd - 1].push(x.data);
        return this.#pump();
      case "exit":
        // Killed by a signal of its own (process.kill(process.pid)): the shim dies by it too.
        return this.#ended(x.signal ? { code: null, signal: EXIT_SIGNALS.get(x.signal) ?? 15 } : { code: x.code ?? 0, signal: null });
      case "stdin-want":
        return this.#want(x.bytes);
      case "tty":
        this.#begin();
        return this.#b._send({ type: "hostTty", id: this.#id, fd: x.fd, raw: x.raw });
      case "signals":
        this.#handled = new Set(x.signals);
        return;
      case "fallback":
        // Not an install script's (npm_lifecycle_event): it runs a helper of many packages (node-gyp-build's install
        // and test, prebuild-install), whose package the table would send to the guest for all of them, while what
        // fell back was one package's addon.
        if (this.#entry && !this.#wasm && !/^(?:pre|post)?install$/.test(this.#m.env.find(([k]) => k === "npm_lifecycle_event")?.[1] ?? "")) this.#b._learn(this.#m, this.#entry);
        if (x.rerun && !this.#started) return this.#fallback(x.reason);
        return this.#fail(x.reason);
      case "error":
        return this.#fail(`host process failed: ${x.message}`);
    }
  }

  /** stdin credit: what the process waits for, as far as the pipe has room, less what is already granted. */
  #want(bytes: number): void {
    this.#begin();
    const target = Math.min(bytes, this.#cap - this.#stdin.available());
    const outstanding = this.#granted - this.#received;
    if (target <= outstanding) return;
    this.#granted += target - outstanding;
    this.#b._send({ type: "hostStdinAck", id: this.#id, bytes: target - outstanding });
  }

  #begin(): void {
    if (this.#started) return;
    this.#started = true;
    this.#b._send({ type: "hostStarted", id: this.#id });
  }

  /** Before HostStarted only: the shim runs the guest's node, which finds stdin untouched. */
  #fallback(reason: string): void {
    this.#c._emit("fallback", { pid: this.#m.pid, argv: this.#m.argv, reason, rerun: true });
    this.#state = "done";
    this.#end();
    this.#c._unregister(this.#m.pid);
    this.#b._send({ type: "hostFallback", id: this.#id, reason });
    this.#b._done(this.#id);
  }

  /** A runtime fallback after visible effects: cannot run again. */
  #fail(reason: string): void {
    this.#c._emit("fallback", { pid: this.#m.pid, argv: this.#m.argv, reason, rerun: false });
    this.#begin();
    if (!this.#closed[1]) this.#out[1].push(te.encode(`webpod: ${reason}; this program needs regular node (WEBPOD_NODE=guest, or list it in .webpod/host-exec.json)\n`));
    this.#ended({ code: EXIT_FALLBACK, signal: null });
  }

  /** The process is over: its output still goes out, then HostExited. */
  #ended(status: { code: number | null; signal: number | null }): void {
    this.#exit = status;
    this.#begin();
    this.#end();
    this.#c._unregister(this.#m.pid);
    this.#pump();
  }

  /** The host side is over: Worker, slot, children. */
  #end(): void {
    const c = this.#c;
    c._killChildren(this.#m.pid, "SIGKILL");
    if (this.#worker) {
      c._retire(this.#worker);
      this.#worker = null;
    }
    if (this.#slot) {
      this.#slot = false;
      c._release();
    }
    this.#stdin.close();
  }

  /** Output within each stream's window; HostExited once all of it is sent. */
  #pump(): void {
    if (this.#state === "done") return;
    for (const i of [0, 1] as const) {
      const q = this.#out[i];
      while (q.length > 0) {
        const n = Math.min(MAX_CHUNK, q[0].length);
        if (this.#unacked[i] + n > DEFAULT_WINDOW) break;
        const data = q[0].subarray(0, n);
        if (n === q[0].length) q.shift();
        else q[0] = q[0].subarray(n);
        this.#unacked[i] += n;
        this.#b._send({ type: "hostOutput", id: this.#id, stream: (i + 1) as 1 | 2, data });
      }
    }
    const st = this.#exit;
    if (st && this.#out[0].length === 0 && this.#out[1].length === 0) {
      this.#state = "done";
      this.#b._send({ type: "hostExited", id: this.#id, code: st.signal === null ? st.code : null, signal: st.signal });
      this.#b._done(this.#id);
    }
  }
}

const NPM = "/usr/local/lib/node_modules/npm/bin";
const COREPACK = "/usr/local/lib/node_modules/corepack/dist";
// corepack's shims as corepack enable links them. Not yarn's: the images link yarn and yarnpkg to yarn 1, which
// an older tree has not got; a link of corepack's is what the guest's leads to (#argv).
const DEFAULT_COMMANDS: Record<string, string[]> = {
  npm: [`${NPM}/npm-cli.js`],
  npx: [`${NPM}/npx-cli.js`],
  ...Object.fromEntries(["corepack", "pnpm", "pnpx"].map((n) => [n, [`${COREPACK}/${n}.js`]])),
};

const inside = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/** node options that take the next argument as their value (when not written --opt=value). */
const WITH_VALUE = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions", "--input-type", "--title", "--env-file", "--stack-size", "--max-old-space-size", "--watch-path", "--redirect-warnings", "--disable-warning", "--openssl-config", "--icu-data-dir"]);

/** Index in argv of the script, or -1 (-e / -p, or none). */
function argIndex(argv: string[]): number {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-e" || a === "--eval" || a === "-p" || a === "--print") return -1;
    if (a === "--") return i + 1 < argv.length ? i + 1 : -1;
    if (!a.startsWith("-") || a === "-") return a === "-" ? -1 : i;
    if (WITH_VALUE.has(a)) i++;
  }
  return -1;
}

/** The script node would run, absolute; null for -e / -p. */
function entryOf(argv: string[], cwd: string): string | null {
  const i = argIndex(argv);
  if (i < 0) return null;
  const p = argv[i];
  return normal(p.startsWith("/") ? p : `${cwd}/${p}`);
}

/** An absolute path without its "." and ".." components. */
function normal(p: string): string {
  const parts: string[] = [];
  for (const c of p.split("/")) {
    if (c === "..") parts.pop();
    else if (c && c !== ".") parts.push(c);
  }
  return `/${parts.join("/")}`;
}

/**
 * The file a script's symlinks lead to in the guest (node_modules/.bin/<name> to its package's bin), as the shim and
 * host processes look scripts up in the tables by their real path; up to a path `known` takes as it is. The entry as it
 * is when it cannot be read.
 */
async function realEntry(fs: PodFs, entry: string, known?: (p: string) => boolean): Promise<string> {
  let p = entry;
  for (let hops = 0; hops < 16 && !known?.(p); hops++) {
    let target: string;
    try {
      // (EINVAL: no link, the file itself)
      target = await fs.readlink(p);
    } catch {
      return p;
    }
    p = normal(target.startsWith("/") ? target : `${p.slice(0, p.lastIndexOf("/"))}/${target}`);
  }
  return p;
}

/**
 * What the fallback table records: the package a script in node_modules is in (the innermost, as the shim's
 * package_of), else the script's path (a glob without wildcards).
 */
function fallbackPattern(entry: string): string {
  const i = entry.lastIndexOf("/node_modules/");
  if (i < 0) return entry;
  const [first, second] = entry.slice(i + "/node_modules/".length).split("/");
  return first.startsWith("@") && second ? `${first}/${second}` : first;
}

const S_IFMT = 0o170000;
const S_IFLNK = 0o120000;

/** The read-only tree's paths (src/ro-tree.js format), each with its link's target or null (a file), parsed once per buffer. */
const TREES = new WeakMap<object, Map<string, string | null>>();
function treeEntries(tree: SharedArrayBuffer | ArrayBuffer | undefined): Map<string, string | null> {
  if (!tree) return new Map();
  let entries = TREES.get(tree);
  if (entries) return entries;
  entries = new Map();
  const dv = new DataView(tree);
  const u8 = new Uint8Array(tree);
  const td = new TextDecoder();
  for (let o = 0; o + 4 <= u8.length; ) {
    const pl = dv.getUint32(o, true);
    const path = td.decode(u8.slice(o + 4, o + 4 + pl));
    o += 4 + pl;
    const mode = dv.getUint32(o, true);
    const dl = dv.getUint32(o + 4, true);
    entries.set(path, (mode & S_IFMT) === S_IFLNK ? td.decode(u8.slice(o + 8, o + 8 + dl)) : null);
    o += 8 + dl;
  }
  TREES.set(tree, entries);
  return entries;
}

/** The entries of trees in order, a later one's over an earlier one's (ro-tree.js's addTree). */
function mergedEntries(trees: SharedArrayBuffer[]): Map<string, string | null> {
  if (trees.length === 1) return treeEntries(trees[0]);
  const out = new Map<string, string | null>();
  for (const t of trees) for (const [k, v] of treeEntries(t)) out.set(k, v);
  return out;
}

/** Where a path of the tree leads, its links followed as host processes follow them (ro-tree.js: lexically). */
function treeReal(entries: Map<string, string | null>, path: string): string {
  let p = path;
  for (let hops = 0; hops < 16; hops++) {
    const target = entries.get(p);
    if (typeof target !== "string") return p;
    p = normal(target.startsWith("/") ? target : `${p.slice(0, p.lastIndexOf("/"))}/${target}`);
  }
  return p;
}

/**
 * The directories the read-only tree serves, for HostExecInfo's mounts: each package it holds (a node_modules
 * entry), else each file's directory. execPath (always there, empty) is not one.
 */
export function treeRoots(tree: SharedArrayBuffer | ArrayBuffer | undefined, execPath: string): string[] {
  const roots = new Set<string>();
  for (const p of treeEntries(tree).keys()) {
    if (p === execPath) continue;
    const m = /^(.*?\/node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(p);
    roots.add(m ? m[1] : p.slice(0, p.lastIndexOf("/")) || "/");
  }
  const sorted = [...roots].sort();
  return sorted.filter((r) => !sorted.some((o) => o !== r && inside(r, o)));
}

/**
 * Packages a fallback of one of their commands does not send to the guest for good: corepack's `enable` writes its shims
 * to the image's /usr/local/bin, outside the host's shares, while the package managers it runs, its pnpm and yarn
 * shims too, run on the host.
 */
export const NOT_LEARNED: ReadonlySet<string> = new Set(["corepack"]);

/**
 * Adds the entry's pattern to the shim user's learned fallback table (written by that user in the guest, not the agent's
 * root).
 */
async function learn(c: HostExecController, m: HostSpawnMsg, entry: string): Promise<void> {
  const home = m.env.find(([k]) => k === "HOME")?.[1];
  if (!home?.startsWith("/")) return;
  const file = `${home}/.cache/webpod/host-exec-fallback.json`;
  const backend = c._backend();
  const pattern = fallbackPattern(await realEntry(backend.fs, entry));
  if (NOT_LEARNED.has(pattern)) return;
  let table: { guest?: unknown } = {};
  try {
    table = JSON.parse(await backend.fs.readFile(file, "utf8"));
  } catch {
    // none yet, or not JSON: started again
  }
  const guest = Array.isArray(table.guest) ? table.guest.filter((g): g is string => typeof g === "string") : [];
  if (guest.includes(pattern)) return;
  const text = JSON.stringify({ ...table, guest: [...guest, pattern] }, null, 2) + "\n";
  const p = backend.spawn({ command: "sh", args: ["-c", 'mkdir -p "${1%/*}" && cat > "$1.$$" && mv -f "$1.$$" "$1"', "sh", file], cwd: "/", user: `${m.uid}:${m.gid}` });
  const w = p.stdin.getWriter();
  await w.write(te.encode(text));
  await w.close();
  void p.stdout.cancel().catch(() => {});
  const err = await new Response(p.stderr).text();
  const st = await p.exit;
  if (st.code !== 0) throw new Error(`writing ${file}: exit ${st.code ?? st.signal}${err ? `: ${err.trim()}` : ""}`);
}
