// TypeScript codec for the host <-> guest agent protocol (docs/design/agent-protocol.md).
// Must stay byte-compatible with crates/webpod-agent-proto.

export const PROTOCOL_VERSION = 1;
export const MAX_FRAME = 1 << 20;
export const MAX_CHUNK = 64 * 1024;
export const DEFAULT_WINDOW = 256 * 1024;
export const MAX_FS_CHUNK = 512 * 1024;

/** 1 file, 2 dir, 3 symlink, 4 other. */
export type FileTypeId = 1 | 2 | 3 | 4;

export type FsOp =
  | { op: "stat"; path: string; follow: boolean }
  | { op: "readdir"; path: string }
  | { op: "mkdir"; path: string; mode: number; recursive: boolean }
  | { op: "remove"; path: string; recursive: boolean }
  | { op: "rename"; from: string; to: string }
  | { op: "chmod"; path: string; mode: number }
  | { op: "symlink"; target: string; path: string }
  | { op: "readlink"; path: string }
  | { op: "read"; path: string; offset: number; len: number }
  | { op: "write"; path: string; offset: number; data: Uint8Array; create: boolean; truncate: boolean; mode: number }
  | { op: "watch"; watch: number; path: string; recursive: boolean }
  | { op: "unwatch"; watch: number }
  /** fsync of the file and its directory; "" syncs every file system (agents with fs-sync). */
  | { op: "sync"; path: string };

export type FsReply =
  | { kind: "unit" }
  | { kind: "stat"; fileType: FileTypeId; mode: number; size: number; mtimeMs: number }
  | { kind: "entries"; entries: { name: string; fileType: FileTypeId }[] }
  | { kind: "path"; path: string }
  | { kind: "data"; data: Uint8Array };

/** 1 create, 2 modify, 3 delete, 4 overflow. */
export interface FsEventMsg {
  kind: 1 | 2 | 3 | 4;
  path: string;
}

export type OutputStreamId = 1 | 2;
export interface PtySizeMsg {
  cols: number;
  rows: number;
}

export type HostMsg =
  | { type: "hello"; version: number }
  | {
      type: "spawn";
      id: number;
      command: string;
      args: string[];
      env: [string, string][];
      cwd: string | null;
      pty: PtySizeMsg | null;
      user: string | null;
      /** Landlock layers that confine it and all it starts (agents with `landlock`). */
      landlock?: LandlockLayerMsg[];
    }
  | { type: "stdin"; id: number; data: Uint8Array }
  | { type: "closeStdin"; id: number }
  | { type: "signal"; id: number; signal: number }
  | { type: "resize"; id: number; size: PtySizeMsg }
  | { type: "outputAck"; id: number; stream: OutputStreamId; bytes: number }
  | { type: "fs"; req: number; op: FsOp }
  | { type: "installCa"; req: number; pem: string }
  | { type: "fsNotify"; changes: FsEventMsg[] }
  | { type: "fsReplay"; req: number; changes: FsEventMsg[] }
  | { type: "freeze"; req: number; paths: string[]; timeoutMs: number }
  | { type: "thaw"; req: number }
  | { type: "resume" }
  /** The host's Hello to a session whose Hello names it (agents with `rejoin`): `session` is its 16 hex digits. */
  | { type: "rejoin"; version: number; session: string }
  | { type: "reseed"; req: number; unixMs: number; entropy: Uint8Array }
  | { type: "mount"; req: number; source: string; target: string; fstype: string; options: string }
  | { type: "hostListen"; req: number; addr: string; port: number; uid: number }
  | { type: "hostUnlisten"; req: number }
  | { type: "hostConnect"; req: number; port: number }
  /** kill(2) in the guest as user uid (agents with `kill`): answered by killed. */
  | { type: "kill"; req: number; pid: number; signal: number; uid: number }
  /** Watch the guest's listening TCP sockets every intervalMs (0: answer once, stop watching; agents with `listen-watch`). */
  | { type: "watchListen"; req: number; intervalMs: number }
  | HostUnixMsg
  | HostModeMsg;

