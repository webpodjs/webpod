// JWT verification (HS256 / EdDSA) for relay and CORS proxy tokens.

function b64urlDecode(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function hex(s) {
  return Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
}

/**
 * Verify `token` for `audience`. Keys come from env: `<PREFIX>_SECRET` (HS256, >= 32 bytes) or
 * `<PREFIX>_ED25519_PUBLIC_KEY` (hex). Returns the claims or throws an Error with the reason.
 */
export async function verifyJwt(token, env, prefix, audience, maxLifetime = 3600) {
  const parts = (token ?? "").split(".");
  if (parts.length !== 3) throw new Error("malformed token");
  let header, claims;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
  } catch {
    throw new Error("malformed token");
  }
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  const sig = b64urlDecode(parts[2]);
  const secret = env[`${prefix}_SECRET`];
  const edKey = env[`${prefix}_ED25519_PUBLIC_KEY`];
  let ok;
  if (header.alg === "HS256" && secret) {
    if (secret.length < 32) throw new Error("server misconfigured: secret shorter than 32 bytes");
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    ok = await crypto.subtle.verify("HMAC", key, sig, signed);
  } else if (header.alg === "EdDSA" && edKey) {
    const key = await crypto.subtle.importKey("raw", hex(edKey), { name: "Ed25519" }, false, ["verify"]);
    ok = await crypto.subtle.verify({ name: "Ed25519" }, key, sig, signed);
  } else {
    throw new Error("unsupported algorithm");
  }
  if (!ok) throw new Error("bad signature");
  const now = Math.floor(Date.now() / 1000);
  if (claims.aud !== audience) throw new Error("wrong audience");
  if (typeof claims.exp !== "number" || claims.exp <= now) throw new Error("token expired");
  if (typeof claims.nbf === "number" && claims.nbf > now + 60) throw new Error("token not yet valid");
  if (claims.exp - now > maxLifetime) throw new Error("token lifetime exceeds the maximum");
  if (typeof claims.sub !== "string") throw new Error("token has no sub");
  return claims;
}
