use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use webpod_cors_proxy::{AUDIENCE, Config};
use webpod_relay::{Claims, Verifier, sign_hs256};

const SECRET: &[u8] = b"0123456789abcdef0123456789abcdef";

struct Resp {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Resp {
    fn header(&self, n: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(n))
            .map(|(_, v)| v.as_str())
    }
    fn target_headers(&self) -> Vec<(String, String)> {
        serde_json::from_str(self.header("x-webpod-response-headers").unwrap()).unwrap()
    }
}

/// A minimal origin: echoes request headers as JSON on /headers, and a few canned responses.
async fn origin() -> SocketAddr {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let mut buf = Vec::new();
                let mut tmp = [0u8; 4096];
                let (head_len, headers, path, len) = loop {
                    let n = s.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                    let mut h = [httparse::EMPTY_HEADER; 64];
                    let mut r = httparse::Request::new(&mut h);
                    if let Ok(httparse::Status::Complete(n)) = r.parse(&buf) {
                        let headers: Vec<(String, String)> = r
                            .headers
                            .iter()
                            .map(|h| {
                                (
                                    h.name.to_ascii_lowercase(),
                                    String::from_utf8_lossy(h.value).into(),
                                )
                            })
                            .collect();
                        let len = headers
                            .iter()
                            .find(|(k, _)| k == "content-length")
                            .map_or(0, |(_, v)| v.parse().unwrap());
                        break (n, headers, r.path.unwrap().to_string(), len);
                    }
                };
                while buf.len() < head_len + len {
                    let n = s.read(&mut tmp).await.unwrap_or(0);
                    if n == 0 {
                        break;
                    }
                    buf.extend_from_slice(&tmp[..n]);
                }
                let body = buf[head_len..].to_vec();
                let resp: Vec<u8> = match path.as_str() {
                    "/headers" => {
                        let j = serde_json::to_string(&headers).unwrap();
                        format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{j}", j.len()).into_bytes()
                    }
                    "/missing" => b"HTTP/1.1 404 Not Found\r\nSet-Cookie: a=1; Path=/\r\nSet-Cookie: b=2\r\nContent-Length: 4\r\nConnection: close\r\n\r\nnope".to_vec(),
                    "/redirect" => b"HTTP/1.1 302 Found\r\nLocation: /headers\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_vec(),
                    "/gzip" => {
                        let mut r = b"HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: 6\r\nConnection: close\r\n\r\n".to_vec();
                        r.extend_from_slice(&[0x1f, 0x8b, 8, 0, 1, 2]);
                        r
                    }
                    "/upload" => {
                        let mut r = format!("HTTP/1.1 201 Created\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
                        r.extend_from_slice(&body);
                        r
                    }
                    "/huge-headers" => {
                        let mut r = b"HTTP/1.1 200 OK\r\n".to_vec();
                        for i in 0..40 {
                            r.extend(format!("Set-Cookie: c{i}={}\r\n", "x".repeat(1000)).bytes());
                        }
                        r.extend_from_slice(b"Content-Length: 0\r\nConnection: close\r\n\r\n");
                        r
                    }
                    _ => b"HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\n\r\n".to_vec(),
                };
                let _ = s.write_all(&resp).await;
                let _ = s.shutdown().await;
            });
        }
    });
    addr
}

async fn proxy(f: impl FnOnce(&mut Config)) -> SocketAddr {
    let mut c = Config::new(None);
    c.policy.allow_private = true;
    c.audit = Arc::new(|_| {});
    f(&mut c);
    webpod_cors_proxy::bind("127.0.0.1:0".parse().unwrap(), c)
        .await
        .unwrap()
        .0
}

