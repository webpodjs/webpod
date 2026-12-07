//! Reference CORS proxy implementing the webpod CORS proxy protocol.
//!
//! docs/design/cors-proxy-protocol.md: `<METHOD> /v1/fetch` with `X-Webpod-Url`,
//! `X-Webpod-Request-Headers` (JSON) and `X-Webpod-Redirect`; answers `200` with the target's
//! status and every header line in `X-Webpod-Status` / `X-Webpod-Response-Headers` and the body
//! byte for byte (no `Content-Encoding` of its own, so the browser does not decode). Destinations
//! pass the same policy as the relay (non-public addresses refused after resolution, the checked
//! address is the one connected), optional JWT bearer tokens, a body limit and one audit line per
//! request.

use std::convert::Infallible;
use std::future::Future;
use std::net::{IpAddr, SocketAddr};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited, combinators::BoxBody};
use hyper::body::Incoming;
use hyper::header::{HeaderMap, HeaderName, HeaderValue};
use hyper::{Method, Request, Response, StatusCode, Uri};
use hyper_util::client::legacy::Client;
use hyper_util::client::legacy::connect::HttpConnector;
use hyper_util::client::legacy::connect::dns::Name;
use hyper_util::rt::{TokioExecutor, TokioIo};
use tokio::net::TcpListener;
use webpod_relay::Verifier;
use webpod_relay_proto::policy::{Policy, is_non_public};

/// Audience of CORS proxy tokens.
pub const AUDIENCE: &str = "webpod-cors-proxy";
/// Limit on the encoded JSON header lists, both directions.
pub const MAX_HEADER_LIST: usize = 32 * 1024;

type Body = BoxBody<Bytes, Box<dyn std::error::Error + Send + Sync>>;

pub struct Config {
    /// `None`: no token required (development on localhost only).
    pub verifier: Option<Verifier>,
    pub max_token_lifetime: u64,
    pub policy: Policy,
    /// Allowed page origins (`*` for any).
    pub allowed_origins: Vec<String>,
    pub max_body: usize,
    pub timeout: Duration,
    pub max_redirects: usize,
    pub audit: Arc<dyn Fn(&str) + Send + Sync>,
    /// Trusted for upstream TLS besides the web PKI roots: the CA of a TLS-intercepting egress
    /// gateway (corporate networks, sandboxes), or a private CA (`--extra-ca`).
    pub extra_roots: Vec<rustls_pki_types::CertificateDer<'static>>,
}

impl Config {
    pub fn new(verifier: Option<Verifier>) -> Self {
        Self {
            verifier,
            max_token_lifetime: 3600,
            policy: Policy::default(),
            allowed_origins: vec!["*".into()],
            max_body: 256 * 1024 * 1024,
            timeout: Duration::from_secs(60),
            max_redirects: 10,
            audit: Arc::new(|l| println!("{l}")),
            extra_roots: Vec::new(),
        }
    }
}

/// Resolver that drops addresses the policy refuses (DNS rebinding cannot bypass it: the
/// connector only ever sees checked addresses).
#[derive(Clone)]
struct PolicyResolver {
    allow_private: bool,
}

#[derive(Debug)]
struct Denied(String);

impl std::fmt::Display for Denied {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "denied: {}", self.0)
    }
}

impl std::error::Error for Denied {}

impl tower_service::Service<Name> for PolicyResolver {
    type Response = std::vec::IntoIter<SocketAddr>;
    type Error = std::io::Error;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, name: Name) -> Self::Future {
        let allow_private = self.allow_private;
        Box::pin(async move {
            let host = name.as_str().to_string();
            let addrs: Vec<SocketAddr> =
                tokio::net::lookup_host((host.as_str(), 0)).await?.collect();
            let allowed: Vec<SocketAddr> = addrs
                .iter()
                .copied()
                .filter(|a| allow_private || !is_non_public(a.ip()))
                .collect();
            if allowed.is_empty() && !addrs.is_empty() {
                return Err(std::io::Error::other(Denied(format!(
                    "{host} resolves to a private or reserved address"
                ))));
            }
            Ok(allowed.into_iter())
        })
    }
}

