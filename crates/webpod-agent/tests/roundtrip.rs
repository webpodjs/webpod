//! Native round trip: drives the real agent binary over --stdio with the host side of the protocol.
#![cfg(target_os = "linux")]

use std::io::BufReader;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use webpod_agent_proto::{
    DEFAULT_WINDOW, ExitStatus, GuestMsg, HostMsg, MAX_CHUNK, OutputStream, PROTOCOL_VERSION,
    PtySize, SpawnRequest, read_message, write_message,
};

const TIMEOUT: Duration = Duration::from_secs(10);

struct Host {
    agent: Child,
    tx: ChildStdin,
    rx: Receiver<GuestMsg>,
    next_id: u32,
}

#[derive(Default, Debug)]
struct Run {
    pid: Option<u32>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
    status: Option<ExitStatus>,
    failed: Option<i32>,
}

impl Host {
    fn start() -> Self {
        let mut agent = Command::new(env!("CARGO_BIN_EXE_webpod-agent"))
            .arg("--stdio")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let tx = agent.stdin.take().unwrap();
        let mut out = BufReader::new(agent.stdout.take().unwrap());
        let (msg_tx, rx) = mpsc::channel();
        thread::spawn(move || {
            while let Ok(Some(m)) = read_message::<GuestMsg, _>(&mut out) {
                if msg_tx.send(m).is_err() {
                    return;
                }
            }
        });
        let mut host = Host {
            agent,
            tx,
            rx,
            next_id: 1,
        };
        match host.recv() {
            GuestMsg::Hello { version, agent } => {
                assert_eq!(version, PROTOCOL_VERSION);
                assert!(agent.starts_with("webpod-agent"));
            }
            m => panic!("expected hello, got {m:?}"),
        }
        host.send(HostMsg::Hello {
            version: PROTOCOL_VERSION,
        });
        host
    }

    fn send(&mut self, msg: HostMsg) {
        write_message(&mut self.tx, &msg).unwrap();
    }

    fn recv(&self) -> GuestMsg {
        self.rx
            .recv_timeout(TIMEOUT)
            .expect("agent did not answer in time")
    }

    fn spawn(&mut self, command: &str, args: &[&str], f: impl FnOnce(&mut SpawnRequest)) -> u32 {
        let id = self.next_id;
        self.next_id += 1;
        let mut req = SpawnRequest {
            id,
            command: command.into(),
            args: args.iter().map(|s| s.to_string()).collect(),
            env: vec![],
            cwd: None,
            pty: None,
        };
        f(&mut req);
        self.send(HostMsg::Spawn(req));
        id
    }

    /// Collects messages for `id` until it exits, acking output as a well-behaved host would.
    fn collect(&mut self, id: u32, run: &mut Run) {
        while run.status.is_none() && run.failed.is_none() {
            self.step(id, run, true);
        }
    }

    fn step(&mut self, id: u32, run: &mut Run, ack: bool) {
        match self.recv() {
            GuestMsg::Spawned { id: i, pid } if i == id => run.pid = Some(pid),
            GuestMsg::SpawnFailed { id: i, errno, .. } if i == id => run.failed = Some(errno),
            GuestMsg::Output {
                id: i,
                stream,
                data,
            } if i == id => {
                if ack {
                    let bytes = data.len() as u32;
                    self.send(HostMsg::OutputAck { id, stream, bytes });
                }
                match stream {
                    OutputStream::Stdout => run.stdout.extend(data),
                    OutputStream::Stderr => run.stderr.extend(data),
                }
            }
            GuestMsg::Exited { id: i, status } if i == id => run.status = Some(status),
            GuestMsg::StdinAck { .. } => {}
            m => panic!("unexpected message {m:?}"),
        }
    }

    fn run(&mut self, command: &str, args: &[&str], f: impl FnOnce(&mut SpawnRequest)) -> Run {
        let id = self.spawn(command, args, f);
        let mut run = Run::default();
        self.collect(id, &mut run);
        run
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        self.agent.kill().ok();
        self.agent.wait().ok();
    }
}

fn text(b: &[u8]) -> &str {
    std::str::from_utf8(b).unwrap()
}

#[test]
fn exit_code_and_separate_streams() {
    let mut host = Host::start();
    let r = host.run("sh", &["-c", "echo out; echo err >&2; exit 3"], |_| {});
    assert!(r.pid.is_some());
    assert_eq!(text(&r.stdout), "out\n");
    assert_eq!(text(&r.stderr), "err\n");
    assert_eq!(r.status, Some(ExitStatus::Code(3)));
}

#[test]
fn env_and_cwd() {
    let mut host = Host::start();
    let r = host.run("sh", &["-c", "echo $FOO; pwd"], |req| {
        req.env = vec![("FOO".into(), "bar baz".into())];
        req.cwd = Some("/tmp".into());
    });
    assert_eq!(text(&r.stdout), "bar baz\n/tmp\n");
    assert_eq!(r.status, Some(ExitStatus::Code(0)));
}

