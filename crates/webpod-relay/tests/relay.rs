use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use futures_util::{SinkExt, StreamExt};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};
use webpod_relay::{Claims, Config, Verifier, auth, sign_hs256};
use webpod_relay_proto::{Code, Frame, Proto};

const SECRET: &[u8] = b"test-secret";
type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs()
}

fn token(f: impl FnOnce(&mut Claims)) -> String {
    let mut c = Claims {
        sub: "tenant-a".into(),
        aud: auth::AUDIENCE.into(),
        exp: now() + 300,
        ..Claims::default()
    };
    f(&mut c);
    sign_hs256(&c, SECRET)
}

async fn relay(f: impl FnOnce(&mut Config)) -> (SocketAddr, Arc<Mutex<Vec<String>>>) {
    let audit = Arc::new(Mutex::new(Vec::new()));
    let a = audit.clone();
    let mut cfg = Config::new(Verifier::hs256(SECRET));
    cfg.audit = Arc::new(move |l| a.lock().unwrap().push(l.to_string()));
    cfg.window = 64 * 1024;
    f(&mut cfg);
    let (addr, _task) = webpod_relay::bind("127.0.0.1:0".parse().unwrap(), cfg)
        .await
        .unwrap();
    (addr, audit)
}

async fn connect(addr: SocketAddr, token: &str) -> (Ws, Frame) {
    let mut req = format!("ws://{addr}/v1/connect")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("sec-websocket-protocol", "webpod-relay.v1".parse().unwrap());
    let (mut ws, resp) = tokio_tungstenite::connect_async(req).await.unwrap();
    assert_eq!(
        resp.headers().get("sec-websocket-protocol").unwrap(),
        "webpod-relay.v1"
    );
    ws.send(Message::binary(
        Frame::Hello {
            version: 1,
            token: token.into(),
        }
        .encode(),
    ))
    .await
    .unwrap();
    let first = next(&mut ws).await.unwrap();
    (ws, first)
}

async fn next(ws: &mut Ws) -> Option<Frame> {
    loop {
        let m = tokio::time::timeout(Duration::from_secs(10), ws.next())
            .await
            .expect("frame timeout")?;
        match m.ok()? {
            Message::Binary(b) => {
                let f = Frame::decode(&b).unwrap();
                if matches!(f, Frame::Ping { .. }) {
                    continue;
                }
                return Some(f);
            }
            Message::Close(_) => return None,
            _ => {}
        }
    }
}

async fn send(ws: &mut Ws, f: Frame) {
    ws.send(Message::binary(f.encode())).await.unwrap();
}

async fn echo_server() -> SocketAddr {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = l.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = l.accept().await {
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65536];
                loop {
                    match s.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            if s.write_all(&buf[..n]).await.is_err() {
                                break;
                            }
                        }
                    }
                }
                let _ = s.shutdown().await;
            });
        }
    });
    addr
}

fn open(stream: u32, proto: Proto, addr: SocketAddr) -> Frame {
    Frame::Open {
        stream,
        proto,
        port: addr.port(),
        host: addr.ip().to_string(),
    }
}

#[tokio::test]
async fn rejects_missing_bad_and_expired_tokens() {
    let (addr, _) = relay(|_| {}).await;
    for t in [
        String::new(),
        "x.y.z".into(),
        token(|c| c.exp = now() - 10),
        token(|c| c.exp = now() + 100_000),
        sign_hs256(
            &Claims {
                sub: "a".into(),
                aud: auth::AUDIENCE.into(),
                exp: now() + 60,
                ..Claims::default()
            },
            b"wrong",
        ),
    ] {
        let (mut ws, first) = connect(addr, &t).await;
        assert!(
            matches!(first, Frame::GoAway { code, .. } if code == Code::AuthFailed as u16),
            "{first:?}"
        );
        assert!(next(&mut ws).await.is_none());
    }
}

