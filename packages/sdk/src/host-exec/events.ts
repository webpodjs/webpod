// pod.hostExec's events (on()): their payloads, and the listeners of each (the controller's, an execution origin's
// mirror of it, the boot's pending one).
import { WebPodError } from "../errors.js";

/** A process that was meant for the host and runs in the guest instead. */
export interface HostExecFallback {
  /** The host process's pid; null when routed to the guest at its start. */
  pid: number | null;
  argv: string[];
  reason: string;
  /** Run again from the start in the guest (nothing visible had happened); false: exited with 70. */
  rerun: boolean;
}

/**
 * A program a pod without a guest (`guest: false`) cannot run: it needs one (a native executable, an interpreter
 * with no host build, regular node), or is not in the pod at all (reason "not found on the host"). The process asking
 * got ENOENT (a host process's spawn), a refused start (`pod.spawn`), or exited with 70 (a host node process that
 * needed regular node). A pod with a guest would run it there.
 */
export interface HostExecNeedsGuest {
  /** The host process whose spawn it was; null: the page's own (`pod.spawn`, `pod.exec`). */
  pid: number | null;
  argv: string[];
  reason: string;
}

export interface HostExecEvents {
  fallback: HostExecFallback;
  needsguest: HostExecNeedsGuest;
}

export type HostExecEvent = keyof HostExecEvents;

type Listener<E extends HostExecEvent> = (event: HostExecEvents[E]) => void;

/** The listeners of each event; a listener's error is its own (onError's, if any). */
export class HostExecListeners {
  readonly #sets: { [E in HostExecEvent]: Set<Listener<E>> } = { fallback: new Set(), needsguest: new Set() };
  readonly #onError: ((event: HostExecEvent, e: unknown) => void) | undefined;

  constructor(onError?: (event: HostExecEvent, e: unknown) => void) {
    this.#onError = onError;
  }

  /** Throws EINVAL for an event there is none of. */
  static check(event: string): asserts event is HostExecEvent {
    if (event !== "fallback" && event !== "needsguest") throw new WebPodError("EINVAL", `unknown hostExec event: ${String(event)}`);
  }

  add<E extends HostExecEvent>(event: E, listener: Listener<E>): () => void {
    HostExecListeners.check(event);
    const set = this.#sets[event] as Set<Listener<E>>;
    set.add(listener);
    return () => void set.delete(listener);
  }

  clear(): void {
    for (const s of Object.values(this.#sets)) s.clear();
  }

  emit<E extends HostExecEvent>(event: E, e: HostExecEvents[E]): void {
    for (const l of this.#sets[event] as Set<Listener<E>>) {
      try {
        l(e);
      } catch (err) {
        this.#onError?.(event, err);
      }
    }
  }
}