async fn call(proxy: SocketAddr, method: &str, headers: &[(&str, &str)], body: &[u8]) -> Resp {
    let mut s = TcpStream::connect(proxy).await.unwrap();
    let mut req = format!(
        "{method} /v1/fetch HTTP/1.1\r\nHost: proxy\r\nConnection: close\r\nContent-Length: {}\r\n",
        body.len()
    );
    for (n, v) in headers {
        req.push_str(&format!("{n}: {v}\r\n"));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).await.unwrap();
    s.write_all(body).await.unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    let mut h = [httparse::EMPTY_HEADER; 64];
    let mut r = httparse::Response::new(&mut h);
    let n = match r.parse(&buf).unwrap() {
        httparse::Status::Complete(n) => n,
        _ => panic!("incomplete response"),
    };
    let headers: Vec<(String, String)> = r
        .headers
        .iter()
        .map(|h| (h.name.to_string(), String::from_utf8_lossy(h.value).into()))
        .collect();
    let mut body = buf[n..].to_vec();
    let chunked = headers
        .iter()
        .any(|(k, v)| k.eq_ignore_ascii_case("transfer-encoding") && v.contains("chunked"));
    if chunked {
        let mut out = Vec::new();
        let mut rest = &body[..];
        loop {
            let line_end = rest.windows(2).position(|w| w == b"\r\n").unwrap();
            let size =
                usize::from_str_radix(std::str::from_utf8(&rest[..line_end]).unwrap().trim(), 16)
                    .unwrap();
            rest = &rest[line_end + 2..];
            if size == 0 {
                break;
            }
            out.extend_from_slice(&rest[..size]);
            rest = &rest[size + 2..];
        }
        body = out;
    }
    Resp {
        status: r.code.unwrap(),
        headers,
        body,
    }
}

#[tokio::test]
async fn smuggles_forbidden_headers_and_wraps_status() {
    let o = origin().await;
    let p = proxy(|_| {}).await;
    let url = format!("http://{o}/headers");
    let list = r#"[["cookie","session=abc"],["user-agent","pip/24.0"],["referer","https://pypi.org/"],["origin","https://pypi.org"],["host","evil"],["connection","close"]]"#;
    let r = call(
        p,
        "GET",
        &[
            ("X-Webpod-Url", &url),
            ("X-Webpod-Request-Headers", list),
            ("Origin", "https://app.test"),
        ],
        b"",
    )
    .await;
    assert_eq!(r.status, 200);
    assert_eq!(r.header("x-webpod-status"), Some("200"));
    assert_eq!(r.header("access-control-allow-origin"), Some("*"));
    assert!(
        r.header("access-control-expose-headers")
            .unwrap()
            .contains("X-Webpod-Response-Headers")
    );
    let seen: Vec<(String, String)> = serde_json::from_slice(&r.body).unwrap();
    let get = |k: &str| seen.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
    assert_eq!(get("cookie"), Some("session=abc"));
    assert_eq!(get("user-agent"), Some("pip/24.0"));
    assert_eq!(get("referer"), Some("https://pypi.org/"));
    assert_eq!(get("origin"), Some("https://pypi.org"));
    assert_eq!(get("host"), Some(&*o.to_string()));
    assert!(
        r.target_headers()
            .iter()
            .any(|(n, v)| n == "content-type" && v == "application/json")
    );
}

