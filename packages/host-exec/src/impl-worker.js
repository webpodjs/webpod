// internalBinding('worker') (node_worker.cc): worker_threads. A thread is a host node Worker of its own, started by
// the owner (the controller) with its own 9P sessions and host socket, booted as a thread (boot.js: node's switches
// for a thread, internal/main/worker_thread) and with the process's pid; its threadId comes from a counter the
// process's threads share (host.threadIds). Node's own JS does the rest over the environment port (impl-messaging.js:
// a node port on a realm MessagePort): LOAD_SCRIPT, the public port, stdio, errors.
//   parent -> owner: { type: "thread", tid, name, env, execArgv, envPort, envBoxes, initial, port } (ports transferred:
//                    initial.messages, what the parent sent on the environment port before the start, with
//                    initial.transfer), and
//                    { type: "thread-end", tid } once it ended (its exit, terminate(), the parent's own end)
//   thread -> parent, on port: out { fd, data } (writes to fds 1 and 2), exit { code, fences? }; the owner's
//                    exit { code: 1, error: "ERR_WORKER_INIT_FAILED", reason } when the thread could not start
// SHARE_ENV: the threads and the parent share one environment (host.shareEnv, a SharedArrayBuffer store).
import { impls } from "./impls.js";

const EXIT_TERMINATED = 1;
const FENCE_MS = 2000;

Object.assign(impls, {
  worker: (ctx, b) => {
    const host = ctx.host;
    const self = host.thread ?? null;
    ctx.internalBinding("messaging");
    class Worker {
      #tid; #env; #envPort; #refd = true; #running = false; #done = false; #name; #execArgv;
      constructor(url, env, execArgv, limits, trackFds, isInternal, name) {
        this.#tid = host.newThreadId();
        this.#name = name || "WorkerThread";
        this.threadId = this.#tid;
        this.threadName = this.#name;
        // null: a copy of this thread's environment now; undefined: SHARE_ENV.
        this.#env = env === undefined ? null : env === null ? { ...ctx.process.env } : { ...env };
        if (env === undefined) host.shareEnvironment();
        this.#execArgv = Array.isArray(execArgv) ? execArgv.map(String) : [...(host.execArgv ?? [])];
        const { local, remote } = ctx.newRemoteChannel({ hold: true, far: this.#tid });
        this.messagePort = local;
        this.#envPort = remote;
      }
      startThread() {
        if (this.#running || this.#done) return;
        this.#running = true;
        if (this.#refd) ctx.loop.ref();
        const ctl = new host.RealmChannel();
        ctl.port1.onmessage = ({ data: m }) => {
          if (m?.type === "out") host.write(m.fd, m.data);
          else if (m?.type === "exit") this.#exited(m.code ?? 0, m.fences, m.error, m.reason, m.held ?? []);
        };
        this.ctl = ctl.port1;
        const e = this.#envPort;
        // node's LOAD_SCRIPT (and what else was sent so far) goes with the start.
        const initial = ctx.takeHeld(this.messagePort);
        host.startThread({ tid: this.#tid, name: this.#name, env: this.#env, shareEnv: this.#env === null, execArgv: this.#execArgv, envPort: e.port, envBoxes: { id: e.id, inbox: e.inbox, outbox: e.outbox }, initial, port: ctl.port2 });
      }
      stopThread() {
        if (!this.#running || this.#done) return;
        this.#exited(EXIT_TERMINATED);
      }
      // error, reason: it could not start (node's customErr: ERR_WORKER_INIT_FAILED and why). held: the ports it still
      // had (its exit's; null when terminated).
      #exited(code, fences, error, reason, held = null) {
        if (this.#done) return;
        this.#done = true;
        if (this.#running && this.#refd) ctx.loop.unref();
        this.ctl?.close();
        host.endThread(this.#tid);
        ctx.loop.ref();
        // After what the thread posted before it ended (its last messages, its error) reached this thread's ports:
        // the realm delivers each channel in order, not the channels in order (FENCE_MS at most).
        const until = performance.now() + FENCE_MS;
        // Its ports' 'close' first, then 'exit' (as node tears down a thread's environment before it reports the exit).
        const done = () => { ctx.portsEndedWith(this.#tid, held); ctx.host.defer(() => { ctx.loop.unref(); ctx.loop.callback(() => this.onexit?.(code, error, reason)); }); };
        const wait = () => (ctx.fencesMet(fences) || performance.now() > until ? done() : ctx.host.setTimeout(wait, 2));
        ctx.host.setTimeout(wait, 0);
      }
      /** The process ends: its threads with it. */
      kill() { this.#exited(EXIT_TERMINATED); }
      ref() { if (!this.#refd) { this.#refd = true; if (this.#running && !this.#done) ctx.loop.ref(); } }
      unref() { if (this.#refd) { this.#refd = false; if (this.#running && !this.#done) ctx.loop.unref(); } }
      getResourceLimits() { return new Float64Array(b.kTotalResourceLimitCount ?? 4); }
      loopStartTime() { return -1; }
      loopIdleTime() { return 0; }
      takeHeapSnapshot() { throw ctx.unsupported("worker.getHeapSnapshot()"); }
    }
    return {
      Worker,
      isMainThread: !self,
      isInternalThread: false,
      ownsProcessState: !self,
      threadId: self?.tid ?? 0,
      threadName: self?.name ?? b.threadName ?? "",
      resourceLimits: new Float64Array(b.kTotalResourceLimitCount ?? 4),
      getEnvMessagePort: () => {
        if (!self?.envPort) return undefined;
        self.port ??= ctx.envPort(self.envPort, self.envBoxes, self.initial ?? []);
        return self.port;
      },
    };
  },
});
