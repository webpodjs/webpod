// Execution origins namespaced by their embedder (docs/deploy.md, "An execution origin per embedder"): an
// executionOrigin with {key} in its host name, such as https://{key}.webpodexec.top/..., is the one of
// <key>.webpodexec.top for the page that boots the pod, with <key> derived from that page's origin. Browsers key a
// frame's storage by its own origin and the top-level site, so pages of one site (tabs that are top-level pages of a
// shared domain) still get an execution origin and a storage partition each. The frame of a host whose first label is
// a key answers only the embedder that key is of (exec/frame.ts).

/** A namespaced execution origin's first host label: 32 lowercase hex digits. */
export const KEY_LABEL = /^[0-9a-f]{32}$/;

/** The placeholder of an executionOrigin's host name that the embedder's key replaces. */
export const KEY_PLACEHOLDER = "{key}";

/**
 * The key of the embedder `origin` in a namespaced execution origin's host name: the first 16 bytes of SHA-256 over
 * its serialized origin, in hex (32 digits). Two embedders share one only if SHA-256 collides on 128 bits.
 */
export async function executionKey(origin: string): Promise<string> {
  const serialized = new URL(origin).origin;
  if (serialized === "null") throw new TypeError(`executionKey: ${origin} has no origin of its own (an opaque origin has no namespace)`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized)));
  return Array.from(digest.subarray(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Whether execution origin URL `url` is a template with {key} in its host name. */
export function isNamespaced(url: string): boolean {
  return hostPart(url).includes(KEY_PLACEHOLDER);
}

/** The host part of an absolute or relative URL as written (before the URL parser sees {key}). */
function hostPart(url: string): string {
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)/i.exec(url);
  return m ? m[1] : "";
}

/**
 * `url` with {key} in its host name replaced by `origin`'s key (by default this page's): the execution origin of
 * that embedder. A URL without it, unchanged. {key} has to be its host's first label.
 */
export async function resolveExecutionOrigin(url: string, origin: string = globalThis.location?.origin ?? ""): Promise<string> {
  const host = hostPart(url);
  if (!host.includes(KEY_PLACEHOLDER)) return url;
  if (!host.replace(/^[^@]*@/, "").startsWith(KEY_PLACEHOLDER + ".")) throw new TypeError(`executionOrigin ${url}: {key} has to be the first label of its host name`);
  const key = await executionKey(origin);
  return url.replace(KEY_PLACEHOLDER, key);
}

/** The key that `hostname` is namespaced for (its first label), or null for a host that is not of a namespace. */
export function namespaceKeyOf(hostname: string): string | null {
  const first = hostname.toLowerCase().split(".")[0];
  return hostname.includes(".") && KEY_LABEL.test(first) ? first : null;
}
