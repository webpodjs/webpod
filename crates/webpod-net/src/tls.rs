//! TLS interception: a per-pod root CA and on-the-fly leaf certificates, so HTTPS from the guest
//! can be terminated in the gateway and proxied at the HTTP level.
//!
//! The CA certificate must be appended to the guest's trust stores (system bundle,
//! `NODE_EXTRA_CA_CERTS`, certifi, Java cacerts,...); see §5.3.4.
//! The CA private key never leaves the stack except through [`PodCa::export_pem`], which the
//! host uses to persist it (OPFS) so the fingerprint is stable across restarts.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rcgen::{
    BasicConstraints, CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, IsCa,
    Issuer, KeyPair, KeyUsagePurpose, SerialNumber,
};
use ring::rand::{SecureRandom, SystemRandom};
use rustls::crypto::CryptoProvider;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer, UnixTime};
use rustls::server::{ClientHello, ResolvesServerCert, ServerConfig, ServerConnection};
use rustls::sign::{CertifiedKey, SigningKey};
use rustls::time_provider::TimeProvider;
use time::OffsetDateTime;

const DAY: i64 = 86_400;
const CA_KEY_LABEL: &str = "PRIVATE KEY";
const CA_CERT_LABEL: &str = "CERTIFICATE";

#[derive(Debug)]
pub struct TlsError(pub String);

impl fmt::Display for TlsError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TlsError {}

fn err(e: impl fmt::Display) -> TlsError {
    TlsError(e.to_string())
}

/// Wall clock shared by certificate issuance and rustls. On `wasm32-unknown-unknown` there is
/// no system clock, so the host must set it ([`crate::NetStack::set_unix_time`]).
#[derive(Clone, Debug, Default)]
pub struct Clock(Arc<AtomicU64>);

impl Clock {
    pub fn set_unix_time(&self, secs: u64) {
        self.0.store(secs, Ordering::Relaxed);
    }

    pub fn unix_time(&self) -> Option<u64> {
        match self.0.load(Ordering::Relaxed) {
            0 => system_time(),
            t => Some(t),
        }
    }
}

#[cfg(not(all(target_arch = "wasm32", target_os = "unknown")))]
fn system_time() -> Option<u64> {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_secs())
}

#[cfg(all(target_arch = "wasm32", target_os = "unknown"))]
fn system_time() -> Option<u64> {
    None
}

impl TimeProvider for Clock {
    fn current_time(&self) -> Option<UnixTime> {
        self.unix_time()
            .map(|s| UnixTime::since_unix_epoch(core::time::Duration::from_secs(s)))
    }
}

fn ca_params() -> CertificateParams {
    let mut params = CertificateParams::default();
    let mut dn = DistinguishedName::new();
    dn.push(DnType::OrganizationName, "webpod");
    dn.push(DnType::CommonName, "webpod Pod CA");
    params.distinguished_name = dn;
    params.is_ca = IsCa::Ca(BasicConstraints::Constrained(0));
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    params
}

fn datetime(secs: i64) -> Result<OffsetDateTime, TlsError> {
    OffsetDateTime::from_unix_timestamp(secs).map_err(err)
}

fn random_serial(rng: &SystemRandom) -> Result<SerialNumber, TlsError> {
    let mut b = [0u8; 16];
    rng.fill(&mut b).map_err(|_| err("no randomness"))?;
    b[0] &= 0x7f;
    Ok(SerialNumber::from(b.to_vec()))
}

/// The pod's root certificate authority.
pub struct PodCa {
    issuer: Issuer<'static, KeyPair>,
    cert_der: CertificateDer<'static>,
    cert_pem: String,
}

impl fmt::Debug for PodCa {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("PodCa").finish_non_exhaustive()
    }
}

impl PodCa {
    /// Generate a new CA valid for ten years from `now_unix`.
    pub fn generate(now_unix: u64) -> Result<Self, TlsError> {
        let key = KeyPair::generate().map_err(err)?;
        let mut params = ca_params();
        let now = now_unix as i64;
        params.not_before = datetime(now - DAY)?;
        params.not_after = datetime(now + 3650 * DAY)?;
        params.serial_number = Some(random_serial(&SystemRandom::new())?);
        let cert = params.self_signed(&key).map_err(err)?;
        Ok(Self {
            cert_pem: cert.pem(),
            cert_der: cert.der().clone(),
            issuer: Issuer::new(ca_params(), key),
        })
    }