type HttpsClient = Client<hyper_rustls::HttpsConnector<HttpConnector<PolicyResolver>>, Body>;

struct Shared {
    config: Config,
    client: HttpsClient,
}

/// Serve the proxy on `listener`.
pub async fn serve(listener: TcpListener, config: Config) -> std::io::Result<()> {
    let mut http = HttpConnector::new_with_resolver(PolicyResolver {
        allow_private: config.policy.allow_private,
    });
    http.enforce_http(false);
    http.set_connect_timeout(Some(Duration::from_secs(10)));
    let mut roots = rustls::RootCertStore {
        roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
    };
    for c in &config.extra_roots {
        roots
            .add(c.clone())
            .map_err(|e| std::io::Error::other(format!("extra CA: {e}")))?;
    }
    let tls = rustls::ClientConfig::builder()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let https = hyper_rustls::HttpsConnectorBuilder::new()
        .with_tls_config(tls)
        .https_or_http()
        .enable_http1()
        .enable_http2()
        .wrap_connector(http);
    let client = Client::builder(TokioExecutor::new()).build(https);
    let shared = Arc::new(Shared { config, client });
    loop {
        let (tcp, peer) = listener.accept().await?;
        let shared = shared.clone();
        tokio::spawn(async move {
            let svc = hyper::service::service_fn(move |req| {
                let shared = shared.clone();
                async move { Ok::<_, Infallible>(handle(req, &shared, peer).await) }
            });
            let _ = hyper_util::server::conn::auto::Builder::new(TokioExecutor::new())
                .serve_connection(TokioIo::new(tcp), svc)
                .await;
        });
    }
}

/// The certificates of a PEM file (`--extra-ca`).
pub fn load_certificates(
    pem: &[u8],
) -> Result<Vec<rustls_pki_types::CertificateDer<'static>>, String> {
    use rustls_pki_types::pem::PemObject;
    let certs = rustls_pki_types::CertificateDer::pem_slice_iter(pem)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| format!("{e:?}"))?;
    if certs.is_empty() {
        return Err("no certificates".into());
    }
    Ok(certs)
}

pub async fn bind(
    addr: SocketAddr,
    config: Config,
) -> std::io::Result<(SocketAddr, tokio::task::JoinHandle<std::io::Result<()>>)> {
    let l = TcpListener::bind(addr).await?;
    let local = l.local_addr()?;
    Ok((local, tokio::spawn(serve(l, config))))
}

fn full(b: impl Into<Bytes>) -> Body {
    Full::new(b.into()).map_err(|e| match e {}).boxed()
}

fn cors(config: &Config, origin: Option<&HeaderValue>, h: &mut HeaderMap) {
    let any = config.allowed_origins.iter().any(|o| o == "*");
    let allow = match origin.and_then(|o| o.to_str().ok()) {
        Some(o) if any || config.allowed_origins.iter().any(|a| a == o) => {
            if any {
                "*".to_string()
            } else {
                o.to_string()
            }
        }
        _ if any => "*".into(),
        _ => return,
    };
    if let Ok(v) = HeaderValue::from_str(&allow) {
        h.insert("access-control-allow-origin", v);
    }
    if !any {
        h.insert("vary", HeaderValue::from_static("Origin"));
    }
    h.insert(
        "access-control-expose-headers",
        HeaderValue::from_static(
            "X-Webpod-Status, X-Webpod-Status-Text, X-Webpod-Response-Headers, X-Webpod-Final-Url, X-Webpod-Proxy-Error, X-Webpod-Body-Decoded",
        ),
    );
}

fn error(
    config: &Config,
    origin: Option<&HeaderValue>,
    status: StatusCode,
    kind: &str,
    msg: &str,
) -> Response<Body> {
    let body = serde_json::json!({ "error": kind, "message": msg }).to_string();
    let mut r = Response::new(full(body));
    *r.status_mut() = status;
    let h = r.headers_mut();
    h.insert("content-type", HeaderValue::from_static("application/json"));
    if let Ok(v) = HeaderValue::from_str(kind) {
        h.insert("x-webpod-proxy-error", v);
    }
    cors(config, origin, h);
    r
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

const HOP_BY_HOP: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-connection",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "host",
];

