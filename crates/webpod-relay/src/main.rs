//! Self-hosted full-featured relay (TCP / UDP / inbound port forwarding).
//!
//! ```text
//! webpod-relay serve [--listen 0.0.0.0:8790] (--secret-env NAME | --ed25519-public-key HEX)
//!                    [--allow-private] [--no-udp] [--deny-port 25,...] [--max-streams N]
//!                    [--max-token-lifetime SECS]
//! webpod-relay token --secret-env NAME --sub TENANT [--ttl SECS] [--allow host:port,...]
//! ```
//!
//! Secrets are read from the environment variable named by `--secret-env` (never from the command
//! line, which other users can see). Audit lines go to stdout, diagnostics to stderr.

use std::time::{SystemTime, UNIX_EPOCH};

use webpod_relay::{Claims, Config, Verifier, auth, sign_hs256};

fn usage() -> ! {
    eprintln!(
        "usage:\n  webpod-relay serve [--listen ADDR] (--secret-env NAME | --ed25519-public-key HEX) [--allow-private] [--no-udp] [--deny-port P,..] [--max-streams N] [--max-token-lifetime SECS]\n  webpod-relay token --secret-env NAME --sub TENANT [--ttl SECS] [--allow host:port,..]"
    );
    std::process::exit(2)
}

fn hex(s: &str) -> Option<Vec<u8>> {
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

/// Shortest HS256 secret accepted (RFC 7518 §3.2: at least the hash size).
const MIN_SECRET: usize = 32;

fn secret(name: &str) -> Vec<u8> {
    match std::env::var(name) {
        Ok(v) if v.len() >= MIN_SECRET => v.into_bytes(),
        Ok(v) if !v.is_empty() => {
            eprintln!(
                "webpod-relay: {name} is {} bytes; HS256 secrets must be at least {MIN_SECRET} bytes (e.g. openssl rand -hex 32)",
                v.len()
            );
            std::process::exit(2)
        }
        _ => {
            eprintln!("webpod-relay: environment variable {name} is not set");
            std::process::exit(2)
        }
    }
}

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = args.first() else { usage() };
    let mut opts = std::collections::HashMap::new();
    let mut flags = std::collections::HashSet::new();
    let mut i = 1;
    while i < args.len() {
        let a = args[i].as_str();
        match a {
            "--allow-private" | "--no-udp" => {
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
    match cmd.as_str() {
        "token" => {
            let Some(env) = opts.get("--secret-env") else {
                usage()
            };
            let Some(sub) = opts.get("--sub") else {
                usage()
            };
            let ttl: u64 = opts
                .get("--ttl")
                .and_then(|t| t.parse().ok())
                .unwrap_or(600);
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            let claims = Claims {
                sub: sub.clone(),
                aud: auth::AUDIENCE.into(),
                exp: now + ttl,
                iat: Some(now),
                allow: opts
                    .get("--allow")
                    .map(|a| a.split(',').map(str::to_string).collect())
                    .unwrap_or_default(),
                ..Claims::default()
            };
            println!("{}", sign_hs256(&claims, &secret(env)));
        }
        "serve" => {
            let verifier = if let Some(env) = opts.get("--secret-env") {
                Verifier::hs256(&secret(env))
            } else if let Some(pk) = opts.get("--ed25519-public-key").and_then(|h| hex(h)) {
                Verifier::ed25519(&pk)
            } else {
                usage()
            };
            let mut config = Config::new(verifier);
            config.policy.allow_private = flags.contains("--allow-private");
            config.udp = !flags.contains("--no-udp");
            if let Some(p) = opts.get("--deny-port") {
                config.policy.denied_ports = p.split(',').filter_map(|x| x.parse().ok()).collect();
            }
            if let Some(n) = opts.get("--max-streams").and_then(|n| n.parse().ok()) {
                config.max_streams = n;
            }
            if let Some(n) = opts
                .get("--max-token-lifetime")
                .and_then(|n| n.parse().ok())
            {
                config.max_token_lifetime = n;
            }
            if config.policy.allow_private {
                eprintln!(
                    "webpod-relay: WARNING: --allow-private lets clients reach private networks; use only on a trusted development network"
                );
            }
            let listen = opts
                .get("--listen")
                .cloned()
                .unwrap_or_else(|| "0.0.0.0:8790".into());
            let addr = listen.parse().unwrap_or_else(|_| usage());
            match webpod_relay::bind(addr, config).await {
                Ok((local, task)) => {
                    eprintln!("webpod-relay: listening on ws://{local}/v1/connect");
                    if let Ok(Err(e)) = task.await {
                        eprintln!("webpod-relay: {e}");
                        std::process::exit(1);
                    }
                }
                Err(e) => {
                    eprintln!("webpod-relay: bind {addr}: {e}");
                    std::process::exit(1);
                }
            }
        }
        _ => usage(),
    }
}
