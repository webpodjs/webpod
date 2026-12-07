// webpod CORS proxy protocol (docs/design/cors-proxy-protocol.md) as a Worker route.

import { verifyJwt } from "./auth.js";
import { isIp, isNonPublic, resolvePublic } from "./policy.js";

const MAX_HEADER_LIST = 32 * 1024;
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade", "host"]);
const EXPOSE = "X-Webpod-Status, X-Webpod-Status-Text, X-Webpod-Response-Headers, X-Webpod-Final-Url, X-Webpod-Proxy-Error, X-Webpod-Body-Decoded";

function corsHeaders(env, origin) {
  const allowed = (env.ALLOWED_ORIGINS ?? "*").split(",").map((s) => s.trim());
  const h = new Headers({ "Access-Control-Expose-Headers": EXPOSE });
  if (allowed.includes("*")) h.set("Access-Control-Allow-Origin", "*");
  else if (origin && allowed.includes(origin)) {
    h.set("Access-Control-Allow-Origin", origin);
    h.set("Vary", "Origin");
  }
  return h;
}

function error(env, origin, status, kind, message) {
  const h = corsHeaders(env, origin);
  h.set("Content-Type", "application/json");
  h.set("X-Webpod-Proxy-Error", kind);
  return new Response(JSON.stringify({ error: kind, message }), { status, headers: h });
}

export async function handleCors(request, env) {
  const origin = request.headers.get("Origin");
  if (request.method === "OPTIONS") {
    const h = corsHeaders(env, origin);
    h.set("Access-Control-Allow-Methods", "*");
    h.set("Access-Control-Allow-Headers", "X-Webpod-Url, X-Webpod-Request-Headers, X-Webpod-Redirect, Authorization, Content-Type");
    h.set("Access-Control-Max-Age", "86400");
    return new Response(null, { status: 204, headers: h });
  }
  let tenant = "-";
  if (env.CORS_SECRET || env.CORS_ED25519_PUBLIC_KEY) {
    const auth = request.headers.get("Authorization") ?? "";
    if (!auth.startsWith("Bearer ")) return error(env, origin, 401, "unauthorized", "bearer token required");
    try {
      tenant = (await verifyJwt(auth.slice(7), env, "CORS", "webpod-cors-proxy", Number(env.MAX_TOKEN_LIFETIME ?? 3600))).sub;
    } catch (e) {
      return error(env, origin, 401, "unauthorized", String(e.message));
    }
  } else if (env.ALLOW_OPEN !== "1") {
    return error(env, origin, 401, "unauthorized", "this proxy has no token verifier configured (set CORS_SECRET, or ALLOW_OPEN=1 for development)");
  }
  const url = request.headers.get("X-Webpod-Url");
  let target;
  try {
    target = new URL(url);
  } catch {
    return error(env, origin, 400, "bad-request", "X-Webpod-Url is required and must be an absolute URL");
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return error(env, origin, 400, "bad-request", "X-Webpod-Url must be http(s)");
  const listRaw = request.headers.get("X-Webpod-Request-Headers") ?? "[]";
  if (listRaw.length > MAX_HEADER_LIST) return error(env, origin, 431, "request-headers-too-large", "X-Webpod-Request-Headers exceeds 32 KiB");
  let list;
  try {
    list = JSON.parse(listRaw);
    if (!Array.isArray(list)) throw new Error();
  } catch {
    return error(env, origin, 400, "bad-request", "X-Webpod-Request-Headers must be a JSON array of [name, value]");
  }
  const port = Number(target.port || (target.protocol === "https:" ? 443 : 80));
  if ((env.DENIED_PORTS ?? "25").split(",").map(Number).includes(port)) return error(env, origin, 403, "denied", `port ${port} is blocked`);
  const allowPrivate = env.ALLOW_PRIVATE === "1";
  const host = target.hostname.replace(/^\[|\]$/g, "");
  if (!allowPrivate) {
    if (isIp(host) ? isNonPublic(host) : (await resolvePublic(host).catch(() => [])).length === 0) {
      return error(env, origin, 403, "denied", `${host} is private, reserved or does not resolve`);
    }
  }
  const headers = new Headers();
  for (const pair of list) {
    if (!Array.isArray(pair) || pair.length !== 2) continue;
    const [n, v] = pair.map(String);
    if (HOP.has(n.toLowerCase())) continue;
    try {
      headers.append(n, v);
    } catch {
      // invalid header from the guest
    }
  }
  if (!headers.has("content-type") && request.headers.get("Content-Type")) headers.set("Content-Type", request.headers.get("Content-Type"));
  const follow = (request.headers.get("X-Webpod-Redirect") ?? "manual").toLowerCase() === "follow";
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const started = Date.now();
  let resp;
  try {
    resp = await fetch(target.href, { method: request.method, headers, body: hasBody ? request.body : undefined, redirect: follow ? "follow" : "manual" });
  } catch (e) {
    console.log(JSON.stringify({ ts: Math.floor(Date.now() / 1000), tenant, method: request.method, url, result: "upstream", ms: Date.now() - started }));
    return error(env, origin, 502, "upstream", String(e?.message ?? e));
  }
  const lines = [];
  for (const [n, v] of resp.headers) if (n !== "set-cookie") lines.push([n, v]);
  for (const c of resp.headers.getSetCookie?.() ?? []) lines.push(["set-cookie", c]);
  const encoded = JSON.stringify(lines);
  if (encoded.length > MAX_HEADER_LIST) return error(env, origin, 502, "response-headers-too-large", "the target's response headers exceed 32 KiB");
  const h = corsHeaders(env, origin);
  h.set("X-Webpod-Status", String(resp.status));
  h.set("X-Webpod-Status-Text", resp.statusText);
  h.set("X-Webpod-Response-Headers", encoded);
  if (follow && resp.redirected) h.set("X-Webpod-Final-Url", resp.url);
  // The Workers runtime decodes gzip/br/deflate response bodies: tell the client so it drops the
  // stale Content-Encoding / Content-Length (docs/design/cors-proxy-protocol.md §2).
  if (resp.headers.has("content-encoding")) h.set("X-Webpod-Body-Decoded", "1");
  h.set("Content-Type", "application/octet-stream");
  h.set("Cache-Control", "no-store");
  console.log(JSON.stringify({ ts: Math.floor(Date.now() / 1000), tenant, method: request.method, url, result: resp.status, ms: Date.now() - started }));
  return new Response(resp.body, { status: 200, headers: h });
}