async fn handle(req: Request<Incoming>, shared: &Shared, peer: SocketAddr) -> Response<Body> {
    let config = &shared.config;
    let origin = req.headers().get("origin").cloned();
    let origin = origin.as_ref();
    if req.uri().path() != "/v1/fetch" {
        return error(
            config,
            origin,
            StatusCode::NOT_FOUND,
            "bad-request",
            "use /v1/fetch",
        );
    }
    if req.method() == Method::OPTIONS {
        let mut r = Response::new(full(Bytes::new()));
        *r.status_mut() = StatusCode::NO_CONTENT;
        let h = r.headers_mut();
        cors(config, origin, h);
        h.insert(
            "access-control-allow-methods",
            HeaderValue::from_static("*"),
        );
        h.insert(
            "access-control-allow-headers",
            HeaderValue::from_static(
                "X-Webpod-Url, X-Webpod-Request-Headers, X-Webpod-Redirect, Authorization, Content-Type",
            ),
        );
        h.insert("access-control-max-age", HeaderValue::from_static("86400"));
        return r;
    }

    // Authentication.
    let mut tenant = String::from("-");
    if let Some(v) = &config.verifier {
        let token = req
            .headers()
            .get("authorization")
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.strip_prefix("Bearer "));
        match token.map(|t| {
            webpod_relay::auth::verify_for(t, v, AUDIENCE, now_secs(), config.max_token_lifetime)
        }) {
            Some(Ok(c)) => tenant = c.sub,
            Some(Err(e)) => {
                return error(
                    config,
                    origin,
                    StatusCode::UNAUTHORIZED,
                    "unauthorized",
                    &e.to_string(),
                );
            }
            None => {
                return error(
                    config,
                    origin,
                    StatusCode::UNAUTHORIZED,
                    "unauthorized",
                    "bearer token required",
                );
            }
        }
    }

    // Target and headers.
    let Some(url) = req
        .headers()
        .get("x-webpod-url")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string)
    else {
        return error(
            config,
            origin,
            StatusCode::BAD_REQUEST,
            "bad-request",
            "X-Webpod-Url is required",
        );
    };
    let Ok(target) = url.parse::<Uri>() else {
        return error(
            config,
            origin,
            StatusCode::BAD_REQUEST,
            "bad-request",
            "X-Webpod-Url is not a URL",
        );
    };
    if !matches!(target.scheme_str(), Some("http" | "https")) || target.host().is_none() {
        return error(
            config,
            origin,
            StatusCode::BAD_REQUEST,
            "bad-request",
            "X-Webpod-Url must be an absolute http(s) URL",
        );
    }
    let list = req
        .headers()
        .get("x-webpod-request-headers")
        .map(|v| v.as_bytes().to_vec())
        .unwrap_or_else(|| b"[]".to_vec());
    if list.len() > MAX_HEADER_LIST {
        return error(
            config,
            origin,
            StatusCode::REQUEST_HEADER_FIELDS_TOO_LARGE,
            "request-headers-too-large",
            "X-Webpod-Request-Headers exceeds 32 KiB",
        );
    }
    let Ok(pairs) = serde_json::from_slice::<Vec<(String, String)>>(&list) else {
        return error(
            config,
            origin,
            StatusCode::BAD_REQUEST,
            "bad-request",
            "X-Webpod-Request-Headers must be a JSON array of [name, value]",
        );
    };
    let follow = req
        .headers()
        .get("x-webpod-redirect")
        .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"follow"));
    let content_type = req.headers().get("content-type").cloned();
    let method = req.method().clone();

    let mut headers = HeaderMap::new();
    for (n, v) in &pairs {
        if HOP_BY_HOP.contains(&n.to_ascii_lowercase().as_str()) {
            continue;
        }
        if let (Ok(n), Ok(v)) = (
            HeaderName::from_bytes(n.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.append(n, v);
        }
    }
    if !headers.contains_key("content-type") {
        if let Some(ct) = content_type {
            headers.insert("content-type", ct);
        }
    }

    let started = Instant::now();
    let body: Body = Limited::new(req.into_body(), config.max_body)
        .map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { e })
        .boxed();
    let has_body = !matches!(method, Method::GET | Method::HEAD);
    let mut body = Some(body);
    let mut current = target;
    let mut cur_method = method.clone();
    let mut redirects = 0;
    let result = loop {
        if let Err(msg) = check_target(&config.policy, &current) {
            break Err((StatusCode::FORBIDDEN, "denied", msg));
        }
        let mut up = Request::builder()
            .method(cur_method.clone())
            .uri(current.clone());
        *up.headers_mut().expect("builder") = headers.clone();
        let b = body.take().unwrap_or_else(|| full(Bytes::new()));
        let up = match up.body(b) {
            Ok(r) => r,
            Err(e) => break Err((StatusCode::BAD_REQUEST, "bad-request", e.to_string())),
        };
        let resp = match tokio::time::timeout(config.timeout, shared.client.request(up)).await {
            Err(_) => {
                break Err((
                    StatusCode::GATEWAY_TIMEOUT,
                    "timeout",
                    "upstream timed out".into(),
                ));
            }
            Ok(Err(e)) => {
                let denied = std::error::Error::source(&e)
                    .map(|s| format!("{s:?}"))
                    .unwrap_or_default()
                    .contains("Denied");
                if denied {
                    break Err((
                        StatusCode::FORBIDDEN,
                        "denied",
                        format!(
                            "{}: private or reserved address",
                            current.host().unwrap_or("")
                        ),
                    ));
                }
                let msg = error_chain(&e);
                if msg.contains("too large") || msg.contains("too many headers") {
                    break Err((StatusCode::BAD_GATEWAY, "response-headers-too-large", msg));
                }
                break Err((StatusCode::BAD_GATEWAY, "upstream", msg));
            }
            Ok(Ok(r)) => r,
        };
        let status = resp.status();
        if follow
            && status.is_redirection()
            && (!has_body || matches!(status.as_u16(), 301..=303))
            && redirects < config.max_redirects
        {
            if let Some(next) = resp
                .headers()
                .get("location")
                .and_then(|l| l.to_str().ok())
                .and_then(|l| resolve_location(&current, l))
            {
                redirects += 1;
                current = next;
                // 303, and 301/302 after a POST, continue as GET without a body.
                if status.as_u16() == 303 || (status.as_u16() != 307 && cur_method == Method::POST)
                {
                    cur_method = Method::GET;
                    headers.remove("content-type");
                }
                continue;
            }
        }
        break Ok((resp, current.clone()));
    };

    let audit = |status: &str, bytes: &str| {
        let line = serde_json::json!({
            "ts": now_secs(),
            "tenant": tenant,
            "peer": peer.ip().to_string(),
            "method": method.as_str(),
            "url": url,
            "result": status,
            "ms": started.elapsed().as_millis() as u64,
            "length": bytes,
        })
        .to_string();
        (config.audit)(&line);
    };
    match result {
        Err((status, kind, msg)) => {
            audit(kind, "");
            error(config, origin, status, kind, &msg)
        }
        Ok((resp, final_url)) => {
            let (parts, body) = resp.into_parts();
            let mut list = Vec::with_capacity(parts.headers.len());
            for (n, v) in parts.headers.iter() {
                list.push((
                    n.as_str().to_string(),
                    String::from_utf8_lossy(v.as_bytes()).into_owned(),
                ));
            }
            let encoded = serde_json::to_string(&list).unwrap_or_else(|_| "[]".into());
            if encoded.len() > MAX_HEADER_LIST {
                audit("response-headers-too-large", "");
                return error(
                    config,
                    origin,
                    StatusCode::BAD_GATEWAY,
                    "response-headers-too-large",
                    "the target's response headers exceed 32 KiB",
                );
            }
            audit(
                parts.status.as_str(),
                parts
                    .headers
                    .get("content-length")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or(""),
            );
            let mut r = Response::new(
                body.map_err(|e| -> Box<dyn std::error::Error + Send + Sync> { Box::new(e) })
                    .boxed(),
            );
            let h = r.headers_mut();
            cors(config, origin, h);
            h.insert("x-webpod-status", HeaderValue::from(parts.status.as_u16()));
            if let Ok(v) = HeaderValue::from_str(parts.status.canonical_reason().unwrap_or("")) {
                h.insert("x-webpod-status-text", v);
            }
            if let Ok(v) = HeaderValue::from_str(&encoded) {
                h.insert("x-webpod-response-headers", v);
            }
            if redirects > 0 {
                if let Ok(v) = HeaderValue::from_str(&final_url.to_string()) {
                    h.insert("x-webpod-final-url", v);
                }
            }
            if let Some(cl) = parts.headers.get("content-length") {
                h.insert("content-length", cl.clone());
            }
            h.insert(
                "content-type",
                HeaderValue::from_static("application/octet-stream"),
            );
            h.insert("cache-control", HeaderValue::from_static("no-store"));
            r
        }
    }
}

