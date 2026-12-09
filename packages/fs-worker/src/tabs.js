// Other tabs of the same pod (docs/design/workspace-fs.md §4, phase 2). One FS Worker holds the
// workspace (its Web Lock, webpod:ws:<pod>) and serves it to the others on the BroadcastChannel of
// the same name: their guests' 9P messages, each in its own 9P session, and their pages' PodFs
// calls. Every change is broadcast with its origin, `page:<tab>` or `guest:<tab>`. When the
// holder goes (closed, crashed), the next tab in the lock's queue takes the workspace over from
// OPFS and goes on with its guest's 9P session: its fids as the tab saw them made and clunked
// (FidTracker), with what the holder's last push of it has that the replies do not tell, as of
// the takeover's start (WorkspaceClient.takeOver): the calls from then on wait for the new holder.
//
// tab -> all:    { t: "hello", from }  |  { t: "bye", from }
// holder -> all: { t: "holder", from }  |  { t: "events", from, events: [{ origin, type, path, dir? }] }
// tab -> holder: { t: "req", to, from, id, op, args }  |  { t: "attach", to, from, session }
// holder -> tab: { t: "res", to, id, ok, value | error: { code, errno, message } }
//                { t: "session", to, session }  (its 9P session, at most every SESSION_PUSH_MS)
//
// Same-origin documents can all join the channel (and open the OPFS workspace themselves): the
// workspace is only as isolated as the origin, so untrusted content (previews, user pages) must be
// served from another origin.

/** How long a tab waits for the holder to answer its hello before it gives up on sharing. */
export const HELLO_TIMEOUT_MS = 3000;
/** A tab's 9P session is sent to it at most this often (for what its replies do not tell: FidTracker). */
export const SESSION_PUSH_MS = 300;

/** The ops a tab may call on the holder: the PodFs ones (sync too) and its guest's 9P. */
const OPS = new Set(["readFile", "readAt", "write", "readdir", "mkdir", "rm", "stat", "rename", "chmod", "symlink", "readlink", "sync", "p9", "p9Reset"]);

const errorOf = (e) => ({ code: e?.code ?? "EIO", errno: e?.errno ?? 5, message: String(e?.message ?? e) });

function toError({ code, errno, message }) {
  const e = new Error(message);
  e.code = code;
  e.errno = errno;
  return e;
}

const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
/** The offset past the 9P string at `o` of `b`. */
const skipStr = (b, o) => o + 2 + u16(b, o);

/**
 * A session in P9Server::save_session's format (WP9S, version 1): its msize and, per fid, its entry's bytes (`raw`),
 * with a node's inode (`ino`, 8 bytes) and its listing part (`listing`: from the "listed" byte on). Null if not one.
 */
export function parseSession(b) {
  if (!(b instanceof Uint8Array) || b.length < 16 || String.fromCharCode(...b.subarray(0, 4)) !== "WP9S" || u32(b, 4) !== 1) return null;
  const fids = new Map();
  let o = 16;
  for (let n = u32(b, 12); n > 0; n--) {
    const start = o, fid = u32(b, o), kind = b[o + 4];
    o += 5;
    if (kind === 0) {
      const ino = b.subarray(o, o + 8), at = o + 13;
      o = at + 1;
      if (b[at]) {
        let k = u32(b, o);
        for (o += 4; k > 0; k--) o = skipStr(b, o) + 14; // name, qid, d_type
      }
      fids.set(fid, { kind, ino, listing: b.subarray(at, o), raw: b.subarray(start, o) });
    } else if (kind === 1) {
      o += 4 + u32(b, o);
      fids.set(fid, { kind, raw: b.subarray(start, o) });
    } else if (kind === 2) {
      o = skipStr(b, o + 8) + 12; // ino, name, size, flags
      o += 4 + u32(b, o);
      fids.set(fid, { kind, raw: b.subarray(start, o) });
    } else return null;
    if (o > b.length) return null;
  }
  return { msize: u32(b, 8), fids };
}

/**
 * A tab's guest's 9P fids, from its requests and the holder's replies: the session it goes on with when it
 * takes the workspace over, or a new holder adopts it. The holder's pushes (SESSION_PUSH_MS, none in the last moments
 * before it went) missed the fids made and clunked since: the guest then got EBADF for a dentry's fid the new holder
 * did not have, or for a newfid it reused that the new holder still had. What the replies do not tell (a listing
 * Treaddir goes on with, an xattr transfer's bytes) comes from the last push, for the same fid on the same inode.
 */
export class FidTracker {
  /** fid -> { ino: 8 bytes, uid, open } or { xattr: true } */
  #fids = new Map();
  #msize = 0;
  /** It has seen the session from its Tversion (else it knows too little: the pushed session is used). */
  complete = false;