#[tokio::test]
async fn tcp_echo_with_half_close_and_audit() {
    let (addr, audit) = relay(|c| c.policy.allow_private = true).await;
    let echo = echo_server().await;
    let (mut ws, welcome) = connect(addr, &token(|_| {})).await;
    assert!(matches!(
        welcome,
        Frame::Welcome {
            version: 1,
            window: 65536,
            ..
        }
    ));
    send(&mut ws, open(1, Proto::Tcp, echo)).await;
    // Data may follow OPEN immediately.
    send(
        &mut ws,
        Frame::Data {
            stream: 1,
            data: b"hello relay".to_vec(),
        },
    )
    .await;
    assert_eq!(
        next(&mut ws).await.unwrap(),
        Frame::Opened {
            stream: 1,
            addr: echo.ip()
        }
    );
    let mut got = Vec::new();
    let mut acked = 0;
    while got.len() < 11 || acked < 11 {
        match next(&mut ws).await.unwrap() {
            Frame::Data { stream: 1, data } => got.extend(data),
            Frame::Window {
                stream: 1,
                increment,
            } => acked += increment,
            f => panic!("{f:?}"),
        }
    }
    assert_eq!(got, b"hello relay");
    send(&mut ws, Frame::Fin { stream: 1 }).await;
    assert_eq!(next(&mut ws).await.unwrap(), Frame::Fin { stream: 1 });
    for _ in 0..50 {
        if !audit.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let line = audit.lock().unwrap()[0].clone();
    let v: serde_json::Value = serde_json::from_str(&line).unwrap();
    assert_eq!(v["tenant"], "tenant-a");
    assert_eq!(v["proto"], "tcp");
    assert_eq!(v["up"], 11);
    assert_eq!(v["down"], 11);
    assert_eq!(v["result"], "ok");
}

#[tokio::test]
async fn ssrf_policy_and_refused_and_dns_errors() {
    let (addr, _) = relay(|_| {}).await;
    let echo = echo_server().await;
    let (mut ws, _) = connect(addr, &token(|_| {})).await;
    for (id, host) in [
        (1, "127.0.0.1"),
        (3, "169.254.169.254"),
        (5, "10.0.0.1"),
        (7, "[::1]"),
        (9, "localhost"),
    ] {
        send(
            &mut ws,
            Frame::Open {
                stream: id,
                proto: Proto::Tcp,
                port: echo.port(),
                host: host.into(),
            },
        )
        .await;
        let f = next(&mut ws).await.unwrap();
        assert!(
            matches!(f, Frame::Rst { stream, code, .. } if stream == id && code == Code::Denied as u16),
            "{host}: {f:?}"
        );
    }
    send(
        &mut ws,
        Frame::Open {
            stream: 11,
            proto: Proto::Tcp,
            port: 25,
            host: "93.184.216.34".into(),
        },
    )
    .await;
    assert!(
        matches!(next(&mut ws).await.unwrap(), Frame::Rst { stream: 11, code, .. } if code == Code::Denied as u16)
    );
    send(
        &mut ws,
        Frame::Open {
            stream: 13,
            proto: Proto::Tcp,
            port: 80,
            host: "does-not-exist.invalid".into(),
        },
    )
    .await;
    assert!(
        matches!(next(&mut ws).await.unwrap(), Frame::Rst { stream: 13, code, .. } if code == Code::DnsFailed as u16)
    );

    // A dev relay may reach localhost; a closed port is refused.
    let (addr, _) = relay(|c| c.policy.allow_private = true).await;
    let (mut ws, _) = connect(addr, &token(|_| {})).await;
    let closed = TcpListener::bind("127.0.0.1:0")
        .await
        .unwrap()
        .local_addr()
        .unwrap();
    send(&mut ws, open(1, Proto::Tcp, closed)).await;
    assert!(
        matches!(next(&mut ws).await.unwrap(), Frame::Rst { stream: 1, code, .. } if code == Code::Refused as u16)
    );
    // Token allow lists narrow the policy.
    let (mut ws, _) = connect(addr, &token(|c| c.allow = vec!["example.com:443".into()])).await;
    send(&mut ws, open(1, Proto::Tcp, echo)).await;
    assert!(
        matches!(next(&mut ws).await.unwrap(), Frame::Rst { stream: 1, code, .. } if code == Code::Denied as u16)
    );
}

#[tokio::test]
async fn flow_control_limits_data_in_flight() {
    let (addr, _) = relay(|c| c.policy.allow_private = true).await;
    // Upstream that sends 1 MiB immediately.
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let up = l.local_addr().unwrap();
    tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        let _ = s.write_all(&vec![7u8; 1 << 20]).await;
        let _ = s.shutdown().await;
        tokio::time::sleep(Duration::from_secs(5)).await;
    });
    let (mut ws, _) = connect(addr, &token(|_| {})).await;
    send(&mut ws, open(1, Proto::Tcp, up)).await;
    assert!(matches!(next(&mut ws).await.unwrap(), Frame::Opened { .. }));
    let mut got = 0usize;
    // Without WINDOW the relay sends at most one window.
    loop {
        match tokio::time::timeout(Duration::from_millis(300), next(&mut ws)).await {
            Ok(Some(Frame::Data { data, .. })) => got += data.len(),
            Ok(f) => panic!("{f:?}"),
            Err(_) => break,
        }
    }
    assert_eq!(got, 64 * 1024);
    // Granting credit lets the rest through, then FIN.
    let mut fin = false;
    while !fin {
        send(
            &mut ws,
            Frame::Window {
                stream: 1,
                increment: 256 * 1024,
            },
        )
        .await;
        while let Ok(Some(f)) =
            tokio::time::timeout(Duration::from_millis(100), next(&mut ws)).await
        {
            match f {
                Frame::Data { data, .. } => got += data.len(),
                Frame::Fin { stream: 1 } => {
                    fin = true;
                    break;
                }
                f => panic!("{f:?}"),
            }
        }
    }
    assert_eq!(got, 1 << 20);

    // A client exceeding its window is reset.
    let echo = echo_server().await;
    send(&mut ws, open(3, Proto::Tcp, echo)).await;
    assert!(matches!(
        next(&mut ws).await.unwrap(),
        Frame::Opened { stream: 3, .. }
    ));
    send(
        &mut ws,
        Frame::Data {
            stream: 3,
            data: vec![0; 64 * 1024 + 1],
        },
    )
    .await;
    loop {
        match next(&mut ws).await.unwrap() {
            Frame::Rst {
                stream: 3, code, ..
            } => {
                assert_eq!(code, Code::Protocol as u16);
                break;
            }
            Frame::Data { .. } | Frame::Window { .. } => {}
            f => panic!("{f:?}"),
        }
    }
}

