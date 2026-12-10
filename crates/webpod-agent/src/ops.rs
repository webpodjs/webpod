//! Snapshot support and guest maintenance: freeze/thaw, clock + RNG reseed, mount.

use std::ffi::CString;
use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use crate::leftovers;

// <linux/fs.h>: _IOWR('X', 119, int) / _IOWR('X', 120, int); <linux/random.h>: _IOW('R', 3, int[2]), _IO('R', 7).
const FIFREEZE: libc::c_ulong = 0xC004_5877;
const FITHAW: libc::c_ulong = 0xC004_5878;
const RNDADDENTROPY: libc::c_ulong = 0x4008_5203;
const RNDRESEEDCRNG: libc::c_ulong = 0x5207;

struct Frozen {
    files: Vec<File>,
    generation: u64,
}

static FROZEN: Mutex<Frozen> = Mutex::new(Frozen {
    files: Vec::new(),
    generation: 0,
});

fn ioctl(fd: libc::c_int, request: libc::c_ulong) -> io::Result<()> {
    // SAFETY: FIFREEZE/FITHAW take an unused int argument.
    if unsafe { libc::ioctl(fd, request as _, 0) } < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// syncs, then freezes each mount point. Already-frozen file systems count as success. Thawed
/// automatically after `timeout` unless [`thaw`] (or another freeze) came first.
pub fn freeze(paths: &[String], timeout: Duration) -> io::Result<()> {
    // Opened first: a path that cannot be frozen fails at once, not after flushing every file system.
    let files = paths
        .iter()
        .map(|path| File::open(path).map(|file| (path, file)))
        .collect::<io::Result<Vec<_>>>()?;
    // SAFETY: plain syscall.
    unsafe { libc::sync() };
    let mut frozen = FROZEN.lock().unwrap();
    let mut new = Vec::new();
    let mut new_paths = Vec::new();
    for (path, file) in files {
        match ioctl(file.as_raw_fd(), FIFREEZE) {
            Ok(()) => {
                new.push(file);
                new_paths.push(path.clone());
            }
            Err(e) if e.raw_os_error() == Some(libc::EBUSY) => {}
            Err(e) => {
                for f in &new {
                    ioctl(f.as_raw_fd(), FITHAW).ok();
                }
                return Err(e);
            }
        }
    }
    // For the next agent process, should this one die before it thaws them.
    leftovers::frozen(&new_paths);
    frozen.files.extend(new);
    frozen.generation += 1;
    let generation = frozen.generation;
    thread::spawn(move || {
        thread::sleep(timeout);
        let mut frozen = FROZEN.lock().unwrap();
        if frozen.generation == generation && !frozen.files.is_empty() {
            eprintln!("webpod-agent: freeze timed out, thawing");
            thaw_locked(&mut frozen);
        }
    });
    Ok(())
}

fn thaw_locked(frozen: &mut Frozen) {
    for f in frozen.files.drain(..) {
        // EINVAL: not frozen (e.g. thawed by someone else); nothing to do.
        ioctl(f.as_raw_fd(), FITHAW).ok();
    }
    leftovers::thawed();
    frozen.generation += 1;
}

/// Thaws the file system of `path`, which another agent process froze (EINVAL: it is not frozen).
pub fn thaw_path(path: &str) -> io::Result<()> {
    ioctl(File::open(path)?.as_raw_fd(), FITHAW)
}

pub fn thaw() {
    thaw_locked(&mut FROZEN.lock().unwrap());
}

/// Sets CLOCK_REALTIME and mixes `entropy` into the RNG; required after restoring a memory
/// snapshot, otherwise every restored Pod shares the same RNG state.
pub fn reseed(unix_ms: u64, entropy: &[u8]) -> io::Result<()> {
    let ts = libc::timespec {
        tv_sec: (unix_ms / 1000) as libc::time_t,
        tv_nsec: ((unix_ms % 1000) * 1_000_000) as libc::c_long,
    };
    // SAFETY: valid timespec.
    if unsafe { libc::clock_settime(libc::CLOCK_REALTIME, &ts) } < 0 {
        let e = io::Error::last_os_error();
        // Without CAP_SYS_TIME (an agent that is not the guest's root, as in tests on a host) the
        // clock is left as it is.
        if e.raw_os_error() != Some(libc::EPERM) {
            return Err(e);
        }
    }
    if entropy.is_empty() {
        return Ok(());
    }
    let mut urandom = OpenOptions::new().write(true).open("/dev/urandom")?;
    // struct rand_pool_info { int entropy_count; int buf_size; __u32 buf[]; }
    let mut info = Vec::with_capacity(8 + entropy.len());
    info.extend_from_slice(&((entropy.len() * 8) as i32).to_ne_bytes());
    info.extend_from_slice(&(entropy.len() as i32).to_ne_bytes());
    info.extend_from_slice(entropy);
    // SAFETY: `info` is a complete rand_pool_info followed by its buffer.
    let credited =
        unsafe { libc::ioctl(urandom.as_raw_fd(), RNDADDENTROPY as _, info.as_ptr()) } == 0;
    if !credited {
        // Without CAP_SYS_ADMIN the bytes are still mixed in, just not credited.
        urandom.write_all(entropy)?;
    }
    // The kernel's RNG reseeds from them now, not at its next interval (up to a minute): until then a resumed guest's
    // random bytes would still be the snapshot's. Without CAP_SYS_ADMIN it fails, and the interval it is.
    // SAFETY: an ioctl without an argument.
    unsafe { libc::ioctl(urandom.as_raw_fd(), RNDRESEEDCRNG as _) };
    Ok(())
}

/// Mounts `source` on `target`, unless it is mounted there with that type already (a guest init
/// that still mounts it, or a resumed guest that kept it). `fstype` "bind" bind mounts the
/// directory `source` (agents with `mount-bind`, see [`bind`]).
pub fn mount(source: &str, target: &str, fstype: &str, options: &str) -> io::Result<()> {
    if fstype == "bind" {
        return bind(source, target);
    }
    if std::fs::read_to_string("/proc/self/mounts")
        .is_ok_and(|m| mounted_in(&m, source, target, fstype))
    {
        return Ok(());
    }
    std::fs::create_dir_all(target)?;
    let (flags, data) = split_options(options);
    let c = |s: &str| CString::new(s).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL));
    let (src, tgt, fs, opts) = (
        c(source)?,
        CString::new(Path::new(target).as_os_str().as_bytes())?,
        c(fstype)?,
        c(&data)?,
    );
    // SAFETY: NUL-terminated strings; `opts` is the fs-specific data string.
    if unsafe {
        libc::mount(
            src.as_ptr(),
            tgt.as_ptr(),
            fs.as_ptr(),
            flags,
            opts.as_ptr().cast(),
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Bind mounts the directory `source` on `target`, unless something is mounted on `target`
/// already (a resumed guest keeps its mounts). Both are made if missing; a new `source` is owned
/// like `target`'s closest existing ancestor (the shared folder's mount point for a nested path
/// in a new workspace). The SDK keeps a shared folder's local paths (node_modules) on the data
/// disk so: one round trip, where a shell script spent half a second in a cold guest.
fn bind(source: &str, target: &str) -> io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let tgt = Path::new(target);
    // /proc/mounts names a mount by its resolved path (mountpoint(1) resolves symlinks too).
    let resolved = std::fs::canonicalize(tgt).unwrap_or_else(|_| tgt.to_path_buf());
    if std::fs::read_to_string("/proc/self/mounts")
        .is_ok_and(|m| target_mounted(&m, &resolved.to_string_lossy()))
    {
        return Ok(());
    }
    if !Path::new(source).is_dir() {
        let owner = tgt
            .ancestors()
            .skip(1)
            .find_map(|a| std::fs::metadata(a).ok())
            .ok_or_else(|| io::Error::from(io::ErrorKind::NotFound))?;
        std::fs::create_dir_all(source)?;
        std::os::unix::fs::chown(source, Some(owner.uid()), Some(owner.gid()))?;
    }
    std::fs::create_dir_all(tgt)?;
    let (src, tgt) = (
        CString::new(Path::new(source).as_os_str().as_bytes())?,
        CString::new(tgt.as_os_str().as_bytes())?,
    );
    // SAFETY: NUL-terminated paths; a bind mount takes no type or data.
    if unsafe {
        libc::mount(
            src.as_ptr(),
            tgt.as_ptr(),
            std::ptr::null(),
            libc::MS_BIND,
            std::ptr::null(),
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Mount's options: `ro` among them is the mount flag (MS_RDONLY, as mount(8) takes it), the rest the file system's
/// data string.
fn split_options(options: &str) -> (libc::c_ulong, String) {
    let mut flags = 0;
    let data: Vec<&str> = options
        .split(',')
        .filter(|o| {
            if *o == "ro" {
                flags |= libc::MS_RDONLY;
            }
            *o != "ro" && !o.is_empty()
        })
        .collect();
    (flags, data.join(","))
}

/// Unescapes a /proc/mounts field (space, tab, newline and backslash are octal: \040, \011,
/// \012, \134).
fn unescape(f: &str) -> String {
    f.replace("\\040", " ")
        .replace("\\011", "\t")
        .replace("\\012", "\n")
        .replace("\\134", "\\")
}

fn trim_slash(p: &str) -> String {
    match p.trim_end_matches('/') {
        "" => "/".to_string(),
        t => t.to_string(),
    }
}

/// Whether `mounts` (the text of /proc/mounts) has anything mounted on `target`.
fn target_mounted(mounts: &str, target: &str) -> bool {
    mounts
        .lines()
        .filter_map(|line| line.split(' ').nth(1))
        .any(|t| trim_slash(&unescape(t)) == trim_slash(target))
}

/// Whether `mounts` (the text of /proc/mounts) lists `source` on `target` as `fstype`.
fn mounted_in(mounts: &str, source: &str, target: &str, fstype: &str) -> bool {
    mounts.lines().any(|line| {
        let mut f = line.split(' ');
        match (f.next(), f.next(), f.next()) {
            (Some(s), Some(t), Some(ty)) => {
                unescape(s) == source
                    && trim_slash(&unescape(t)) == trim_slash(target)
                    && ty == fstype
            }
            _ => false,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::{mounted_in, split_options, target_mounted};

    #[test]
    fn mounts_are_recognised() {
        let mounts = "overlay / overlay rw,relatime 0 0\n\
                      webpod-ws /workspace 9p rw,trans=virtio 0 0\n\
                      /dev/vdb /my\\040data ext4 rw 0 0\n";
        assert!(mounted_in(mounts, "webpod-ws", "/workspace", "9p"));
        assert!(mounted_in(mounts, "webpod-ws", "/workspace/", "9p"));
        assert!(!mounted_in(mounts, "webpod-ws", "/workspace", "ext4"));
        assert!(!mounted_in(mounts, "other", "/workspace", "9p"));
        assert!(!mounted_in(mounts, "webpod-ws", "/work", "9p"));
        assert!(mounted_in(mounts, "/dev/vdb", "/my data", "ext4"));
        assert!(mounted_in(mounts, "overlay", "/", "overlay"));
    }

    #[test]
    fn ro_is_a_flag() {
        assert_eq!(
            split_options("ro,trans=virtio,cache=none"),
            (libc::MS_RDONLY, "trans=virtio,cache=none".to_string())
        );
        assert_eq!(
            split_options("trans=virtio"),
            (0, "trans=virtio".to_string())
        );
        assert_eq!(split_options(""), (0, String::new()));
    }

    #[test]
    fn bind_targets_are_recognised() {
        let mounts = "webpod-ws /workspace 9p rw,trans=virtio 0 0\n\
                      /dev/vdb /workspace/node_modules ext4 rw 0 0\n\
                      /dev/vdb /my\\040data ext4 rw 0 0\n";
        assert!(target_mounted(mounts, "/workspace/node_modules"));
        assert!(target_mounted(mounts, "/workspace/node_modules/"));
        assert!(target_mounted(mounts, "/my data"));
        assert!(!target_mounted(mounts, "/workspace/node"));
        assert!(!target_mounted(mounts, "/workspace/app/node_modules"));
    }
}