#[tokio::test]
async fn statuses_cookies_redirects_and_raw_bodies() {
    let o = origin().await;
    let p = proxy(|_| {}).await;
    let r = call(
        p,
        "GET",
        &[("X-Webpod-Url", &format!("http://{o}/missing"))],
        b"",
    )
    .await;
    assert_eq!((r.status, r.header("x-webpod-status")), (200, Some("404")));
    assert_eq!(r.body, b"nope");
    let cookies: Vec<String> = r
        .target_headers()
        .into_iter()
        .filter(|(n, _)| n == "set-cookie")
        .map(|(_, v)| v)
        .collect();
    assert_eq!(cookies, vec!["a=1; Path=/", "b=2"]);

    let r = call(
        p,
        "GET",
        &[("X-Webpod-Url", &format!("http://{o}/redirect"))],
        b"",
    )
    .await;
    assert_eq!(r.header("x-webpod-status"), Some("302"));
    assert!(
        r.target_headers()
            .iter()
            .any(|(n, v)| n == "location" && v == "/headers")
    );

    let r = call(
        p,
        "GET",
        &[
            ("X-Webpod-Url", &format!("http://{o}/redirect")),
            ("X-Webpod-Redirect", "follow"),
        ],
        b"",
    )
    .await;
    assert_eq!(r.header("x-webpod-status"), Some("200"));
    assert_eq!(
        r.header("x-webpod-final-url"),
        Some(&*format!("http://{o}/headers"))
    );

    let r = call(
        p,
        "GET",
        &[("X-Webpod-Url", &format!("http://{o}/gzip"))],
        b"",
    )
    .await;
    assert_eq!(r.body, [0x1f, 0x8b, 8, 0, 1, 2]);
    assert_eq!(r.header("content-encoding"), None);
    assert!(
        r.target_headers()
            .iter()
            .any(|(n, v)| n == "content-encoding" && v == "gzip")
    );

    let r = call(
        p,
        "POST",
        &[
            ("X-Webpod-Url", &format!("http://{o}/upload")),
            ("Content-Type", "text/plain"),
        ],
        b"hello body",
    )
    .await;
    assert_eq!(r.header("x-webpod-status"), Some("201"));
    assert_eq!(r.body, b"hello body");

    let r = call(
        p,
        "GET",
        &[("X-Webpod-Url", &format!("http://{o}/huge-headers"))],
        b"",
    )
    .await;
    assert_eq!(r.status, 502);
    assert_eq!(
        r.header("x-webpod-proxy-error"),
        Some("response-headers-too-large")
    );

    let r = call(
        p,
        "OPTIONS",
        &[
            ("Origin", "https://app.test"),
            ("Access-Control-Request-Method", "POST"),
        ],
        b"",
    )
    .await;
    assert_eq!(r.status, 204);
    assert!(
        r.header("access-control-allow-headers")
            .unwrap()
            .contains("X-Webpod-Request-Headers")
    );

    let r = call(p, "GET", &[("X-Webpod-Request-Headers", "[]")], b"").await;
    assert_eq!(
        (r.status, r.header("x-webpod-proxy-error")),
        (400, Some("bad-request"))
    );
}

#[tokio::test]
async fn ssrf_policy_and_auth() {
    let o = origin().await;
    let p = proxy(|c| c.policy.allow_private = false).await;
    for url in [
        format!("http://{o}/headers"),
        format!("http://localhost:{}/headers", o.port()),
        "http://169.254.169.254/latest/meta-data".into(),
        "http://[::1]/".into(),
    ] {
        let r = call(p, "GET", &[("X-Webpod-Url", &url)], b"").await;
        assert_eq!(
            (r.status, r.header("x-webpod-proxy-error")),
            (403, Some("denied")),
            "{url}"
        );
    }

    let p = proxy(|c| c.verifier = Some(Verifier::hs256(SECRET))).await;
    let url = format!("http://{o}/headers");
    let r = call(p, "GET", &[("X-Webpod-Url", &url)], b"").await;
    assert_eq!(r.status, 401);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let mut claims = Claims {
        sub: "t".into(),
        aud: "webpod-relay".into(),
        exp: now + 60,
        ..Claims::default()
    };
    let wrong_aud = sign_hs256(&claims, SECRET);
    let r = call(
        p,
        "GET",
        &[
            ("X-Webpod-Url", &url),
            ("Authorization", &format!("Bearer {wrong_aud}")),
        ],
        b"",
    )
    .await;
    assert_eq!(r.status, 401);
    claims.aud = AUDIENCE.into();
    let ok = sign_hs256(&claims, SECRET);
    let r = call(
        p,
        "GET",
        &[
            ("X-Webpod-Url", &url),
            ("Authorization", &format!("Bearer {ok}")),
        ],
        b"",
    )
    .await;
    assert_eq!(r.header("x-webpod-status"), Some("200"));
}