#[test]
fn spawn_failure_reports_errno() {
    let mut host = Host::start();
    let r = host.run("/nonexistent/binary", &[], |_| {});
    assert_eq!(r.failed, Some(2)); // ENOENT
    // The session stays usable.
    assert_eq!(
        host.run("true", &[], |_| {}).status,
        Some(ExitStatus::Code(0))
    );
}

#[test]
fn signal_terminates() {
    let mut host = Host::start();
    let id = host.spawn("sleep", &["100"], |_| {});
    let mut run = Run::default();
    while run.pid.is_none() {
        host.step(id, &mut run, true);
    }
    host.send(HostMsg::Signal { id, signal: 15 });
    host.collect(id, &mut run);
    assert_eq!(run.status, Some(ExitStatus::Signal(15)));
}

#[test]
fn piped_stdin_is_fully_delivered() {
    let mut host = Host::start();
    let total = 4 * 1024 * 1024;
    let id = host.spawn("wc", &["-c"], |_| {});
    let chunk = vec![7u8; MAX_CHUNK];
    let (mut sent, mut unacked) = (0usize, 0usize);
    let mut run = Run::default();
    while sent < total {
        if unacked + chunk.len() <= DEFAULT_WINDOW as usize {
            host.send(HostMsg::Stdin {
                id,
                data: chunk.clone(),
            });
            sent += chunk.len();
            unacked += chunk.len();
            continue;
        }
        match host.recv() {
            GuestMsg::StdinAck { bytes, .. } => unacked -= bytes as usize,
            GuestMsg::Spawned { pid, .. } => run.pid = Some(pid),
            m => panic!("unexpected {m:?}"),
        }
    }
    host.send(HostMsg::CloseStdin { id });
    host.collect(id, &mut run);
    assert_eq!(text(&run.stdout).trim(), total.to_string());
    assert_eq!(run.status, Some(ExitStatus::Code(0)));
}

#[test]
fn output_respects_flow_control_window() {
    let mut host = Host::start();
    let id = host.spawn("head", &["-c", "1000000", "/dev/zero"], |_| {});
    let mut run = Run::default();
    // Without acks the agent must stop at exactly one window.
    loop {
        match host.rx.recv_timeout(Duration::from_millis(500)) {
            Ok(GuestMsg::Spawned { pid, .. }) => run.pid = Some(pid),
            Ok(GuestMsg::Output { data, .. }) => run.stdout.extend(data),
            Ok(m) => panic!("unexpected {m:?}"),
            Err(RecvTimeoutError::Timeout) => break,
            Err(e) => panic!("{e}"),
        }
    }
    assert_eq!(run.stdout.len(), DEFAULT_WINDOW as usize);
    let bytes = run.stdout.len() as u32;
    host.send(HostMsg::OutputAck {
        id,
        stream: OutputStream::Stdout,
        bytes,
    });
    host.collect(id, &mut run);
    assert_eq!(run.stdout.len(), 1_000_000);
    assert_eq!(run.status, Some(ExitStatus::Code(0)));
}

#[test]
fn pty_size_resize_and_ctrl_c() {
    let mut host = Host::start();
    let id = host.spawn(
        "sh",
        &["-c", "stty size; read x; stty size; sleep 100"],
        |req| {
            req.pty = Some(PtySize {
                cols: 100,
                rows: 30,
            });
        },
    );
    let mut run = Run::default();
    while !text(&run.stdout).contains("30 100") {
        host.step(id, &mut run, true);
    }
    host.send(HostMsg::Resize {
        id,
        size: PtySize {
            cols: 120,
            rows: 40,
        },
    });
    host.send(HostMsg::Stdin {
        id,
        data: b"\n".to_vec(),
    });
    while !text(&run.stdout).contains("40 120") {
        host.step(id, &mut run, true);
    }
    // Ctrl-C through the terminal interrupts the foreground job. A ^C that lands while sh is
    // between commands is deferred by the shell, so repeat until the job dies.
    for _ in 0..20 {
        host.send(HostMsg::Stdin { id, data: vec![3] });
        let deadline = std::time::Instant::now() + Duration::from_millis(500);
        while run.status.is_none() && std::time::Instant::now() < deadline {
            match host.rx.recv_timeout(Duration::from_millis(50)) {
                Ok(GuestMsg::Exited { status, .. }) => run.status = Some(status),
                Ok(GuestMsg::Output { stream, data, .. }) => {
                    let bytes = data.len() as u32;
                    host.send(HostMsg::OutputAck { id, stream, bytes });
                }
                Ok(_) | Err(RecvTimeoutError::Timeout) => {}
                Err(e) => panic!("{e}"),
            }
        }
        if run.status.is_some() {
            break;
        }
    }
    assert!(run.stderr.is_empty());
    assert!(
        matches!(
            run.status,
            Some(ExitStatus::Signal(2)) | Some(ExitStatus::Code(130))
        ),
        "{:?}",
        run.status
    );
}

#[test]
fn unknown_process_is_an_error_not_a_crash() {
    let mut host = Host::start();
    host.send(HostMsg::Signal { id: 99, signal: 9 });
    assert!(matches!(host.recv(), GuestMsg::Error { .. }));
    assert_eq!(
        host.run("true", &[], |_| {}).status,
        Some(ExitStatus::Code(0))
    );
}
