//! What an agent process that died (killed, out of memory) leaves to the next one, which pod-init starts a second
//! later: the processes it was running and the file systems it froze. A session's end deals with both itself; a dead
//! process cannot, so they are recorded in a directory on the guest's tmpfs (`/run/webpod/agent`, root only) and
//! the next agent process ends those process groups and thaws those file systems before its first session. Its
//! `agent.pid` tells that agent process that the last one died, in the middle of a frame maybe: its first session
//! starts with the preamble and drops its input up to the host's Rejoin (session.rs, Start::AfterDeadAgent).

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::ops;
use crate::sys;

const DEFAULT_DIR: &str = "/run/webpod/agent";

static DIR: OnceLock<Option<PathBuf>> = OnceLock::new();
static PREDECESSOR_DIED: AtomicBool = AtomicBool::new(false);

/// Where the records go: `WEBPOD_AGENT_STATE`, else /run/webpod/agent unless `stdio` (tests: none).
pub fn init(stdio: bool) {
    let dir = std::env::var_os("WEBPOD_AGENT_STATE")
        .map(PathBuf::from)
        .or_else(|| (!stdio).then(|| DEFAULT_DIR.into()));
    if let Some(d) = &dir {
        std::fs::create_dir_all(d.join("procs")).ok();
        std::fs::set_permissions(d, std::fs::Permissions::from_mode(0o700)).ok();
        // agent.pid: the agent process before this one, which died unless it still runs.
        let pid = d.join("agent.pid");
        let died = std::fs::read_to_string(&pid)
            .ok()
            .and_then(|s| s.trim().parse::<u32>().ok())
            .is_some_and(|p| p != std::process::id() && !is_agent(p));
        PREDECESSOR_DIED.store(died, Ordering::SeqCst);
        std::fs::write(pid, std::process::id().to_string()).ok();
    }
    DIR.set(dir).ok();
}

/// A running (not a zombie) webpod-agent process.
fn is_agent(pid: u32) -> bool {
    let comm = std::fs::read_to_string(format!("/proc/{pid}/comm")).unwrap_or_default();
    comm.trim() == "webpod-agent" && sys::state(pid).is_some_and(|s| s != 'Z')
}

/// The agent process before this one died (killed, out of memory): it may have stopped in the middle of a frame.
pub fn predecessor_died() -> bool {
    PREDECESSOR_DIED.load(Ordering::SeqCst)
}

fn dir() -> Option<&'static Path> {
    DIR.get().and_then(|d| d.as_deref())
}

fn proc_file(pid: u32) -> Option<PathBuf> {
    dir().map(|d| d.join("procs").join(pid.to_string()))
}

/// A process the agent started, with its start time: recorded until it is reaped.
pub fn started(pid: u32) {
    if let (Some(file), Some(t)) = (proc_file(pid), sys::start_time(pid)) {
        std::fs::write(file, t.to_string()).ok();
    }
}

pub fn reaped(pid: u32) {
    if let Some(file) = proc_file(pid) {
        std::fs::remove_file(file).ok();
    }
}

/// File systems frozen (by their paths), in addition to those recorded already.
pub fn frozen(paths: &[String]) {
    if let (Some(d), false) = (dir(), paths.is_empty()) {
        use std::io::Write;
        let file = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(d.join("frozen"));
        if let Ok(mut f) = file {
            f.write_all(format!("{}\n", paths.join("\n")).as_bytes())
                .ok();
        }
    }
}

/// Everything frozen is thawed.
pub fn thawed() {
    if let Some(d) = dir() {
        std::fs::remove_file(d.join("frozen")).ok();
    }
}

/// At the start of an agent process: ends the process groups the last one left running (SIGKILL, as a session's end
/// does) and thaws what it froze (its timer that would have died with it).
pub fn recover() {
    let Some(d) = dir() else { return };
    let mut ended = 0;
    for entry in std::fs::read_dir(d.join("procs"))
        .into_iter()
        .flatten()
        .flatten()
    {
        let pid = entry
            .file_name()
            .to_str()
            .and_then(|n| n.parse::<u32>().ok());
        let recorded = std::fs::read_to_string(entry.path())
            .ok()
            .and_then(|s| s.trim().parse::<u64>().ok());
        std::fs::remove_file(entry.path()).ok();
        let (Some(pid), Some(recorded)) = (pid, recorded) else {
            continue;
        };
        // Another process has its pid now: its group is gone (a group's id is not given out while it has members).
        if sys::start_time(pid).is_some_and(|t| t != recorded) {
            continue;
        }
        if sys::kill_group(pid, libc::SIGKILL as u8) {
            ended += 1;
        }
    }
    if ended > 0 {
        eprintln!(
            "webpod-agent: ended {ended} process group(s) the last agent process left running"
        );
    }
    if let Ok(list) = std::fs::read_to_string(d.join("frozen")) {
        for path in list.lines().filter(|p| !p.is_empty()) {
            match ops::thaw_path(path) {
                Ok(()) => {
                    eprintln!("webpod-agent: thawed {path}, which the last agent process froze")
                }
                Err(e) => eprintln!("webpod-agent: thaw {path}: {e}"),
            }
        }
        std::fs::remove_file(d.join("frozen")).ok();
    }
}