    /// Restore a CA saved with [`Self::export_pem`].
    pub fn import_pem(bundle: &str) -> Result<Self, TlsError> {
        let mut cert = None;
        let mut key = None;
        for block in pem_blocks(bundle) {
            match block.0.as_str() {
                CA_CERT_LABEL => cert = Some(block.1),
                CA_KEY_LABEL => key = Some(block.1),
                _ => {}
            }
        }
        let cert = cert.ok_or_else(|| err("bundle has no certificate"))?;
        let key = key.ok_or_else(|| err("bundle has no private key"))?;
        let key = KeyPair::from_pem(&key).map_err(err)?;
        let cert_der = pem_to_der(&cert)?;
        Ok(Self {
            cert_pem: cert,
            cert_der,
            // The issuer only needs the subject DN (fixed for every pod CA) and the key.
            issuer: Issuer::new(ca_params(), key),
        })
    }

    /// Certificate and private key as a PEM bundle, for persistence by the host.
    pub fn export_pem(&self) -> String {
        format!("{}{}", self.cert_pem, self.issuer.key().serialize_pem())
    }

    /// The CA certificate (PEM) to install in the guest trust stores.
    pub fn cert_pem(&self) -> &str {
        &self.cert_pem
    }

    pub fn cert_der(&self) -> &CertificateDer<'static> {
        &self.cert_der
    }
}

fn pem_blocks(s: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut cur: Option<(String, String)> = None;
    for line in s.lines() {
        let line = line.trim();
        if let Some(label) = line
            .strip_prefix("-----BEGIN ")
            .and_then(|l| l.strip_suffix("-----"))
        {
            cur = Some((label.to_string(), format!("{line}\n")));
        } else if let Some((label, mut text)) = cur.take() {
            text.push_str(line);
            text.push('\n');
            if line.starts_with("-----END ") {
                out.push((label, text));
            } else {
                cur = Some((label, text));
            }
        }
    }
    out
}

fn pem_to_der(pem: &str) -> Result<CertificateDer<'static>, TlsError> {
    let body: String = pem
        .lines()
        .filter(|l| !l.starts_with("-----"))
        .map(str::trim)
        .collect();
    Ok(CertificateDer::from(base64_decode(&body)?))
}

fn base64_decode(s: &str) -> Result<Vec<u8>, TlsError> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc = 0u32;
    let mut bits = 0;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => return Err(err("invalid base64 in PEM")),
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Ok(out)
}

/// Issues and caches leaf certificates signed by the pod CA.
struct LeafIssuer {
    ca: PodCa,
    leaf_key: KeyPair,
    leaf_signer: Arc<dyn SigningKey>,
    cache: Mutex<HashMap<String, Arc<CertifiedKey>>>,
    clock: Clock,
    rng: SystemRandom,
}

impl fmt::Debug for LeafIssuer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("LeafIssuer").finish_non_exhaustive()
    }
}

impl LeafIssuer {
    fn certified_key(&self, host: &str) -> Option<Arc<CertifiedKey>> {
        let host = host.trim_end_matches('.').to_ascii_lowercase();
        let mut cache = self.cache.lock().ok()?;
        if let Some(k) = cache.get(&host) {
            return Some(k.clone());
        }
        match self.issue(&host) {
            Ok(k) => {
                let k = Arc::new(k);
                cache.insert(host, k.clone());
                Some(k)
            }
            Err(e) => {
                log::warn!("tls: cannot issue certificate for {host}: {e}");
                None
            }
        }
    }

    fn issue(&self, host: &str) -> Result<CertifiedKey, TlsError> {
        let now = self
            .clock
            .unix_time()
            .ok_or_else(|| err("wall clock not set"))? as i64;
        let mut params = CertificateParams::new(vec![host.to_string()]).map_err(err)?;
        let mut dn = DistinguishedName::new();
        dn.push(DnType::CommonName, host);
        params.distinguished_name = dn;
        params.not_before = datetime(now - DAY)?;
        params.not_after = datetime(now + 397 * DAY)?;
        params.serial_number = Some(random_serial(&self.rng)?);
        params.key_usages = vec![KeyUsagePurpose::DigitalSignature];
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
        params.use_authority_key_identifier_extension = true;
        let cert = params
            .signed_by(&self.leaf_key, &self.ca.issuer)
            .map_err(err)?;
        Ok(CertifiedKey::new(
            vec![cert.der().clone(), self.ca.cert_der.clone()],
            self.leaf_signer.clone(),
        ))
    }
}

