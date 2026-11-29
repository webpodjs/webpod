import { createContext, useContext, useEffect, useState } from "react";
import type { ReactNode } from "react";
import type { ExposeOptions, Pod } from "@webpod/sdk";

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

/** Boots a pod for its subtree and disposes of it on unmount. */
export function PodProvider({ boot, preview, fallback, error, children }: PodProviderProps) {
  const [state, setState] = useState<PodState>({ pod: null, status: "booting", error: null, preview });
  useEffect(() => {
    let live = true;
    let pod: Pod | null = null;
    boot().then(
      (p) => {
        pod = p;
        if (live) setState({ pod: p, status: "ready", error: null, preview });
        else void p.dispose();
      },
      (e: unknown) => {
        if (live) setState({ pod: null, status: "error", error: e instanceof Error ? e : new Error(String(e)), preview });
      },
    );
    return () => {
      live = false;
      void pod?.dispose();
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
