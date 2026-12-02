import { useEffect, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type { ExposeOptions, Pod } from "@webpodjs/sdk";
import { usePod } from "./context.js";

export interface WaitForPortOptions {
  /** Give up after this many ms (rejects with ETIMEDOUT). Default 120000. */
  timeout?: number;
  /** Between attempts, ms. Default 500. */
  interval?: number;
  signal?: AbortSignal;
}

/** Resolves once something accepts TCP connections on guest port `port`. */
export async function waitForPort(pod: Pod, port: number, options: WaitForPortOptions = {}): Promise<void> {
  const deadline = Date.now() + (options.timeout ?? 120_000);
  for (;;) {
    options.signal?.throwIfAborted();
    try {
      const socket = await pod.net.connect(port);
      socket.abort();
      return;
    } catch (e) {
      if ((e as { code?: string }).code !== "ECONNREFUSED") throw e;
    }
    if (Date.now() > deadline) throw Object.assign(new Error(`nothing listens on port ${port}`), { code: "ETIMEDOUT" });
    await new Promise((r) => setTimeout(r, options.interval ?? 500));
  }
}

export interface PodPreviewProps {
  /** Guest port of the web server to show. */
  port: number;
  /** Path under the preview root, e.g. `"docs/"`. */
  path?: string;
  /** Wait until the port accepts connections before loading. Default true. */
  waitForPort?: boolean;
  /** Wait at most this long, ms. Default 120000. */
  timeout?: number;
  /** `pod.net.expose` options; default the PodProvider's `preview`. */
  options?: ExposeOptions;
  /** Shown while waiting for the port. */
  fallback?: ReactNode;
  /** A new value reloads the frame. */
  reloadKey?: unknown;
  onReady?: (url: string) => void;
  title?: string;
  className?: string;
  style?: CSSProperties;
}

/**
 * `sandbox` of a preview on an origin of its own (`relay`): everything a web app needs, but not
 * navigating the app's page away (phishing). Not on the app's origin, where a script allowed
 * there could lift it.
 */
export const PREVIEW_SANDBOX = "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads";

/** An iframe on a web server running in the pod (`pod.net.expose` + the preview service worker). */
export function PodPreview({ port, path = "", waitForPort: wait = true, timeout, options, fallback, reloadKey, onReady, title, className, style }: PodPreviewProps) {
  const { pod, preview } = usePod();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<Error | null>(null);
  // Bumped by the Retry button after a failure: the wait and the expose again.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!pod) return;
    const ac = new AbortController();
    setUrl(null);
    setError(null);
    (async () => {
      if (wait) await waitForPort(pod, port, { timeout, signal: ac.signal });
      const base = await pod.net.expose(port, options ?? preview);
      if (ac.signal.aborted) return;
      const u = base + path.replace(/^\//, "");
      setUrl(u);
      onReady?.(u);
    })().catch((e: unknown) => {
      if (!ac.signal.aborted) setError(e instanceof Error ? e : new Error(String(e)));
    });
    return () => ac.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pod, port, path, wait, attempt]);
  if (error) {
    return (
      <div className={className} style={style}>
        Preview of port {port} failed: {error.message}{" "}
        <button type="button" onClick={() => setAttempt((n) => n + 1)}>
          Retry
        </button>
      </div>
    );
  }
  if (!url) return <>{fallback ?? <div className={className} style={style}>Waiting for port {port}…</div>}</>;
  const own = new URL(url, location.href).origin !== location.origin;
  return (
    <iframe
      key={String(reloadKey ?? "")}
      src={url}
      title={title ?? `port ${port}`}
      sandbox={own ? PREVIEW_SANDBOX : undefined}
      className={className}
      style={{ border: 0, width: "100%", height: "100%", ...style }}
    />
  );
}