#[derive(Debug)]
struct Resolver {
    issuer: Arc<LeafIssuer>,
    /// Name to use when the client sends no SNI (connections to IP literals).
    fallback: Option<String>,
}

impl ResolvesServerCert for Resolver {
    fn resolve(&self, hello: ClientHello<'_>) -> Option<Arc<CertifiedKey>> {
        let name = hello.server_name().or(self.fallback.as_deref())?;
        self.issuer.certified_key(name)
    }
}

/// Terminates intercepted TLS connections.
pub struct TlsInterceptor {
    issuer: Arc<LeafIssuer>,
    provider: Arc<CryptoProvider>,
    sni_config: Arc<ServerConfig>,
    fallback_configs: Mutex<HashMap<String, Arc<ServerConfig>>>,
}

impl fmt::Debug for TlsInterceptor {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TlsInterceptor").finish_non_exhaustive()
    }
}

impl TlsInterceptor {
    pub fn new(ca: PodCa, clock: Clock) -> Result<Self, TlsError> {
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let leaf_key = KeyPair::generate().map_err(err)?;
        let leaf_signer = provider
            .key_provider
            .load_private_key(PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(
                leaf_key.serialize_der(),
            )))
            .map_err(err)?;
        let issuer = Arc::new(LeafIssuer {
            ca,
            leaf_key,
            leaf_signer,
            cache: Mutex::new(HashMap::new()),
            clock,
            rng: SystemRandom::new(),
        });
        let sni_config = server_config(&provider, &issuer, None)?;
        Ok(Self {
            issuer,
            provider,
            sni_config,
            fallback_configs: Mutex::new(HashMap::new()),
        })
    }

    pub fn ca(&self) -> &PodCa {
        &self.issuer.ca
    }

    pub fn clock(&self) -> &Clock {
        &self.issuer.clock
    }

    /// A server connection for a guest connection; `fallback_host` names the certificate when
    /// the ClientHello carries no SNI.
    pub(crate) fn accept(
        &self,
        has_sni: bool,
        fallback_host: &str,
    ) -> Result<ServerConnection, TlsError> {
        let config = if has_sni {
            self.sni_config.clone()
        } else {
            let mut map = self
                .fallback_configs
                .lock()
                .map_err(|_| err("poisoned lock"))?;
            match map.get(fallback_host) {
                Some(c) => c.clone(),
                None => {
                    let c = server_config(
                        &self.provider,
                        &self.issuer,
                        Some(fallback_host.to_string()),
                    )?;
                    map.insert(fallback_host.to_string(), c.clone());
                    c
                }
            }
        };
        let mut conn = ServerConnection::new(config).map_err(err)?;
        conn.set_buffer_limit(None);
        Ok(conn)
    }
}

fn server_config(
    provider: &Arc<CryptoProvider>,
    issuer: &Arc<LeafIssuer>,
    fallback: Option<String>,
) -> Result<Arc<ServerConfig>, TlsError> {
    let mut config =
        ServerConfig::builder_with_details(provider.clone(), Arc::new(issuer.clock.clone()))
            .with_safe_default_protocol_versions()
            .map_err(err)?
            .with_no_client_auth()
            .with_cert_resolver(Arc::new(Resolver {
                issuer: issuer.clone(),
                fallback,
            }));
    // HTTP/2 to the guest is not implemented yet; clients fall back to HTTP/1.1.
    config.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(Arc::new(config))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ca_round_trips_through_pem() {
        let ca = PodCa::generate(1_800_000_000).unwrap();
        let bundle = ca.export_pem();
        assert!(bundle.contains("BEGIN CERTIFICATE") && bundle.contains("BEGIN PRIVATE KEY"));
        let back = PodCa::import_pem(&bundle).unwrap();
        assert_eq!(back.cert_der(), ca.cert_der());
        assert_eq!(back.cert_pem(), ca.cert_pem());
        assert!(PodCa::import_pem(ca.cert_pem()).is_err());
    }

    #[test]
    fn leaves_are_cached_per_host() {
        let clock = Clock::default();
        clock.set_unix_time(1_800_000_000);
        let t = TlsInterceptor::new(PodCa::generate(1_800_000_000).unwrap(), clock).unwrap();
        let a = t.issuer.certified_key("Example.com").unwrap();
        let b = t.issuer.certified_key("example.com.").unwrap();
        assert!(Arc::ptr_eq(&a, &b));
        let c = t.issuer.certified_key("10.0.0.1").unwrap();
        assert_eq!(c.cert.len(), 2);
        assert_eq!(&c.cert[1], t.ca().cert_der());
    }
}
