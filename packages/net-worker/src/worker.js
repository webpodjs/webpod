// webpod net Worker (docs/design/host-engine.md §4): the guest NIC's gateway. Consumes Ethernet frames
// from the engine (fromEngine ring), runs webpod-net's NetStack (DHCP, DNS, transparent HTTP(S)
// proxy with TLS interception, browser fetch / WebSocket egress, CORS proxy, relays) and produces
// frames for the guest (toEngine ring). Page connections (previews, pod.fetch, pod.net.connect)
// arrive as "inbound" MessagePorts.
//
// host -> worker: start { network?, caKey?, logLevel?, guest? }, attach { memory, toEngine, fromEngine, mac, and start's
//                 fields when not started }, detach, inbound { port },
//                 ca, relay-token { id, token | error }, peer { id, hostname, index, port }, peer-gone { id },
//                 host-socket { id, port }, host-socket-close { id }, host-listen { req, id, port },
//                 host-unlisten { id, port }, host-connect-guest { req, port | error }, stats, stop
// worker -> host: started, ready { version }, detached, ca { pem }, relay-token-request { id }, peer-added { id }, stats { stats },
//                 host-listen { req, port | error }, host-connect-guest { req, port }, stopped, log, error
import init, { NetPod, set_logger } from "./pkg/webpod_net_wasm.js";
import { RingConsumer, RingProducer, settleWaits, waitReadable } from "./abi/index.js";

// Its wasm, fetched by the first message that needs it (start, attach, ca): a pod that wants its workspace first starts
// this Worker once its FS Worker is open, whose downloads this one's would share.
let wasm = null;
const ready = () => (wasm ??= init());
// This build's version: the package's (scripts/release/version.mjs sets it for a release; the repository stays at 0.0.0),
// which ready tells the SDK (host-exec's controller refuses another release's net Worker for host processes).
const VERSION = "0.0.0";
const post = (m, transfer = []) => self.postMessage(m, transfer);
const log = (level, text) => post({ type: "log", level, text });
let pod = null;
let stopping = false;
const pendingInbound = [];
const pendingPeers = [];
/** Other pods on the page LAN: peer id -> MessagePort to its net Worker (frames, both ways). */
const peers = new Map();
const tokenWaiters = new Map();
let nextToken = 0;
let wake = null;

/**
 * Host sockets: each host process has a MessagePort here; its
 * connections are the stack's host connections, routed like the guest's. id -> { port, conns: local id -> stack id }.
 */
const hostSockets = new Map();
const pendingHostSockets = [];
/** stack connection id -> [host socket id, local id] */
const hostConns = new Map();
/** Host processes' DNS queries: stack query id -> [host socket id, the process's id]. */
const hostQueries = new Map();
let nextQuery = 0;
/**
 * Host connections to the pod's localhost: stack id -> { kind: "local", port, owner } (joined to a host process's
 * listener) or { kind: "guest" } (the guest's localhost). TLS on a local one is plaintext at both ends (host mode
 * does no TLS, its servers neither: M3), when the listener is a TLS server: on any other the plaintext would go on
 * as it is (a proxy's or a tunnel's to the network).
 */
const loopbackConns = new Map();
/**
 * Ports host processes listen on: port -> { owner: host socket id, count, tls } (a process may listen on several
 * addresses; tls: a TLS server, whose process said so with tls-listen).
 */
const hostListeners = new Map();
/** Local ids of accepted connections are this Worker's: negative, apart from the ids processes pick. */
let nextAccepted = 0;
/**
 * Connections a process passed to another (a handle sent over IPC): token -> { conn, events, graceful, timer }, the
 * stack's events for it held until the other process adopts it. Its owner in hostConns meanwhile: [null, token].
 */
const passes = new Map();
let nextPass = 0;
/** One not adopted after this is aborted (the process it went to never took it). */
const PASS_GIVE_UP_MS = 30000;

/**
 * The guest's localhost:port for a host process: the host asks the guest's agent (HostConnect), which connects there
 * and offers the connection on a one-time port of the guest's address; resolves with that port.
 */