  /** Before `msg` goes: a clunked or removed fid is gone whatever the answer (9P). */
  sent(msg) {
    if (msg.length >= 11 && (msg[4] === 120 || msg[4] === 122)) this.#fids.delete(u32(msg, 7));
  }

  /** `reply` to `msg` (Rlerror: nothing changed). */
  note(msg, reply) {
    if (!(reply instanceof Uint8Array) || reply.length < 7 || reply[4] !== msg[4] + 1) return;
    switch (msg[4]) {
      case 100: // Tversion: a new session
        this.#fids.clear();
        this.#msize = u32(reply, 7);
        this.complete = true;
        return;
      case 104: { // Tattach fid afid uname aname n_uname -> qid
        const o = skipStr(msg, skipStr(msg, 15));
        this.#fids.set(u32(msg, 7), { ino: reply.slice(12, 20), uid: o + 4 <= msg.length ? u32(msg, o) : 0xffffffff, open: false });
        return;
      }
      case 110: { // Twalk fid newfid nwname name* -> nwqid qid*: newfid made only by a whole walk
        const from = this.#fids.get(u32(msg, 7)), n = u16(msg, 15);
        if (!from || from.xattr || u16(reply, 7) !== n) return;
        this.#fids.set(u32(msg, 11), { ino: n ? reply.slice(9 + 13 * n - 8, 9 + 13 * n) : from.ino, uid: from.uid, open: false });
        return;
      }
      case 12: { // Tlopen
        const f = this.#fids.get(u32(msg, 7));
        if (f && !f.xattr) f.open = true;
        return;
      }
      case 14: { // Tlcreate fid ... -> qid: the fid is the new file, open
        const f = this.#fids.get(u32(msg, 7));
        if (f && !f.xattr) this.#fids.set(u32(msg, 7), { ino: reply.slice(12, 20), uid: f.uid, open: true });
        return;
      }
      case 30: // Txattrwalk fid newfid name
        this.#fids.set(u32(msg, 11), { xattr: true });
        return;
      case 32: // Txattrcreate fid name size flags
        this.#fids.set(u32(msg, 7), { xattr: true });
    }
  }

  /** The session (P9Server::save_session's format), with what `pushed` has that the replies do not tell. */
  session(pushed) {
    if (!this.complete) return pushed;
    const old = parseSession(pushed);
    const parts = [];
    const fids = [...this.#fids.keys()].sort((a, b) => a - b);
    let count = 0;
    for (const fid of fids) {
      const f = this.#fids.get(fid), o = old?.fids.get(fid);
      if (f.xattr) {
        if (o && o.kind !== 0) parts.push(o.raw), count++;
        continue;
      }
      const head = new Uint8Array(18), v = new DataView(head.buffer);
      v.setUint32(0, fid, true);
      head.set(f.ino, 5);
      v.setUint32(13, f.uid, true);
      head[17] = f.open ? 1 : 0;
      const same = o?.kind === 0 && o.ino.every((x, i) => x === f.ino[i]);
      parts.push(head, same ? o.listing : new Uint8Array(1));
      count++;
    }
    const top = new Uint8Array(16), v = new DataView(top.buffer);
    top.set([87, 80, 57, 83]); // WP9S
    v.setUint32(4, 1, true);
    v.setUint32(8, this.#msize || old?.msize || 0, true);
    v.setUint32(12, count, true);
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 16));
    out.set(top);
    let at = 16;
    for (const p of parts) out.set(p, at), (at += p.length);
    return out;
  }
}

/** The lock a tab holds while it lives: the holder waits on it to know when the tab is gone. */
export const tabLock = (pod, tab) => `webpod:ws:${pod}:tab:${tab}`;

/**
 * The holder's side: serves `ws` (a WorkspaceFs) to the other tabs on `channel`. `flush()`
 * broadcasts the workspace's pending events (the FS Worker's flushEvents, which calls
 * `broadcast`); it runs before each answer, so a tab gets the events of its call first.
 * `locks`: navigator.locks (the tabs' locks tell when one is gone).
 */
export class WorkspaceHost {
  #views = new Map();
  #pushes = new Map();

  constructor(ws, channel, { id, pod, flush = () => {}, locks = globalThis.navigator?.locks, log = () => {} }) {
    Object.assign(this, { ws, channel, id, pod, flush, locks, log });
    this.closed = false;
    channel.onmessage = ({ data }) => void this.#onMessage(data);
    this.announce();
  }

  /** Tells every tab who serves the workspace. */
  announce() {
    this.channel.postMessage({ t: "holder", from: this.id });
  }

