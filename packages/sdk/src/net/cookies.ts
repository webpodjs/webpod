// The pod's cookie jar: what pod.fetch and pod.net.webSocket keep of the cookies the pod's servers set, and send back
// to them, as a browser does for an origin. A browser's own cookies are not the pod's: its fetch() and Request drop the
// Cookie and Set-Cookie headers (forbidden header names), so pod.fetch keeps them here instead, with the headers the
// net Worker reads and writes.
//
// RFC 6265, for servers on the pod's loopback: a cookie is its server's (host-only: the host and port of the URL that
// set it, a Domain attribute is ignored), for paths under its Path (by default the directory of the URL's path), until
// it expires (Max-Age, else Expires; neither: as long as the jar, the pod's). Secure ones go only to https:// URLs
// (a host process's TLS server). HttpOnly and SameSite have no meaning here: every request is the page's own.

interface Cookie {
  name: string;
  value: string;
  path: string;
  /** Milliseconds since the epoch; undefined: a session cookie. */
  expires?: number;
  secure: boolean;
}

/** The host and port a URL's cookies belong to. */
function authority(u: URL): string {
  return u.hostname.toLowerCase() + ":" + (u.port || (u.protocol === "https:" || u.protocol === "wss:" ? "443" : "80"));
}

/** RFC 6265 5.1.4: the directory of the URL's path. */
function defaultPath(u: URL): string {
  const p = u.pathname;
  if (!p.startsWith("/")) return "/";
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}

/** RFC 6265 5.1.4: whether a request path is under a cookie's path. */
function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath[cookiePath.length] === "/";
}

const isSecure = (u: URL) => u.protocol === "https:" || u.protocol === "wss:";

export class CookieJar {
  /** By authority, then by name and path. */
  readonly #cookies = new Map<string, Map<string, Cookie>>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Keeps the cookies of a response's Set-Cookie headers (one value each) to a request for `url`. */
  store(url: string | URL, setCookies: Iterable<string>): void {
    const u = new URL(url);
    const key = authority(u);
    for (const header of setCookies) {
      const cookie = parse(header, u, this.#now());
      if (!cookie) continue;
      if (cookie.secure && !isSecure(u)) continue;
      let site = this.#cookies.get(key);
      const id = cookie.name + "\0" + cookie.path;
      if (cookie.expires !== undefined && cookie.expires <= this.#now()) {
        site?.delete(id);
        continue;
      }
      if (!site) this.#cookies.set(key, (site = new Map()));
      site.set(id, cookie);
    }
  }

  /** The Cookie header for a request to `url`, or undefined when it has none: longer paths first (RFC 6265 5.4). */
  header(url: string | URL): string | undefined {
    const u = new URL(url);
    const site = this.#cookies.get(authority(u));
    if (!site) return undefined;
    const now = this.#now();
    const out: Cookie[] = [];
    for (const [id, c] of site) {
      if (c.expires !== undefined && c.expires <= now) {
        site.delete(id);
        continue;
      }
      if (c.secure && !isSecure(u)) continue;
      if (pathMatches(u.pathname || "/", c.path)) out.push(c);
    }
    if (!out.length) return undefined;
    return out.sort((a, b) => b.path.length - a.path.length).map((c) => c.name + "=" + c.value).join("; ");
  }

  /** Forgets every cookie (or those of `url`'s host and port). */
  clear(url?: string | URL): void {
    if (url === undefined) this.#cookies.clear();
    else this.#cookies.delete(authority(new URL(url)));
  }
}

/** RFC 6265 5.2: one Set-Cookie header, or null when it is to be ignored. */
function parse(header: string, u: URL, now: number): Cookie | null {
  const [pair, ...attributes] = header.split(";");
  const eq = pair.indexOf("=");
  if (eq < 0) return null;
  const name = pair.slice(0, eq).trim(), value = pair.slice(eq + 1).trim();
  if (!name) return null;
  const cookie: Cookie = { name, value, path: defaultPath(u), secure: false };
  let maxAge: number | undefined, expires: number | undefined;
  for (const attribute of attributes) {
    const i = attribute.indexOf("=");
    const key = (i < 0 ? attribute : attribute.slice(0, i)).trim().toLowerCase();
    const v = i < 0 ? "" : attribute.slice(i + 1).trim();
    if (key === "max-age") {
      if (/^-?\d+$/.test(v)) maxAge = Number(v);
    } else if (key === "expires") {
      const t = Date.parse(v);
      if (!Number.isNaN(t)) expires = t;
    } else if (key === "path") {
      cookie.path = v.startsWith("/") ? v : defaultPath(u);
    } else if (key === "secure") {
      cookie.secure = true;
    }
  }
  if (maxAge !== undefined) cookie.expires = maxAge <= 0 ? 0 : now + maxAge * 1000;
  else if (expires !== undefined) cookie.expires = expires;
  return cookie;
}