const guestConnects = new Map();
let nextGuestConnect = 0;
/** start's guest: false: no engine will attach. */
let noGuest = false;
function guestLocalhost(port) {
  // No guest will be there (start's guest: false).
  if (noGuest) return Promise.reject(new Error("connection refused"));
  const req = ++nextGuestConnect;
  post({ type: "host-connect-guest", req, port });
  return new Promise((resolve, reject) => {
    // No answer (a page whose SDK does not know the message): the agent's offer lasts 10 s, this a little longer.
    const t = setTimeout(() => {
      if (guestConnects.delete(req)) reject(new Error("connection timed out"));
    }, 15000);
    guestConnects.set(req, { resolve: (p) => (clearTimeout(t), resolve(p)), reject: (e) => (clearTimeout(t), reject(e)) });
  });
}

/** A process listens on port (0: any free one): the port, or throws "EADDRINUSE". */
function hostListen(id, port) {
  const l = port ? hostListeners.get(port) : undefined;
  if (l) {
    if (l.owner !== id) throw new Error("EADDRINUSE");
    l.count++;
    return port;
  }
  const p = pod.host_listen(port);
  hostListeners.set(p, { owner: id, count: 1 });
  return p;
}

function hostUnlisten(id, port) {
  const l = hostListeners.get(port);
  if (!l || l.owner !== id || --l.count > 0) return;
  hostListeners.delete(port);
  pod?.host_unlisten(port);
}

function openHostSocket({ id, port }) {
  closeHostSocket(id);
  // graceful: the local ids of connections that close as accepted ones do at the process's end (adopted ones of those).
  const hs = { port, conns: new Map(), graceful: new Set(), bye: false, closing: null };
  hostSockets.set(id, hs);
  const reply = (m, transfer) => port.postMessage(m, transfer);
  port.onmessage = ({ data: m }) => {
    if (!pod) return;
    const conn = hs.conns.get(m.id);
    switch (m.type) {
      // The process ended; all it sent came before this (its connections' last data, end and close).
      case "bye":
        hs.bye = true;
        if (hs.closing) hs.closing();
        break;
      case "lookup":
        reply({ type: "lookup", id: m.id, address: pod.host_lookup(String(m.host)) });
        break;
      case "query":
        hostQueries.set(++nextQuery, [id, m.id]);
        pod.host_query(nextQuery, String(m.name), m.qtype);
        break;
      case "connect": {
        const attach = (c, loopback) => {
          if (loopback) loopbackConns.set(c, loopback);
          hs.conns.set(m.id, c);
          hostConns.set(c, [id, m.id]);
          reply({ type: "connected", id: m.id });
          wake?.();
        };
        // The pod's localhost: a host process listening there, else the guest's localhost through the agent.
        if (m.address === "127.0.0.1" || m.address === "::1") {
          if (hostListeners.has(m.port)) {
            try {
              attach(pod.host_connect_local(m.port), { kind: "local", port: m.port, owner: hostListeners.get(m.port).owner });
            } catch (e) {
              reply({ type: "reset", id: m.id, reason: String(e?.message ?? e) });
            }
          } else
            guestLocalhost(m.port).then(
              (via) => (hostSockets.get(id) === hs && pod ? attach(pod.host_connect_guest(via), { kind: "guest" }) : undefined),
              (e) => reply({ type: "reset", id: m.id, reason: String(e?.message ?? e) }),
            );
          break;
        }
        let c;
        try {
          c = pod.host_connect(String(m.address), m.port);
        } catch (e) {
          reply({ type: "reset", id: m.id, reason: String(e?.message ?? e) });
          break;
        }
        attach(c);
        break;
      }
      case "tls": {
        const loopback = loopbackConns.get(conn);
        const listener = loopback?.kind === "local" ? hostListeners.get(loopback.port) : undefined;
        const error =
          conn === undefined
            ? "no such connection"
            : loopback?.kind === "local"
              ? listener?.tls && listener.owner === loopback.owner
                ? undefined
                : "unsupported: TLS to a server on the pod's localhost that is not a host process's TLS server (host mode does no TLS: through a proxy or a tunnel it would go on in plaintext)"
              : loopback?.kind === "guest"
                ? "unsupported: TLS to the guest's localhost needs regular node"
                : pod.host_start_tls(conn, m.servername ?? undefined);
        // To a host process's TLS server: its certificate chain, which the client checks as node would.
        reply({ type: "tls", id: m.id, ...(error ? { error } : loopback?.kind === "local" ? { local: true, certs: listener.certs } : {}) });
        break;
      }
      // The process's server on port is a TLS server (it takes plaintext as TLS): a host client's TLS may go to it.
      case "tls-listen": {
        const l = hostListeners.get(m.port);
        if (l?.owner === id) Object.assign(l, { tls: true, certs: m.certs ?? null });
        break;
      }
      case "data":
        if (conn !== undefined) pod.host_send(conn, m.data);
        break;
      case "ack":
        if (conn !== undefined) pod.host_ack(conn, m.bytes);
        break;
      case "end":
        if (conn !== undefined) pod.host_end(conn);
        break;
      case "close":
        if (conn !== undefined) {
          pod.host_abort(conn);
          hs.conns.delete(m.id);
          hs.graceful.delete(m.id);
          hostConns.delete(conn);
          loopbackConns.delete(conn);
        }
        break;
      // The process passes the connection to another one: nothing more of it goes to this process ("passed" is the
      // last), its events wait for the other's adopt.
      case "pass": {
        if (conn === undefined) {
          reply({ type: "passed", id: m.id, token: null });
          break;
        }
        const token = ++nextPass;
        const timer = setTimeout(() => {
          const p = passes.get(token);
          if (!p) return;
          passes.delete(token);
          hostConns.delete(p.conn);
          loopbackConns.delete(p.conn);
          pod?.host_abort(p.conn);
          wake?.();
        }, PASS_GIVE_UP_MS);
        passes.set(token, { conn, events: [], graceful: m.id < 0 || hs.graceful.has(m.id), timer });
        hs.conns.delete(m.id);
        hs.graceful.delete(m.id);
        hostConns.set(conn, [null, token]);
        reply({ type: "passed", id: m.id, token });
        break;
      }
      case "adopt": {
        const p = passes.get(m.token);
        if (!p) {
          reply({ type: "reset", id: m.id, reason: "the connection passed to this process is gone" });
          break;
        }
        passes.delete(m.token);
        clearTimeout(p.timer);
        hs.conns.set(m.id, p.conn);
        if (p.graceful) hs.graceful.add(m.id);
        hostConns.set(p.conn, [id, m.id]);
        for (const [kind, payload] of p.events) hostEvent(p.conn, kind, payload);
        break;
      }
    }
    wake?.();
  };
}