/**
 * Host unix sockets (agents with `host-unix`, docs/design/agent-protocol.md "Host unix sockets"): host -> guest. A host
 * process's listener bound in the guest (a leading "\0": abstract), a host process's connect to a guest socket, and
 * the connections' bytes (at most MAX_CHUNK a frame, DEFAULT_WINDOW unacknowledged).
 */
export type HostUnixMsg =
  | { type: "unixListen"; req: number; path: string; uid: number; gid: number; umask: number }
  | { type: "unixUnlisten"; req: number }
  | { type: "unixConnect"; req: number; path: string; uid: number; gid: number }
  | { type: "unixData"; conn: number; data: Uint8Array }
  | { type: "unixAck"; conn: number; bytes: number }
  | { type: "unixEnd"; conn: number }
  | { type: "unixClose"; conn: number };

/** Host unix sockets: guest -> host. */
export type GuestUnixMsg =
  | { type: "unixListening"; req: number; errno: number }
  | { type: "unixAccepted"; req: number; conn: number }
  | { type: "unixConnected"; req: number; errno: number; conn: number }
  | { type: "unixData"; conn: number; data: Uint8Array }
  | { type: "unixAck"; conn: number; bytes: number }
  | { type: "unixEnd"; conn: number }
  | { type: "unixClose"; conn: number };

/** Host mode (agents with `host-exec`, docs/design/agent-protocol.md "Host mode"): host -> guest. */
export type HostModeMsg =
  | { type: "hostExecInfo"; runners: string[]; mounts: string[]; excludes: string[] }
  | { type: "hostStarted"; id: number }
  | { type: "hostFallback"; id: number; reason: string }
  | { type: "hostOutput"; id: number; stream: OutputStreamId; data: Uint8Array }
  | { type: "hostStdinAck"; id: number; bytes: number }
  | { type: "hostTty"; id: number; fd: number; raw: boolean }
  | { type: "hostExited"; id: number; code: number | null; signal: number | null };

/** A process the guest's node shim hands to the host. */
export interface HostSpawnMsg {
  type: "hostSpawn";
  id: number;
  /** 1: node. */
  runner: number;
  /** As the shim got it; argv[0] is how it was called. */
  argv: string[];
  env: [string, string][];
  cwd: string;
  umask: number;
  uid: number;
  gid: number;
  groups: number[];
  pid: number;
  ppid: number;
  /** Whether fd 0, 1 and 2 are terminals. */
  tty: [boolean, boolean, boolean];
  /** The terminal's size; zeros when no fd is a terminal. */
  size: PtySizeMsg;
  /** What fd 0, 1 and 2 are (STDIO_KIND), from agents that send it to a host with the runner STDIO_RUNNER. */
  stdio?: [number, number, number];
  /** The Landlock layers the shim runs under (a confined spawn's descendant), to a host with the runner LANDLOCK_RUNNER. */
  landlock?: LandlockLayerMsg[];
}

/** One layer of Landlock rules (a landlock-run's grants): each a path, read-write or read-only, whether a directory. */
export interface LandlockLayerMsg {
  rules: { path: string; rw: boolean; dir: boolean }[];
}

/** HostSpawnMsg's stdio: what one of the shim's fds 0 to 2 is. */
export const STDIO_KIND = { other: 0, terminal: 1, null: 2, char: 3, pipe: 4, socket: 5, file: 6, dir: 7 } as const;
/** The runner of HostExecInfo that has the agent send HostSpawn's stdio (an older host fails one with it). */
export const STDIO_RUNNER = "stdio";
/** The runner of HostExecInfo that has the agent send HostSpawn's landlock (the host confines the process to it). */
export const LANDLOCK_RUNNER = "landlock";

/** Host mode: guest -> host. */
export type GuestHostModeMsg =
  | HostSpawnMsg
  | { type: "hostStdin"; id: number; data: Uint8Array }
  | { type: "hostCloseStdin"; id: number }
  | { type: "hostSignal"; id: number; signal: number }
  | { type: "hostResize"; id: number; size: PtySizeMsg }
  | { type: "hostOutputAck"; id: number; stream: OutputStreamId; bytes: number }
  | { type: "hostOutputClosed"; id: number; stream: OutputStreamId };

