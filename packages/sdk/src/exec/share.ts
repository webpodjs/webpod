// pod.share() (docs/design/pod-share.md): a pod's ops over a channel of its own, for another page to drive the pod
// (Pod.attach). The channel speaks the execution origin's control protocol (exec/wire.ts, exec/pod-ops.ts) for one pod,
// its key SHARE_KEY, with the ops of what `allow` shares: the others are refused here (EACCES), where the pod runs. A
// share is for one attacher; its processes are its own (the others' are not reachable from it), and end as `onDetach`
// says when it goes: it detached, it stopped answering, its port closed, or the share was revoked.
import { WebPodError } from "../errors.js";
import type { Pod } from "../pod.js";
import { holdUntilPageCached } from "../bfcache.js";
import type { BackendProcess } from "../types.js";
import type { EngineBackend } from "../host/backend.js";
import type { HostExecController } from "../host-exec/controller.js";
import { type Handler, Rpc, toWireError } from "./wire.js";
import { guestInfo, hostExecState, podInfo, podOps } from "./pod-ops.js";
import { FEATURES } from "./protocol.js";

/** Version of a share's handshake and ops (Pod.attach checks it). */
export const SHARE_PROTOCOL = 1;
/** The pod's key on a share's channel. */
export const SHARE_KEY = "shared";

/** What a share gives the page that attaches (all false unless listed). */
export interface ShareAllow {
  /** pod.fs: `true` reads and writes, `"read"` reads only (readFile, createReadStream, readdir, stat, lstat, readlink, watch). */
  fs?: boolean | "read";
  /** pod.spawn and pod.exec (host processes, terminals, IPC): kill and resize only of the processes it started. */
  spawn?: boolean;
  /** pod.fetch, pod.net.connect, expose, webSocket, the pod CA. */
  net?: boolean;
  /** The guest's console. */
  console?: boolean;
  /** pod.hostExec.enabled and addTree (its status and events are always seen). */
  hostExec?: boolean;
  /** pod.attachGuest() of a pod booted with guest "on-demand". */
  attachGuest?: boolean;
  /** pod.snapshot, pod.snapshots, memory snapshots. */
  snapshots?: boolean;
}

export interface ShareOptions {
  allow: ShareAllow;
  /**
   * What becomes of the processes the attached page started when it goes: `"hangup"` (default) SIGHUP, as a terminal
   * closing; `"kill"` SIGKILL; `"keep"` they run on (their output dropped once nothing reads it).
   */
  onDetach?: "hangup" | "kill" | "keep";
}

export type ShareState = "waiting" | "attached" | "detached";

/** pod.share()'s: a port for one page to attach with (Pod.attach), and the share's state. */
export interface PodShare {
  /** The port to hand to the page that attaches (window.postMessage's transfer): for one attach. */
  readonly port: MessagePort;
  /** "waiting" for the attach, "attached", then "detached" (for good: share again for another attach). */
  readonly state: ShareState;
  /** Ends the share: the attached page's pod is disposed (its calls fail with DISPOSED), its processes end as onDetach says. */
  revoke(): void;
  /** The page attached, or the share ended; returns the unsubscribe. */
  on(event: "attach" | "detach", listener: () => void): () => void;
}

/** A PodShare for `port`: `set` gives it each change of state. */
export function podShare(port: MessagePort, revoke: () => void): PodShare & { set(state: ShareState): void } {
  let state: ShareState = "waiting";
  const listeners = { attach: new Set<() => void>(), detach: new Set<() => void>() };
  return {
    port,
    get state() {
      return state;
    },
    revoke() {
      if (state !== "detached") revoke();
    },
    on(event, listener) {
      if (event !== "attach" && event !== "detach") throw new WebPodError("EINVAL", `unknown share event: ${String(event)}`);
      listeners[event].add(listener);
      return () => void listeners[event].delete(listener);
    },
    set(s) {
      if (s === state || state === "detached") return;
      state = s;
      for (const l of [...listeners[s === "attached" ? "attach" : "detach"]]) {
        try {
          l();
        } catch (e) {
          queueMicrotask(() => {
            throw e;
          });
        }
      }
    },
  };
}

/** The ops each capability of ShareAllow serves; INFO's are always served. */
const INFO = ["ping", "detach", "timeline", "net.listening", "net.watch", "hostExec.memReport"];
const FS_READ = ["fs.readFile", "fs.createReadStream", "fs.readdir", "fs.stat", "fs.lstat", "fs.readlink", "fs.watch", "fs.unwatch"];
const FS_WRITE = ["fs.writeFile", "fs.mkdir", "fs.rm", "fs.rename", "fs.chmod", "fs.symlink", "fs.sync"];
const OPS: Record<Exclude<keyof ShareAllow, "fs">, string[]> = {
  spawn: ["spawn", "proc.pid", "proc.exit", "proc.kill", "proc.resize"],
  net: ["net.open", "net.caCertificate"],
  console: ["console.open"],
  hostExec: ["hostExec.enabled", "hostExec.addTree"],
  attachGuest: ["attachGuest"],
  snapshots: ["snapshots.take", "snapshots.list", "snapshots.delete", "snapshots.export", "snapshots.import", "snapshotMemory"],
};