/**
 * The process is gone. Its listens end at once, as an exit closes a listening socket: another process may take the
 * port right away (a dev server restarted at the old one's exit, nest start --watch; a killed process sends no
 * "bye"). Its port may still hold what it sent last (another channel than this message): until its "bye" (or a
 * second), then the connections it accepted close as a process's exit closes them (what it wrote still goes out),
 * the ones it opened are reset.
 */
function closeHostSocketSoon(id) {
  const hs = hostSockets.get(id);
  if (!hs || hs.bye) return closeHostSocket(id);
  unlistenAll(id);
  if (hs.closing) return;
  const t = setTimeout(() => closeHostSocket(id), 1000);
  hs.closing = () => { clearTimeout(t); closeHostSocket(id); };
}

function unlistenAll(id) {
  for (const [p, l] of hostListeners) {
    if (l.owner !== id) continue;
    hostListeners.delete(p);
    pod?.host_unlisten(p);
  }
}

function closeHostSocket(id) {
  const hs = hostSockets.get(id);
  if (!hs) return;
  hostSockets.delete(id);
  unlistenAll(id);
  for (const [local, c] of hs.conns) {
    if (local < 0 || hs.graceful.has(local)) pod?.host_end(c);
    pod?.host_abort(c);
    hostConns.delete(c);
    loopbackConns.delete(c);
  }
  hs.port.close();
  wake?.();
}