export type GuestMsg =
  | { type: "hello"; version: number; agent: string }
  | { type: "spawned"; id: number; pid: number }
  | { type: "spawnFailed"; id: number; errno: number; message: string }
  | { type: "output"; id: number; stream: OutputStreamId; data: Uint8Array }
  | { type: "stdinAck"; id: number; bytes: number }
  | { type: "exited"; id: number; code: number | null; signal: number | null }
  | { type: "error"; message: string }
  | { type: "fsResult"; req: number; ok: FsReply }
  | { type: "fsResult"; req: number; errno: number; message: string }
  | { type: "fsEvents"; watch: number; events: FsEventMsg[] }
  | { type: "caInstalled"; req: number; bundle: string | null; warnings: string[] }
  | { type: "caSettled"; req: number; warnings: string[] }
  | { type: "result"; req: number; errno: number; message: string }
  | { type: "hostListening"; req: number; errno: number; port: number }
  | { type: "hostConnected"; req: number; errno: number; port: number }
  | { type: "killed"; req: number; errno: number }
  /** The guest's listening sockets: all (full, answering watchListen req) or what opened and closed since (req 0). */
  | { type: "listening"; req: number; full: boolean; sockets: ListenEntryMsg[] }
  | GuestUnixMsg
  | GuestHostModeMsg;

/** A listening socket of the guest (listening): pid 0 and command "" when not known. */
export interface ListenEntryMsg {
  open: boolean;
  addr: string;
  port: number;
  uid: number;
  pid: number;
  command: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

/** Landlock layers: u32 count, each a u32 count of rules, each its path and flags (1 rw, 2 dir). */
function landlockLayers(w: Writer, layers: LandlockLayerMsg[]): void {
  w.u32(layers.length);
  for (const l of layers) {
    w.u32(l.rules.length);
    for (const x of l.rules) w.str(x.path).u8((x.rw ? 1 : 0) | (x.dir ? 2 : 0));
  }
}

class Writer {
  #buf = new Uint8Array(64);
  #view = new DataView(this.#buf.buffer);
  #len = 4;