/** ShareOptions checked and as they cross a channel (structured-clone data). */
export function shareOptions(options: unknown): Required<ShareOptions> {
  const o = options as Partial<ShareOptions> | undefined;
  if (!o || typeof o !== "object" || !o.allow || typeof o.allow !== "object") throw new WebPodError("EINVAL", "share: { allow: { fs?, spawn?, net?, console?, hostExec?, attachGuest?, snapshots? } }");
  const allow: ShareAllow = {};
  for (const [k, v] of Object.entries(o.allow)) {
    if (k === "fs") {
      if (v !== true && v !== false && v !== "read" && v !== undefined) throw new WebPodError("EINVAL", `share: allow.fs is true, false or "read", not ${String(v)}`);
      if (v) allow.fs = v;
    } else if (k in OPS) {
      if (typeof v !== "boolean" && v !== undefined) throw new WebPodError("EINVAL", `share: allow.${k} is a boolean, not ${String(v)}`);
      if (v) allow[k as Exclude<keyof ShareAllow, "fs">] = true;
    } else throw new WebPodError("EINVAL", `share: allow.${k}: not a capability (fs, spawn, net, console, hostExec, attachGuest, snapshots)`);
  }
  const onDetach = o.onDetach ?? "hangup";
  if (onDetach !== "hangup" && onDetach !== "kill" && onDetach !== "keep") throw new WebPodError("EINVAL", `share: onDetach is "hangup", "kill" or "keep", not ${String(onDetach)}`);
  return { allow, onDetach };
}

/** The ops `allow` serves. */
function served(allow: ShareAllow): Set<string> {
  const ops = new Set(INFO);
  if (allow.fs) for (const op of FS_READ) ops.add(op);
  if (allow.fs === true) for (const op of FS_WRITE) ops.add(op);
  for (const [k, list] of Object.entries(OPS)) if (allow[k as keyof typeof OPS]) for (const op of list) ops.add(op);
  return ops;
}

/** Milliseconds between pings, and of visible time without an answer after which the other end counts as gone. */
export const PING_EVERY = 2000;
export const DEAD_AFTER = 20000;

/**
 * Pings the other end of `rpc` every PING_EVERY ms: once DEAD_AFTER ms of time when both ends are visible go by
 * without an answer, `gone`. A hidden page is throttled or frozen (another tab's that holds the pod, or the one that
 * attached), and a long task here holds this side's answers too: that time does not count. Each end tells the other
 * when it is hidden (the visibility event, `peerHidden`). Returns the stop.
 */
export function watchPeer(rpc: Rpc, gone: () => void, peerHidden: () => boolean): () => void {
  const doc = globalThis.document;
  const hidden = () => doc?.visibilityState === "hidden";
  const onVisibility = () => rpc.emit("visibility", { hidden: hidden() });
  doc?.addEventListener("visibilitychange", onVisibility);
  if (hidden()) onVisibility();
  let lastPong = performance.now();
  let lastTick = performance.now();
  let pausedAt = 0;
  const timer = setInterval(() => {
    const late = performance.now() - lastTick - PING_EVERY;
    lastTick = performance.now();
    if (hidden() || peerHidden()) {
      pausedAt ||= performance.now();
      return;
    }
    if (pausedAt) {
      lastPong += performance.now() - pausedAt;
      pausedAt = 0;
    } else if (late > PING_EVERY / 2) lastPong += late;
    if (performance.now() - lastPong > DEAD_AFTER) return gone();
    rpc.call("ping").then(() => (lastPong = performance.now()), () => {});
  }, PING_EVERY);
  (timer as { unref?: () => void }).unref?.();
  return () => {
    clearInterval(timer);
    doc?.removeEventListener("visibilitychange", onVisibility);
  };
}

/** One share's server, where the pod runs. */
export interface PodShareServer {
  readonly state: ShareState;
  /** Ends the share: the attached page's calls fail with DISPOSED, its processes end as onDetach says. */
  revoke(): void;
  /** Resolves once it is detached. */
  readonly done: Promise<void>;
}

/**
 * Serves pod `p`'s ops that `options.allow` shares on `port`, to the page that attaches with it (Pod.attach).
 * `onState`: each change of its state ("attached", then "detached").
 */
