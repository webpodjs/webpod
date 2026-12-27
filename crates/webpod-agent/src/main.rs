//! In-guest agent (static musl binary): process spawn, stdio, signals and PTY over a host channel.
//!
//! Transports, in the order `auto` tries them:
//! - virtio-console port `/dev/virtio-ports/org.webpod.agent` (QEMU-Wasm channel mode)
//! - vsock connect to the host (CID 2) on port 1024
//!
//! `--stdio` speaks the protocol on stdin/stdout, for native tests.
//!
//! Called as `node` or `webpod-hostexec` it is the host-mode shim instead (src/shim.rs); the agent
//! serves shims on the host-exec socket (src/hostexec.rs).

#[cfg(target_os = "linux")]
mod ca;
#[cfg(target_os = "linux")]
mod certhash;
#[cfg(target_os = "linux")]
mod fs;
#[cfg(target_os = "linux")]
mod hostexec;
#[cfg(target_os = "linux")]
mod image;
#[cfg(target_os = "linux")]
mod landlock;
#[cfg(target_os = "linux")]
mod leftovers;
#[cfg(target_os = "linux")]
mod listen;
#[cfg(target_os = "linux")]
mod ops;
#[cfg(target_os = "linux")]
mod ports;
#[cfg(target_os = "linux")]
mod session;
#[cfg(target_os = "linux")]
mod shim;
#[cfg(target_os = "linux")]
mod sys;
#[cfg(target_os = "linux")]
mod unix;

const USAGE: &str = "usage: webpod-agent [--stdio | --device PATH | --vsock-connect CID:PORT | --vsock-listen PORT]";

#[cfg(target_os = "linux")]
fn main() {
    use std::fs::OpenOptions;
    use std::io;
    use std::path::Path;
    use std::time::Duration;
    use webpod_agent_proto::DEFAULT_VSOCK_PORT;

    const DEFAULT_DEVICE: &str = "/dev/virtio-ports/org.webpod.agent";

    enum Transport {
        Stdio,
        Device(String),
        VsockConnect(u32, u32),
        VsockListen(u32),
        Auto,
    }

    fn parse(args: &[String]) -> Option<Transport> {
        let num = |s: &str| s.parse::<u32>().ok();
        Some(match args {
            [] => Transport::Auto,
            [a] if a == "--stdio" => Transport::Stdio,
            [a, path] if a == "--device" => Transport::Device(path.clone()),
            [a, addr] if a == "--vsock-connect" => {
                let (cid, port) = addr.split_once(':')?;
                Transport::VsockConnect(num(cid)?, num(port)?)
            }
            [a, port] if a == "--vsock-listen" => Transport::VsockListen(num(port)?),
            _ => return None,
        })
    }

    fn connect(t: &Transport) -> io::Result<std::fs::File> {
        match t {
            Transport::Device(path) => OpenOptions::new().read(true).write(true).open(path),
            Transport::VsockConnect(cid, port) => sys::vsock_connect(*cid, *port),
            Transport::VsockListen(port) => sys::vsock_accept(*port),
            Transport::Auto if Path::new(DEFAULT_DEVICE).exists() => {
                connect(&Transport::Device(DEFAULT_DEVICE.into()))
            }
            Transport::Auto => sys::vsock_connect(2, DEFAULT_VSOCK_PORT),
            Transport::Stdio => unreachable!(),
        }
    }

    let argv0 = std::env::args_os().next().unwrap_or_default();
    let name = Path::new(&argv0)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("");
    if name == "node" || name == "webpod-hostexec" {
        shim::main();
    }
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(transport) = parse(&args) else {
        eprintln!("{USAGE}");
        std::process::exit(2);
    };
    // What the last agent process left (pod-init starts another when one dies), before any session; with --stdio
    // (tests) only where WEBPOD_AGENT_STATE says.
    leftovers::init(matches!(transport, Transport::Stdio));
    leftovers::recover();
    // The shims' socket; with --stdio (tests) only where WEBPOD_HOSTEXEC_SOCK says.
    if !matches!(transport, Transport::Stdio) || std::env::var_os("WEBPOD_HOSTEXEC_SOCK").is_some()
    {
        let path = hostexec::socket_path();
        if let Err(e) = hostexec::listen(&path) {
            eprintln!("webpod-agent: host-exec socket {path}: {e}");
        }
    }
    let mut start = if leftovers::predecessor_died() {
        session::Start::AfterDeadAgent
    } else {
        session::Start::First
    };
    if let Transport::Stdio = transport {
        let stdin = io::stdin().lock();
        if let Err(e) = session::run(stdin, io::stdout(), start) {
            eprintln!("webpod-agent: {e}");
            std::process::exit(1);
        }
        return;
    }
    // Long-lived service: reconnect whenever the host goes away.
    loop {
        let run_session = |conn: std::fs::File| {
            let start = std::mem::replace(&mut start, session::Start::Again);
            session::run(conn.try_clone()?, conn, start)
        };
        match connect(&transport).and_then(run_session) {
            Ok(()) => eprintln!("webpod-agent: host disconnected"),
            Err(e) => eprintln!("webpod-agent: {e}"),
        }
        std::thread::sleep(Duration::from_secs(1));
    }
}

#[cfg(not(target_os = "linux"))]
fn main() {
    eprintln!("webpod-agent runs inside the Linux guest only\n{USAGE}");
    std::process::exit(1);
}