/** The stack's host connection events, to their processes. */
function deliverHostEvents() {
  for (const [c, kind, payload] of pod.take_host_events()) {
    if (kind === "accept") {
      const owner = hostListeners.get(payload)?.owner;
      const hs = owner === undefined ? undefined : hostSockets.get(owner);
      if (!hs) {
        pod.host_abort(c);
        continue;
      }
      const local = --nextAccepted;
      hs.conns.set(local, c);
      hostConns.set(c, [owner, local]);
      hs.port.postMessage({ type: "accept", id: local, port: payload });
      continue;
    }
    hostEvent(c, kind, payload);
  }
}

/** A host connection's data, end or reset, to its process (held while it is being passed to another). */
function hostEvent(c, kind, payload) {
  const owner = hostConns.get(c);
  if (!owner) return;
  if (owner[0] === null) {
    passes.get(owner[1])?.events.push([kind, payload]);
    return;
  }
  const hs = hostSockets.get(owner[0]);
  if (kind === "data") hs?.port.postMessage({ type: "data", id: owner[1], data: payload }, [payload.buffer]);
  else if (kind === "end") hs?.port.postMessage({ type: "end", id: owner[1] });
  else {
    hs?.port.postMessage({ type: "reset", id: owner[1], reason: payload });
    hs?.conns.delete(owner[1]);
    hs?.graceful.delete(owner[1]);
    hostConns.delete(c);
    loopbackConns.delete(c);
  }
}

/** Answers to host processes' DNS queries, to their processes. */
function deliverHostDns() {
  for (const [q, code, result, reason] of pod.take_host_dns()) {
    const owner = hostQueries.get(q);
    hostQueries.delete(q);
    const hs = owner && hostSockets.get(owner[0]);
    hs?.port.postMessage(code ? { type: "query", id: owner[1], code, ...(reason ? { reason } : {}) } : { type: "query", id: owner[1], result });
  }
}

/** Relay tokens come from the page (getToken() cannot cross to the Worker). */
function requestToken() {
  const id = ++nextToken;
  post({ type: "relay-token-request", id });
  return new Promise((resolve, reject) => {
    tokenWaiters.set(id, { resolve, reject });
    setTimeout(() => {
      if (tokenWaiters.delete(id)) reject(new Error("no relay token from the page"));
    }, 30000);
  });
}

/**
 * OPFS may not answer at all: the CA's
 * load or save is given up after this long (resolves null), and the pod goes on with a CA of this boot's.
 */
const CA_STORAGE_MS = 10000;
function withinCa(what, p) {
  let timer;
  return Promise.race([p, new Promise((resolve) => (timer = setTimeout(() => {
    log("warn", `CA: OPFS did not answer (${what}) in ${CA_STORAGE_MS / 1000} s: this site's storage is not responding; the pod CA is this boot's only`);
    resolve(null);
  }, CA_STORAGE_MS)))]).finally(() => clearTimeout(timer));
}

/** The CA (certificate + key) stays in this Worker: OPFS when a key name is given. */
async function loadCa(name) {
  if (!name) return "";
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-net", { create: true });
    const file = await (await dir.getFileHandle(`${name}.ca.pem`)).getFile();
    return await file.text();
  } catch {
    return "";
  }
}

/** `h`'s contents replaced by `bundle` at the stream's close. */
async function writeStream(h, bundle) {
  const w = await h.createWritable();
  try {
    await w.write(bundle);
    await w.close();
  } catch (e) {
    await w.abort().catch(() => {});
    throw e;
  }
}
/** The same through a sync access handle (Workers have them). */
async function writeHandle(h, bundle) {
  const s = await h.createSyncAccessHandle();
  try {
    s.truncate(0);
    s.write(new TextEncoder().encode(bundle), { at: 0 });
    s.flush();
  } finally {
    s.close();
  }
}

/**
 * WebKit's createWritable leaves a copy of the file in the browser's temporary directory, which it never removes:
 * saveCa writes through a sync access handle there first (older Safari has no createWritable), elsewhere with
 * createWritable first; with the other if that fails.
 */
const ua = self.navigator?.userAgent ?? "";
const webkit = /AppleWebKit/.test(ua) && !/Chrome\/|Chromium\//.test(ua);