fn error_chain(e: &dyn std::error::Error) -> String {
    let mut s = e.to_string();
    let mut cur = e.source();
    while let Some(c) = cur {
        s.push_str(": ");
        s.push_str(&c.to_string());
        cur = c.source();
    }
    s
}

/// IP-literal targets bypass the resolver: check them (and the port) here.
fn check_target(policy: &Policy, uri: &Uri) -> Result<(), String> {
    let port = uri
        .port_u16()
        .unwrap_or(if uri.scheme_str() == Some("https") {
            443
        } else {
            80
        });
    policy
        .check_port(port)
        .map_err(|_| format!("port {port} is blocked"))?;
    let host = uri
        .host()
        .unwrap_or("")
        .trim_start_matches('[')
        .trim_end_matches(']');
    if let Ok(ip) = host.parse::<IpAddr>() {
        if !policy.allow_private && is_non_public(ip) {
            return Err(format!("{host} is a private or reserved address"));
        }
    }
    Ok(())
}

fn resolve_location(base: &Uri, location: &str) -> Option<Uri> {
    if let Ok(u) = location.parse::<Uri>() {
        if u.scheme().is_some() {
            return Some(u);
        }
    }
    let scheme = base.scheme_str()?;
    let authority = base.authority()?.as_str();
    let path = if location.starts_with('/') {
        location.to_string()
    } else {
        let dir = base.path().rsplit_once('/').map_or("", |(d, _)| d);
        format!("{dir}/{location}")
    };
    format!("{scheme}://{authority}{path}").parse().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    const CA: &str = "-----BEGIN CERTIFICATE-----
MIIBhjCCAS2gAwIBAgIUf6AQR5xp11CbfneJJgylQuVeNkwwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOd2VicG9kIHRlc3QgQ0EwHhcNMjYxMTI5MTgyNTA0WhcNMzYx
MTI2MTgyNTA0WjAZMRcwFQYDVQQDDA53ZWJwb2QgdGVzdCBDQTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABBsRBJvH0+dJbg+qSlMa1GsxokcOXbf6qpad7T5bIGlp
YelrwHFITIufFU4TMGThbQKRvgEphRQ8nY2Zv/gyZ4ejUzBRMB0GA1UdDgQWBBTj
Ir+ts41fUoADzEVXfSP8UxFN4jAfBgNVHSMEGDAWgBTjIr+ts41fUoADzEVXfSP8
UxFN4jAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0cAMEQCIBcosXc8A0uT
eAuQM9OUJ5ybEKKb3y1XQHfyOtvQ1a3IAiB/RXCoFkBMXgmpND5QMIREAm8maw0E
oROIf+SPhdGv+g==
-----END CERTIFICATE-----
";

    #[test]
    fn extra_ca_files() {
        let two = format!("{CA}{CA}");
        assert_eq!(load_certificates(two.as_bytes()).unwrap().len(), 2);
        assert!(load_certificates(b"not a certificate").is_err());
        let mut roots = rustls::RootCertStore::empty();
        roots
            .add(load_certificates(CA.as_bytes()).unwrap().remove(0))
            .unwrap();
        assert_eq!(roots.len(), 1);
    }
}