export function servePodShare(p: Pod, port: MessagePort, options: ShareOptions, env: { caCertificate(): Promise<string | null> | string | null; onState?(state: ShareState): void }): PodShareServer {
  const { allow, onDetach } = shareOptions(options);
  let state: ShareState = "waiting";
  let rpc: Rpc | null = null;
  let settle!: () => void;
  const done = new Promise<void>((resolve) => (settle = resolve));
  const offs: (() => void)[] = [];
  const setState = (s: ShareState) => {
    state = s;
    try {
      env.onState?.(s);
    } catch {
      // (the app's listener: the share goes on)
    }
  };
  let ops: ReturnType<typeof podOps> | null = null;
  const end = (reason: string, tell: boolean) => {
    if (state === "detached") return;
    const was = state;
    setState("detached");
    for (const off of offs.splice(0)) off();
    if (ops) {
      const procs: BackendProcess[] = onDetach === "keep" ? [] : ops.processes();
      for (const proc of procs) proc.kill(onDetach === "kill" ? "SIGKILL" : "SIGHUP").catch(() => {});
      void ops.close();
    }
    if (rpc) {
      if (tell) rpc.emit("revoked", { reason });
      rpc.close(new WebPodError("DISPOSED", `pod share ended: ${reason}`));
    } else {
      if (tell && was === "waiting") port.postMessage({ type: "refused", message: `the share was revoked: ${reason}` });
      port.close();
    }
    settle();
  };
  // The page going into the back/forward cache: its pod lets go of what it holds (bfcache.ts), the share with it.
  offs.push(holdUntilPageCached({ release: () => end("the sharing page went into the back/forward cache", true) }));
  const pod = (key: unknown): Pod => {
    if (key !== SHARE_KEY || p.disposed) throw new WebPodError("DISPOSED", "the shared pod has been disposed");
    return p;
  };
  // The pod's events, as an execution origin's frame sends its app's (exec/frame.ts boot).
  const emit = (ev: string, fields: Record<string, unknown>) => rpc?.emit(ev, { key: SHARE_KEY, ...fields });
  const start = () => {
    let peerHidden = false;
    ops = podOps({ pod, emit: (ev, fields) => rpc?.emit(ev, fields), caCertificate: () => env.caCertificate() });
    const allowed = served(allow);
    const handlers: Record<string, Handler> = {};
    // A refused op's ports (a stream's, a connection's) are told so and closed: their other ends wait for them.
    const refuse = (op: string): Handler => (_args, ports) => {
      const message = `${op}: not shared with this page (pod.share's allow)`;
      for (const port of ports) {
        port.postMessage(op === "net.open" ? { t: "error", code: "EACCES", message } : { t: "error", error: { name: "WebPodError", code: "EACCES", message } });
        port.close();
      }
      throw new WebPodError("EACCES", message);
    };
    for (const [op, h] of Object.entries(ops.handlers)) handlers[op] = allowed.has(op) ? h : refuse(op);
    handlers.ping = () => "pong";
    // (after its answer has gone)
    handlers.detach = () => void setTimeout(() => end("the attached page detached", false), 0);
    rpc = new Rpc(port, handlers, (event) => {
      if (event.ev === "visibility") peerHidden = event.hidden === true;
    });
    offs.push(watchPeer(rpc, () => end("the attached page stopped answering", true), () => peerHidden));
    // (Chromium: the other end's document is gone)
    const onClose = () => end("the attached page's port closed", false);
    port.addEventListener("close", onClose);
    offs.push(() => port.removeEventListener("close", onClose));
    const hx = p.hostExec as HostExecController;
    offs.push(hx.on("fallback", (event) => emit("fallback", { event })));
    offs.push(hx.on("needsguest", (event) => emit("needsguest", { event })));
    offs.push(hx._onStatus?.(() => emit("hostExecState", { state: hostExecState(p) })) ?? (() => {}));
    offs.push(p.on("agent-restart", (event) => emit("agentRestart", { event })));
    const b = p.backend as Partial<EngineBackend>;
    void b.exited?.then((exit) => emit("exited", { exit }));
    if (p.guestState === "booting")
      p.ready.guest.then(
        () => emit("guest", { state: "ready", ...guestInfo(p) }),
        (e) => emit("guest", { state: "failed", error: toWireError(e), timeline: b.timeline ?? [] }),
      );
  };
  port.onmessage = (e: MessageEvent<{ type?: string; version?: unknown } | null>) => {
    if (state !== "waiting" || e.data?.type !== "webpod-share-attach") return;
    port.onmessage = null;
    if (e.data.version !== SHARE_PROTOCOL) {
      port.postMessage({ type: "refused", message: `share protocol ${String(e.data.version)} (this pod speaks ${SHARE_PROTOCOL}): use the SDK version of the page that shares it` });
      return end("a page of another SDK version", false);
    }
    if (p.disposed) {
      port.postMessage({ type: "refused", message: "the shared pod has been disposed" });
      return end("the shared pod has been disposed", false);
    }
    start();
    // The host stage, when it is still on (a boot with waitFor "workspace"): its end comes with the host event.
    const starting = p.hostExec.status.node === "starting";
    if (starting)
      p.ready.host.then(
        () => emit("host", { state: "ready" }),
        (err) => emit("host", { state: "failed", error: toWireError(err) }),
      );
    port.postMessage({ type: "ready", protocol: SHARE_PROTOCOL, features: FEATURES, allow, ...podInfo(p, starting) });
    setState("attached");
  };
  return {
    get state() {
      return state;
    },
    revoke: () => end("the sharing page revoked it", true),
    done,
  };
}