#[tokio::test]
async fn udp_echo_and_stream_limits() {
    let (addr, _) = relay(|c| c.policy.allow_private = true).await;
    let u = UdpSocket::bind("127.0.0.1:0").await.unwrap();
    let uaddr = u.local_addr().unwrap();
    tokio::spawn(async move {
        let mut buf = [0u8; 2048];
        while let Ok((n, from)) = u.recv_from(&mut buf).await {
            let _ = u.send_to(&buf[..n], from).await;
        }
    });
    let (mut ws, _) = connect(addr, &token(|c| c.streams = Some(1))).await;
    send(&mut ws, open(1, Proto::Udp, uaddr)).await;
    assert!(matches!(
        next(&mut ws).await.unwrap(),
        Frame::Opened { stream: 1, .. }
    ));
    send(
        &mut ws,
        Frame::Data {
            stream: 1,
            data: b"dns?".to_vec(),
        },
    )
    .await;
    let mut echoed = false;
    for _ in 0..4 {
        match next(&mut ws).await.unwrap() {
            Frame::Data { stream: 1, data } => {
                assert_eq!(data, b"dns?");
                echoed = true;
                break;
            }
            Frame::Window { .. } => {}
            f => panic!("{f:?}"),
        }
    }
    assert!(echoed);
    // streams = 1: a second stream is refused.
    send(&mut ws, open(3, Proto::Udp, uaddr)).await;
    loop {
        match next(&mut ws).await.unwrap() {
            Frame::Rst {
                stream: 3, code, ..
            } => {
                assert_eq!(code, Code::TooManyStreams as u16);
                break;
            }
            Frame::Window { .. } => {}
            f => panic!("{f:?}"),
        }
    }
    // UDP can be disabled per token.
    let (mut ws, w) = connect(addr, &token(|c| c.udp = Some(false))).await;
    assert!(matches!(w, Frame::Welcome { features: 0, .. }));
    send(&mut ws, open(1, Proto::Udp, uaddr)).await;
    assert!(
        matches!(next(&mut ws).await.unwrap(), Frame::Rst { stream: 1, code, .. } if code == Code::Unsupported as u16)
    );
}

#[tokio::test]
async fn silent_and_oversized_connections_are_closed() {
    let (addr, _) = relay(|c| c.hello_timeout = Duration::from_millis(300)).await;

    // A TCP connection that never completes the WebSocket handshake is dropped.
    let mut raw = TcpStream::connect(addr).await.unwrap();
    let mut buf = [0u8; 16];
    let n = tokio::time::timeout(Duration::from_secs(5), raw.read(&mut buf))
        .await
        .expect("relay kept a silent connection open")
        .unwrap_or(0);
    assert_eq!(n, 0);

    // A first message far above any valid frame is refused before it is buffered, even when it
    // starts with a valid HELLO.
    let mut req = format!("ws://{addr}/v1/connect")
        .into_client_request()
        .unwrap();
    req.headers_mut()
        .insert("sec-websocket-protocol", "webpod-relay.v1".parse().unwrap());
    let (mut ws, _) = tokio_tungstenite::connect_async(req).await.unwrap();
    let mut big = Frame::Hello {
        version: 1,
        token: token(|_| {}),
    }
    .encode();
    big.resize(1 << 20, 0);
    let _ = ws.send(Message::binary(big)).await;
    match next(&mut ws).await {
        None | Some(Frame::GoAway { .. }) => {}
        other => panic!("oversized HELLO accepted: {other:?}"),
    }
}