async function saveCa(name, bundle) {
  if (!name) return;
  let error = null;
  try {
    const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle("webpod-net", { create: true });
    const h = await dir.getFileHandle(`${name}.ca.pem`, { create: true });
    for (const write of webkit ? [writeHandle, writeStream] : [writeStream, writeHandle]) {
      try {
        await write(h, bundle);
        error = null;
        break;
      } catch (e) {
        error = e;
      }
    }
  } catch (e) {
    error = e;
  }
  // WebKit can report a failure after the data was written: only what reads back counts.
  if (error && (await loadCa(name)) !== bundle) {
    log("warn", `CA not persisted (${error?.message ?? error}); a new one is generated next boot`);
  }
}

// Without Atomics.waitAsync a guest frame is only noticed when the watchdog fires: keep it short.
const idleWatchdogMs = typeof Atomics.waitAsync === "function" ? 50 : 4;

// One channel for every yield: WebKit slows down all MessagePort traffic (pod.fetch, peers) as
// channels pile up, and the pump yields hundreds of times a second.
const yieldChannel = new MessageChannel();
const yielding = [];
yieldChannel.port1.onmessage = () => yielding.shift()?.();
const yieldNow = () => new Promise((r) => {
  yielding.push(r);
  yieldChannel.port2.postMessage(null);
});

/** The engine's rings, once attached (null: no NIC yet, or none: the stack serves host processes and the page only). */
let rings = null;

/** Until wake() or `ms` (no rings to wait on). */
const sleepFor = (ms) => new Promise((resolve) => {
  const t = setTimeout(() => {
    wake = null;
    resolve();
  }, ms);
  wake = () => {
    clearTimeout(t);
    wake = null;
    resolve();
  };
});

/**
 * Moves frames and runs the stack. While anything moves it polls again immediately (several
 * rounds per macrotask, yielding through MessageChannel so timers are not clamped); when idle it
 * sleeps until a frame arrives, an egress completion or page command notifies, or the stack's
 * next timer is due. Before the engine attaches (start), the same without frames: what the stack
 * would send the guest is dropped.
 */
async function pump() {
  let rounds = 0;
  try {
    while (!stopping) {
      const r = rings;
      const batch = r ? r.rx.drain(256) : [];
      for (const f of batch) pod.push(f);
      const now = performance.now();
      const active = pod.poll(now);
      if (hostConns.size || hostListeners.size) deliverHostEvents();
      if (hostQueries.size) deliverHostDns();
      const out = pod.take();
      if (r) for (const f of out) if (!r.tx.tryPush(f)) await r.tx.pushAsync(f);
      for (const [id, f] of pod.take_forwarded()) peers.get(id)?.postMessage(f, [f.buffer]);
      if (batch.length || (r && out.length) || active) {
        if (++rounds % 16 === 0) await yieldNow();
        continue;
      }
      rounds = 0;
      // Until a frame, wake() (the sleep's end: no AbortController and abort event for each sleep, which took 10% of
      // this Worker's busy time at 150 MB/s of host downloads), the watchdog or the stack's next timer (the
      // sleep's bound: one timer, the wait's own).
      const d = pod.delay(performance.now());
      if (r) await waitReadable(r.rx, { watchdogMs: d >= 0 ? Math.max(0, Math.min(d, idleWatchdogMs)) : idleWatchdogMs, onSleep: (end) => (wake = end) });
      else await sleepFor(d >= 0 ? d : 1000);
      wake = null;
    }
  } catch (e) {
    if (!stopping) post({ type: "error", message: `net: ${e?.message ?? e}` });
  }
}

/**
 * The stack, without a NIC: host processes' sockets, the page's connections to their ports. `guest: false`: no guest
 * will attach (host-only pods), the stack is told so, until an attach (a guest attached later). Once only; a later
 * attach gives it the engine's rings.
 */
