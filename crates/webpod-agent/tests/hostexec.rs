//! Host mode end to end: the real binary as agent (--stdio, a fake host here) and as the \`node\` shim.
#![cfg(target_os = "linux")]

use std::io::{BufReader, Write};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};

use webpod_agent_proto::{
    ExitStatus, FsOp, GuestMsg, HostMsg, HostSpawnRequest, LANDLOCK_RUNNER, LandlockLayer,
    LandlockRule, OutputStream, PROTOCOL_VERSION, STDIO_RUNNER, SpawnRequest, read_message,
    stdio_kind, write_message,
};

const TIMEOUT: Duration = Duration::from_secs(10);

struct Fixture {
    dir: PathBuf,
    agent: Child,
    tx: Option<ChildStdin>,
    rx: Receiver<GuestMsg>,
}

impl Fixture {
    /// An agent with a host that has (\`info\`) or has not host mode, and a shim and a guest node.
    fn new(tag: &str, info: bool) -> Self {
        Self::with_runners(tag, info.then_some(&["node"]))
    }

    /// The same with a host whose HostExecInfo names these runners.
    fn with_runners(tag: &str, runners: Option<&[&str]>) -> Self {
        let dir =
            std::env::temp_dir().join(format!("webpod-hostexec-{tag}-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        std::fs::create_dir_all(dir.join("bin")).unwrap();
        std::fs::create_dir_all(dir.join("ws/excluded")).unwrap();
        std::fs::create_dir_all(dir.join("root")).unwrap();
        std::os::unix::fs::symlink(env!("CARGO_BIN_EXE_webpod-agent"), dir.join("bin/node"))
            .unwrap();
        // The guest's node: says so, and why on stderr, echoes its stdin, exits 3.
        let guest = dir.join("guest-node");
        std::fs::write(
            &guest,
            "#!/bin/sh\necho \"guest node: $*\"\necho \"why: $WEBPOD_GUEST_REASON\" >&2\ncat\nexit 3\n",
        )
        .unwrap();
        std::fs::set_permissions(&guest, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        std::fs::write(dir.join("ws/app.js"), "").unwrap();
        let mut agent = Command::new(env!("CARGO_BIN_EXE_webpod-agent"))
            .arg("--stdio")
            .env("WEBPOD_HOSTEXEC_SOCK", dir.join("hx.sock"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut tx = agent.stdin.take();
        let mut out = BufReader::new(agent.stdout.take().unwrap());
        let (msg_tx, rx) = mpsc::channel();
        thread::spawn(move || {
            while let Ok(Some(m)) = read_message::<GuestMsg, _>(&mut out) {
                if msg_tx.send(m).is_err() {
                    return;
                }
            }
        });
        match rx.recv_timeout(TIMEOUT).unwrap() {
            GuestMsg::Hello { agent, .. } => {
                assert!(agent.split(' ').any(|w| w == "host-exec"), "{agent}")
            }
            m => panic!("expected hello, got {m:?}"),
        }
        let w = tx.as_mut().unwrap();
        write_message(
            w,
            &HostMsg::Hello {
                version: PROTOCOL_VERSION,
            },
        )
        .unwrap();
        if let Some(runners) = runners {
            let ws = dir.join("ws").canonicalize().unwrap();
            let info = HostMsg::HostExecInfo {
                runners: runners.iter().map(|r| r.to_string()).collect(),
                mounts: vec![ws.to_string_lossy().into()],
                excludes: vec![ws.join("excluded").to_string_lossy().into()],
            };
            write_message(w, &info).unwrap();
        }
        // The agent reads the host's messages in order: once this is answered, it has HostExecInfo, else a
        // shim that connects first is sent to the guest's node.
        let stat = FsOp::Stat {
            path: "/".into(),
            follow: false,
        };
        write_message(w, &HostMsg::Fs { req: 0, op: stat }).unwrap();
        match rx.recv_timeout(TIMEOUT).unwrap() {
            GuestMsg::FsResult { req: 0, .. } => {}
            m => panic!("expected the Stat's result, got {m:?}"),
        }
        let start = Instant::now();
        while !dir.join("hx.sock").exists() {
            assert!(start.elapsed() < TIMEOUT, "no host-exec socket");
            thread::sleep(Duration::from_millis(10));
        }
        Fixture { dir, agent, tx, rx }
    }

    fn send(&mut self, msg: HostMsg) {
        write_message(self.tx.as_mut().unwrap(), &msg).unwrap();
    }

    fn recv(&self) -> GuestMsg {
        self.rx
            .recv_timeout(TIMEOUT)
            .expect("agent did not answer in time")
    }

    /// Nothing from the agent for a while.
    fn quiet(&self, ms: u64) {
        if let Ok(m) = self.rx.recv_timeout(Duration::from_millis(ms)) {
            panic!("unexpected {m:?}");
        }
    }

    fn shim(&self, cwd: &str, args: &[&str], env: &[(&str, &str)]) -> Child {
        self.shim_to(
            cwd,
            args,
            env,
            Stdio::piped(),
            Stdio::piped(),
            Stdio::piped(),
        )
    }

    /// The same with these stdin, stdout and stderr.
    fn shim_to(
        &self,
        cwd: &str,
        args: &[&str],
        env: &[(&str, &str)],
        stdin: Stdio,
        stdout: Stdio,
        stderr: Stdio,
    ) -> Child {
        Command::new(self.dir.join("bin/node"))
            .args(args)
            .current_dir(self.dir.join(cwd))
            .env("WEBPOD_HOSTEXEC_SOCK", self.dir.join("hx.sock"))
            .env("WEBPOD_GUEST_NODE", self.dir.join("guest-node"))
            .env("WEBPOD_AGENT_SYSROOT", self.dir.join("root"))
            .env_remove("NODE_OPTIONS")
            .envs(env.iter().copied())
            .stdin(stdin)
            .stdout(stdout)
            .stderr(stderr)
            .spawn()
            .unwrap()
    }

    fn host_spawn(&self) -> HostSpawnRequest {
        match self.recv() {
            GuestMsg::HostSpawn(req) => req,
            m => panic!("expected HostSpawn, got {m:?}"),
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.agent.kill().ok();
        self.agent.wait().ok();
        std::fs::remove_dir_all(&self.dir).ok();
    }
}

fn output(child: Child) -> (std::process::ExitStatus, String, String) {
    let out = child.wait_with_output().unwrap();
    (
        out.status,
        String::from_utf8(out.stdout).unwrap(),
        String::from_utf8(out.stderr).unwrap(),
    )
}

fn real(p: &Path) -> String {
    p.canonicalize().unwrap().to_string_lossy().into_owned()
}

#[test]
fn runs_on_the_host_with_stdio_and_exit_code() {
    let mut fx = Fixture::new("run", true);
    let mut child = fx.shim("ws", &["--no-warnings", "app.js", "a b"], &[("FOO", "bar")]);
    let req = fx.host_spawn();
    assert_eq!(req.argv[1..], ["--no-warnings", "app.js", "a b"]);
    assert!(req.argv[0].ends_with("/bin/node"));
    assert_eq!(req.cwd, real(&fx.dir.join("ws")));
    assert_eq!(req.pid, child.id());
    assert_eq!(req.ppid, std::process::id());
    assert!(req.env.contains(&("FOO".into(), "bar".into())));
    assert_eq!(req.tty, [false; 3]);
    // SAFETY: plain syscalls.
    assert_eq!((req.uid, req.gid), unsafe {
        (libc::getuid(), libc::getgid())
    });
    let id = req.id;
    fx.send(HostMsg::HostStarted { id });
    // Stdin is not touched before the host asks for it.
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(b"input").unwrap();
    drop(stdin);
    fx.quiet(300);
    fx.send(HostMsg::HostStdinAck { id, bytes: 3 });
    assert_eq!(
        fx.recv(),
        GuestMsg::HostStdin {
            id,
            data: b"inp".to_vec()
        }
    );
    fx.quiet(200);
    fx.send(HostMsg::HostStdinAck { id, bytes: 100 });
    assert_eq!(
        fx.recv(),
        GuestMsg::HostStdin {
            id,
            data: b"ut".to_vec()
        }
    );
    assert_eq!(fx.recv(), GuestMsg::HostCloseStdin { id });
    for (stream, data) in [
        (OutputStream::Stdout, "hello\n"),
        (OutputStream::Stderr, "warn\n"),
    ] {
        fx.send(HostMsg::HostOutput {
            id,
            stream,
            data: data.into(),
        });
        assert_eq!(
            fx.recv(),
            GuestMsg::HostOutputAck {
                id,
                stream,
                bytes: data.len() as u32
            }
        );
    }
    fx.send(HostMsg::HostOutput {
        id,
        stream: OutputStream::Stdout,
        data: b"bye\n".to_vec(),
    });
    fx.send(HostMsg::HostExited {
        id,
        status: ExitStatus::Code(7),
    });
    // The output before the exit, and EOF on the pipes once it is reported.
    let (status, out, err) = output(child);
    assert_eq!(status.code(), Some(7));
    assert_eq!(out, "hello\nbye\n");
    assert_eq!(err, "warn\n");
}

///: stdout and stderr that are one file (a terminal, `2>&1`) have one writer, in the order the
/// host sent them (python's prompt on stderr after the result of the line before, on stdout); each
/// stream's credit comes back as before.
#[test]
fn stdout_and_stderr_of_one_file_keep_their_order() {
    let mut fx = Fixture::new("order", true);
    let (mut r, w) = std::io::pipe().unwrap();
    let child = fx.shim_to(
        "ws",
        &["app.js"],
        &[],
        Stdio::null(),
        w.try_clone().unwrap().into(),
        w.into(),
    );
    let id = fx.host_spawn().id;
    fx.send(HostMsg::HostStarted { id });
    let (mut want, mut sent) = (String::new(), [0u32; 2]);
    for i in 0..400 {
        let stream = [OutputStream::Stdout, OutputStream::Stderr][i % 2];
        let data = format!("{i}\n");
        want += &data;
        sent[i % 2] += data.len() as u32;
        fx.send(HostMsg::HostOutput {
            id,
            stream,
            data: data.into(),
        });
    }
    let mut acked = [0u32; 2];
    while acked != sent {
        match fx.recv() {
            GuestMsg::HostOutputAck {
                id: i,
                stream,
                bytes,
            } if i == id => acked[stream as usize - 1] += bytes,
            m => panic!("expected HostOutputAck, got {m:?}"),
        }
    }
    fx.send(HostMsg::HostExited {
        id,
        status: ExitStatus::Code(0),
    });
    let mut got = String::new();
    std::io::Read::read_to_string(&mut r, &mut got).unwrap();
    assert_eq!(output(child).0.code(), Some(0));
    assert_eq!(got, want);
}

#[test]
fn stdio_kinds_to_a_host_that_takes_them() {
    use stdio_kind::{FILE, NULL, PIPE};
    // An older host: HostSpawn without them (it would fail one with more).
    let fx = Fixture::new("stdio-old", true);
    let child = fx.shim("ws", &["app.js"], &[]);
    assert_eq!(fx.host_spawn().stdio, None);
    drop(child);
    drop(fx);
    let mut fx = Fixture::with_runners("stdio", Some(&["node", STDIO_RUNNER]));
    let file = Stdio::from(std::fs::File::open(fx.dir.join("ws/app.js")).unwrap());
    for (stdin, kinds) in [
        (Stdio::null(), [NULL, PIPE, PIPE]),
        (Stdio::piped(), [PIPE, PIPE, PIPE]),
        (file, [FILE, PIPE, PIPE]),
    ] {
        let child = Command::new(fx.dir.join("bin/node"))
            .arg("app.js")
            .current_dir(fx.dir.join("ws"))
            .env("WEBPOD_HOSTEXEC_SOCK", fx.dir.join("hx.sock"))
            .env("WEBPOD_GUEST_NODE", fx.dir.join("guest-node"))
            .env("WEBPOD_AGENT_SYSROOT", fx.dir.join("root"))
            .env_remove("NODE_OPTIONS")
            .stdin(stdin)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let req = fx.host_spawn();
        assert_eq!(req.stdio, Some(kinds));
        fx.send(HostMsg::HostStarted { id: req.id });
        fx.send(HostMsg::HostExited {
            id: req.id,
            status: ExitStatus::Code(0),
        });
        assert_eq!(output(child).0.code(), Some(0));
    }
}

#[test]
fn signals_both_ways() {
    let mut fx = Fixture::new("signals", true);
    let child = fx.shim("ws", &["-e", "1"], &[]);
    let id = fx.host_spawn().id;
    fx.send(HostMsg::HostStarted { id });
    thread::sleep(Duration::from_millis(100));
    for sig in [libc::SIGINT, libc::SIGTERM, libc::SIGUSR1] {
        // SAFETY: plain syscall to our child.
        unsafe { libc::kill(child.id() as i32, sig) };
        assert_eq!(
            fx.recv(),
            GuestMsg::HostSignal {
                id,
                signal: sig as u8
            }
        );
    }
    fx.send(HostMsg::HostExited {
        id,
        status: ExitStatus::Signal(libc::SIGTERM as u8),
    });
    let (status, _, _) = output(child);
    assert_eq!(status.signal(), Some(libc::SIGTERM));
}

#[test]
fn host_fallback_runs_the_guest_node_with_stdin_untouched() {
    let mut fx = Fixture::new("fallback", true);
    let mut child = fx.shim("ws", &["app.js", "x"], &[]);
    let id = fx.host_spawn().id;
    child.stdin.take().unwrap().write_all(b"kept\n").unwrap();
    fx.send(HostMsg::HostFallback {
        id,
        reason: "test".into(),
    });
    let (status, out, err) = output(child);
    assert_eq!(status.code(), Some(3));
    assert_eq!(out, "guest node: app.js x\nkept\n");
    // (the host's reason, in its environment)
    assert_eq!(err, "why: test\n");
}

#[test]
fn prechecks_send_it_to_the_guest() {
    let fx = Fixture::new("precheck", true);
    for (cwd, args, env) in [
        ("ws", &["--inspect", "app.js"][..], &[][..]),
        ("ws", &["app.js"], &[("WEBPOD_NODE", "guest")][..]),
        ("ws", &["app.js"], &[("NODE_OPTIONS", "--cpu-prof")][..]),
        ("ws", &["app.js"], &[("NODE_CHANNEL_FD", "3")][..]),
        // Not on the host's file systems: the agent refuses at once.
        ("ws/excluded", &["../app.js"], &[][..]),
        (".", &["-e", "1"], &[][..]),
    ] {
        let mut child = fx.shim(cwd, args, env);
        drop(child.stdin.take());
        let (status, out, err) = output(child);
        assert_eq!(status.code(), Some(3), "{args:?} {env:?}");
        assert!(out.starts_with("guest node: "), "{out}");
        assert!(
            err.starts_with("why: ") && err.len() > "why: \n".len(),
            "{err}"
        );
    }
    // The cwd outside the host's mounts: its words, the mounts named
    let mut child = fx.shim("ws/excluded", &["../app.js"], &[]);
    drop(child.stdin.take());
    let (_, _, err) = output(child);
    let ws = real(&fx.dir.join("ws"));
    assert_eq!(
        err,
        format!("why: its directory {ws}/excluded is not in a host share ({ws})\n")
    );
    fx.quiet(100);
}

#[test]
fn fallback_table_of_the_project() {
    let fx = Fixture::new("table", true);
    let root = fx.dir.join("root/workspace/.webpod");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("host-exec.json"), r#"{ "guest": ["app"] }"#).unwrap();
    let mut child = fx.shim("ws", &["app.js"], &[]);
    drop(child.stdin.take());
    assert_eq!(output(child).0.code(), Some(3));
    fx.quiet(100);
}

#[test]
fn without_host_mode_node_stays_in_the_guest() {
    let fx = Fixture::new("noinfo", false);
    let mut child = fx.shim("ws", &["app.js"], &[]);
    drop(child.stdin.take());
    assert_eq!(output(child).0.code(), Some(3));
    fx.quiet(100);
}

#[test]
fn a_killed_shim_kills_the_host_process() {
    let mut fx = Fixture::new("killed", true);
    let mut child = fx.shim("ws", &["app.js"], &[]);
    let id = fx.host_spawn().id;
    fx.send(HostMsg::HostStarted { id });
    thread::sleep(Duration::from_millis(100));
    child.kill().unwrap();
    child.wait().unwrap();
    assert_eq!(
        fx.recv(),
        GuestMsg::HostSignal {
            id,
            signal: libc::SIGKILL as u8
        }
    );
}

#[test]
fn host_gone_before_and_after_the_start() {
    // Before HostStarted: the guest's node runs it.
    let mut fx = Fixture::new("gone1", true);
    let mut child = fx.shim("ws", &["app.js"], &[]);
    fx.host_spawn();
    drop(child.stdin.take());
    drop(fx.tx.take());
    let (status, out, _) = output(child);
    assert_eq!(status.code(), Some(3));
    assert!(out.starts_with("guest node: app.js"));
    // After: it ends as by SIGHUP.
    let mut fx = Fixture::new("gone2", true);
    let child = fx.shim("ws", &["app.js"], &[]);
    let id = fx.host_spawn().id;
    fx.send(HostMsg::HostStarted { id });
    thread::sleep(Duration::from_millis(100));
    drop(fx.tx.take());
    assert_eq!(output(child).0.signal(), Some(libc::SIGHUP));
}

#[test]
fn resume_drops_host_mode_until_the_new_host_says() {
    let mut fx = Fixture::new("resume", true);
    fx.send(HostMsg::Resume);
    assert!(matches!(fx.recv(), GuestMsg::Hello { .. }));
    let mut child = fx.shim("ws", &["app.js"], &[]);
    drop(child.stdin.take());
    assert_eq!(output(child).0.code(), Some(3));
}

#[test]
fn terminal_raw_mode_and_size() {
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    let mut fx = Fixture::new("tty", true);
    let (mut master, mut slave) = (-1, -1);
    let ws = libc::winsize {
        ws_row: 24,
        ws_col: 80,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: valid out-pointers; name and termios may be null.
    assert_eq!(
        unsafe {
            libc::openpty(
                &mut master,
                &mut slave,
                std::ptr::null_mut(),
                std::ptr::null(),
                &ws,
            )
        },
        0
    );
    // SAFETY: both were just returned by openpty and are owned here only.
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    let lflag = || {
        // SAFETY: termios is plain old data; tcgetattr fills it.
        let mut t: libc::termios = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::tcgetattr(slave.as_raw_fd(), &mut t) }, 0);
        t.c_lflag
    };
    let child = Command::new(fx.dir.join("bin/node"))
        .args(["app.js"])
        .current_dir(fx.dir.join("ws"))
        .env("WEBPOD_HOSTEXEC_SOCK", fx.dir.join("hx.sock"))
        .env("WEBPOD_AGENT_SYSROOT", fx.dir.join("root"))
        .stdin(Stdio::from(slave.try_clone().unwrap()))
        .stdout(Stdio::from(slave.try_clone().unwrap()))
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let req = fx.host_spawn();
    assert_eq!(req.tty, [true, true, false]);
    assert_eq!((req.size.cols, req.size.rows), (80, 24));
    let id = req.id;
    fx.send(HostMsg::HostStarted { id });
    assert_ne!(lflag() & libc::ICANON, 0);
    fx.send(HostMsg::HostTty {
        id,
        fd: 0,
        raw: true,
    });
    let start = Instant::now();
    while lflag() & libc::ICANON != 0 {
        assert!(start.elapsed() < TIMEOUT, "raw mode not set");
        thread::sleep(Duration::from_millis(10));
    }
    let ws = libc::winsize {
        ws_row: 30,
        ws_col: 100,
        ws_xpixel: 0,
        ws_ypixel: 0,
    };
    // SAFETY: TIOCSWINSZ reads a winsize; kill is a plain syscall to our child.
    unsafe {
        libc::ioctl(master.as_raw_fd(), libc::TIOCSWINSZ, &ws);
        libc::kill(child.id() as i32, libc::SIGWINCH);
    }
    assert_eq!(
        fx.recv(),
        GuestMsg::HostResize {
            id,
            size: webpod_agent_proto::PtySize {
                cols: 100,
                rows: 30
            }
        }
    );
    fx.send(HostMsg::HostExited {
        id,
        status: ExitStatus::Code(0),
    });
    assert_eq!(output(child).0.code(), Some(0));
    // The terminal is as it was.
    assert_ne!(lflag() & libc::ICANON, 0);
}

#[test]
fn a_closed_reader_is_reported_once() {
    let mut fx = Fixture::new("epipe", true);
    let mut child = fx.shim("ws", &["app.js"], &[]);
    let id = fx.host_spawn().id;
    fx.send(HostMsg::HostStarted { id });
    // node app.js | head -1: the reader is gone.
    drop(child.stdout.take());
    let stream = OutputStream::Stdout;
    // The first write that finds no reader reports it (before its ack). A process another test forks
    // meanwhile holds the pipe's read end until its exec, so a write may still go through: write until
    // one fails.
    let mut closed = 0;
    for _ in 0..100 {
        fx.send(HostMsg::HostOutput {
            id,
            stream,
            data: b"one\n".to_vec(),
        });
        loop {
            match fx.recv() {
                GuestMsg::HostOutputClosed { id: i, stream: s } if i == id && s == stream => {
                    closed += 1
                }
                GuestMsg::HostOutputAck {
                    id: i,
                    stream: s,
                    bytes: 4,
                } if i == id && s == stream => break,
                m => panic!("unexpected {m:?}"),
            }
        }
        if closed > 0 {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    assert_eq!(closed, 1);
    // Reported once: the next write is only acknowledged.
    fx.send(HostMsg::HostOutput {
        id,
        stream,
        data: b"two\n".to_vec(),
    });
    assert_eq!(
        fx.recv(),
        GuestMsg::HostOutputAck {
            id,
            stream,
            bytes: 4
        }
    );
    // stderr still works.
    let stream = OutputStream::Stderr;
    fx.send(HostMsg::HostOutput {
        id,
        stream,
        data: b"e\n".to_vec(),
    });
    assert_eq!(
        fx.recv(),
        GuestMsg::HostOutputAck {
            id,
            stream,
            bytes: 2
        }
    );
    fx.send(HostMsg::HostExited {
        id,
        status: ExitStatus::Code(1),
    });
    let (status, _, err) = output(child);
    assert_eq!((status.code(), err.as_str()), (Some(1), "e\n"));
}

/// A Spawn under Landlock layers (agents with `landlock`): writes outside its `rw` grants fail, and a shim it starts
/// reaches a host that takes them with the same layers, any other host's shim runs the guest's node. Needs root (its
/// cgroup) and a kernel with Landlock.
#[test]
fn landlock_layers_confine_a_spawn_and_follow_its_shim() {
    if unsafe { libc_geteuid() } != 0 {
        eprintln!("skipped: not root");
        return;
    }
    for takes in [true, false] {
        let runners: &[&str] = if takes {
            &["node", STDIO_RUNNER, LANDLOCK_RUNNER]
        } else {
            &["node", STDIO_RUNNER]
        };
        let mut fx = Fixture::with_runners(
            if takes { "landlock" } else { "landlock-not" },
            Some(runners),
        );
        let ws = real(&fx.dir.join("ws"));
        std::fs::create_dir_all(fx.dir.join("ws/rw")).unwrap();
        let layers = vec![LandlockLayer {
            rules: vec![
                LandlockRule {
                    path: "/".into(),
                    rw: false,
                    dir: true,
                },
                LandlockRule {
                    path: format!("{ws}/rw"),
                    rw: true,
                    dir: true,
                },
                LandlockRule {
                    path: "/dev/null".into(),
                    rw: true,
                    dir: false,
                },
                // (a path the guest has not got: left out)
                LandlockRule {
                    path: "/nonexistent/webpod-landlock".into(),
                    rw: true,
                    dir: true,
                },
            ],
        }];
        let shim = fx.dir.join("bin/node").to_string_lossy().into_owned();
        let script = format!(
            "if (echo a > {ws}/x) 2>/dev/null; then echo ws; fi; echo b > {ws}/rw/y && echo rw; {shim} app.js; echo shim=$?"
        );
        let env = [
            ("WEBPOD_HOSTEXEC_SOCK", fx.dir.join("hx.sock")),
            ("WEBPOD_GUEST_NODE", fx.dir.join("guest-node")),
            ("WEBPOD_AGENT_SYSROOT", fx.dir.join("root")),
        ]
        .map(|(k, v)| (k.to_string(), v.to_string_lossy().into_owned()));
        fx.send(HostMsg::Spawn(SpawnRequest {
            id: 1,
            command: "sh".into(),
            args: vec!["-c".into(), script],
            env: env.to_vec(),
            cwd: Some(ws.clone()),
            pty: None,
            user: None,
            landlock: layers.clone(),
        }));
        fx.send(HostMsg::CloseStdin { id: 1 });
        let (mut stdout, mut status) = (String::new(), None);
        while status.is_none() {
            match fx.recv() {
                GuestMsg::SpawnFailed { message, .. } if message.contains("Landlock") => {
                    eprintln!("skipped: {message}");
                    return;
                }
                GuestMsg::Spawned { .. } | GuestMsg::StdinAck { .. } => {}
                GuestMsg::Output {
                    id: 1,
                    stream,
                    data,
                } => {
                    fx.send(HostMsg::OutputAck {
                        id: 1,
                        stream,
                        bytes: data.len() as u32,
                    });
                    if stream == OutputStream::Stdout {
                        stdout += &String::from_utf8_lossy(&data);
                    }
                }
                GuestMsg::HostSpawn(req) => {
                    assert!(takes, "a HostSpawn to a host without the landlock runner");
                    assert_eq!(req.landlock, layers);
                    fx.send(HostMsg::HostFallback {
                        id: req.id,
                        reason: "test".into(),
                    });
                }
                GuestMsg::Exited { id: 1, status: s } => status = Some(s),
                m => panic!("unexpected {m:?}"),
            }
        }
        assert_eq!(status, Some(ExitStatus::Code(0)));
        assert!(!fx.dir.join("ws/x").exists());
        assert_eq!(
            std::fs::read_to_string(fx.dir.join("ws/rw/y")).unwrap(),
            "b\n"
        );
        // (the guest's node, confined too: it says why it runs, then shim=3)
        assert!(stdout.starts_with("rw\nguest node: app.js\n"), "{stdout}");
        assert!(stdout.ends_with("shim=3\n"), "{stdout}");
    }
}

unsafe extern "C" {
    #[link_name = "geteuid"]
    fn libc_geteuid() -> u32;
}
