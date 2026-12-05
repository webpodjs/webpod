// Other tabs of the same pod (docs/design/workspace-fs.md §4, phase 2). One FS Worker holds the
// workspace (its Web Lock, webpod:ws:<pod>) and serves it to the others on the BroadcastChannel of
// the same name: their guests' 9P messages, each in its own 9P session, and their pages' PodFs
// calls. Every change is broadcast with its origin, `page:<tab>` or `guest:<tab>`. When the
// holder goes (closed, crashed), the next tab in the lock's queue takes the workspace over from
// OPFS and goes on with the last 9P session of its guest the holder sent it.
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
/** A tab's 9P session is sent to it at most this often (the fids it may lose on a takeover). */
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
  /** This tab's guest's last 9P session the holder sent (for a takeover). */
  session = undefined;
  #events = [];
  #pending = new Map();
  #nextId = 1;
  #holder = null;
  #found = null;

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

  #onMessage(m) {
    if (this.closed || !m) return;
    switch (m.t) {
      case "holder":
        if (m.from === this.#holder) return;
        this.#failPending(`the workspace's holder changed`);
        this.#holder = m.from;
        // A new holder (the old one went): it goes on with this guest's 9P session.
        if (this.session) this.channel.postMessage({ t: "attach", to: m.from, from: this.id, session: this.session });
        this.#found(m.from);
        return;
      case "events":
        if (m.from !== this.#holder) return;
        for (const e of m.events) this.#events.push({ ...e, origin: e.origin === `guest:${this.id}` ? "guest" : "page" });
        return;
      case "session":
        if (m.to === this.id && m.session instanceof Uint8Array) this.session = m.session;
        return;
      case "res": {
        if (m.to !== this.id) return;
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
    if (!this.#holder) return Promise.reject(toError({ code: "EIO", errno: 5, message: "no tab holds the workspace" }));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.channel.postMessage({ t: "req", to: this.#holder, from: this.id, id, op, args });
    });
  }

  /** Stops serving calls (this tab takes the workspace over, or closes). */
  detach(why = "workspace closed") {
    this.closed = true;
    this.channel.onmessage = null;
    this.#failPending(why);
  }

  takeEvents() {
    const e = this.#events;
    this.#events = [];
    return e;
  }

  p9 = (msg) => this.#call("p9", [msg]);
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
