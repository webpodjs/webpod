//! Relay tokens: JWT (RFC 7519) with HS256 or EdDSA (Ed25519), docs/design/relay-protocol.md §4.

use ring::{hmac, signature};
use serde::{Deserialize, Serialize};

/// Audience every relay token must carry.
pub const AUDIENCE: &str = "webpod-relay";

/// How the relay verifies tokens.
#[derive(Clone)]
pub enum Verifier {
    Hs256(hmac::Key),
    EdDsa(Vec<u8>),
}

impl Verifier {
    pub fn hs256(secret: &[u8]) -> Self {
        Verifier::Hs256(hmac::Key::new(hmac::HMAC_SHA256, secret))
    }

    /// Raw 32-byte Ed25519 public key.
    pub fn ed25519(public_key: &[u8]) -> Self {
        Verifier::EdDsa(public_key.to_vec())
    }
}

/// Claims understood by the relay.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Claims {
    /// Tenant id (quotas, logs).
    pub sub: String,
    pub aud: String,
    /// Expiry, seconds since the epoch.
    pub exp: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nbf: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub iat: Option<u64>,
    /// Destination patterns (`host:port`), see webpod_relay_proto::policy::AllowRule.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allow: Vec<String>,
    /// Max concurrent streams.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub streams: Option<u32>,
    /// Rate limit, bytes per second (each direction).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bps: Option<u64>,
    /// Total byte budget for the session.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bytes: Option<u64>,
    /// `false` forbids UDP.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub udp: Option<bool>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum AuthError {
    Malformed,
    BadSignature,
    UnsupportedAlg,
    Expired,
    NotYetValid,
    WrongAudience,
    LifetimeTooLong,
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            AuthError::Malformed => "malformed token",
            AuthError::BadSignature => "bad signature",
            AuthError::UnsupportedAlg => "unsupported algorithm",
            AuthError::Expired => "token expired",
            AuthError::NotYetValid => "token not yet valid",
            AuthError::WrongAudience => "wrong audience",
            AuthError::LifetimeTooLong => "token lifetime exceeds the relay's maximum",
        })
    }
}

#[derive(Deserialize)]
struct Header {
    alg: String,
}

pub(crate) fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            b'=' => break,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

pub(crate) fn b64url_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        if c.len() > 1 {
            out.push(T[(n >> 6) as usize & 63] as char);
        }
        if c.len() > 2 {
            out.push(T[n as usize & 63] as char);
        }
    }
    out
}

/// Verify a relay token (audience [`AUDIENCE`]) at time `now` (seconds since the epoch).
/// `max_lifetime` bounds `exp - now`.
pub fn verify(
    token: &str,
    verifier: &Verifier,
    now: u64,
    max_lifetime: u64,
) -> Result<Claims, AuthError> {
    verify_for(token, verifier, AUDIENCE, now, max_lifetime)
}

/// Like [`verify`] for another audience (the CORS proxy uses `"webpod-cors-proxy"`).
pub fn verify_for(
    token: &str,
    verifier: &Verifier,
    audience: &str,
    now: u64,
    max_lifetime: u64,
) -> Result<Claims, AuthError> {
    let mut parts = token.split('.');
    let (Some(h), Some(p), Some(s), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(AuthError::Malformed);
    };
    let header: Header = serde_json::from_slice(&b64url_decode(h).ok_or(AuthError::Malformed)?)
        .map_err(|_| AuthError::Malformed)?;
    let sig = b64url_decode(s).ok_or(AuthError::Malformed)?;
    let signed = &token.as_bytes()[..h.len() + 1 + p.len()];
    match (header.alg.as_str(), verifier) {
        ("HS256", Verifier::Hs256(key)) => {
            hmac::verify(key, signed, &sig).map_err(|_| AuthError::BadSignature)?
        }
        ("EdDSA", Verifier::EdDsa(pk)) => {
            signature::UnparsedPublicKey::new(&signature::ED25519, pk)
                .verify(signed, &sig)
                .map_err(|_| AuthError::BadSignature)?
        }
        _ => return Err(AuthError::UnsupportedAlg),
    }
    let claims: Claims = serde_json::from_slice(&b64url_decode(p).ok_or(AuthError::Malformed)?)
        .map_err(|_| AuthError::Malformed)?;
    if claims.aud != audience {
        return Err(AuthError::WrongAudience);
    }
    if claims.exp <= now {
        return Err(AuthError::Expired);
    }
    if claims.nbf.is_some_and(|nbf| nbf > now + 60) {
        return Err(AuthError::NotYetValid);
    }
    if claims.exp - now > max_lifetime {
        return Err(AuthError::LifetimeTooLong);
    }
    Ok(claims)
}

/// Issue an HS256 token (for application backends and tests).
pub fn sign_hs256(claims: &Claims, secret: &[u8]) -> String {
    let header = b64url_encode(br#"{"alg":"HS256","typ":"JWT"}"#);
    let payload = b64url_encode(&serde_json::to_vec(claims).expect("claims serialize"));
    let signed = format!("{header}.{payload}");
    let key = hmac::Key::new(hmac::HMAC_SHA256, secret);
    let sig = hmac::sign(&key, signed.as_bytes());
    format!("{signed}.{}", b64url_encode(sig.as_ref()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claims(exp: u64) -> Claims {
        Claims {
            sub: "tenant-a".into(),
            aud: AUDIENCE.into(),
            exp,
            ..Claims::default()
        }
    }

    #[test]
    fn hs256_round_trip_and_failures() {
        let v = Verifier::hs256(b"secret");
        let t = sign_hs256(&claims(1_000 + 600), b"secret");
        assert_eq!(verify(&t, &v, 1_000, 3600).unwrap().sub, "tenant-a");
        assert_eq!(verify(&t, &v, 2_000, 3600), Err(AuthError::Expired));
        assert_eq!(verify(&t, &v, 1_000, 300), Err(AuthError::LifetimeTooLong));
        let other = sign_hs256(&claims(1_600), b"other");
        assert_eq!(
            verify(&other, &v, 1_000, 3600),
            Err(AuthError::BadSignature)
        );
        let mut c = claims(1_600);
        c.aud = "something".into();
        assert_eq!(
            verify(&sign_hs256(&c, b"secret"), &v, 1_000, 3600),
            Err(AuthError::WrongAudience)
        );
        assert_eq!(verify("a.b", &v, 1_000, 3600), Err(AuthError::Malformed));
        let ed = Verifier::ed25519(&[0u8; 32]);
        assert_eq!(verify(&t, &ed, 1_000, 3600), Err(AuthError::UnsupportedAlg));
    }

    #[test]
    fn eddsa_tokens() {
        use ring::signature::KeyPair;
        let rng = ring::rand::SystemRandom::new();
        let pkcs8 = signature::Ed25519KeyPair::generate_pkcs8(&rng).unwrap();
        let kp = signature::Ed25519KeyPair::from_pkcs8(pkcs8.as_ref()).unwrap();
        let header = b64url_encode(br#"{"alg":"EdDSA"}"#);
        let payload = b64url_encode(&serde_json::to_vec(&claims(1_600)).unwrap());
        let signed = format!("{header}.{payload}");
        let token = format!(
            "{signed}.{}",
            b64url_encode(kp.sign(signed.as_bytes()).as_ref())
        );
        let v = Verifier::ed25519(kp.public_key().as_ref());
        assert!(verify(&token, &v, 1_000, 3600).is_ok());
    }
}
