// Destination policy (docs/design/relay-protocol.md §5), mirroring webpod_relay_proto::policy.

const V4 = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
].map(([a, l]) => [v4num(a), l]);

export function parseV4(s) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const o = m.slice(1).map(Number);
  return o.every((x) => x <= 255) ? o : null;
}

function v4num(s) {
  const o = parseV4(s);
  return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}

/** 16 bytes of an IPv6 literal (with optional embedded IPv4), or null. */
export function parseV6(s) {
  s = s.replace(/^\[|\]$/g, "");
  if (!s.includes(":")) return null;
  let tail4 = null;
  const lastColon = s.lastIndexOf(":");
  if (s.slice(lastColon + 1).includes(".")) {
    tail4 = parseV4(s.slice(lastColon + 1));
    if (!tail4) return null;
    s = s.slice(0, lastColon) + ":0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parts = (x) => (x ? x.split(":") : []);
  const left = parts(halves[0]);
  const right = halves.length === 2 ? parts(halves[1]) : [];
  const fill = 8 - left.length - right.length;
  if (fill < 0 || (halves.length === 1 && fill !== 0)) return null;
  const words = [...left, ...Array(fill).fill("0"), ...right].map((w) => parseInt(w, 16));
  if (words.length !== 8 || words.some((w) => Number.isNaN(w) || w > 0xffff)) return null;
  const b = new Uint8Array(16);
  words.forEach((w, i) => {
    b[2 * i] = w >> 8;
    b[2 * i + 1] = w & 0xff;
  });
  if (tail4) b.set(tail4, 12);
  return b;
}

function v4NonPublic(o) {
  const n = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  return V4.some(([net, len]) => (len === 0 ? true : n >>> (32 - len) === net >>> (32 - len)));
}

/** Whether an IP literal (v4 or v6) is private, loopback, link-local, metadata, reserved... */
export function isNonPublic(ip) {
  const v4 = parseV4(ip);
  if (v4) return v4NonPublic(v4);
  const b = parseV6(ip);
  if (!b) return true; // not an IP: callers resolve names first
  const w0 = (b[0] << 8) | b[1];
  const zeros10 = b.slice(0, 10).every((x) => x === 0);
  if (zeros10 && b[10] === 0xff && b[11] === 0xff) return v4NonPublic(b.slice(12)); // ::ffff:a.b.c.d
  if (b.slice(0, 12).every((x) => x === 0)) {
    const v = b.slice(12);
    if (v.every((x) => x === 0) || (v[0] === 0 && v[1] === 0 && v[2] === 0 && v[3] === 1)) return true; // :: and ::1
    return v4NonPublic(v); // IPv4-compatible
  }
  if (w0 === 0x0064 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0)) return v4NonPublic(b.slice(12));
  return (w0 & 0xfe00) === 0xfc00 || (w0 & 0xffc0) === 0xfe80 || (w0 & 0xff00) === 0xff00 || (w0 === 0x2001 && b[2] === 0x0d && b[3] === 0xb8);
}

export function isIp(s) {
  return parseV4(s) !== null || parseV6(s) !== null;
}

/** Resolve a name with DoH (cloudflare-dns.com) and return the public addresses. */
export async function resolvePublic(host, { allowPrivate = false, fetchImpl = fetch } = {}) {
  const h = host.replace(/^\[|\]$/g, "");
  if (isIp(h)) return allowPrivate || !isNonPublic(h) ? [h] : [];
  const out = [];
  for (const type of ["A", "AAAA"]) {
    const r = await fetchImpl(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(h)}&type=${type}`, { headers: { accept: "application/dns-json" } });
    if (!r.ok) continue;
    const j = await r.json();
    for (const a of j.Answer ?? []) if ((a.type === 1 || a.type === 28) && (allowPrivate || !isNonPublic(a.data))) out.push(a.data);
  }
  return out;
}

/** Token `allow` rules (`host:port`, host = name, *.suffix, *, IP or IPv4 CIDR; port = n, a-b or *). */
export function allowed(rules, host, ip, port) {
  if (!rules || rules.length === 0) return true;
  return rules.some((rule) => {
    const i = rule.lastIndexOf(":");
    if (i < 0) return false;
    const h = rule.slice(0, i).toLowerCase();
    const p = rule.slice(i + 1);
    const [lo, hi] = p === "*" ? [1, 65535] : p.includes("-") ? p.split("-").map(Number) : [Number(p), Number(p)];
    if (!(port >= lo && port <= hi)) return false;
    if (h === "*") return true;
    if (h.startsWith("*.")) {
      const s = h.slice(2);
      return host.toLowerCase().endsWith("." + s);
    }
    if (h.includes("/")) {
      const [net, len] = h.split("/");
      const a = parseV4(ip ?? ""), n = parseV4(net);
      if (!a || !n) return false;
      const l = Number(len);
      const num = (o) => ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
      return l === 0 || num(a) >>> (32 - l) === num(n) >>> (32 - l);
    }
    return host.toLowerCase() === h || ip === h;
  });
}