  /** Broadcasts workspace events: this tab's own origins qualified with its id. */
  broadcast(events) {
    if (this.closed || this.#views.size === 0 || events.length === 0) return;
    const qualify = (o) => (o === "page" || o === "guest" ? `${o}:${this.id}` : o);
    this.channel.postMessage({ t: "events", from: this.id, events: events.map((e) => ({ ...e, origin: qualify(e.origin) })) });
  }

  /** The tabs served now. */
  get clients() {
    return [...this.#views.keys()];
  }

  close() {
    this.closed = true;
    this.channel.onmessage = null;
    for (const t of this.#pushes.values()) clearTimeout(t);
  }

  #view(tab) {
    let v = this.#views.get(tab);
    if (!v) {
      v = this.ws.forClient(tab);
      this.#views.set(tab, v);
      // Granted once the tab is gone (it holds it while it lives): end its 9P session.
      this.locks?.request(tabLock(this.pod, tab), () => this.#drop(tab)).catch(() => {});
    }
    return v;
  }

  async #drop(tab) {
    const v = this.#views.get(tab);
    if (!v) return;
    this.#views.delete(tab);
    clearTimeout(this.#pushes.get(tab));
    this.#pushes.delete(tab);
    await v.p9Reset().catch((e) => this.log("warn", `tab ${tab} gone: ${e?.message ?? e}`));
  }

  #pushSession(tab) {
    if (this.#pushes.has(tab)) return;
    this.#pushes.set(tab, setTimeout(async () => {
      this.#pushes.delete(tab);
      const v = this.#views.get(tab);
      const session = await v?.p9Session().catch(() => undefined);
      if (session && !this.closed) this.channel.postMessage({ t: "session", to: tab, session });
    }, SESSION_PUSH_MS));
  }

  async #onMessage(m) {
    if (this.closed || !m || m.from === this.id) return;
    switch (m.t) {
      case "hello":
        this.#view(m.from);
        this.announce();
        return;
      case "bye":
        return this.#drop(m.from);
      case "attach":
        if (m.to !== this.id || !(m.session instanceof Uint8Array)) return;
        try {
          const dropped = await this.#view(m.from).p9Adopt(m.session);
          if (dropped) this.log("info", `tab ${m.from}: ${dropped} 9P fids not in the workspace any more`);
        } catch (e) {
          this.log("warn", `tab ${m.from}: its 9P session: ${e?.message ?? e}`);
        }
        return;
      case "req": {
        if (m.to !== this.id) return;
        let res;
        try {
          if (!OPS.has(m.op) || !Array.isArray(m.args)) throw Object.assign(new Error(`unknown op ${m.op}`), { code: "EINVAL", errno: 22 });
          const view = this.#view(m.from);
          const value = await view[m.op](...m.args);
          res = { t: "res", to: m.from, id: m.id, ok: true, value };
          if (m.op === "p9") this.#pushSession(m.from);
        } catch (e) {
          res = { t: "res", to: m.from, id: m.id, ok: false, error: errorOf(e) };
        }
        this.flush();
        if (!this.closed) this.channel.postMessage(res);
        return;
      }
    }
  }
}

/**
 * Another tab's side: the WorkspaceFs surface the FS Worker uses (9P, PodFs ops, takeEvents),
 * served by the holder. Events of this tab's guest come back as `guest`, all others (this tab's
 * page included) as `page`: changes the guest did not make, to replay in it.
 */
export class WorkspaceClient {
  ephemeral = "shared";
  /** This tab's guest's fids, from its 9P traffic (FidTracker). */
  fids = new FidTracker();
  /** This tab's guest's last 9P session the holder sent. */
  #pushed = undefined;
  #events = [];
  #pending = new Map();
  #nextId = 1;
  #holder = null;
  #found = null;
  /** The calls made since this tab began to take the workspace over (takeOver), for the new holder. */
  #waiting = null;

