//! Reference CORS proxy implementing the webpod CORS proxy protocol.
//!
//! ```text
//! webpod-cors-proxy [--listen 127.0.0.1:8791] [--secret-env NAME | --ed25519-public-key HEX | --no-auth]
//!                   [--allow-origin ORIGIN,...] [--allow-private] [--max-body BYTES]
//!                   [--extra-ca PEM_FILE]
//! ```
//!
//! `--extra-ca` adds trust anchors for upstream TLS, e.g. the CA of a TLS-intercepting egress
//! gateway, which the web PKI roots do not include.
//!
//! Without a token verifier the proxy is open: only acceptable on localhost for development.

use webpod_cors_proxy::Config;
use webpod_relay::Verifier;

fn usage() -> ! {
    eprintln!(
        "usage: webpod-cors-proxy [--listen ADDR] (--secret-env NAME | --ed25519-public-key HEX | --no-auth) [--allow-origin O,..] [--allow-private] [--max-body BYTES] [--extra-ca PEM_FILE]"
    );
    std::process::exit(2)
}

fn hex(s: &str) -> Option<Vec<u8>> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let mut opts = std::collections::HashMap::new();
    let mut flags = std::collections::HashSet::new();
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--allow-private" | "--no-auth" => {
                flags.insert(a.to_string());
                i += 1;
            }
            _ if a.starts_with("--") && i + 1 < args.len() => {
                opts.insert(a.to_string(), args[i + 1].clone());
                i += 2;
            }
            _ => usage(),
        }
    }
    let verifier = if let Some(env) = opts.get("--secret-env") {
        match std::env::var(env) {
            Ok(s) if s.len() >= 32 => Some(Verifier::hs256(s.as_bytes())),
            _ => {
                eprintln!(
                    "webpod-cors-proxy: {env} must hold an HS256 secret of at least 32 bytes"
                );
                std::process::exit(2)
            }
        }
    } else if let Some(pk) = opts.get("--ed25519-public-key").and_then(|h| hex(h)) {
        Some(Verifier::ed25519(&pk))
    } else if flags.contains("--no-auth") {
        None
    } else {
        usage()
    };
    let listen = opts
        .get("--listen")
        .cloned()
        .unwrap_or_else(|| "127.0.0.1:8791".into());
    let addr: std::net::SocketAddr = listen.parse().unwrap_or_else(|_| usage());
    if verifier.is_none() && !addr.ip().is_loopback() {
        eprintln!(
            "webpod-cors-proxy: refusing to run an open proxy on a non-loopback address; configure a token verifier"
        );
        std::process::exit(2);
    }
    let mut config = Config::new(verifier);
    config.policy.allow_private = flags.contains("--allow-private");
    if let Some(o) = opts.get("--allow-origin") {
        config.allowed_origins = o.split(',').map(str::to_string).collect();
    }
    if let Some(n) = opts.get("--max-body").and_then(|n| n.parse().ok()) {
        config.max_body = n;
    }
    if let Some(path) = opts.get("--extra-ca") {
        let loaded = std::fs::read(path)
            .map_err(|e| e.to_string())
            .and_then(|pem| webpod_cors_proxy::load_certificates(&pem));
        match loaded {
            Ok(certs) => config.extra_roots = certs,
            Err(e) => {
                eprintln!("webpod-cors-proxy: --extra-ca {path}: {e}");
                std::process::exit(2);
            }
        }
    }
    match webpod_cors_proxy::bind(addr, config).await {
        Ok((local, task)) => {
            eprintln!("webpod-cors-proxy: listening on http://{local}/v1/fetch");
            if let Ok(Err(e)) = task.await {
                eprintln!("webpod-cors-proxy: {e}");
                std::process::exit(1);
            }
        }
        Err(e) => {
            eprintln!("webpod-cors-proxy: bind {addr}: {e}");
            std::process::exit(1);
        }
    }
}
