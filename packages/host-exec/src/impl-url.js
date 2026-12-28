// internalBinding('url'): node's URL class keeps our url_components; we compute them from the
// realm's native WHATWG URL (captured before node's bootstrap replaces globalThis.URL).
import { impls } from "./impls.js";
const NativeURL = globalThis.URL;
// The realm's URLPattern (node's lib puts its own global over it), where it has one.
const NativeURLPattern = globalThis.URLPattern;
const OMITTED = 0xffffffff;
const SCHEME = { "http:": 0, "https:": 2, "ws:": 3, "ftp:": 4, "wss:": 5, "file:": 6 };

// RFC 3492 decoding, for domainToUnicode (node's punycode module warns when required).
function punyDecode(input) {
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  const out = [];
  let i = 0, n = 128, bias = 72;
  const b = input.lastIndexOf("-");
  for (let j = 0; j < (b < 0 ? 0 : b); j++) out.push(input.charCodeAt(j));
  for (let idx = b < 0 ? 0 : b + 1; idx < input.length;) {
    const oldi = i;
    for (let w = 1, k = base; ; k += base) {
      const c = input.charCodeAt(idx++);
      const digit = c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : base;
      if (digit >= base) throw new RangeError("invalid punycode");
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const len = out.length + 1;
    let delta = oldi === 0 ? Math.floor((i - oldi) / damp) : (i - oldi) >> 1;
    delta += Math.floor(delta / len);
    let k = 0;
    for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin));
    bias = Math.floor(k + ((base - tMin + 1) * delta) / (delta + skew));
    n += Math.floor(i / len);
    i %= len;
    out.splice(i++, 0, n);
  }
  return String.fromCodePoint(...out);
}
const toUnicode = (host) => host.split(".").map((l) => { try { return l.startsWith("xn--") ? punyDecode(l.slice(4)) : l; } catch { return l; } }).join(".");

Object.assign(impls, {
  // URLPattern (ada's in node): the realm's, the same WHATWG API; without one, the stub (the process falls back).
  url_pattern: (ctx, b) => (typeof NativeURLPattern === "function" ? { URLPattern: NativeURLPattern } : {}),
  url: (ctx, b) => {
    const comps = b.urlComponents;
    const invalid = (input, base) => new (ctx.requireBuiltin("internal/errors").codes.ERR_INVALID_URL)(input, base);
    // Fills urlComponents for u and returns its href.
    const fill = (u) => {
      const h = u.href;
      const protocolEnd = u.protocol.length;
      let usernameEnd = protocolEnd, hostStart = protocolEnd, hostEnd = protocolEnd, pathnameStart = protocolEnd;
      if (h.startsWith("//", protocolEnd)) {
        const a = protocolEnd + 2;
        usernameEnd = hostStart = a;
        if (u.username || u.password) {
          usernameEnd = a + u.username.length;
          hostStart = u.password ? usernameEnd + 1 + u.password.length : usernameEnd;
        }
        hostEnd = (h[hostStart] === "@" ? hostStart + 1 : hostStart) + u.hostname.length;
        pathnameStart = hostEnd + (u.port ? 1 + u.port.length : 0);
      }
      const afterPath = pathnameStart + u.pathname.length;
      const searchStart = h[afterPath] === "?" ? afterPath : OMITTED;
      const hashPos = searchStart === OMITTED ? afterPath : h.indexOf("#", searchStart);
      const hashStart = hashPos >= 0 && h[hashPos] === "#" ? hashPos : OMITTED;
      comps[0] = protocolEnd; comps[1] = usernameEnd; comps[2] = hostStart; comps[3] = hostEnd;
      comps[4] = u.port ? Number(u.port) : OMITTED; comps[5] = pathnameStart; comps[6] = searchStart; comps[7] = hashStart;
      comps[8] = SCHEME[u.protocol] ?? 1;
      return h;
    };
    // URL.parse where the engine has it: null for what new URL would throw at, without the engine's exception (half of an
    // invalid URL's time: npm's hosted-git-info tries one for each dependency's spec).
    const tryURL = typeof NativeURL.parse === "function"
      ? (input, base) => (base === undefined ? NativeURL.parse(input) : NativeURL.parse(input, base)) ?? undefined
      : (input, base) => { try { return base === undefined ? new NativeURL(input) : new NativeURL(input, base); } catch { return undefined; } };
    const setters = ["protocol", "host", "hostname", "port", "username", "password", "pathname", "search", "hash"];
    // The last parses' results (a parse is a function of its input and base): node's module resolution parses the same
    // specifiers against the same parents again and again (DeepSeek Harness's start: 43,000 parses and 5,300
    // pathToFileURLs, 94 ms). key -> [href, components] or null (invalid); emptied at MEMO_MAX.
    const memo = new Map(), MEMO_MAX = 4096;
    const remember = (key, h) => {
      if (memo.size >= MEMO_MAX) memo.clear();
      memo.set(key, h === null ? null : [h, comps.slice(0, 9)]);
      return h;
    };
    const recall = (hit) => { comps.set(hit[1]); return hit[0]; };
    return {
      urlComponents: comps,
      parse: (input, base, raiseException) => {
        const key = base === undefined ? "\0" + input : input + "\0" + base, hit = memo.get(key);
        if (hit === undefined) {
          const u = tryURL(input, base);
          if (u) return remember(key, fill(u));
          remember(key, null);
        } else if (hit !== null) return recall(hit);
        if (raiseException) throw invalid(input, base);
        return undefined;
      },
      canParse: (input, base) => tryURL(input, base) !== undefined,
      update: (href, action, value) => {
        if (action === 9) { const u = tryURL(value); return u ? fill(u) : false; }
        const u = new NativeURL(href);
        u[setters[action]] = value;
        return fill(u);
      },
      pathToFileURL: (path, windows, hostname) => {
        const key = "\x01" + (hostname ?? "") + "\0" + path, hit = memo.get(key);
        if (hit) return recall(hit);
        const esc = path.replace(/%/g, "%25").replace(/\\/g, "%5C").replace(/\n/g, "%0A").replace(/\r/g, "%0D").replace(/\t/g, "%09").replace(/\?/g, "%3F").replace(/#/g, "%23");
        const u = new NativeURL("file://" + (hostname ?? "") + (esc.startsWith("/") ? "" : "/") + esc);
        return remember(key, fill(u));
      },
      domainToASCII: (d) => { const u = tryURL("ws://" + d); return u ? u.hostname : ""; },
      domainToUnicode: (d) => { const u = tryURL("ws://" + d); return u ? toUnicode(u.hostname) : ""; },
      getOrigin: (href) => new NativeURL(href).origin,
      format: (href, fragment, unicode, search, auth) => {
        const u = new NativeURL(href);
        if (!fragment) u.hash = "";
        if (!search) u.search = "";
        if (!auth) { u.username = ""; u.password = ""; }
        let out = u.href;
        if (unicode && u.hostname) { const i = out.indexOf(u.hostname, u.protocol.length); if (i >= 0) out = out.slice(0, i) + toUnicode(u.hostname) + out.slice(i + u.hostname.length); }
        return out;
      },
    };
  },
});
