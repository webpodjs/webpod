//! Host listeners end to end: the real agent (--stdio, a fake host here) holds the host process's port
//! in the "guest" (127.0.0.2 stands for the guest's address) and forwards connections to the "gateway"
//! (127.0.0.1, WEBPOD_GATEWAY) on the same port.
#![cfg(target_os = "linux")]

use std::io::{BufReader, ErrorKind, Read, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use webpod_agent_proto::{GuestMsg, HostMsg, PROTOCOL_VERSION, read_message, write_message};

const TIMEOUT: Duration = Duration::from_secs(10);
const GUEST: &str = "127.0.0.2";

struct Agent {
    child: Child,
    tx: Option<ChildStdin>,
    rx: Receiver<GuestMsg>,
}

impl Agent {
    fn start() -> Self {
        Self::start_with_gateway("127.0.0.1")
    }

    /// WEBPOD_GATEWAY: an address, or @<file> with one (none until the file is there).
    fn start_with_gateway(gateway: &str) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_webpod-agent"))
            .arg("--stdio")
            .env("WEBPOD_GATEWAY", gateway)
            .env(
                "WEBPOD_HOSTEXEC_SOCK",
                std::env::temp_dir().join(format!(
                    "webpod-hl-{}-{:?}.sock",
                    std::process::id(),
                    thread::current().id()
                )),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let tx = child.stdin.take();
        let mut out = BufReader::new(child.stdout.take().unwrap());
        let (msg_tx, rx) = mpsc::channel();
        thread::spawn(move || {
            while let Ok(Some(m)) = read_message::<GuestMsg, _>(&mut out) {
                if msg_tx.send(m).is_err() {
                    return;
                }
            }
        });
        let mut a = Agent { child, tx, rx };
        a.hello();
        a.send(HostMsg::Hello {
            version: PROTOCOL_VERSION,
        });
        a
    }

    fn hello(&self) {
        match self.recv() {
            GuestMsg::Hello { agent, .. } => {
                assert!(agent.split(' ').any(|w| w == "host-listen"), "{agent}")
            }
            m => panic!("expected hello, got {m:?}"),
        }
    }

    fn send(&mut self, msg: HostMsg) {
        write_message(self.tx.as_mut().unwrap(), &msg).unwrap();
    }

    fn recv(&self) -> GuestMsg {
        self.rx
            .recv_timeout(TIMEOUT)
            .expect("agent did not answer in time")
    }

    /// HostListen, answered: (errno, port).
    fn listen(&mut self, req: u32, addr: &str, port: u16, uid: u32) -> (i32, u16) {
        self.send(HostMsg::HostListen {
            req,
            addr: addr.into(),
            port,
            uid,
        });
        match self.recv() {
            GuestMsg::HostListening {
                req: r,
                errno,
                port,
            } if r == req => (errno, port),
            m => panic!("expected HostListening {req}, got {m:?}"),
        }
    }
}

impl Drop for Agent {
    fn drop(&mut self) {
        self.child.kill().ok();
        self.child.wait().ok();
    }
}

/// The fake gateway: a free port on 127.0.0.1.
fn gateway() -> (TcpListener, u16) {
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    (l, port)
}

fn connect_guest(port: u16) -> TcpStream {
    let s = TcpStream::connect((GUEST, port)).unwrap();
    s.set_read_timeout(Some(TIMEOUT)).unwrap();
    s
}

fn read_n(s: &mut TcpStream, n: usize) -> Vec<u8> {
    let mut b = vec![0; n];
    s.read_exact(&mut b).unwrap();
    b
}

fn refused_soon(port: u16) {
    let start = Instant::now();
    loop {
        match TcpStream::connect((GUEST, port)) {
            Err(e) if e.kind() == ErrorKind::ConnectionRefused => return,
            _ if start.elapsed() > TIMEOUT => panic!("port {port} still taken"),
            _ => thread::sleep(Duration::from_millis(20)),
        }
    }
}

#[test]
fn host_connect_reaches_the_guests_localhost() {
    let mut a = Agent::start();
    // The "guest's" server on its loopback.
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = server.local_addr().unwrap().port();
    a.send(HostMsg::HostConnect { req: 5, port });
    let via = match a.recv() {
        GuestMsg::HostConnected {
            req: 5,
            errno: 0,
            port,
        } => port,
        m => panic!("expected HostConnected, got {m:?}"),
    };
    let (mut inside, _) = server.accept().unwrap();
    inside.set_read_timeout(Some(TIMEOUT)).unwrap();
    // The gateway (127.0.0.1 here) dials the offer.
    let mut gw = TcpStream::connect(("127.0.0.1", via)).unwrap();
    gw.set_read_timeout(Some(TIMEOUT)).unwrap();
    gw.write_all(b"GET /").unwrap();
    assert_eq!(read_n(&mut inside, 5), b"GET /");
    inside.write_all(b"200").unwrap();
    inside.shutdown(Shutdown::Write).unwrap();
    let mut back = Vec::new();
    gw.read_to_end(&mut back).unwrap();
    assert_eq!(back, b"200");
    // The offer was for one connection.
    refused_on(via);
    // An offer nobody takes ends after its 10 s, and the guest's connection with it.
    let server2 = TcpListener::bind("127.0.0.1:0").unwrap();
    a.send(HostMsg::HostConnect {
        req: 7,
        port: server2.local_addr().unwrap().port(),
    });
    let via2 = match a.recv() {
        GuestMsg::HostConnected {
            req: 7,
            errno: 0,
            port,
        } => port,
        m => panic!("expected HostConnected, got {m:?}"),
    };
    let (mut waiting, _) = server2.accept().unwrap();
    waiting
        .set_read_timeout(Some(Duration::from_secs(15)))
        .unwrap();
    let t0 = Instant::now();
    let mut b = [0u8; 1];
    assert!(matches!(waiting.read(&mut b), Ok(0) | Err(_)));
    assert!(t0.elapsed() >= Duration::from_secs(8), "{:?}", t0.elapsed());
    refused_on(via2);
    // Nothing on that port in the guest: refused.
    drop(server);
    a.send(HostMsg::HostConnect { req: 6, port });
    assert!(
        matches!(a.recv(), GuestMsg::HostConnected { req: 6, errno, port: 0 } if errno == libc::ECONNREFUSED)
    );
}

#[test]
fn a_host_connection_idle_for_longer_than_the_offer_timeout_goes_on() {
    let mut a = Agent::start();
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = server.local_addr().unwrap().port();
    a.send(HostMsg::HostConnect { req: 8, port });
    let via = match a.recv() {
        GuestMsg::HostConnected {
            req: 8,
            errno: 0,
            port,
        } => port,
        m => panic!("expected HostConnected, got {m:?}"),
    };
    let (mut inside, _) = server.accept().unwrap();
    inside.set_read_timeout(Some(TIMEOUT)).unwrap();
    let mut gw = TcpStream::connect(("127.0.0.1", via)).unwrap();
    gw.set_read_timeout(Some(TIMEOUT)).unwrap();
    gw.write_all(b"one").unwrap();
    assert_eq!(read_n(&mut inside, 3), b"one");
    // Idle past the offer's 10 s (an inspector paused at a breakpoint), then both ways again.
    thread::sleep(Duration::from_secs(12));
    gw.write_all(b"two").unwrap();
    assert_eq!(read_n(&mut inside, 3), b"two");
    inside.write_all(b"three").unwrap();
    assert_eq!(read_n(&mut gw, 5), b"three");
}

fn refused_on(port: u16) {
    let start = Instant::now();
    loop {
        match TcpStream::connect(("127.0.0.1", port)) {
            Err(e) if e.kind() == ErrorKind::ConnectionRefused => return,
            _ if start.elapsed() > TIMEOUT => panic!("port {port} still open"),
            _ => thread::sleep(Duration::from_millis(20)),
        }
    }
}

#[test]
fn a_guest_connection_before_the_lease_waits_for_the_gateway() {
    // No gateway yet (the guest's DHCP lease comes after the host listens: boot does not wait for it), then one.
    let lease = std::env::temp_dir().join(format!("webpod-hl-lease-{}", std::process::id()));
    std::fs::remove_file(&lease).ok();
    let mut a = Agent::start_with_gateway(&format!("@{}", lease.display()));
    let (gw, port) = gateway();
    assert_eq!(a.listen(1, GUEST, port, 0), (0, port));
    let mut c = connect_guest(port);
    c.write_all(b"early").unwrap();
    thread::sleep(Duration::from_millis(300));
    std::fs::write(&lease, "127.0.0.1").unwrap();
    // (Reset at once without the wait: nothing would come.)
    gw.set_nonblocking(true).unwrap();
    let start = Instant::now();
    let mut up = loop {
        match gw.accept() {
            Ok((s, _)) => break s,
            Err(e) if e.kind() == ErrorKind::WouldBlock && start.elapsed() < TIMEOUT => {
                thread::sleep(Duration::from_millis(20))
            }
            Err(e) => panic!("the guest's connection did not reach the gateway: {e}"),
        }
    };
    up.set_nonblocking(false).unwrap();
    up.set_read_timeout(Some(TIMEOUT)).unwrap();
    assert_eq!(read_n(&mut up, 5), b"early");
    up.write_all(b"in time").unwrap();
    assert_eq!(read_n(&mut c, 7), b"in time");
    std::fs::remove_file(&lease).ok();
}

#[test]
fn guest_connections_are_forwarded_to_the_gateway() {
    let mut a = Agent::start();
    let (gw, port) = gateway();
    assert_eq!(a.listen(1, GUEST, port, 0), (0, port));

    let mut c = connect_guest(port);
    c.write_all(b"ping").unwrap();
    let (mut up, _) = gw.accept().unwrap();
    up.set_read_timeout(Some(TIMEOUT)).unwrap();
    assert_eq!(read_n(&mut up, 4), b"ping");
    up.write_all(b"pong").unwrap();
    assert_eq!(read_n(&mut c, 4), b"pong");

    // Half-close goes through: the guest ends its side, the host still answers.
    c.shutdown(Shutdown::Write).unwrap();
    let mut rest = Vec::new();
    up.read_to_end(&mut rest).unwrap();
    assert!(rest.is_empty());
    up.write_all(b"bye").unwrap();
    drop(up);
    let mut tail = Vec::new();
    c.read_to_end(&mut tail).unwrap();
    assert_eq!(tail, b"bye");

    // A big transfer, both ways at once.
    let mut c = connect_guest(port);
    let (mut up, _) = gw.accept().unwrap();
    up.set_read_timeout(Some(TIMEOUT)).unwrap();
    let big: Vec<u8> = (0..4 << 20).map(|i: u32| (i % 251) as u8).collect();
    let b2 = big.clone();
    let mut c2 = c.try_clone().unwrap();
    let w = thread::spawn(move || {
        c2.write_all(&b2).unwrap();
        c2.shutdown(Shutdown::Write).unwrap();
    });
    let mut up2 = up.try_clone().unwrap();
    let b3 = big.clone();
    let w2 = thread::spawn(move || {
        up2.write_all(&b3).unwrap();
        up2.shutdown(Shutdown::Write).unwrap();
    });
    let mut got = Vec::new();
    up.read_to_end(&mut got).unwrap();
    let mut back = Vec::new();
    c.read_to_end(&mut back).unwrap();
    w.join().unwrap();
    w2.join().unwrap();
    assert!(got == big && back == big);
}

#[test]
fn a_taken_port_is_eaddrinuse_both_ways() {
    let mut a = Agent::start();
    // The guest first: the host's listen fails.
    let (_gw, port) = gateway();
    let guest = TcpListener::bind((GUEST, port)).unwrap();
    assert_eq!(a.listen(1, GUEST, port, 0), (libc::EADDRINUSE, 0));
    drop(guest);
    // The host first: the guest's bind fails, on that address and on any.
    let (_gw2, port2) = gateway();
    assert_eq!(a.listen(2, GUEST, port2, 0).0, 0);
    assert_eq!(
        TcpListener::bind((GUEST, port2)).unwrap_err().kind(),
        ErrorKind::AddrInUse
    );
    assert_eq!(
        TcpListener::bind(("0.0.0.0", port2)).unwrap_err().kind(),
        ErrorKind::AddrInUse
    );
    // Port 0: the guest picks one, which is then taken.
    let (errno, any) = a.listen(3, GUEST, 0, 0);
    assert_eq!(errno, 0);
    assert_ne!(any, 0);
    assert_eq!(
        TcpListener::bind((GUEST, any)).unwrap_err().kind(),
        ErrorKind::AddrInUse
    );
    // Not an address.
    assert_eq!(a.listen(4, "localhost", 0, 0).0, libc::EINVAL);
}

#[test]
fn privileged_ports_need_root() {
    let start: u16 = std::fs::read_to_string("/proc/sys/net/ipv4/ip_unprivileged_port_start")
        .ok()
        .and_then(|s| s.trim().parse().ok())
        .unwrap_or(1024);
    if start <= 80 {
        eprintln!("skipped: ip_unprivileged_port_start is {start}");
        return;
    }
    let mut a = Agent::start();
    assert_eq!(a.listen(1, GUEST, 80, 1000), (libc::EACCES, 0));
}

#[test]
fn unlisten_refuses_new_connections_and_keeps_forwarded_ones() {
    let mut a = Agent::start();
    let (gw, port) = gateway();
    assert_eq!(a.listen(1, GUEST, port, 0).0, 0);
    let mut c = connect_guest(port);
    let (mut up, _) = gw.accept().unwrap();
    up.set_read_timeout(Some(TIMEOUT)).unwrap();
    a.send(HostMsg::HostUnlisten { req: 1 });
    refused_soon(port);
    c.write_all(b"still").unwrap();
    assert_eq!(read_n(&mut up, 5), b"still");
    up.write_all(b"here").unwrap();
    assert_eq!(read_n(&mut c, 4), b"here");
    // An unknown or repeated Unlisten is nothing.
    a.send(HostMsg::HostUnlisten { req: 1 });
    a.send(HostMsg::HostUnlisten { req: 77 });
    assert_eq!(a.listen(2, GUEST, 0, 0).0, 0);
}

#[test]
fn listen_close_listen_on_one_port() {
    let mut a = Agent::start();
    let (gw, port) = gateway();
    for round in 0..20u32 {
        assert_eq!(
            a.listen(10 + 2 * round, GUEST, port, 0),
            (0, port),
            "round {round}"
        );
        a.send(HostMsg::HostUnlisten {
            req: 10 + 2 * round,
        });
    }
    assert_eq!(a.listen(100, GUEST, port, 0), (0, port));
    let mut c = connect_guest(port);
    c.write_all(b"x").unwrap();
    let (mut up, _) = gw.accept().unwrap();
    up.set_read_timeout(Some(TIMEOUT)).unwrap();
    assert_eq!(read_n(&mut up, 1), b"x");
}

#[test]
fn resume_and_disconnect_close_every_listener() {
    let mut a = Agent::start();
    let (gw, port) = gateway();
    assert_eq!(a.listen(1, GUEST, port, 0).0, 0);
    let mut c = connect_guest(port);
    let (_up, _) = gw.accept().unwrap();
    a.send(HostMsg::Resume);
    a.hello();
    refused_soon(port);
    // The forwarded connection ended too.
    let mut b = [0u8; 1];
    assert!(matches!(c.read(&mut b), Ok(0) | Err(_)));

    // The host goes away: the same.
    assert_eq!(a.listen(2, GUEST, port, 0).0, 0);
    a.tx = None;
    refused_soon(port);
}

/// WatchListen (`listen-watch`): the whole table at once, then a listener that opened and closed (with its process),
/// but never the agent's own (a HostListen's); interval 0 answers once and ends the watch.
#[test]
fn watch_listen_reports_listeners_but_the_agents_own() {
    let mut a = Agent::start();
    let (errno, held) = a.listen(1, "127.0.0.1", 0, 0);
    assert_eq!(errno, 0);
    // The next Listening, of req (0: a change).
    let listening = |a: &Agent, want: u32| -> (bool, Vec<webpod_agent_proto::ListenEntry>) {
        let until = Instant::now() + TIMEOUT;
        while Instant::now() < until {
            if let Ok(GuestMsg::Listening { req, full, sockets }) = a.rx.recv_timeout(TIMEOUT) {
                if req == want {
                    return (full, sockets);
                }
            }
        }
        panic!("no Listening {want}");
    };
    a.send(HostMsg::WatchListen {
        req: 2,
        interval_ms: 100,
    });
    let (full, table) = listening(&a, 2);
    assert!(full);
    assert!(!table.iter().any(|e| e.port == held), "{table:?}");
    // The table's sockets are not reported again as opened (other tests' listeners may come and go meanwhile).
    thread::sleep(Duration::from_millis(350));
    let again: Vec<_> =
        a.rx.try_iter()
            .flat_map(|m| match m {
                GuestMsg::Listening { sockets, .. } => sockets,
                _ => vec![],
            })
            .filter(|e| e.open && table.iter().any(|t| (&t.addr, t.port) == (&e.addr, e.port)))
            .collect();
    assert!(again.is_empty(), "{again:?}");
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    let opened = loop {
        let (full, changes) = listening(&a, 0);
        assert!(!full);
        if let Some(e) = changes.into_iter().find(|e| e.port == port) {
            break e;
        }
    };
    assert!(opened.open);
    assert_eq!(opened.addr, "127.0.0.1");
    assert_eq!(opened.pid, std::process::id());
    assert!(opened.command.contains("hostlisten"), "{}", opened.command);
    drop(l);
    let closed = loop {
        if let Some(e) = listening(&a, 0).1.into_iter().find(|e| e.port == port) {
            break e;
        }
    };
    assert!(!closed.open);
    // Interval 0: one more full answer, then nothing.
    a.send(HostMsg::WatchListen {
        req: 3,
        interval_ms: 0,
    });
    assert!(listening(&a, 3).0);
    let _l2 = TcpListener::bind("127.0.0.1:0").unwrap();
    thread::sleep(Duration::from_millis(400));
    assert!(
        a.rx.try_iter()
            .all(|m| !matches!(m, GuestMsg::Listening { .. }))
    );
}

/// With the guest kernel's listen events (/proc/net/webpod_listen: engines/qemu-wasm/guest/patches/
/// 0004-listen-events.patch), a listener is reported as it starts and as it ends, one that comes and goes at once
/// too, however long the interval. Without them (another kernel) this test has nothing to look at.
#[test]
fn kernel_listen_events_report_a_listener_that_comes_and_goes_at_once() {
    if !std::path::Path::new("/proc/net/webpod_listen").exists() {
        eprintln!("no /proc/net/webpod_listen: skipped");
        return;
    }
    let mut a = Agent::start();
    a.send(HostMsg::WatchListen {
        req: 7,
        interval_ms: 60_000,
    });
    let until = Instant::now() + TIMEOUT;
    while !matches!(
        a.rx.recv_timeout(TIMEOUT),
        Ok(GuestMsg::Listening { req: 7, .. })
    ) {
        assert!(Instant::now() < until, "no Listening 7");
    }
    let t0 = Instant::now();
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    drop(l);
    let (mut opened, mut closed, mut first) = (false, false, None);
    let until = Instant::now() + TIMEOUT;
    while !(opened && closed) && Instant::now() < until {
        if let Ok(GuestMsg::Listening {
            req: 0, sockets, ..
        }) = a.rx.recv_timeout(TIMEOUT)
        {
            for e in sockets.iter().filter(|e| e.port == port) {
                first.get_or_insert(t0.elapsed());
                if e.open {
                    opened = true;
                } else {
                    assert!(opened, "its close before its open");
                    closed = true;
                }
            }
        }
    }
    assert!(opened && closed, "opened {opened}, closed {closed}");
    eprintln!("reported after {:?}", first.unwrap());
    assert!(first.unwrap() < Duration::from_secs(2));
}

/// The agent's own one-time listeners (HostConnect's offers), which the kernel's events name as any other, are not
/// reported: neither while they wait nor once they are gone.
#[test]
fn kernel_listen_events_leave_out_the_agents_offers() {
    if !std::path::Path::new("/proc/net/webpod_listen").exists() {
        eprintln!("no /proc/net/webpod_listen: skipped");
        return;
    }
    let mut a = Agent::start();
    a.send(HostMsg::WatchListen {
        req: 8,
        interval_ms: 60_000,
    });
    let until = Instant::now() + TIMEOUT;
    while !matches!(
        a.rx.recv_timeout(TIMEOUT),
        Ok(GuestMsg::Listening { req: 8, .. })
    ) {
        assert!(Instant::now() < until, "no Listening 8");
    }
    let server = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = server.local_addr().unwrap().port();
    a.send(HostMsg::HostConnect { req: 9, port });
    let mut via = None;
    let until = Instant::now() + TIMEOUT;
    while via.is_none() && Instant::now() < until {
        if let Ok(GuestMsg::HostConnected {
            req: 9,
            errno: 0,
            port,
        }) = a.rx.recv_timeout(TIMEOUT)
        {
            via = Some(port);
        }
    }
    let via = via.expect("no HostConnected");
    let (_inside, _) = server.accept().unwrap();
    let gw = TcpStream::connect(("127.0.0.1", via)).unwrap();
    refused_on(via);
    drop(gw);
    // (the test's own listener, for a mark: what came before it has been read)
    let mark = TcpListener::bind("127.0.0.1:0").unwrap();
    let mark_port = mark.local_addr().unwrap().port();
    let mut seen = Vec::new();
    let until = Instant::now() + TIMEOUT;
    while !seen
        .iter()
        .any(|e: &webpod_agent_proto::ListenEntry| e.port == mark_port)
        && Instant::now() < until
    {
        if let Ok(GuestMsg::Listening {
            req: 0, sockets, ..
        }) = a.rx.recv_timeout(TIMEOUT)
        {
            seen.extend(sockets);
        }
    }
    assert!(seen.iter().any(|e| e.port == mark_port), "{seen:?}");
    assert!(
        !seen.iter().any(|e| e.port == via),
        "the offer was reported: {seen:?}"
    );
}
