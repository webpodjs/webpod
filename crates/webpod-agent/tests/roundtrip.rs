//! Native round trip: drives the real agent binary over --stdio with the host side of the protocol.
#![cfg(target_os = "linux")]

use std::io::BufReader;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::Duration;

use webpod_agent_proto::{
    DEFAULT_WINDOW, ExitStatus, FileType, FsError, FsEvent, FsEventKind, FsOp, FsReply, GuestMsg,
    HostMsg, MAX_CHUNK, MAX_FRAME, OutputStream, PROTOCOL_VERSION, PtySize, SpawnRequest,
    write_message,
};

const TIMEOUT: Duration = Duration::from_secs(10);
/// For requests that `sync()` (Sync of everything, Freeze): that flushes every file system of the machine, so its
/// time is the whole page cache's writeback, not the agent's; on a CI runner right after the workspace's build, more
/// than TIMEOUT.
const SYNC_TIMEOUT: Duration = Duration::from_secs(120);

struct Host {
    agent: Child,
    tx: ChildStdin,
    rx: Receiver<GuestMsg>,
    next_id: u32,
    /// Zero bytes before the agent's Hello: the preamble of an agent process after one that died.
    preamble: Arc<AtomicUsize>,
    /// Hello's `session=`, which the host's Rejoin names.
    session: u64,
    /// How long `recv` waits.
    timeout: Duration,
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
        Self::start_with(&[])
    }

    fn start_with(env: &[(&str, &str)]) -> Self {
        let mut cmd = Command::new(env!("CARGO_BIN_EXE_webpod-agent"));
        cmd.arg("--stdio").envs(env.iter().copied());
        Self::start_cmd(cmd)
    }

    /// The agent as pod-init starts it: in a `&` subshell, so with SIGINT and SIGQUIT ignored.
    fn start_ignoring_int() -> Self {
        let mut cmd = Command::new("sh");
        cmd.args([
            "-c",
            "trap '' INT QUIT; exec \"$0\" --stdio",
            env!("CARGO_BIN_EXE_webpod-agent"),
        ]);
        Self::start_cmd(cmd)
    }

    fn start_cmd(cmd: Command) -> Self {
        let mut host = Self::start_unanswered(cmd);
        // As the SDK: Rejoin to an agent with `rejoin` (a session that drops its input up to it waits for it).
        host.send(HostMsg::Rejoin {
            version: PROTOCOL_VERSION,
            session: host.session,
        });
        host
    }

    /// The agent's Hello read, not answered.
    fn start_unanswered(mut cmd: Command) -> Self {
        let mut agent = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let tx = agent.stdin.take().unwrap();
        let mut out = BufReader::new(agent.stdout.take().unwrap());
        let (msg_tx, rx) = mpsc::channel();
        let preamble = Arc::new(AtomicUsize::new(0));
        let zeros = preamble.clone();
        thread::spawn(move || {
            use std::io::Read;
            use webpod_agent_proto::Message;
            loop {
                let mut head = [0u8; 4];
                if out.read_exact(&mut head).is_err() {
                    return;
                }
                let len = u32::from_le_bytes(head) as usize;
                if len == 0 {
                    zeros.fetch_add(4, Ordering::SeqCst);
                    continue;
                }
                let mut body = vec![0; len];
                if out.read_exact(&mut body).is_err() {
                    return;
                }
                let m = GuestMsg::decode_body(&body).expect("a frame that decodes");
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
            preamble,
            session: 0,
            timeout: TIMEOUT,
        };
        match host.recv() {
            GuestMsg::Hello { version, agent } => {
                assert_eq!(version, PROTOCOL_VERSION);
                assert!(agent.starts_with("webpod-agent"));
                // The kernel's pid_max, which the host's own pids stay above.
                let pid_max = std::fs::read_to_string("/proc/sys/kernel/pid_max").unwrap();
                let word = format!("pid-max={}", pid_max.trim());
                assert!(agent.split(' ').any(|w| w == word), "{agent}");
                assert!(agent.split(' ').any(|w| w == "rejoin"), "{agent}");
                assert!(agent.split(' ').any(|w| w == "fs-watched"), "{agent}");
                host.session = session_of(&agent);
            }
            m => panic!("expected hello, got {m:?}"),
        }
        host
    }

    fn send(&mut self, msg: HostMsg) {
        write_message(&mut self.tx, &msg).unwrap();
    }

    fn recv(&self) -> GuestMsg {
        self.rx
            .recv_timeout(self.timeout)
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
            user: None,
            landlock: vec![],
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

impl Host {
    fn fs(&mut self, op: FsOp) -> Result<FsReply, FsError> {
        let req = self.next_id;
        self.next_id += 1;
        self.send(HostMsg::Fs { req, op });
        loop {
            match self.recv() {
                GuestMsg::FsResult { req: r, result } if r == req => return result,
                GuestMsg::FsEvents { .. } => {}
                m => panic!("unexpected {m:?}"),
            }
        }
    }

    fn ok(&mut self, op: FsOp) -> FsReply {
        self.fs(op).unwrap()
    }
}

/// Hello's `session=<hex>`.
fn session_of(agent: &str) -> u64 {
    let hex = agent
        .split(' ')
        .find_map(|w| w.strip_prefix("session="))
        .unwrap_or_else(|| panic!("no session in {agent}"));
    u64::from_str_radix(hex, 16).unwrap()
}

fn scratch(tag: &str) -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!(
        "/tmp/webpod-agent-test-{tag}-{}-{nanos}",
        std::process::id()
    )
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

/// /proc/<pid>/stat's process group and state (None once the process is gone).
fn stat(pid: u32) -> Option<(u32, char)> {
    let s = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let mut f = s.rsplit_once(')')?.1.split_whitespace();
    let state = f.next()?.chars().next()?;
    Some((f.nth(1)?.parse().ok()?, state))
}

#[test]
fn kill_with_a_users_permission_reaches_a_process_group() {
    let mut host = Host::start();
    // A shell with a child of its own, whose pid it prints: the spawn is a process group.
    let id = host.spawn("sh", &["-c", "sleep 100 & echo $!; wait"], |_| {});
    let mut run = Run::default();
    while run.pid.is_none() || !run.stdout.ends_with(b"\n") {
        host.step(id, &mut run, true);
    }
    let pid = run.pid.unwrap();
    let child: u32 = text(&run.stdout).trim().parse().unwrap();
    assert_eq!(stat(pid).map(|s| s.0), Some(pid));
    assert_eq!(stat(child).map(|s| s.0), Some(pid));
    let mut kill = |host: &mut Host, req: u32, pid: i32, signal: u8, uid: u32| -> i32 {
        host.send(HostMsg::Kill {
            req,
            pid,
            signal,
            uid,
        });
        loop {
            match host.recv() {
                GuestMsg::Killed { req: r, errno } if r == req => return errno,
                GuestMsg::Exited { id: i, status } if i == id => run.status = Some(status),
                m => panic!("unexpected message {m:?}"),
            }
        }
    };
    // Another user may not signal it; no process has the largest pid.
    assert_eq!(kill(&mut host, 1, pid as i32, 0, 65534), libc::EPERM);
    assert_eq!(kill(&mut host, 2, i32::MAX, 0, 0), libc::ESRCH);
    assert_eq!(kill(&mut host, 3, pid as i32, 0, 0), 0);
    // The group: the shell and its child.
    assert_eq!(kill(&mut host, 4, -(pid as i32), 15, 0), 0);
    if run.status.is_none() {
        host.collect(id, &mut run);
    }
    assert_eq!(run.status, Some(ExitStatus::Signal(15)));
    let gone = (0..100).any(|_| {
        thread::sleep(Duration::from_millis(20));
        stat(child).is_none_or(|s| s.1 == 'Z')
    });
    assert!(gone, "the shell's child is still running");
}

#[test]
fn children_get_default_signal_dispositions() {
    let mut host = Host::start_ignoring_int();
    let r = host.run("sh", &["-c", "grep SigIgn /proc/self/status"], |_| {});
    assert_eq!(text(&r.stdout), "SigIgn:\t0000000000000000\n");
    let r = host.run("sh", &["-c", "kill -s INT $$"], |_| {});
    assert_eq!(r.status, Some(ExitStatus::Signal(2)));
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

#[test]
fn fs_operations() {
    let mut host = Host::start();
    let root = scratch("fs");
    let p = |s: &str| format!("{root}/{s}");
    host.ok(FsOp::Mkdir {
        path: p("a/b"),
        mode: 0o755,
        recursive: true,
    });
    let errno = host
        .fs(FsOp::Mkdir {
            path: p("a/b"),
            mode: 0o755,
            recursive: false,
        })
        .unwrap_err()
        .errno;
    assert_eq!(errno, 17); // EEXIST

    // Chunked write and read of a file larger than one chunk.
    let data: Vec<u8> = (0..1_200_000u32).map(|i| (i % 251) as u8).collect();
    let chunk = webpod_agent_proto::MAX_FS_CHUNK as usize;
    for (i, part) in data.chunks(chunk).enumerate() {
        let op = FsOp::Write {
            path: p("a/f.bin"),
            offset: (i * chunk) as u64,
            data: part.to_vec(),
            create: true,
            truncate: i == 0,
            mode: 0o640,
        };
        host.ok(op);
    }
    let mut back = Vec::new();
    loop {
        let op = FsOp::Read {
            path: p("a/f.bin"),
            offset: back.len() as u64,
            len: u32::MAX,
        };
        let FsReply::Data(d) = host.ok(op) else {
            panic!()
        };
        if d.is_empty() {
            break;
        }
        back.extend(d);
    }
    assert_eq!(back, data);
    let FsReply::Stat(st) = host.ok(FsOp::Stat {
        path: p("a/f.bin"),
        follow: true,
    }) else {
        panic!()
    };
    assert_eq!(
        (st.file_type, st.size, st.mode),
        (FileType::File, data.len() as u64, 0o640)
    );
    assert!(st.mtime_ms > 1_600_000_000_000);

    host.ok(FsOp::Chmod {
        path: p("a/f.bin"),
        mode: 0o600,
    });
    host.ok(FsOp::Rename {
        from: p("a/f.bin"),
        to: p("a/g.bin"),
    });
    host.ok(FsOp::Symlink {
        target: "g.bin".into(),
        path: p("a/link"),
    });
    assert_eq!(
        host.ok(FsOp::ReadLink { path: p("a/link") }),
        FsReply::Path("g.bin".into())
    );
    let FsReply::Stat(l) = host.ok(FsOp::Stat {
        path: p("a/link"),
        follow: false,
    }) else {
        panic!()
    };
    assert_eq!(l.file_type, FileType::Symlink);
    let FsReply::Stat(f) = host.ok(FsOp::Stat {
        path: p("a/link"),
        follow: true,
    }) else {
        panic!()
    };
    assert_eq!((f.file_type, f.mode), (FileType::File, 0o600));

    let FsReply::Entries(entries) = host.ok(FsOp::ReadDir { path: p("a") }) else {
        panic!()
    };
    let names: Vec<_> = entries
        .iter()
        .map(|e| (e.name.as_str(), e.file_type))
        .collect();
    assert_eq!(
        names,
        [
            ("b", FileType::Dir),
            ("g.bin", FileType::File),
            ("link", FileType::Symlink)
        ]
    );

    let read_dir = host.fs(FsOp::Read {
        path: p("a"),
        offset: 0,
        len: 10,
    });
    assert_eq!(read_dir.unwrap_err().errno, 21); // EISDIR
    let not_empty = host.fs(FsOp::Remove {
        path: p("a"),
        recursive: false,
    });
    assert_eq!(not_empty.unwrap_err().errno, 39); // ENOTEMPTY
    host.ok(FsOp::Remove {
        path: root.clone(),
        recursive: true,
    });
    let gone = host.fs(FsOp::Stat {
        path: root.clone(),
        follow: false,
    });
    assert_eq!(gone.unwrap_err().errno, 2); // ENOENT
    let relative = host.fs(FsOp::Stat {
        path: "tmp".into(),
        follow: false,
    });
    assert_eq!(relative.unwrap_err().errno, 22); // EINVAL
}

#[test]
fn fs_watch_reports_coalesced_changes() {
    let mut host = Host::start();
    let root = scratch("watch");
    std::fs::create_dir_all(&root).unwrap();
    host.ok(FsOp::Watch {
        watch: 1,
        path: root.clone(),
        recursive: true,
    });

    std::fs::write(format!("{root}/a"), b"1").unwrap();
    std::fs::create_dir(format!("{root}/sub")).unwrap();
    // Give the agent a moment to add the new directory's watch.
    thread::sleep(Duration::from_millis(100));
    std::fs::write(format!("{root}/sub/b"), b"2").unwrap();
    std::fs::remove_file(format!("{root}/a")).unwrap();

    let want = [
        FsEvent {
            kind: FsEventKind::Create,
            path: format!("{root}/a"),
        },
        FsEvent {
            kind: FsEventKind::Create,
            path: format!("{root}/sub"),
        },
        FsEvent {
            kind: FsEventKind::Create,
            path: format!("{root}/sub/b"),
        },
        FsEvent {
            kind: FsEventKind::Delete,
            path: format!("{root}/a"),
        },
    ];
    let mut seen: Vec<FsEvent> = Vec::new();
    let deadline = std::time::Instant::now() + TIMEOUT;
    while !want.iter().all(|w| seen.contains(w)) {
        assert!(
            std::time::Instant::now() < deadline,
            "missing events, saw {seen:?}"
        );
        match host.recv() {
            GuestMsg::FsEvents { watch: 1, events } => seen.extend(events),
            m => panic!("unexpected {m:?}"),
        }
    }
    // Batches are coalesced: never the same event twice in a row.
    assert!(seen.windows(2).all(|w| w[0] != w[1]), "{seen:?}");

    host.ok(FsOp::Unwatch { watch: 1 });
    std::fs::write(format!("{root}/c"), b"3").unwrap();
    assert!(host.rx.recv_timeout(Duration::from_millis(300)).is_err());
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn fs_sync_flushes_a_file_or_everything() {
    let root = scratch("fs-sync");
    std::fs::create_dir_all(&root).unwrap();
    let mut host = Host::start();
    let f = format!("{root}/f");
    host.ok(FsOp::Write {
        path: f.clone(),
        offset: 0,
        data: b"durable".to_vec(),
        create: true,
        truncate: true,
        mode: 0o644,
    });
    host.ok(FsOp::Sync { path: f.clone() });
    host.timeout = SYNC_TIMEOUT;
    host.ok(FsOp::Sync {
        path: String::new(),
    });
    host.timeout = TIMEOUT;
    let e = host.fs(FsOp::Sync {
        path: format!("{root}/missing"),
    });
    assert!(
        matches!(e, Err(FsError { errno, .. }) if errno == libc::ENOENT),
        "{e:?}"
    );
    assert_eq!(std::fs::read(&f).unwrap(), b"durable");
    std::fs::remove_dir_all(&root).unwrap();
}

const TEST_CA: &str = "-----BEGIN CERTIFICATE-----\nTUlJQnRlc3RjYQ==\n-----END CERTIFICATE-----\n";

#[test]
fn install_ca_appends_to_trust_stores_and_env() {
    let root = scratch("ca");
    let p = |s: &str| format!("{root}{s}");
    for dir in [
        "/etc/ssl/certs",
        "/usr/local/share/ca-certificates",
        "/usr/lib/python3.11/site-packages/certifi",
        "/usr/lib/python3.11/site-packages/pip/_vendor/certifi",
    ] {
        std::fs::create_dir_all(p(dir)).unwrap();
    }
    let system = "-----BEGIN CERTIFICATE-----\nU1lTVEVN\n-----END CERTIFICATE-----";
    std::fs::write(p("/etc/ssl/certs/ca-certificates.crt"), system).unwrap();
    // Alpine: the LibreSSL bundle path is a symlink to the same store.
    std::os::unix::fs::symlink("certs/ca-certificates.crt", p("/etc/ssl/cert.pem")).unwrap();
    std::fs::write(
        p("/usr/lib/python3.11/site-packages/certifi/cacert.pem"),
        "CERTIFI\n",
    )
    .unwrap();
    std::fs::write(
        p("/usr/lib/python3.11/site-packages/pip/_vendor/certifi/cacert.pem"),
        "PIP\n",
    )
    .unwrap();

    let mut host = Host::start_with(&[("WEBPOD_AGENT_SYSROOT", &root)]);
    for req in [1, 2] {
        host.send(HostMsg::InstallCa {
            req,
            pem: TEST_CA.into(),
        });
        match host.recv() {
            GuestMsg::CaInstalled {
                req: r,
                bundle,
                warnings,
            } => {
                assert_eq!(r, req);
                assert_eq!(
                    bundle.as_deref(),
                    Some("/etc/ssl/certs/ca-certificates.crt")
                );
                assert!(warnings.is_empty(), "{warnings:?}");
            }
            m => panic!("unexpected {m:?}"),
        }
        // Not a live root: nothing slow to do, settled right away.
        match host.recv() {
            GuestMsg::CaSettled { req: r, warnings } => assert_eq!((r, warnings.len()), (req, 0)),
            m => panic!("unexpected {m:?}"),
        }
    }
    let read = |s: &str| std::fs::read_to_string(p(s)).unwrap();
    // Appended exactly once (idempotent), system roots kept.
    let bundle = read("/etc/ssl/certs/ca-certificates.crt");
    assert!(bundle.starts_with(system), "{bundle}");
    assert_eq!(bundle.matches("TUlJQnRlc3RjYQ==").count(), 1);
    for f in [
        "/usr/lib/python3.11/site-packages/certifi/cacert.pem",
        "/usr/lib/python3.11/site-packages/pip/_vendor/certifi/cacert.pem",
    ] {
        assert_eq!(read(f).matches("TUlJQnRlc3RjYQ==").count(), 1, "{f}");
    }
    assert_eq!(read("/etc/webpod/pod-ca.pem"), TEST_CA);
    let anchors = || -> Vec<String> {
        std::fs::read_dir(p("/usr/local/share/ca-certificates"))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect()
    };
    let first_anchor = anchors();
    assert_eq!(first_anchor.len(), 1);
    assert!(first_anchor[0].starts_with("webpod-pod-ca-") && first_anchor[0].ends_with(".crt"));
    assert_eq!(
        read(&format!(
            "/usr/local/share/ca-certificates/{}",
            first_anchor[0]
        )),
        TEST_CA
    );
    let profile = read("/etc/profile.d/webpod-ca.sh");
    assert!(profile.contains("export NODE_EXTRA_CA_CERTS=/etc/webpod/pod-ca.pem"));
    assert!(profile.contains("export REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt"));

    // Spawned processes get the CA environment.
    let vars = [
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
        "NODE_EXTRA_CA_CERTS",
        "PIP_CERT",
        "CURL_CA_BUNDLE",
        "GIT_SSL_CAINFO",
        "DENO_CERT",
        "AWS_CA_BUNDLE",
        "CARGO_HTTP_CAINFO",
    ];
    let script = vars
        .iter()
        .map(|v| format!("echo ${v}"))
        .collect::<Vec<_>>()
        .join(";");
    let r = host.run("sh", &["-c", &script], |_| {});
    let b = "/etc/ssl/certs/ca-certificates.crt";
    let want = [
        b,
        "/etc/ssl/certs",
        "/etc/webpod/pod-ca.pem",
        b,
        b,
        b,
        b,
        b,
        b,
    ]
    .map(|s| format!("{s}\n"))
    .concat();
    assert_eq!(text(&r.stdout), want);

    // A new CA replaces the old one everywhere; system roots stay.
    let rotated = "-----BEGIN CERTIFICATE-----\nUk9UQVRFRA==\n-----END CERTIFICATE-----\n";
    host.send(HostMsg::InstallCa {
        req: 9,
        pem: rotated.into(),
    });
    assert!(matches!(
        host.recv(),
        GuestMsg::CaInstalled {
            bundle: Some(_),
            ..
        }
    ));
    assert!(matches!(host.recv(), GuestMsg::CaSettled { .. }));
    for f in [
        "/etc/ssl/certs/ca-certificates.crt",
        "/usr/lib/python3.11/site-packages/certifi/cacert.pem",
    ] {
        let s = read(f);
        assert!(
            !s.contains("TUlJQnRlc3RjYQ==") && s.contains("Uk9UQVRFRA=="),
            "{f}: {s}"
        );
    }
    assert!(read("/etc/ssl/certs/ca-certificates.crt").starts_with(system));
    let second_anchor = anchors();
    assert_eq!(second_anchor.len(), 1);
    assert_ne!(second_anchor, first_anchor);

    // Keys are refused.
    host.send(HostMsg::InstallCa {
        req: 3,
        pem: "-----BEGIN PRIVATE KEY-----\n".into(),
    });
    match host.recv() {
        GuestMsg::CaInstalled {
            bundle: None,
            warnings,
            ..
        } => assert_eq!(warnings.len(), 1),
        m => panic!("unexpected {m:?}"),
    }
    std::fs::remove_dir_all(&root).unwrap();
}

///: OpenSSL clients load the Pod CA alone and look up public roots in a hash directory.
#[test]
fn install_ca_indexes_the_bundle_for_openssl_clients() {
    let root = scratch("ca-index");
    let p = |s: &str| format!("{root}{s}");
    std::fs::create_dir_all(p("/etc/ssl/certs")).unwrap();
    let isrg = include_str!("../src/testdata/isrg-root-x1.pem");
    let certum = include_str!("../src/testdata/certum-trusted-network-ca.pem");
    let pod = include_str!("../src/testdata/pod-ca.pem");
    let system = format!("{isrg}{certum}");
    std::fs::write(p("/etc/ssl/certs/ca-certificates.crt"), &system).unwrap();

    let mut host = Host::start_with(&[("WEBPOD_AGENT_SYSROOT", &root)]);
    let install = |host: &mut Host, req| {
        host.send(HostMsg::InstallCa {
            req,
            pem: pod.into(),
        });
        assert!(matches!(
            host.recv(),
            GuestMsg::CaInstalled {
                bundle: Some(_),
                ..
            }
        ));
        match host.recv() {
            GuestMsg::CaSettled { warnings, .. } => assert!(warnings.is_empty(), "{warnings:?}"),
            m => panic!("unexpected {m:?}"),
        }
    };
    install(&mut host, 1);
    let read = |s: &str| std::fs::read_to_string(p(s)).unwrap();
    // `openssl x509 -subject_hash` names, the Pod CA among them.
    for (name, pem) in [
        ("4042bcee.0", isrg),
        ("48bec511.0", certum),
        ("fed0a49a.0", pod),
    ] {
        assert_eq!(
            read(&format!("/etc/webpod/certs/{name}")).trim(),
            pem.trim(),
            "{name}"
        );
    }
    let env = |host: &mut Host| {
        let r = host.run(
            "sh",
            &["-c", "echo $SSL_CERT_FILE $SSL_CERT_DIR $CURL_CA_BUNDLE"],
            |_| {},
        );
        text(&r.stdout).trim().to_string()
    };
    let fast = "/etc/webpod/pod-ca.pem /etc/webpod/certs /etc/ssl/certs/ca-certificates.crt";
    assert_eq!(env(&mut host), fast);
    assert!(
        read("/etc/profile.d/webpod-ca.sh").contains("export SSL_CERT_FILE=/etc/webpod/pod-ca.pem")
    );

    // A later boot (new agent) with the same CA uses the directory at once.
    drop(host);
    let mut host = Host::start_with(&[("WEBPOD_AGENT_SYSROOT", &root)]);
    install(&mut host, 2);
    assert_eq!(env(&mut host), fast);

    // The bundle changed meanwhile (a package update): back to the full bundle until re-indexed.
    std::fs::write(p("/etc/ssl/certs/ca-certificates.crt"), isrg).unwrap();
    drop(host);
    let mut host = Host::start_with(&[("WEBPOD_AGENT_SYSROOT", &root)]);
    install(&mut host, 3);
    assert_eq!(env(&mut host), fast);
    assert!(std::fs::metadata(p("/etc/webpod/certs/48bec511.0")).is_err());
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn fs_notify_replays_external_changes_for_inotify() {
    use std::os::unix::fs::MetadataExt;
    let mut host = Host::start();
    let root = scratch("notify");
    std::fs::create_dir_all(&root).unwrap();
    let (a, b, gone) = (
        format!("{root}/a"),
        format!("{root}/b"),
        format!("{root}/gone"),
    );
    let (newdir, full) = (format!("{root}/newdir"), format!("{root}/full"));
    std::fs::write(&a, b"page edit").unwrap();
    std::fs::write(&b, b"new from page").unwrap();
    std::fs::create_dir(&newdir).unwrap();
    std::fs::create_dir(&full).unwrap();
    std::fs::write(format!("{full}/x"), b"x").unwrap();
    let before = std::fs::metadata(&a).unwrap();
    // The agent's own inotify watch stands in for a guest watcher (vite, nodemon, ...).
    host.ok(FsOp::Watch {
        watch: 1,
        path: root.clone(),
        recursive: true,
    });

    let change = |kind, path: &str| FsEvent {
        kind,
        path: path.to_string(),
    };
    host.send(HostMsg::FsNotify {
        changes: vec![
            change(FsEventKind::Modify, &a),
            change(FsEventKind::Create, &b),
            change(FsEventKind::Delete, &gone),
            change(FsEventKind::Overflow, &root),
            change(FsEventKind::Create, &newdir),
            change(FsEventKind::Create, &full),
        ],
    });
    let mut seen: Vec<FsEvent> = Vec::new();
    let mut wait_for = |want: &[FsEvent], host: &mut Host| {
        let deadline = std::time::Instant::now() + TIMEOUT;
        while !want.iter().all(|w| seen.contains(w)) {
            assert!(
                std::time::Instant::now() < deadline,
                "missing events, saw {seen:?}"
            );
            match host.recv() {
                GuestMsg::FsEvents { events, .. } => seen.extend(events),
                m => panic!("unexpected {m:?}"),
            }
        }
    };
    wait_for(
        &[
            change(FsEventKind::Modify, &a),
            change(FsEventKind::Create, &b),
            change(FsEventKind::Create, &gone),
            change(FsEventKind::Delete, &gone),
            // An empty directory is made again (a recursive watcher adds a watch for it); one with
            // entries is touched in place.
            change(FsEventKind::Create, &newdir),
            change(FsEventKind::Modify, &full),
        ],
        &mut host,
    );
    // The watcher watches the remade directory.
    let later = format!("{newdir}/later");
    std::fs::write(&later, b"").unwrap();
    wait_for(&[change(FsEventKind::Create, &later)], &mut host);
    // FsReplay: the same, answered once done (replayed: the watch above is a mark on this device).
    let replayed = format!("{root}/replayed");
    std::fs::write(&replayed, b"r").unwrap();
    host.send(HostMsg::FsReplay {
        req: 77,
        changes: vec![change(FsEventKind::Create, &replayed)],
    });
    let deadline = std::time::Instant::now() + TIMEOUT;
    let mut answered = false;
    while !(answered && seen.contains(&change(FsEventKind::Create, &replayed))) {
        assert!(
            std::time::Instant::now() < deadline,
            "no FsReplay answer or event, saw {seen:?}"
        );
        match host.recv() {
            GuestMsg::FsEvents { events, .. } => seen.extend(events),
            GuestMsg::Result {
                req: 77,
                errno,
                message,
            } => {
                assert_eq!(errno, 0);
                // (not "unwatched": the watch above is on this file system)
                assert_eq!(message, "");
                answered = true;
            }
            m => panic!("unexpected {m:?}"),
        }
    }
    std::fs::remove_file(&replayed).unwrap();
    // Replays leave content and timestamps alone and no temp files behind.
    let after = std::fs::metadata(&a).unwrap();
    assert_eq!(
        (after.mtime(), after.mtime_nsec()),
        (before.mtime(), before.mtime_nsec())
    );
    assert_eq!(std::fs::read(&b).unwrap(), b"new from page");
    let mut names: Vec<_> = std::fs::read_dir(&root)
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .collect();
    names.sort();
    assert_eq!(names, ["a", "b", "full", "newdir"]);
    std::fs::remove_dir_all(&root).unwrap();
}

#[test]
fn image_config_sets_env_cwd_and_user() {
    let dir = scratch("image");
    std::fs::create_dir_all(&dir).unwrap();
    let config = format!("{dir}/image.json");
    let root = unsafe { libc::geteuid() } == 0;
    let user_field = if root { r#", "user": "nobody""# } else { "" };
    std::fs::write(
        &config,
        format!(
            r#"{{ "env": ["FOO=from image", "PATH=/usr/bin:/bin"], "workingDir": "/tmp"{user_field}, "cmd": ["sh"] }}"#
        ),
    )
    .unwrap();
    let mut host = Host::start_with(&[
        ("WEBPOD_AGENT_IMAGE_CONFIG", &config),
        ("AGENT_ONLY", "leak"),
    ]);
    if root {
        let script = "echo $FOO; pwd; id -u; echo $USER; echo x$AGENT_ONLY";
        let r = host.run("sh", &["-c", script], |_| {});
        assert_eq!(
            r.status,
            Some(ExitStatus::Code(0)),
            "failed={:?} stderr={}",
            r.failed,
            text(&r.stderr)
        );
        let nobody = std::fs::read_to_string("/etc/passwd")
            .unwrap()
            .lines()
            .find(|l| l.starts_with("nobody:"))
            .map(|l| l.split(':').nth(2).unwrap().to_string())
            .unwrap();
        assert_eq!(
            text(&r.stdout),
            format!("from image\n/tmp\n{nobody}\nnobody\nx\n")
        );
        // Per-spawn overrides: user, cwd, env.
        let r = host.run("sh", &["-c", "id -u; pwd; echo $FOO"], |req| {
            req.user = Some("0:0".into());
            req.cwd = Some("/".into());
            req.env = vec![("FOO".into(), "override".into())];
        });
        assert_eq!(text(&r.stdout), "0\n/\noverride\n");
    } else {
        let script = "echo $FOO; pwd; echo x$AGENT_ONLY";
        let r = host.run("sh", &["-c", script], |_| {});
        assert_eq!(
            r.status,
            Some(ExitStatus::Code(0)),
            "failed={:?} stderr={}",
            r.failed,
            text(&r.stderr)
        );
        assert_eq!(text(&r.stdout), "from image\n/tmp\nx\n");
        // Per-spawn overrides: cwd, env.
        let r = host.run("sh", &["-c", "pwd; echo $FOO"], |req| {
            req.cwd = Some("/".into());
            req.env = vec![("FOO".into(), "override".into())];
        });
        assert_eq!(text(&r.stdout), "/\noverride\n");
        let r = host.run("true", &[], |req| req.user = Some("nobody".into()));
        assert_eq!(r.failed, Some(libc::EPERM));
    }
    let r = host.run("true", &[], |req| req.user = Some("no-such-user".into()));
    assert_eq!(r.failed, Some(22)); // EINVAL
    std::fs::remove_dir_all(&dir).unwrap();
}

/// No user (the request's or the image's): the agent's own, whose HOME, USER and LOGNAME come from its passwd entry
/// where the image's env sets none, as a container runtime's.
#[test]
fn without_a_user_home_user_and_logname_are_the_agents_own() {
    let dir = scratch("image-nouser");
    std::fs::create_dir_all(&dir).unwrap();
    let uid = unsafe { libc::getuid() }.to_string();
    let entry: Vec<String> = std::fs::read_to_string("/etc/passwd")
        .unwrap()
        .lines()
        .map(|l| l.split(':').map(String::from).collect::<Vec<_>>())
        .find(|f| f.len() >= 7 && f[2] == uid)
        .expect("the test's uid in /etc/passwd");
    let script = "echo $HOME; echo $USER; echo $LOGNAME";
    for (env, want) in [
        (
            r#"["PATH=/usr/bin:/bin"]"#,
            format!("{}\n{}\n{}\n", entry[5], entry[0], entry[0]),
        ),
        (
            r#"["PATH=/usr/bin:/bin", "HOME=/image", "USER=img"]"#,
            format!("/image\nimg\n{}\n", entry[0]),
        ),
    ] {
        let config = format!("{dir}/image.json");
        std::fs::write(&config, format!(r#"{{ "env": {env} }}"#)).unwrap();
        let mut host =
            Host::start_with(&[("WEBPOD_AGENT_IMAGE_CONFIG", &config), ("HOME", "/agent")]);
        let r = host.run("sh", &["-c", script], |_| {});
        assert_eq!(r.status, Some(ExitStatus::Code(0)), "{}", text(&r.stderr));
        assert_eq!(text(&r.stdout), want, "{env}");
        // The request's env still comes last.
        let r = host.run("sh", &["-c", script], |req| {
            req.env = vec![("HOME".into(), "/req".into())]
        });
        assert!(text(&r.stdout).starts_with("/req\n"), "{}", text(&r.stdout));
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

impl Host {
    fn result(&mut self, msg: HostMsg, req: u32) -> (i32, String) {
        self.send(msg);
        loop {
            match self.recv() {
                GuestMsg::Result {
                    req: r,
                    errno,
                    message,
                } if r == req => return (errno, message),
                GuestMsg::Spawned { .. }
                | GuestMsg::Output { .. }
                | GuestMsg::Exited { .. }
                | GuestMsg::StdinAck { .. } => {}
                m => panic!("unexpected {m:?}"),
            }
        }
    }
}

fn sh(cmd: &str) -> bool {
    Command::new("sh")
        .arg("-c")
        .arg(cmd)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

#[test]
fn freeze_thaw_and_auto_thaw() {
    let mut host = Host::start();
    // tmpfs cannot be frozen: the error is reported, not hidden.
    let tmp = scratch("tmpfs");
    std::fs::create_dir_all(&tmp).unwrap();
    let (errno, _) = host.result(
        HostMsg::Freeze {
            req: 1,
            paths: vec!["/nonexistent-dir".into()],
            timeout_ms: 1000,
        },
        1,
    );
    assert_eq!(errno, 2); // ENOENT
    assert_eq!(host.result(HostMsg::Thaw { req: 2 }, 2).0, 0); // idempotent

    // A real ext4 on a loop device, when the environment allows it.
    let img = format!("{tmp}/fs.img");
    let mnt = format!("{tmp}/mnt");
    std::fs::create_dir_all(&mnt).unwrap();
    if !sh(&format!(
        "truncate -s 32M {img} && mkfs.ext4 -q -F {img} && mount -o loop {img} {mnt}"
    )) {
        eprintln!("skipping ext4 freeze: cannot loop-mount here");
        std::fs::remove_dir_all(&tmp).ok();
        return;
    }
    // Freeze and the shells' `sync` flush every file system.
    host.timeout = SYNC_TIMEOUT;
    let (errno, msg) = host.result(
        HostMsg::Freeze {
            req: 3,
            paths: vec![mnt.clone()],
            timeout_ms: 60_000,
        },
        3,
    );
    assert_eq!(errno, 0, "{msg}");
    // A write blocks while frozen and completes after Thaw.
    let id = host.spawn("sh", &["-c", &format!("echo x > {mnt}/a && sync")], |_| {});
    let mut run = Run::default();
    let blocked = std::time::Instant::now();
    while run.pid.is_none() {
        host.step(id, &mut run, true);
    }
    assert!(
        host.rx.recv_timeout(Duration::from_millis(400)).is_err(),
        "write finished while frozen"
    );
    assert_eq!(host.result(HostMsg::Thaw { req: 4 }, 4).0, 0);
    host.collect(id, &mut run);
    assert_eq!(run.status, Some(ExitStatus::Code(0)));
    assert!(blocked.elapsed() >= Duration::from_millis(400));
    // Auto-thaw after the timeout.
    assert_eq!(
        host.result(
            HostMsg::Freeze {
                req: 5,
                paths: vec![mnt.clone()],
                timeout_ms: 300
            },
            5
        )
        .0,
        0
    );
    let t0 = std::time::Instant::now();
    let r = host.run("sh", &["-c", &format!("echo y > {mnt}/b && sync")], |_| {});
    assert_eq!(r.status, Some(ExitStatus::Code(0)));
    assert!(
        t0.elapsed() >= Duration::from_millis(200),
        "{:?}",
        t0.elapsed()
    );
    assert!(sh(&format!("umount {mnt}")));
    std::fs::remove_dir_all(&tmp).ok();
}

#[test]
fn reseed_and_mount() {
    let mut host = Host::start();
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    let (errno, msg) = host.result(
        HostMsg::Reseed {
            req: 1,
            unix_ms: now,
            entropy: vec![0x5a; 64],
        },
        1,
    );
    assert!(errno == 0 || errno == 1, "{errno} {msg}"); // EPERM without CAP_SYS_TIME
    let target = scratch("mnt");
    let (errno, msg) = host.result(
        HostMsg::Mount {
            req: 2,
            source: "webpod-test".into(),
            target: target.clone(),
            fstype: "tmpfs".into(),
            options: "size=1m".into(),
        },
        2,
    );
    if errno == 1 {
        eprintln!("skipping mount: {msg}");
        return;
    }
    assert_eq!(errno, 0, "{msg}");
    let mounts = std::fs::read_to_string("/proc/mounts").unwrap();
    assert!(
        mounts
            .lines()
            .any(|l| l.starts_with("webpod-test ") && l.contains(&target)),
        "{mounts}"
    );
    let (errno, _) = host.result(
        HostMsg::Mount {
            req: 3,
            source: "x".into(),
            target: format!("{target}/sub"),
            fstype: "no-such-fs".into(),
            options: String::new(),
        },
        3,
    );
    assert_eq!(errno, 19); // ENODEV
    assert!(sh(&format!("umount {target}")));
    std::fs::remove_dir_all(&target).ok();
}

/// `mount-bind`: a local path of a shared folder, kept on another file system (the SDK's
/// localPaths): both directories made (nested ones too), the new source owned like the target's
/// closest existing ancestor, then idempotent.
#[test]
fn bind_mount_makes_its_directories_once() {
    let mut host = Host::start();
    let root = scratch("bind");
    let (share, local) = (
        format!("{root}/share"),
        format!("{root}/data/local/share/node_modules"),
    );
    std::fs::create_dir_all(&share).unwrap();
    let target = format!("{share}/node_modules");
    let bind = |host: &mut Host, req| {
        host.result(
            HostMsg::Mount {
                req,
                source: local.clone(),
                target: target.clone(),
                fstype: "bind".into(),
                options: String::new(),
            },
            req,
        )
    };
    let (errno, msg) = bind(&mut host, 1);
    if errno == 1 {
        eprintln!("skipping bind mount: {msg}");
        std::fs::remove_dir_all(&root).ok();
        return;
    }
    assert_eq!(errno, 0, "{msg}");
    std::fs::write(format!("{target}/pkg.json"), "{}").unwrap();
    assert_eq!(
        std::fs::read_to_string(format!("{local}/pkg.json")).unwrap(),
        "{}"
    );
    // Mounted already: nothing to do (a resumed guest).
    assert_eq!(bind(&mut host, 2).0, 0);
    let mounts = std::fs::read_to_string("/proc/mounts").unwrap();
    assert_eq!(
        mounts.lines().filter(|l| l.contains(&target)).count(),
        1,
        "{mounts}"
    );
    assert!(sh(&format!("umount {target}")));

    // A nested path in a new workspace: its parents do not exist yet (as the script did, mkdir -p).
    let nested = format!("{share}/apps/web/node_modules");
    let nested_local = format!("{root}/data/local/share/apps/web/node_modules");
    let (errno, msg) = host.result(
        HostMsg::Mount {
            req: 3,
            source: nested_local.clone(),
            target: nested.clone(),
            fstype: "bind".into(),
            options: String::new(),
        },
        3,
    );
    assert_eq!(errno, 0, "{msg}");
    std::fs::write(format!("{nested}/x"), "y").unwrap();
    assert_eq!(
        std::fs::read_to_string(format!("{nested_local}/x")).unwrap(),
        "y"
    );
    assert!(sh(&format!("umount {nested}")));
    std::fs::remove_dir_all(&root).ok();
}

#[test]
fn resume_starts_a_new_session() {
    let mut host = Host::start();
    let old = host.spawn("sleep", &["100"], |_| {});
    let mut run = Run::default();
    while run.pid.is_none() {
        host.step(old, &mut run, true);
    }
    let pid = run.pid.unwrap();
    // A new host after a snapshot restore: the agent answers with a fresh Hello, which says so (`resumed`).
    host.send(HostMsg::Resume);
    match host.recv() {
        GuestMsg::Hello { version, agent } => {
            assert_eq!(version, PROTOCOL_VERSION);
            assert!(agent.ends_with(" resumed"), "{agent}");
            assert_eq!(session_of(&agent), host.session);
        }
        m => panic!("expected hello, got {m:?}"),
    }
    // The old session's process is gone and never reported; ids start over without collisions.
    thread::sleep(Duration::from_millis(200));
    assert!(
        !std::path::Path::new(&format!("/proc/{pid}/stat")).exists()
            || std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .unwrap()
                .contains(" Z ")
    );
    host.next_id = old;
    let r = host.run("echo", &["fresh"], |_| {});
    assert_eq!(text(&r.stdout), "fresh\n");
    assert!(host.rx.recv_timeout(Duration::from_millis(200)).is_err());
}

#[test]
fn spawn_waits_for_a_ca_install_in_progress() {
    // ca-gate: a spawn right behind InstallCa starts once the CA is in place (here a large bundle
    // makes the install slow enough to lose the race otherwise).
    let root = std::env::temp_dir().join(format!("webpod-agent-ca-gate-{}", std::process::id()));
    let p = |s: &str| root.join(s.trim_start_matches('/'));
    std::fs::create_dir_all(p("/etc/ssl/certs")).unwrap();
    let system =
        "-----BEGIN CERTIFICATE-----\nU1lTVEVN\n-----END CERTIFICATE-----\n".repeat(400_000);
    std::fs::write(p("/etc/ssl/certs/ca-certificates.crt"), system).unwrap();
    let mut host = Host::start_with(&[("WEBPOD_AGENT_SYSROOT", root.to_str().unwrap())]);
    host.send(HostMsg::InstallCa {
        req: 1,
        pem: TEST_CA.into(),
    });
    // DENO_CERT: one of the CA variables the agent sets, unlikely in the test's own environment.
    let id = host.spawn("sh", &["-c", "echo $DENO_CERT"], |_| {});
    let mut run = Run::default();
    while run.status.is_none() && run.failed.is_none() {
        match host.recv() {
            GuestMsg::CaInstalled { .. } | GuestMsg::CaSettled { .. } => {}
            GuestMsg::Spawned { id: i, pid } if i == id => run.pid = Some(pid),
            GuestMsg::Output {
                id: i,
                stream: OutputStream::Stdout,
                data,
            } if i == id => run.stdout.extend(data),
            GuestMsg::Exited { id: i, status } if i == id => run.status = Some(status),
            m => panic!("unexpected message {m:?}"),
        }
    }
    assert_eq!(text(&run.stdout), "/etc/ssl/certs/ca-certificates.crt\n");
    std::fs::remove_dir_all(&root).ok();
}

/// A frame the agent cannot take (above MAX_FRAME; an unknown tag) is skipped with an Error: the session, and a
/// process it runs, go on.
#[test]
fn bad_frames_are_skipped() {
    use std::io::Write;
    let mut host = Host::start();
    let id = host.spawn("sh", &["-c", "read x; echo got $x"], |_| {});
    let mut run = Run::default();
    while run.pid.is_none() {
        host.step(id, &mut run, true);
    }
    let big = webpod_agent_proto::MAX_FRAME + 100;
    let mut raw = (big as u32).to_le_bytes().to_vec();
    raw.resize(4 + big, 0x10);
    raw.extend_from_slice(&2u32.to_le_bytes());
    raw.extend_from_slice(&[0x7f, 0]);
    host.tx.write_all(&raw).unwrap();
    for want in ["above", "does not decode"] {
        match host.recv() {
            GuestMsg::Error { message } => assert!(
                message.starts_with("skipped") && message.contains(want),
                "{message}"
            ),
            m => panic!("expected an Error, got {m:?}"),
        }
    }
    host.send(HostMsg::Stdin {
        id,
        data: b"it\n".to_vec(),
    });
    host.collect(id, &mut run);
    assert_eq!(text(&run.stdout), "got it\n");
    assert_eq!(run.status, Some(ExitStatus::Code(0)));
}

/// The host's go for the initramfs' hold that came after the hold stopped waiting is the first input of the boot's
/// first agent: dropped, and the session goes on.
#[test]
fn a_late_go_for_the_initramfs_is_dropped() {
    use std::io::Write;
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_webpod-agent"));
    cmd.arg("--stdio");
    let mut host = Host::start_unanswered(cmd);
    host.tx
        .write_all(b"go 1765000000000 00112233445566778899aabbccddeeff\n")
        .unwrap();
    host.send(HostMsg::Rejoin {
        version: PROTOCOL_VERSION,
        session: host.session,
    });
    let r = host.run("sh", &["-c", "echo ok"], |_| {});
    assert_eq!(text(&r.stdout), "ok\n");
    assert_eq!(r.status, Some(ExitStatus::Code(0)));
}

/// A process running in the guest (a zombie is not).
fn running(pid: u32) -> bool {
    stat(pid).is_some_and(|s| s.1 != 'Z')
}

/// Polls for up to 2 s until `pid` no longer runs.
fn ends(pid: u32) -> bool {
    (0..100).any(|_| {
        thread::sleep(Duration::from_millis(20));
        !running(pid)
    })
}

impl Host {
    /// Spawns a shell that starts `sleep 100` in its group and waits for it: (the shell's pid, sleep's).
    fn shell_with_child(&mut self) -> (u32, u32) {
        let id = self.spawn("sh", &["-c", "sleep 100 & echo $!; wait"], |_| {});
        let mut run = Run::default();
        while run.pid.is_none() || !run.stdout.ends_with(b"\n") {
            self.step(id, &mut run, true);
        }
        (run.pid.unwrap(), text(&run.stdout).trim().parse().unwrap())
    }
}

/// A session's end kills the process groups it started: the shell and what it started (`npm run dev`'s node,
/// which went on holding its port when only the shell was killed).
#[test]
fn a_sessions_end_kills_its_process_groups() {
    use std::io::Write;
    let mut host = Host::start();
    let (shell, child) = host.shell_with_child();
    assert!(running(shell) && running(child));
    // A zero length ends the session.
    host.tx.write_all(&[0; 4]).unwrap();
    assert!(ends(shell), "the shell is still running");
    assert!(ends(child), "the shell's child is still running");
}

/// An agent process that dies (kill -9, the OOM killer) cannot end its processes: the next one, which pod-init starts
/// a second later, ends their groups.
#[test]
fn a_new_agent_process_ends_the_processes_the_last_left() {
    let state = scratch("state");
    let env = [("WEBPOD_AGENT_STATE", state.as_str())];
    let mut host = Host::start_with(&env);
    let (shell, child) = host.shell_with_child();
    assert!(std::path::Path::new(&format!("{state}/procs/{shell}")).exists());
    host.agent.kill().unwrap();
    host.agent.wait().unwrap();
    thread::sleep(Duration::from_millis(200));
    assert!(
        running(shell) && running(child),
        "nothing ends them with the agent"
    );
    let mut next = Host::start_with(&env);
    // The last one may have died in the middle of a frame: zeros complete it, then Hello.
    assert_eq!(next.preamble.load(Ordering::SeqCst), MAX_FRAME + 8);
    assert!(ends(shell), "the shell is still running");
    assert!(ends(child), "the shell's child is still running");
    assert_eq!(
        std::fs::read_dir(format!("{state}/procs")).unwrap().count(),
        0
    );
    // Its own processes are recorded until they end.
    let r = next.run("true", &[], |_| {});
    assert_eq!(r.status, Some(ExitStatus::Code(0)));
    assert_eq!(
        std::fs::read_dir(format!("{state}/procs")).unwrap().count(),
        0
    );
    drop(next);
    std::fs::remove_dir_all(&state).ok();
}

/// An agent process that dies while a file system is frozen (a snapshot being taken) took the timer that would have
/// thawed it: the next one thaws it before its first session, else every write to it blocks for good.
#[test]
fn a_new_agent_process_thaws_what_the_last_froze() {
    let tmp = scratch("refreeze");
    let state = format!("{tmp}/state");
    let img = format!("{tmp}/fs.img");
    let mnt = format!("{tmp}/mnt");
    std::fs::create_dir_all(&mnt).unwrap();
    if !sh(&format!(
        "truncate -s 32M {img} && mkfs.ext4 -q -F {img} && mount -o loop {img} {mnt}"
    )) {
        eprintln!("skipping: cannot loop-mount here");
        std::fs::remove_dir_all(&tmp).ok();
        return;
    }
    let env = [("WEBPOD_AGENT_STATE", state.as_str())];
    let mut host = Host::start_with(&env);
    host.timeout = SYNC_TIMEOUT;
    let freeze = HostMsg::Freeze {
        req: 1,
        paths: vec![mnt.clone()],
        timeout_ms: 60_000,
    };
    let (errno, msg) = host.result(freeze, 1);
    assert_eq!(errno, 0, "{msg}");
    host.agent.kill().unwrap();
    host.agent.wait().unwrap();
    // A write blocks while frozen...
    let mut write = Command::new("sh")
        .arg("-c")
        .arg(format!("echo x > {mnt}/a && sync"))
        .spawn()
        .unwrap();
    thread::sleep(Duration::from_millis(400));
    assert!(
        write.try_wait().unwrap().is_none(),
        "write finished while frozen"
    );
    // ...until the next agent process starts.
    let next = Host::start_with(&env);
    let done = (0..100).any(|_| {
        thread::sleep(Duration::from_millis(20));
        write.try_wait().unwrap().is_some()
    });
    assert!(done, "still frozen");
    assert!(write.wait().unwrap().success());
    assert!(!std::path::Path::new(&format!("{state}/frozen")).exists());
    drop(next);
    assert!(sh(&format!("umount {mnt}")));
    std::fs::remove_dir_all(&tmp).ok();
}

/// The first session of an agent process after one that died starts with the preamble, then drops its input up to the
/// host's Rejoin: what the host sent the dead one, from wherever it stopped reading.
#[test]
fn after_a_dead_agent_the_input_is_dropped_up_to_the_rejoin() {
    use std::io::Write;
    use webpod_agent_proto::Message;
    let state = scratch("rejoin");
    std::fs::create_dir_all(&state).unwrap();
    // agent.pid names a process that is gone.
    let mut gone = Command::new("true").spawn().unwrap();
    gone.wait().unwrap();
    std::fs::write(format!("{state}/agent.pid"), gone.id().to_string()).unwrap();
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_webpod-agent"));
    cmd.arg("--stdio").env("WEBPOD_AGENT_STATE", &state);
    let mut host = Host::start_unanswered(cmd);
    assert_eq!(host.preamble.load(Ordering::SeqCst), MAX_FRAME + 8);
    // The rest of a frame the last agent was reading, a Spawn sent to it, then the Rejoin and a Spawn for this one.
    let early = format!("{state}/early");
    let mut raw = vec![0x41; 37];
    raw.extend(
        HostMsg::Spawn(SpawnRequest {
            id: 1,
            command: "touch".into(),
            args: vec![early.clone()],
            env: vec![],
            cwd: None,
            pty: None,
            user: None,
            landlock: vec![],
        })
        .to_frame(),
    );
    // A Rejoin for another session is dropped too.
    raw.extend(
        HostMsg::Rejoin {
            version: PROTOCOL_VERSION,
            session: host.session ^ 1,
        }
        .to_frame(),
    );
    raw.extend(
        HostMsg::Rejoin {
            version: PROTOCOL_VERSION,
            session: host.session,
        }
        .to_frame(),
    );
    host.tx.write_all(&raw).unwrap();
    host.next_id = 2;
    let r = host.run("echo", &["rejoined"], |_| {});
    assert_eq!(text(&r.stdout), "rejoined\n");
    assert!(
        !std::path::Path::new(&early).exists(),
        "a Spawn before the Rejoin ran"
    );
    // agent.pid is this agent's now.
    let pid = std::fs::read_to_string(format!("{state}/agent.pid")).unwrap();
    assert_eq!(pid.trim(), host.agent.id().to_string());
    drop(host);
    std::fs::remove_dir_all(&state).ok();
}

/// An FsReplay that nothing in the guest watches the file system of says so ("unwatched", feature
/// fs-watched), and replays nothing; the machine's other inotify watchers on /tmp, if any, make it
/// an ordinary answer.
#[test]
fn an_fs_replay_nothing_watches_says_so() {
    let mut host = Host::start();
    let root = scratch("unwatched");
    std::fs::create_dir_all(&root).unwrap();
    let file = format!("{root}/f");
    std::fs::write(&file, b"f").unwrap();
    host.send(HostMsg::FsReplay {
        req: 5,
        changes: vec![FsEvent {
            kind: FsEventKind::Create,
            path: file.clone(),
        }],
    });
    match host.recv() {
        GuestMsg::Result {
            req: 5,
            errno: 0,
            message,
        } => assert!(message.is_empty() || message == "unwatched", "{message}"),
        m => panic!("unexpected {m:?}"),
    }
    assert_eq!(std::fs::read(&file).unwrap(), b"f");
    std::fs::remove_dir_all(&root).unwrap();
}
