// What a page without cross-origin isolation lacks, and what would isolate it (docs/design/noiso.md, phase 0): the
// engine and host processes need SharedArrayBuffer, which only a cross-origin isolated page (or Worker) has.
import { WebPodError } from "./errors.js";

/** The browser's engine, as far as isolation goes. All of iOS's browsers are WebKit. */
export type BrowserEngine = "chromium" | "firefox" | "webkit" | "unknown";

export interface IsolationStatus {
  /** `crossOriginIsolated` here: SharedArrayBuffer, wasm threads, fine timers. */
  isolated: boolean;
  engine: BrowserEngine;
  /** The engine's major version, when the user agent says it (0 otherwise). */
  version: number;
  /** This page is in a frame. */
  embedded: boolean;
  /**
   * An execution origin's frame can be isolated under this page: the page is isolated, or the browser isolates the
   * frame by its own `Document-Isolation-Policy` (Chromium 137 and later).
   */
  frameIsolation: boolean;
  /** Why the SDK cannot boot a pod in this page, and what would isolate it; null when isolated. */
  reason: string | null;
}

/** Chromium isolates a frame by its own Document-Isolation-Policy from this version (Chrome, Edge). */
const DIP_CHROMIUM = 137;

const NAMES: Record<BrowserEngine, string> = { chromium: "Chromium", firefox: "Firefox", webkit: "Safari (WebKit)", unknown: "this browser" };

function browser(): { engine: BrowserEngine; version: number } {
  const ua = typeof navigator === "undefined" ? "" : navigator.userAgent ?? "";
  // iOS's Chrome and Firefox (CriOS, FxiOS) have neither token: WebKit.
  let m = /\bChrom(?:e|ium)\/(\d+)/.exec(ua);
  if (m) return { engine: "chromium", version: Number(m[1]) };
  m = /\bFirefox\/(\d+)/.exec(ua);
  if (m) return { engine: "firefox", version: Number(m[1]) };
  m = /\bVersion\/(\d+)/.exec(ua);
  if (/\bAppleWebKit\//.test(ua)) return { engine: "webkit", version: m ? Number(m[1]) : 0 };
  return { engine: "unknown", version: 0 };
}

function inFrame(): boolean {
  const g = globalThis as { top?: unknown; self?: unknown; document?: unknown };
  if (typeof g.document !== "object") return false;
  try {
    return g.top !== g.self;
  } catch {
    return true;
  }
}

const NEED = "the engine and host processes need SharedArrayBuffer, which only a cross-origin isolated page has";
const DOC = 'docs/deploy.md, "Without cross-origin isolation"';
const HEADERS = "Cross-Origin-Opener-Policy: same-origin and Cross-Origin-Embedder-Policy: require-corp";

/** Whether this page is cross-origin isolated, in which browser, and what would isolate it. */
export function isolationStatus(): IsolationStatus {
  const isolated = globalThis.crossOriginIsolated === true;
  const { engine, version } = browser();
  const embedded = inFrame();
  const dip = engine === "chromium" && version >= DIP_CHROMIUM;
  return { isolated, engine, version, embedded, frameIsolation: isolated || dip, reason: isolated ? null : pageReason(engine, version, embedded) };
}

function pageReason(engine: BrowserEngine, version: number, embedded: boolean): string {
  if (!embedded) return `this page is not cross-origin isolated: ${NEED}. Serve it with ${HEADERS}, or call ensureCrossOriginIsolation() before booting (${DOC})`;
  if (engine === "chromium" && version >= DIP_CHROMIUM) {
    return `this page is not cross-origin isolated: ${NEED}. It is in a frame, where Chromium isolates it by its own Document-Isolation-Policy: serve it with Document-Isolation-Policy: isolate-and-require-corp, or open the app in a window of its own (openIsolated()) (${DOC})`;
  }
  const why = engine === "chromium" ? `Chromium before ${DIP_CHROMIUM} isolates` : `${NAMES[engine]} isolates`;
  return `this page is not cross-origin isolated, and cannot be where it is: ${NEED}. It is in a frame of a page that is not isolated, and ${why} a frame only under a cross-origin isolated top-level page. Open the app in a window of its own (openIsolated()), served with ${HEADERS} (${DOC})`;
}

/** Why an execution origin's frame is not isolated, seen from the app's page. */
export function frameReason(executionOrigin: string, status: IsolationStatus = isolationStatus()): string {
  const frame = `the execution origin ${executionOrigin} is not cross-origin isolated: ${NEED}`;
  const { engine, version, embedded } = status;
  if (engine === "chromium" && version >= DIP_CHROMIUM) {
    return `${frame}. Chromium isolates its frame by the frame's own Document-Isolation-Policy: serve the execution origin's files with Document-Isolation-Policy: isolate-and-require-corp, Cross-Origin-Embedder-Policy: require-corp and Cross-Origin-Resource-Policy: cross-origin (docs/deploy.md, "Execution origin")`;
  }
  if (status.isolated) return `${frame}, although this page is: serve the execution origin's files with Cross-Origin-Embedder-Policy: require-corp and Cross-Origin-Resource-Policy: cross-origin (docs/deploy.md, "Execution origin")`;
  const why = engine === "chromium" ? `Chromium before ${DIP_CHROMIUM} isolates` : `${NAMES[engine]} isolates`;
  if (!embedded) return `${frame}. ${why} the execution origin's frame only when this page is cross-origin isolated: serve this page with ${HEADERS}, or call ensureCrossOriginIsolation() before booting (${DOC})`;
  return `${frame}. ${why} the execution origin's frame only under a cross-origin isolated top-level page, and this page is in a frame of one that is not: open the app in a window of its own (openIsolated()), served with ${HEADERS} (${DOC})`;
}

/** The error of a pod that needs isolation where there is none (code NOT_ISOLATED). */
export function notIsolated(executionOrigin?: string): WebPodError {
  const status = isolationStatus();
  return new WebPodError("NOT_ISOLATED", executionOrigin === undefined ? (status.reason ?? `no SharedArrayBuffer here: ${NEED}`) : frameReason(executionOrigin, status));
}

/**
 * Opens `url` (default: this page) in a window of its own, a top-level page that its COOP and COEP headers can
 * isolate, for an app embedded in a page that is not isolated. Call it from a user's click (popup blockers). The new
 * window is cut off from this page (no opener), and its storage is not this frame's (browsers partition a frame's by
 * the top-level site): a pod there does not see this one's files. False when the browser blocked the window.
 */
export function openIsolated(url?: string | URL, target = "_blank"): boolean {
  const g = globalThis as { open?: (url: string, target: string) => { opener: unknown } | null; location?: { href: string } };
  if (typeof g.open !== "function") throw new WebPodError("UNSUPPORTED", "openIsolated needs a page (window.open)");
  const href = url === undefined ? (g.location?.href ?? "") : new URL(String(url), g.location?.href).href;
  const w = g.open(href, target);
  if (!w) return false;
  try {
    w.opener = null;
  } catch {
    // A cross-origin window may refuse it; COOP cuts it off anyway.
  }
  return true;
}
