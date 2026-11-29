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

pub fn mount(source: &str, target: &str, fstype: &str, options: &str) -> io::Result<()> {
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
