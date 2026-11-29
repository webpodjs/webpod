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

// <linux/fs.h>: _IOWR('X', 119, int) / _IOWR('X', 120, int); <linux/random.h>: _IOW('R', 3, int[2]).
const FIFREEZE: libc::c_ulong = 0xC004_5877;
const FITHAW: libc::c_ulong = 0xC004_5878;
const RNDADDENTROPY: libc::c_ulong = 0x4008_5203;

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
    // SAFETY: plain syscall.
    unsafe { libc::sync() };
    let mut frozen = FROZEN.lock().unwrap();
    let mut new = Vec::new();
    for path in paths {
        let file = File::open(path)?;
        match ioctl(file.as_raw_fd(), FIFREEZE) {
            Ok(()) => new.push(file),
            Err(e) if e.raw_os_error() == Some(libc::EBUSY) => {}
            Err(e) => {
                for f in &new {
                    ioctl(f.as_raw_fd(), FITHAW).ok();
                }
                return Err(e);
            }
        }
    }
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
    frozen.generation += 1;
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
        return Err(io::Error::last_os_error());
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
    Ok(())
}

/// Mounts `source` on `target`, unless it is mounted there with that type already (a guest init
/// that still mounts it, or a resumed guest that kept it).
pub fn mount(source: &str, target: &str, fstype: &str, options: &str) -> io::Result<()> {
    if std::fs::read_to_string("/proc/self/mounts")
        .is_ok_and(|m| mounted_in(&m, source, target, fstype))
    {
        return Ok(());
    }
    std::fs::create_dir_all(target)?;
    let c = |s: &str| CString::new(s).map_err(|_| io::Error::from_raw_os_error(libc::EINVAL));
    let (src, tgt, fs, opts) = (
        c(source)?,
        CString::new(Path::new(target).as_os_str().as_bytes())?,
        c(fstype)?,
        c(options)?,
    );
    // SAFETY: NUL-terminated strings; `opts` is the fs-specific data string.
    if unsafe {
        libc::mount(
            src.as_ptr(),
            tgt.as_ptr(),
            fs.as_ptr(),
            0,
            opts.as_ptr().cast(),
        )
    } < 0
    {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// Whether `mounts` (the text of /proc/mounts) lists `source` on `target` as `fstype`.
fn mounted_in(mounts: &str, source: &str, target: &str, fstype: &str) -> bool {
    // Fields escape space, tab, newline and backslash as octal (\040, \011, \012, \134).
    let unescape = |f: &str| {
        f.replace("\\040", " ")
            .replace("\\011", "\t")
            .replace("\\012", "\n")
            .replace("\\134", "\\")
    };
    let trim = |p: &str| match p.trim_end_matches('/') {
        "" => "/".to_string(),
        t => t.to_string(),
    };
    mounts.lines().any(|line| {
        let mut f = line.split(' ');
        match (f.next(), f.next(), f.next()) {
            (Some(s), Some(t), Some(ty)) => {
                unescape(s) == source && trim(&unescape(t)) == trim(target) && ty == fstype
            }
            _ => false,
        }
    })
}

#[cfg(test)]
mod tests {
    use super::mounted_in;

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
}
