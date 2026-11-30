import { createContext, useContext, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ExposeOptions, Pod } from "@webpodjs/sdk";

export type PodStatus = "booting" | "ready" | "error";

export interface PodState {
  pod: Pod | null;
  status: PodStatus;
  error: Error | null;
  /** Options for `pod.net.expose` (e.g. `preview` from `virtual:webpod`), used by PodPreview. */
  preview?: ExposeOptions;
}

const PodContext = createContext<PodState | null>(null);

export interface PodProviderProps {
  /** Boots the pod, e.g. `() => bootPod({ image: "node" })` from `virtual:webpod`. Called once per mount. */
  boot: () => Promise<Pod>;
  /** Options for `pod.net.expose` used by PodPreview (`preview` from `virtual:webpod`). */
  preview?: ExposeOptions;
  /** Rendered instead of the children until the pod is ready. */
  fallback?: ReactNode;
  /** Rendered when booting fails. */
  error?: (error: Error) => ReactNode;
  children?: ReactNode;
}

/**
 * Boots a pod for its subtree and disposes of it on unmount. StrictMode's simulated unmount and
 * remount reuse the same boot (a second pod with the same id could not open its disks).
 */
export function PodProvider({ boot, preview, fallback, error, children }: PodProviderProps) {
  const [state, setState] = useState<PodState>({ pod: null, status: "booting", error: null, preview });
  const booting = useRef<{ promise: Promise<Pod> | null; mounted: number }>({ promise: null, mounted: 0 });
  useEffect(() => {
    const b = booting.current;
    b.mounted++;
    const promise = (b.promise ??= boot());
    let live = true;
    promise.then(
      (p) => live && setState({ pod: p, status: "ready", error: null, preview }),
      (e: unknown) => live && setState({ pod: null, status: "error", error: e instanceof Error ? e : new Error(String(e)), preview }),
    );
    return () => {
      live = false;
      b.mounted--;
      // Dispose only if no remount follows right away.
      setTimeout(() => {
        if (b.mounted > 0 || b.promise !== promise) return;
        b.promise = null;
        promise.then((p) => p.dispose(), () => {});
      }, 0);
    };
    // Boots once per mount; a new `boot` function does not reboot.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  let body: ReactNode = children;
  if (state.status === "booting" && fallback !== undefined) body = fallback;
  if (state.status === "error" && error) body = error(state.error!);
  return <PodContext.Provider value={state}>{body}</PodContext.Provider>;
}

/** The pod of the nearest PodProvider (`pod` is null until it has booted). */
export function usePod(): PodState {
  const s = useContext(PodContext);
  if (!s) throw new Error("usePod: no PodProvider above this component");
  return s;
}