let starting = null;
function onStart(m) {
  return (starting ??= (async () => {
    await ready();
    set_logger((level, text) => log(level, text), m.logLevel ?? null);
    noGuest = m.guest === false;
    const network = { ...(m.network ?? {}), ...(noGuest ? { guest: false } : {}) };
    const bundle = await withinCa("load", loadCa(m.caKey));
    pod = new NetPod(network, bundle ?? "", requestToken, Date.now() / 1000);
    if (bundle === "") await withinCa("save", saveCa(m.caKey, pod.ca_bundle()));
    pod.set_notify(() => wake?.());
    setInterval(() => pod?.set_unix_time(Date.now() / 1000), 60_000);
    for (const p of pendingInbound.splice(0)) pod.open_inbound(p);
    for (const p of pendingPeers.splice(0)) addPeer(p);
    for (const h of pendingHostSockets.splice(0)) openHostSocket(h);
    pump();
  })());
}

async function onAttach(m) {
  await onStart(m);
  // (after a start without a guest: one joins now, a host-only pod's attached later)
  if (noGuest) { noGuest = false; pod.set_guest(true); }
  rings = { rx: new RingConsumer(m.memory, m.fromEngine), tx: new RingProducer(m.memory, m.toEngine) };
  wake?.();
  post({ type: "ready", version: VERSION });
}

function addPeer(m) {
  peers.get(m.id)?.close();
  peers.set(m.id, m.port);
  m.port.onmessage = ({ data }) => {
    pod?.push_forwarded(data);
    wake?.();
  };
  pod.add_peer(m.id, m.hostname, m.index);
  post({ type: "peer-added", id: m.id });
}

self.onmessage = async ({ data: m }) => {
  try {
    switch (m.type) {
      case "start":
        await onStart(m);
        post({ type: "started", version: VERSION });
        break;
      case "attach":
        await onAttach(m);
        break;
      case "detach":
        // The engine is gone (the pod goes on: a cold boot may attach another): its rings are not read again.
        rings = null;
        wake?.();
        post({ type: "detached" });
        break;
      case "inbound":
        if (pod) {
          pod.open_inbound(m.port);
          wake?.();
        } else pendingInbound.push(m.port);
        break;
      case "peer":
        if (pod) addPeer(m);
        else pendingPeers.push(m);
        break;
      case "host-socket":
        if (pod) openHostSocket(m);
        else pendingHostSockets.push(m);
        break;
      case "host-listen": {
        let reply;
        try {
          if (!pod || !hostSockets.has(m.id)) throw new Error("no such host socket");
          reply = { port: hostListen(m.id, m.port) };
        } catch (e) {
          reply = { error: String(e?.message ?? e) };
        }
        post({ type: "host-listen", req: m.req, ...reply });
        wake?.();
        break;
      }
      case "host-connect-guest": {
        const w = guestConnects.get(m.req);
        guestConnects.delete(m.req);
        if (typeof m.port === "number") w?.resolve(m.port);
        else w?.reject(new Error(m.error ?? "connection refused"));
        break;
      }
      case "host-unlisten":
        if (pod) hostUnlisten(m.id, m.port);
        break;
      case "host-socket-close": {
        const i = pendingHostSockets.findIndex((h) => h.id === m.id);
        if (i >= 0) pendingHostSockets.splice(i, 1)[0].port.close();
        closeHostSocketSoon(m.id);
        break;
      }
      case "peer-gone":
        peers.get(m.id)?.close();
        peers.delete(m.id);
        pod?.remove_peer(m.id);
        break;
      case "stats":
        // at: when this Worker handled the request (wall clock), to tell queueing here from the page's.
        post({ type: "stats", stats: pod ? { ...pod.stats(), peerPorts: peers.size, pendingInbound: pendingInbound.length, at: performance.timeOrigin + performance.now() } : null });
        break;
      case "ca":
        await ready();
        post({ type: "ca", pem: pod ? pod.ca_certificate() : "" });
        break;
      case "relay-token": {
        const w = tokenWaiters.get(m.id);
        if (!w) break;
        tokenWaiters.delete(m.id);
        if (typeof m.token === "string") w.resolve(m.token);
        else w.reject(new Error(m.error ?? "no token"));
        break;
      }
      case "stop":
        stopping = true;
        wake?.();
        // The ring waits have no timeout: settle them before the host terminates this Worker.
        await settleWaits();
        post({ type: "stopped" });
        break;
    }
  } catch (e) {
    post({ type: "error", message: String(e?.message ?? e) });
  }
};
