//! Landlock for the host's confined spawns (SpawnRequest's `landlock`: host-exec's landlock-run, docs/host-exec.md
//! "landlock-run"). The agent applies each layer itself, as the launcher would (no_new_privs, a ruleset per layer
//! that handles every file system access of the kernel's ABI, `landlock_restrict_self`), and puts the process in a
//! cgroup of its own: its descendants stay there (moving out is a write to another cgroup's `cgroup.procs`, which
//! its own rules deny), so a shim one of them starts is known to run under those layers (`layers_of`) and its host
//! process gets them too. The kernel without Landlock, or no cgroup2: the spawn fails (nothing runs unconfined); a
//! rule's path the guest has not got grants nothing (it is left out: less access, not more).

use std::collections::HashMap;
use std::ffi::CString;
use std::fs;
use std::io;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

use webpod_agent_proto::LandlockLayer;

const SYS_CREATE_RULESET: libc::c_long = 444;
const SYS_ADD_RULE: libc::c_long = 445;
const SYS_RESTRICT_SELF: libc::c_long = 446;
const CREATE_RULESET_VERSION: u32 = 1;
const RULE_PATH_BENEATH: libc::c_int = 1;

const EXECUTE: u64 = 1;
const WRITE_FILE: u64 = 1 << 1;
const READ_FILE: u64 = 1 << 2;
const READ_DIR: u64 = 1 << 3;
const TRUNCATE: u64 = 1 << 14;
const IOCTL_DEV: u64 = 1 << 15;
const RO: u64 = EXECUTE | READ_FILE | READ_DIR;
const FILE_RIGHTS: u64 = EXECUTE | WRITE_FILE | READ_FILE | TRUNCATE | IOCTL_DEV;

#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
}

#[repr(C, packed)]
struct PathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}

/// The file system rights the running kernel's Landlock ABI governs, 0 without Landlock.
fn handled() -> u64 {
    // SAFETY: a version query takes no attribute.
    let abi = unsafe {
        libc::syscall(
            SYS_CREATE_RULESET,
            std::ptr::null::<RulesetAttr>(),
            0,
            CREATE_RULESET_VERSION,
        )
    };
    match abi {
        i64::MIN..=0 => 0,
        1 => (1 << 13) - 1,
        2 => (1 << 14) - 1,
        3 | 4 => (1 << 15) - 1,
        _ => (1 << 16) - 1,
    }
}

/// A process's layers by its cgroup (its path below the cgroup2 mount), while any process is in it.
static CONFINED: Mutex<Option<HashMap<String, Vec<LandlockLayer>>>> = Mutex::new(None);
static NEXT: AtomicU64 = AtomicU64::new(1);

/// A confined spawn's rulesets and cgroup, for its child's `apply`; dropped once it is spawned (its cgroup stays
/// while anything is in it: `sweep`).
pub struct Confined {
    rulesets: Vec<OwnedFd>,
    procs: OwnedFd,
}

impl Confined {
    /// For the child's pre_exec: its cgroup's `cgroup.procs` and the rulesets, outermost first.
    pub fn fds(&self) -> (RawFd, Vec<RawFd>) {
        (
            self.procs.as_raw_fd(),
            self.rulesets.iter().map(AsRawFd::as_raw_fd).collect(),
        )
    }
}