  #reserve(n: number): number {
    if (this.#len + n > this.#buf.length) {
      const next = new Uint8Array(Math.max(this.#buf.length * 2, this.#len + n));
      next.set(this.#buf.subarray(0, this.#len));
      this.#buf = next;
      this.#view = new DataView(next.buffer);
    }
    const at = this.#len;
    this.#len += n;
    return at;
  }
  // #reserve may reallocate, so it must run before #buf / #view are read.
  u8(v: number): this {
    const at = this.#reserve(1);
    this.#view.setUint8(at, v);
    return this;
  }
  u16(v: number): this {
    const at = this.#reserve(2);
    this.#view.setUint16(at, v, true);
    return this;
  }
  u32(v: number): this {
    const at = this.#reserve(4);
    this.#view.setUint32(at, v, true);
    return this;
  }
  u64(v: number): this {
    if (!Number.isSafeInteger(v) || v < 0) throw new RangeError(`invalid u64: ${v}`);
    return this.u32(v % 2 ** 32).u32(Math.floor(v / 2 ** 32));
  }
  i32(v: number): this {
    const at = this.#reserve(4);
    this.#view.setInt32(at, v, true);
    return this;
  }
  bool(v: boolean): this {
    return this.u8(v ? 1 : 0);
  }
  strs(v: string[]): this {
    this.u32(v.length);
    for (const s of v) this.str(s);
    return this;
  }
  bytes(v: Uint8Array): this {
    this.u32(v.length);
    const at = this.#reserve(v.length);
    this.#buf.set(v, at);
    return this;
  }
  str(v: string): this {
    return this.bytes(encoder.encode(v));
  }
  frame(): Uint8Array {
    // The agent ends the session at a frame above MAX_FRAME, and the guest processes it started with it: never sent.
    if (this.#len - 4 > MAX_FRAME) throw new ProtocolError(`a message of ${this.#len - 4} bytes is larger than a frame (${MAX_FRAME})`);
    this.#view.setUint32(0, this.#len - 4, true);
    return this.#buf.slice(0, this.#len);
  }
}

export function encodeHostMsg(msg: HostMsg): Uint8Array {
  const w = new Writer();
  switch (msg.type) {
    case "hello":
      w.u8(0x01).u16(msg.version);
      break;
    case "spawn":
      w.u8(0x02).u32(msg.id).str(msg.command).u32(msg.args.length);
      for (const a of msg.args) w.str(a);
      w.u32(msg.env.length);
      for (const [k, v] of msg.env) w.str(k).str(v);
      if (msg.cwd === null) w.u8(0);
      else w.u8(1).str(msg.cwd);
      if (msg.pty === null) w.u8(0);
      else w.u8(1).u16(msg.pty.cols).u16(msg.pty.rows);
      if (msg.user === null) w.u8(0);
      else w.u8(1).str(msg.user);
      if (msg.landlock?.length) landlockLayers(w, msg.landlock);
      break;
    case "stdin":
      w.u8(0x03).u32(msg.id).bytes(msg.data);
      break;
    case "closeStdin":
      w.u8(0x04).u32(msg.id);
      break;
    case "signal":
      w.u8(0x05).u32(msg.id).u8(msg.signal);
      break;
    case "resize":
      w.u8(0x06).u32(msg.id).u16(msg.size.cols).u16(msg.size.rows);
      break;
    case "outputAck":
      w.u8(0x07).u32(msg.id).u8(msg.stream).u32(msg.bytes);
      break;
    case "fs":
      w.u8(0x08).u32(msg.req);
      encodeFsOp(w, msg.op);
      break;
    case "installCa":
      w.u8(0x09).u32(msg.req).str(msg.pem);
      break;
    case "fsNotify":
      w.u8(0x0a).u32(msg.changes.length);
      for (const c of msg.changes) w.u8(c.kind).str(c.path);
      break;
    case "fsReplay":
      w.u8(0x10).u32(msg.req).u32(msg.changes.length);
      for (const c of msg.changes) w.u8(c.kind).str(c.path);
      break;
    case "freeze":
      w.u8(0x0b).u32(msg.req).u32(msg.paths.length);
      for (const p of msg.paths) w.str(p);
      w.u32(msg.timeoutMs);
      break;
    case "thaw":
      w.u8(0x0c).u32(msg.req);
      break;
    case "resume":
      w.u8(0x0f);
      break;
    case "rejoin":
      if (!/^[0-9a-f]{16}$/.test(msg.session)) throw new ProtocolError(`invalid session ${msg.session}`);
      w.u8(0x21).u16(msg.version).u32(parseInt(msg.session.slice(8), 16)).u32(parseInt(msg.session.slice(0, 8), 16));
      break;
    case "reseed":
      w.u8(0x0d).u32(msg.req).u64(msg.unixMs).bytes(msg.entropy);
      break;
    case "mount":
      w.u8(0x0e).u32(msg.req).str(msg.source).str(msg.target).str(msg.fstype).str(msg.options);
      break;
    case "hostListen":
      w.u8(0x18).u32(msg.req).str(msg.addr).u16(msg.port).u32(msg.uid);
      break;
    case "hostUnlisten":
      w.u8(0x19).u32(msg.req);
      break;
    case "hostConnect":
      w.u8(0x1a).u32(msg.req).u16(msg.port);
      break;
    case "kill":
      w.u8(0x20).u32(msg.req).i32(msg.pid).u8(msg.signal).u32(msg.uid);
      break;
    case "watchListen":
      w.u8(0x22).u32(msg.req).u32(msg.intervalMs);
      break;
    case "unixListen":
      w.u8(0x23).u32(msg.req).str(msg.path).u32(msg.uid).u32(msg.gid).u32(msg.umask);
      break;
    case "unixUnlisten":
      w.u8(0x24).u32(msg.req);
      break;
    case "unixConnect":
      w.u8(0x25).u32(msg.req).str(msg.path).u32(msg.uid).u32(msg.gid);
      break;
    case "unixData":
      w.u8(0x26).u32(msg.conn).bytes(msg.data);
      break;
    case "unixAck":
      w.u8(0x27).u32(msg.conn).u32(msg.bytes);
      break;
    case "unixEnd":
      w.u8(0x28).u32(msg.conn);
      break;
    case "unixClose":
      w.u8(0x29).u32(msg.conn);
      break;
    case "hostExecInfo":
      w.u8(0x11).strs(msg.runners).strs(msg.mounts).strs(msg.excludes);
      break;
    case "hostStarted":
      w.u8(0x12).u32(msg.id);
      break;
    case "hostFallback":
      w.u8(0x13).u32(msg.id).str(msg.reason);
      break;
    case "hostOutput":
      w.u8(0x14).u32(msg.id).u8(msg.stream).bytes(msg.data);
      break;
    case "hostStdinAck":
      w.u8(0x15).u32(msg.id).u32(msg.bytes);
      break;
    case "hostTty":
      w.u8(0x16).u32(msg.id).u8(msg.fd).bool(msg.raw);
      break;
    case "hostExited":
      w.u8(0x17).u32(msg.id);
      if (msg.signal !== null) w.u8(1).u8(msg.signal);
      else w.u8(0).i32(msg.code ?? 0);
      break;
  }
  return w.frame();
}

function encodeFsOp(w: Writer, op: FsOp): void {
  switch (op.op) {
    case "stat":
      w.u8(0).str(op.path).bool(op.follow);
      break;
    case "readdir":
      w.u8(1).str(op.path);
      break;
    case "mkdir":
      w.u8(2).str(op.path).u32(op.mode).bool(op.recursive);
      break;
    case "remove":
      w.u8(3).str(op.path).bool(op.recursive);
      break;
    case "rename":
      w.u8(4).str(op.from).str(op.to);
      break;
    case "chmod":
      w.u8(5).str(op.path).u32(op.mode);
      break;
    case "symlink":
      w.u8(6).str(op.target).str(op.path);
      break;
    case "readlink":
      w.u8(7).str(op.path);
      break;
    case "read":
      w.u8(8).str(op.path).u64(op.offset).u32(op.len);
      break;
    case "write":
      w.u8(9).str(op.path).u64(op.offset).bytes(op.data).bool(op.create).bool(op.truncate).u32(op.mode);
      break;
    case "watch":
      w.u8(10).u32(op.watch).str(op.path).bool(op.recursive);
      break;
    case "unwatch":
      w.u8(11).u32(op.watch);
      break;
    case "sync":
      w.u8(12).str(op.path);
      break;
  }
}

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

/** A frame of length 0 from the agent: a broken stream, or the preamble of an agent process after one that died. */
export class ZeroLengthFrame extends ProtocolError {
  constructor() {
    super("bad frame length 0");
  }
}

class Reader {
  #pos = 0;
  readonly #view: DataView;
  constructor(readonly body: Uint8Array) {
    this.#view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  }
  #take(n: number): number {
    if (this.#pos + n > this.body.length) throw new ProtocolError("truncated message");
    const at = this.#pos;
    this.#pos += n;
    return at;
  }
  u8(): number {
    return this.#view.getUint8(this.#take(1));
  }
  u16(): number {
    return this.#view.getUint16(this.#take(2), true);
  }
  u32(): number {
    return this.#view.getUint32(this.#take(4), true);
  }
  i32(): number {
    return this.#view.getInt32(this.#take(4), true);
  }
  bytes(): Uint8Array {
    const n = this.u32();
    const at = this.#take(n);
    return this.body.slice(at, at + n);
  }
  str(): string {
    try {
      return decoder.decode(this.bytes());
    } catch {
      throw new ProtocolError("invalid UTF-8 string");
    }
  }
  u64(): number {
    const lo = this.u32();
    const hi = this.u32();
    return hi * 2 ** 32 + lo;
  }
  i64(): number {
    return Number(this.#view.getBigInt64(this.#take(8), true));
  }
  len(): number {
    const n = this.u32();
    if (n > (this.body.length - this.#pos) / 4) throw new ProtocolError("truncated message");
    return n;
  }
  fileType(): FileTypeId {
    const t = this.u8();
    if (t < 1 || t > 4) throw new ProtocolError("invalid file type");
    return t as FileTypeId;
  }
  bool(): boolean {
    const v = this.u8();
    if (v > 1) throw new ProtocolError("invalid bool");
    return v === 1;
  }
  strs(): string[] {
    return Array.from({ length: this.len() }, () => this.str());
  }
  pty(): PtySizeMsg {
    return { cols: this.u16(), rows: this.u16() };
  }
  stream(): OutputStreamId {
    const s = this.u8();
    if (s !== 1 && s !== 2) throw new ProtocolError("invalid output stream");
    return s;
  }
  /** Whether the body has more (a field newer agents add at the end). */
  more(): boolean {
    return this.#pos < this.body.length;
  }
  finish<T>(v: T): T {
    if (this.#pos !== this.body.length) throw new ProtocolError("trailing bytes after message");
    return v;
  }
}

export function decodeGuestMsg(body: Uint8Array): GuestMsg {
  const r = new Reader(body);
  const tag = r.u8();
  switch (tag) {
    case 0x81:
      return r.finish({ type: "hello", version: r.u16(), agent: r.str() });
    case 0x82:
      return r.finish({ type: "spawned", id: r.u32(), pid: r.u32() });
    case 0x83:
      return r.finish({ type: "spawnFailed", id: r.u32(), errno: r.i32(), message: r.str() });
    case 0x84:
      return r.finish({ type: "output", id: r.u32(), stream: r.stream(), data: r.bytes() });
    case 0x85:
      return r.finish({ type: "stdinAck", id: r.u32(), bytes: r.u32() });
    case 0x86: {
      const id = r.u32();
      const kind = r.u8();
      if (kind === 0) return r.finish({ type: "exited", id, code: r.i32(), signal: null });
      if (kind === 1) return r.finish({ type: "exited", id, code: null, signal: r.u8() });
      throw new ProtocolError("invalid exit status");
    }
    case 0x87:
      return r.finish({ type: "error", message: r.str() });
    case 0x88: {
      const req = r.u32();
      const kind = r.u8();
      switch (kind) {
        case 0:
          return r.finish({ type: "fsResult", req, errno: r.i32(), message: r.str() });
        case 1:
          return r.finish({ type: "fsResult", req, ok: { kind: "unit" } });
        case 2:
          return r.finish({
            type: "fsResult",
            req,
            ok: { kind: "stat", fileType: r.fileType(), mode: r.u32(), size: r.u64(), mtimeMs: r.i64() },
          });
        case 3: {
          const entries = Array.from({ length: r.len() }, () => ({ name: r.str(), fileType: r.fileType() }));
          return r.finish({ type: "fsResult", req, ok: { kind: "entries", entries } });
        }
        case 4:
          return r.finish({ type: "fsResult", req, ok: { kind: "path", path: r.str() } });
        case 5:
          return r.finish({ type: "fsResult", req, ok: { kind: "data", data: r.bytes() } });
        default:
          throw new ProtocolError("invalid fs result");
      }
    }
    case 0x89: {
      const watch = r.u32();
      const events = Array.from({ length: r.len() }, () => {
        const kind = r.u8();
        if (kind < 1 || kind > 4) throw new ProtocolError("invalid fs event kind");
        return { kind: kind as FsEventMsg["kind"], path: r.str() };
      });
      return r.finish({ type: "fsEvents", watch, events });
    }
    case 0x8a: {
      const req = r.u32();
      const bundle = r.u8() ? r.str() : null;
      const warnings = Array.from({ length: r.len() }, () => r.str());
      return r.finish({ type: "caInstalled", req, bundle, warnings });
    }
    case 0x8c:
      return r.finish({ type: "result", req: r.u32(), errno: r.i32(), message: r.str() });
    case 0x95:
      return r.finish({ type: "hostListening", req: r.u32(), errno: r.i32(), port: r.u16() });
    case 0x96:
      return r.finish({ type: "hostConnected", req: r.u32(), errno: r.i32(), port: r.u16() });
    case 0x97:
      return r.finish({ type: "killed", req: r.u32(), errno: r.i32() });
    case 0x98: {
      const req = r.u32(), full = r.bool();
      const sockets = Array.from({ length: r.len() }, () => ({ open: r.bool(), addr: r.str(), port: r.u16(), uid: r.u32(), pid: r.u32(), command: r.str() }));
      return r.finish({ type: "listening", req, full, sockets });
    }
    case 0x99:
      return r.finish({ type: "unixListening", req: r.u32(), errno: r.i32() });
    case 0x9a:
      return r.finish({ type: "unixAccepted", req: r.u32(), conn: r.u32() });
    case 0x9b:
      return r.finish({ type: "unixConnected", req: r.u32(), errno: r.i32(), conn: r.u32() });
    case 0x9c:
      return r.finish({ type: "unixData", conn: r.u32(), data: r.bytes() });
    case 0x9d:
      return r.finish({ type: "unixAck", conn: r.u32(), bytes: r.u32() });
    case 0x9e:
      return r.finish({ type: "unixEnd", conn: r.u32() });
    case 0x9f:
      return r.finish({ type: "unixClose", conn: r.u32() });
    case 0x8b: {
      const req = r.u32();
      const warnings = Array.from({ length: r.len() }, () => r.str());
      return r.finish({ type: "caSettled", req, warnings });
    }
    case 0x8d: {
      const id = r.u32();
      const runner = r.u8();
      if (runner !== 1) throw new ProtocolError("invalid host runner");
      const argv = r.strs();
      const env = Array.from({ length: r.len() }, () => [r.str(), r.str()] as [string, string]);
      const cwd = r.str();
      const umask = r.u32();
      const uid = r.u32();
      const gid = r.u32();
      const groups = Array.from({ length: r.len() }, () => r.u32());
      const pid = r.u32();
      const ppid = r.u32();
      const tty: [boolean, boolean, boolean] = [r.bool(), r.bool(), r.bool()];
      const size = r.pty();
      const msg: HostSpawnMsg = { type: "hostSpawn", id, runner, argv, env, cwd, umask, uid, gid, groups, pid, ppid, tty, size };
      if (r.more()) msg.stdio = [r.u8(), r.u8(), r.u8()];
      if (r.more()) {
        msg.landlock = Array.from({ length: r.len() }, () => ({
          rules: Array.from({ length: r.len() }, () => {
            const path = r.str(), flags = r.u8();
            if (flags > 3) throw new ProtocolError("invalid landlock rule");
            return { path, rw: (flags & 1) !== 0, dir: (flags & 2) !== 0 };
          }),
        }));
      }
      return r.finish(msg);
    }
    case 0x8e:
      return r.finish({ type: "hostStdin", id: r.u32(), data: r.bytes() });
    case 0x8f:
      return r.finish({ type: "hostCloseStdin", id: r.u32() });
    case 0x90:
      return r.finish({ type: "hostSignal", id: r.u32(), signal: r.u8() });
    case 0x91:
      return r.finish({ type: "hostResize", id: r.u32(), size: r.pty() });
    case 0x92:
      return r.finish({ type: "hostOutputAck", id: r.u32(), stream: r.stream(), bytes: r.u32() });
    case 0x93:
      return r.finish({ type: "hostOutputClosed", id: r.u32(), stream: r.stream() });
    default:
      throw new ProtocolError(`unknown message tag 0x${tag.toString(16)}`);
  }
}

/** Splits a byte stream into frame bodies. */
export class FrameDecoder {
  #buf = new Uint8Array(0);

  push(chunk: Uint8Array): void {
    if (this.#buf.length === 0) {
      this.#buf = chunk.slice();
      return;
    }
    const next = new Uint8Array(this.#buf.length + chunk.length);
    next.set(this.#buf);
    next.set(chunk, this.#buf.length);
    this.#buf = next;
  }

  /** Next complete frame body, or null. Throws ProtocolError on a bad length (ZeroLengthFrame for 0, left in place). */
  next(): Uint8Array | null {
    if (this.#buf.length < 4) return null;
    const len = new DataView(this.#buf.buffer, this.#buf.byteOffset, 4).getUint32(0, true);
    if (len === 0) throw new ZeroLengthFrame();
    if (len > MAX_FRAME) throw new ProtocolError(`bad frame length ${len}`);
    if (this.#buf.length < 4 + len) return null;
    const body = this.#buf.subarray(4, 4 + len);
    this.#buf = this.#buf.subarray(4 + len);
    return body;
  }

  /** The bytes not taken as frames yet; the decoder is empty after. */
  rest(): Uint8Array {
    const rest = this.#buf;
    this.#buf = new Uint8Array(0);
    return rest;
  }
}