  constructor(channel, { id, log = () => {} }) {
    Object.assign(this, { channel, id, log });
    this.closed = false;
    channel.onmessage = ({ data }) => this.#onMessage(data);
    this.found = new Promise((resolve) => (this.#found = resolve));
    channel.postMessage({ t: "hello", from: id });
  }

  /** The holder's id once one has answered. */
  get holder() {
    return this.#holder;
  }

  /** This tab's guest's 9P session now, for a takeover or a new holder (FidTracker: the pushed one where it has not all). */
  get session() {
    return this.fids.session(this.#pushed);
  }

  set session(s) {
    this.#pushed = s;
  }

  /**
   * This tab's guest's 9P session for this tab to take the workspace over with (its holder is gone): its fids as of
   * now, and as they stay. The holder's answers are not taken from now on (the calls in flight fail with EIO on
   * `detach`, as the guest then sees them) and new calls wait for `detach`'s `next`, the new holder: a
   * Tclunk sent meanwhile failed, and the new holder kept the fid the guest made again (EBADF for every new fid).
   */
  takeOver() {
    this.#waiting ??= [];
    return this.session;
  }

  /**
   * The takeover failed: the calls in flight fail with EIO (their answers were not taken), those made since it began
   * go to the holder.
   */
  resume() {
    this.#failPending("the workspace takeover failed");
    const waiting = this.#waiting ?? [];
    this.#waiting = null;
    for (const c of waiting) this.#call(c.op, c.args).then(c.resolve, c.reject);
  }

  #onMessage(m) {
    if (this.closed || !m) return;
    switch (m.t) {
      case "holder": {
        if (m.from === this.#holder) return;
        this.#failPending(`the workspace's holder changed`);
        this.#holder = m.from;
        // A new holder (the old one went): it goes on with this guest's 9P session.
        const session = this.session;
        if (session) this.channel.postMessage({ t: "attach", to: m.from, from: this.id, session });
        this.#found(m.from);
        return;
      }
      case "events":
        if (m.from !== this.#holder) return;
        for (const e of m.events) this.#events.push({ ...e, origin: e.origin === `guest:${this.id}` ? "guest" : "page" });
        return;
      case "session":
        if (m.to === this.id && m.session instanceof Uint8Array) this.#pushed = m.session;
        return;
      case "res": {
        if (m.to !== this.id || this.#waiting) return;
        const p = this.#pending.get(m.id);
        if (!p) return;
        this.#pending.delete(m.id);
        if (m.ok) p.resolve(m.value);
        else p.reject(toError(m.error));
      }
    }
  }

  /** Calls in flight fail with EIO: their holder is gone (they may or may not have run). */
  #failPending(why) {
    for (const p of this.#pending.values()) p.reject(toError({ code: "EIO", errno: 5, message: why }));
    this.#pending.clear();
  }

  #call(op, args) {
    if (this.closed) return Promise.reject(toError({ code: "EIO", errno: 5, message: "workspace closed" }));
    if (this.#waiting) return new Promise((resolve, reject) => this.#waiting.push({ op, args, resolve, reject }));
    if (!this.#holder) return Promise.reject(toError({ code: "EIO", errno: 5, message: "no tab holds the workspace" }));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.channel.postMessage({ t: "req", to: this.#holder, from: this.id, id, op, args });
    });
  }

  /** Stops serving calls (this tab takes the workspace over, or closes); those made since `takeOver` go to `next`. */
  detach(why = "workspace closed", next = null) {
    this.closed = true;
    this.channel.onmessage = null;
    this.#failPending(why);
    const waiting = this.#waiting ?? [];
    this.#waiting = null;
    for (const c of waiting) {
      if (!next) c.reject(toError({ code: "EIO", errno: 5, message: why }));
      else {
        try {
          c.resolve(next[c.op](...c.args));
        } catch (e) {
          c.reject(e);
        }
      }
    }
  }

  takeEvents() {
    const e = this.#events;
    this.#events = [];
    return e;
  }

  p9 = (msg) => {
    this.fids.sent(msg);
    return this.#call("p9", [msg]).then((reply) => (this.fids.note(msg, reply), reply));
  };
  p9Fast = this.p9;
  p9Reset = () => this.#call("p9Reset", []);
  readFile = (path) => this.#call("readFile", [path]);
  readAt = (path, offset, len) => this.#call("readAt", [path, offset, len]);
  write = (path, offset, data, create, truncate, mode, last) => this.#call("write", [path, offset, data, create, truncate, mode, last]);
  readdir = (path) => this.#call("readdir", [path]);
  mkdir = (path, recursive, mode) => this.#call("mkdir", [path, recursive, mode]);
  rm = (path, recursive, force) => this.#call("rm", [path, recursive, force]);
  stat = (path, follow) => this.#call("stat", [path, follow]);
  rename = (from, to) => this.#call("rename", [from, to]);
  chmod = (path, mode) => this.#call("chmod", [path, mode]);
  symlink = (target, path) => this.#call("symlink", [target, path]);
  readlink = (path) => this.#call("readlink", [path]);
  /** The holder syncs the workspace (a durable write, a flush when the page goes away). */
  sync = () => this.#call("sync", []);
  /** The FS Worker's sync of every second: nothing to do here, the holder's own timer syncs it. */
  periodicSync = () => Promise.resolve();
  /** What the metadata log's writes failed with: the holder's FS Worker says. */
  takeLogFailures = () => [];
  #held = () => Promise.reject(toError({ code: "EBUSY", errno: 16, message: "the workspace is held by another tab of this pod" }));
  snapshot = () => this.#held();
  snapshotWithSession = () => this.#held();
  restore = () => this.#held();
  close = async () => {
    if (this.closed) return;
    this.channel.postMessage({ t: "bye", from: this.id });
    this.detach();
  };
}