/// The rulesets of `layers` and a new cgroup for the process.
pub fn prepare(layers: &[LandlockLayer]) -> io::Result<Confined> {
    let handled = handled();
    if handled == 0 {
        return Err(io::Error::other(
            "landlock-run: the guest's kernel has no Landlock",
        ));
    }
    let mut rulesets = Vec::new();
    for layer in layers {
        let attr = RulesetAttr {
            handled_access_fs: handled,
        };
        // SAFETY: attr is a valid ruleset attribute of its size.
        let fd = unsafe {
            libc::syscall(
                SYS_CREATE_RULESET,
                &attr as *const RulesetAttr,
                std::mem::size_of::<RulesetAttr>(),
                0,
            )
        };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a new file descriptor of ours.
        let ruleset = unsafe { OwnedFd::from_raw_fd(fd as RawFd) };
        for rule in &layer.rules {
            let path = CString::new(rule.path.as_bytes())
                .map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
            // SAFETY: a valid C string.
            let fd = unsafe { libc::open(path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
            if fd < 0 {
                let e = io::Error::last_os_error();
                // (a grant of a path the guest has not got, a host share's own: nothing there to grant)
                if e.raw_os_error() == Some(libc::ENOENT) {
                    continue;
                }
                return Err(io::Error::new(
                    e.kind(),
                    format!("landlock-run: cannot open {}: {e}", rule.path),
                ));
            }
            // SAFETY: a new file descriptor of ours.
            let parent = unsafe { OwnedFd::from_raw_fd(fd) };
            let dir = fs::metadata(format!("/proc/self/fd/{fd}"))
                .map(|m| m.is_dir())
                .unwrap_or(rule.dir);
            let kind = if dir { handled } else { FILE_RIGHTS & handled };
            let allowed = if rule.rw { kind } else { RO & kind };
            let attr = PathBeneathAttr {
                allowed_access: allowed,
                parent_fd: parent.as_raw_fd(),
            };
            // SAFETY: attr is a valid path-beneath attribute; both fds are open.
            let r = unsafe {
                libc::syscall(
                    SYS_ADD_RULE,
                    ruleset.as_raw_fd(),
                    RULE_PATH_BENEATH,
                    &attr as *const PathBeneathAttr,
                    0,
                )
            };
            if r < 0 {
                return Err(io::Error::last_os_error());
            }
        }
        rulesets.push(ruleset);
    }
    sweep();
    let (root, own) = cgroup_root()?;
    let name = format!(
        "webpod-landlock-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    );
    let rel = format!("{}/{name}", own.trim_end_matches('/'));
    let dir = root.join(rel.trim_start_matches('/'));
    fs::create_dir(&dir)?;
    let procs = fs::OpenOptions::new()
        .write(true)
        .open(dir.join("cgroup.procs"))
        .map(OwnedFd::from);
    let procs = match procs {
        Ok(p) => p,
        Err(e) => {
            fs::remove_dir(&dir).ok();
            return Err(e);
        }
    };
    CONFINED
        .lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(rel, layers.to_vec());
    Ok(Confined { rulesets, procs })
}

/// In the child, before its exec (async-signal-safe): into its cgroup, then no new privileges and each layer.
pub fn apply(procs: RawFd, rulesets: &[RawFd]) -> io::Result<()> {
    // SAFETY: plain syscalls on fds the parent opened.
    unsafe {
        if libc::write(procs, b"0".as_ptr().cast(), 1) != 1 {
            return Err(io::Error::last_os_error());
        }
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err(io::Error::last_os_error());
        }
        for &fd in rulesets {
            if libc::syscall(SYS_RESTRICT_SELF, fd, 0) != 0 {
                return Err(io::Error::last_os_error());
            }
        }
    }
    Ok(())
}

/// The layers process `pid` runs under, by its cgroup: none when it is not in one of ours.
pub fn layers_of(pid: u32) -> Vec<LandlockLayer> {
    let Ok(text) = fs::read_to_string(format!("/proc/{pid}/cgroup")) else {
        return Vec::new();
    };
    let Some(path) = text.lines().find_map(|l| l.strip_prefix("0::")) else {
        return Vec::new();
    };
    let st = CONFINED.lock().unwrap();
    let Some(map) = st.as_ref() else {
        return Vec::new();
    };
    // (a cgroup below one of ours: one of its processes made it)
    let mut at = path.trim_end();
    loop {
        if let Some(l) = map.get(at) {
            return l.clone();
        }
        match at.rfind('/') {
            Some(i) if i > 0 => at = &at[..i],
            _ => return Vec::new(),
        }
    }
}

/// Our cgroups nothing is in any more, and those an agent before this one left: gone (at each confined spawn, and
/// when one's process ends).
pub fn sweep() {
    let Ok((root, own)) = cgroup_root() else {
        return;
    };
    let mut st = CONFINED.lock().unwrap();
    if let Some(map) = st.as_mut() {
        map.retain(|rel, _| fs::remove_dir(root.join(rel.trim_start_matches('/'))).is_err());
    }
    let ours = format!("webpod-landlock-{}-", std::process::id());
    let parent = root.join(own.trim_start_matches('/'));
    for e in fs::read_dir(&parent).into_iter().flatten().flatten() {
        let name = e.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("webpod-landlock-") && !name.starts_with(&ours) {
            fs::remove_dir(e.path()).ok();
        }
    }
}

/// The cgroup2 mount, mounted at /sys/fs/cgroup when there is none, and the agent's own cgroup below it.
fn cgroup_root() -> io::Result<(PathBuf, String)> {
    let find = || {
        fs::read_to_string("/proc/self/mounts").ok().and_then(|m| {
            m.lines().find_map(|l| {
                let mut w = l.split(' ');
                let (_, mp, ty) = (w.next()?, w.next()?, w.next()?);
                (ty == "cgroup2").then(|| PathBuf::from(mp.replace("\\040", " ")))
            })
        })
    };
    let root = match find() {
        Some(r) => r,
        None => {
            let at = PathBuf::from("/sys/fs/cgroup");
            fs::create_dir_all(&at).ok();
            let target = CString::new(at.as_os_str().as_bytes()).unwrap();
            // SAFETY: valid C strings.
            let r = unsafe {
                libc::mount(
                    c"cgroup2".as_ptr(),
                    target.as_ptr(),
                    c"cgroup2".as_ptr(),
                    0,
                    std::ptr::null(),
                )
            };
            if r != 0 {
                let e = io::Error::last_os_error();
                return Err(io::Error::new(
                    e.kind(),
                    format!("landlock-run: no cgroup2 for the confined process: {e}"),
                ));
            }
            at
        }
    };
    let own = fs::read_to_string("/proc/self/cgroup")
        .ok()
        .and_then(|t| {
            t.lines()
                .find_map(|l| l.strip_prefix("0::").map(|p| p.trim().to_string()))
        })
        .unwrap_or_else(|| "/".into());
    Ok((root, own))
}
