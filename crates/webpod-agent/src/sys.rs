//! Thin libc wrappers: vsock sockets, PTYs, signals, fd passing, terminals.

use std::fs::File;
use std::io;
use std::os::fd::{FromRawFd, OwnedFd};

fn check(ret: libc::c_int) -> io::Result<libc::c_int> {
    if ret < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(ret)
    }
}

fn vsock_addr(cid: u32, port: u32) -> libc::sockaddr_vm {
    // SAFETY: sockaddr_vm is plain old data; all-zero is a valid value.
    let mut addr: libc::sockaddr_vm = unsafe { std::mem::zeroed() };
    addr.svm_family = libc::AF_VSOCK as libc::sa_family_t;
    addr.svm_cid = cid;
    addr.svm_port = port;
    addr
}

fn vsock_socket() -> io::Result<OwnedFd> {
    // SAFETY: plain syscall; the returned fd is owned by the OwnedFd.
    let fd =
        check(unsafe { libc::socket(libc::AF_VSOCK, libc::SOCK_STREAM | libc::SOCK_CLOEXEC, 0) })?;
    // SAFETY: fd was just returned by socket() and is not owned elsewhere.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

const VSOCK_ADDR_LEN: libc::socklen_t = std::mem::size_of::<libc::sockaddr_vm>() as libc::socklen_t;

/// Connects to `cid:port` (the host is CID 2).
pub fn vsock_connect(cid: u32, port: u32) -> io::Result<File> {
    use std::os::fd::AsRawFd;
    let sock = vsock_socket()?;
    let addr = vsock_addr(cid, port);
    // SAFETY: addr is a valid sockaddr_vm of the given length.
    check(unsafe { libc::connect(sock.as_raw_fd(), (&raw const addr).cast(), VSOCK_ADDR_LEN) })?;
    Ok(File::from(sock))
}

/// Listens on `port` for any CID and accepts one connection.
pub fn vsock_accept(port: u32) -> io::Result<File> {
    use std::os::fd::AsRawFd;
    let sock = vsock_socket()?;
    let addr = vsock_addr(libc::VMADDR_CID_ANY, port);
    // SAFETY: addr is a valid sockaddr_vm of the given length.
    check(unsafe { libc::bind(sock.as_raw_fd(), (&raw const addr).cast(), VSOCK_ADDR_LEN) })?;
    // SAFETY: plain syscall on a socket we own.
    check(unsafe { libc::listen(sock.as_raw_fd(), 1) })?;
    // SAFETY: null address arguments are allowed by accept4.
    let fd = check(unsafe {
        libc::accept4(
            sock.as_raw_fd(),
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            libc::SOCK_CLOEXEC,
        )
    })?;
    // SAFETY: fd was just returned by accept4 and is not owned elsewhere.
    Ok(File::from(unsafe { OwnedFd::from_raw_fd(fd) }))
}

fn winsize(cols: u16, rows: u16) -> libc::winsize {
    libc::winsize {
        ws_row: rows,
        ws_col: cols,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

/// Opens a PTY pair sized `cols` x `rows`; returns (master, slave).
pub fn openpty(cols: u16, rows: u16) -> io::Result<(OwnedFd, OwnedFd)> {
    let (mut master, mut slave) = (-1, -1);
    let ws = winsize(cols, rows);
    // SAFETY: out-pointers are valid; name and termios may be null.
    check(unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null(),
            &ws,
        )
    })?;
    // SAFETY: openpty returned two fresh fds that nothing else owns.
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    for fd in [&master, &slave] {
        use std::os::fd::AsRawFd;
        // SAFETY: plain fcntl on an fd we own.
        check(unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) })?;
    }
    Ok((master, slave))
}

pub fn set_winsize(fd: libc::c_int, cols: u16, rows: u16) -> io::Result<()> {
    let ws = winsize(cols, rows);
    // SAFETY: TIOCSWINSZ reads a winsize from the pointer.
    check(unsafe { libc::ioctl(fd, libc::TIOCSWINSZ, &ws) }).map(drop)
}

/// For `pre_exec` in a PTY child: new session with stdin (the slave) as controlling terminal.
pub fn become_session_leader() -> io::Result<()> {
    // SAFETY: async-signal-safe syscalls, called between fork and exec.
    unsafe {
        check(libc::setsid())?;
        check(libc::ioctl(0, libc::TIOCSCTTY, 0))?;
    }
    Ok(())
}

pub fn kill(pid: u32, signal: u8) -> io::Result<()> {
    // SAFETY: plain syscall.
    check(unsafe { libc::kill(pid as libc::pid_t, libc::c_int::from(signal)) }).map(drop)
}

/// `signal` to the process group `pid` leads (a spawn is one: what it starts in it too), and to `pid`
/// itself should it have left it. Whether either was there.
pub fn kill_group(pid: u32, signal: u8) -> bool {
    // Not 0 or 1: kill(2) reads -1 as every process, 0 as the caller's group.
    if pid <= 1 {
        return false;
    }
    // SAFETY: plain syscall.
    let group = unsafe { libc::kill(-(pid as libc::pid_t), libc::c_int::from(signal)) } == 0;
    kill(pid, signal).is_ok() || group
}

/// /proc/<pid>/stat's state (R, S, Z, ...).
pub fn state(pid: u32) -> Option<char> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    stat.rsplit_once(')')?.1.trim_start().chars().next()
}

/// 64 random bits from the kernel.
pub fn random_u64() -> u64 {
    let mut b = [0u8; 8];
    // SAFETY: getrandom writes at most 8 bytes into `b`.
    unsafe { libc::getrandom(b.as_mut_ptr().cast(), b.len(), 0) };
    u64::from_ne_bytes(b)
}

/// /proc/<pid>/stat's starttime (clock ticks after boot), which tells a pid taken again from its last process.
pub fn start_time(pid: u32) -> Option<u64> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    // Field 22; the fields after the command's ")" start at the 3rd.
    stat.rsplit_once(')')?
        .1
        .split_whitespace()
        .nth(19)?
        .parse()
        .ok()
}

/// kill(2) of `pid` (a process group below -1) with the permission of user `uid`: a child that
/// takes that identity makes the call, so the kernel's check is the one that user gets (0: the
/// agent's own).
pub fn kill_as(pid: i32, signal: u8, uid: u32) -> io::Result<()> {
    let signal = libc::c_int::from(signal);
    if uid == 0 {
        // SAFETY: plain syscall.
        return check(unsafe { libc::kill(pid, signal) }).map(drop);
    }
    // SAFETY: the child makes only async-signal-safe calls (setuid, kill, _exit) before it exits.
    let child = check(unsafe { libc::fork() })?;
    if child == 0 {
        // SAFETY: as above; the errno of the failed call is the exit code.
        unsafe {
            let failed = libc::setuid(uid) != 0 || libc::kill(pid, signal) != 0;
            libc::_exit(if failed { *libc::__errno_location() } else { 0 });
        }
    }
    let mut status = 0;
    // SAFETY: waits for the child just forked.
    check(unsafe { libc::waitpid(child, &mut status, 0) })?;
    match libc::WEXITSTATUS(status) {
        0 => Ok(()),
        errno => Err(io::Error::from_raw_os_error(errno)),
    }
}

/// Non-blocking, close-on-exec inotify instance.
pub fn inotify_init() -> io::Result<OwnedFd> {
    // SAFETY: plain syscall; the returned fd is owned by the OwnedFd.
    let fd = check(unsafe { libc::inotify_init1(libc::IN_NONBLOCK | libc::IN_CLOEXEC) })?;
    // SAFETY: fd was just returned by inotify_init1 and is not owned elsewhere.
    Ok(unsafe { OwnedFd::from_raw_fd(fd) })
}

pub fn inotify_add_watch(fd: libc::c_int, path: &std::path::Path, mask: u32) -> io::Result<i32> {
    use std::os::unix::ffi::OsStrExt;
    let c = std::ffi::CString::new(path.as_os_str().as_bytes())
        .map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))?;
    // SAFETY: c is a valid NUL-terminated path.
    check(unsafe { libc::inotify_add_watch(fd, c.as_ptr(), mask) })
}

/// `renameat2(from, to, RENAME_NOREPLACE)`, by syscall number (musl has no wrapper): `EEXIST` when
/// `to` exists; `EINVAL` where the file system cannot (9P).
pub fn rename_noreplace(from: &std::path::Path, to: &std::path::Path) -> io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let c = |p: &std::path::Path| {
        std::ffi::CString::new(p.as_os_str().as_bytes())
            .map_err(|_| io::Error::from_raw_os_error(libc::EINVAL))
    };
    let (from, to) = (c(from)?, c(to)?);
    // SAFETY: both are valid NUL-terminated paths; renameat2 takes no other pointers.
    let ret = unsafe {
        libc::syscall(
            libc::SYS_renameat2,
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    if ret < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

/// Waits up to `timeout_ms` for `fd` to become readable.
pub fn poll_readable(fd: libc::c_int, timeout_ms: i32) -> io::Result<bool> {
    let mut p = libc::pollfd {
        fd,
        events: libc::POLLIN,
        revents: 0,
    };
    // SAFETY: one valid pollfd.
    match unsafe { libc::poll(&mut p, 1, timeout_ms) } {
        n if n < 0 => {
            let e = io::Error::last_os_error();
            if e.kind() == io::ErrorKind::Interrupted {
                Ok(false)
            } else {
                Err(e)
            }
        }
        n => Ok(n > 0),
    }
}

/// For `pre_exec`: SIGINT and SIGQUIT back to their default action. pod-init starts the agent in a `&`
/// subshell, where a non-interactive sh ignores both, and exec keeps ignored signals ignored: without
/// this every process the agent spawns would ignore SIGINT (Ctrl-C, `kill -INT`, a host's kill("SIGINT")).
pub fn default_signals() -> io::Result<()> {
    for sig in [libc::SIGINT, libc::SIGQUIT] {
        // SAFETY: signal(2) is async-signal-safe.
        if unsafe { libc::signal(sig, libc::SIG_DFL) } == libc::SIG_ERR {
            return Err(io::Error::last_os_error());
        }
    }
    Ok(())
}

/// For `pre_exec`: switch to `uid`/`gid` with `groups` as supplementary groups (agent runs as root).
pub fn drop_privileges(uid: u32, gid: u32, groups: &[u32]) -> io::Result<()> {
    // SAFETY: async-signal-safe syscalls between fork and exec; `groups` outlives the call.
    unsafe {
        check(libc::setgroups(groups.len(), groups.as_ptr()))?;
        check(libc::setgid(gid))?;
        check(libc::setuid(uid))?;
    }
    Ok(())
}

/// Sends `data` on a unix socket with `fds` attached (SCM_RIGHTS); returns the bytes sent.
pub fn send_with_fds(sock: libc::c_int, data: &[u8], fds: &[libc::c_int]) -> io::Result<usize> {
    let space = unsafe { libc::CMSG_SPACE(std::mem::size_of_val(fds) as u32) } as usize;
    let mut control = vec![0u8; space];
    let mut iov = libc::iovec {
        iov_base: data.as_ptr() as *mut libc::c_void,
        iov_len: data.len(),
    };
    // SAFETY: msghdr is plain old data; all-zero is a valid value.
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control.as_mut_ptr().cast();
    msg.msg_controllen = space as _;
    // SAFETY: control has room for one header with `fds`; CMSG_FIRSTHDR points into it.
    unsafe {
        let cmsg = libc::CMSG_FIRSTHDR(&msg);
        (*cmsg).cmsg_level = libc::SOL_SOCKET;
        (*cmsg).cmsg_type = libc::SCM_RIGHTS;
        (*cmsg).cmsg_len = libc::CMSG_LEN(std::mem::size_of_val(fds) as u32) as _;
        std::ptr::copy_nonoverlapping(fds.as_ptr(), libc::CMSG_DATA(cmsg).cast(), fds.len());
    }
    // SAFETY: msg points at valid buffers for the duration of the call.
    let n = unsafe { libc::sendmsg(sock, &msg, libc::MSG_NOSIGNAL) };
    if n < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(n as usize)
    }
}

/// Receives into `buf` from a unix socket, with the fds attached to that message (close-on-exec).
pub fn recv_with_fds(
    sock: libc::c_int,
    buf: &mut [u8],
    max_fds: usize,
) -> io::Result<(usize, Vec<OwnedFd>)> {
    let space =
        unsafe { libc::CMSG_SPACE((max_fds * std::mem::size_of::<libc::c_int>()) as u32) } as usize;
    let mut control = vec![0u8; space];
    let mut iov = libc::iovec {
        iov_base: buf.as_mut_ptr().cast(),
        iov_len: buf.len(),
    };
    // SAFETY: msghdr is plain old data; all-zero is a valid value.
    let mut msg: libc::msghdr = unsafe { std::mem::zeroed() };
    msg.msg_iov = &mut iov;
    msg.msg_iovlen = 1;
    msg.msg_control = control.as_mut_ptr().cast();
    msg.msg_controllen = space as _;
    // SAFETY: msg points at valid buffers for the duration of the call.
    let n = unsafe { libc::recvmsg(sock, &mut msg, libc::MSG_CMSG_CLOEXEC) };
    if n < 0 {
        return Err(io::Error::last_os_error());
    }
    let mut fds = Vec::new();
    // SAFETY: the kernel filled msg_control; the CMSG macros walk what it wrote.
    unsafe {
        let mut cmsg = libc::CMSG_FIRSTHDR(&msg);
        while !cmsg.is_null() {
            if (*cmsg).cmsg_level == libc::SOL_SOCKET && (*cmsg).cmsg_type == libc::SCM_RIGHTS {
                let len = (*cmsg).cmsg_len as usize - libc::CMSG_LEN(0) as usize;
                let data = libc::CMSG_DATA(cmsg).cast::<libc::c_int>();
                for i in 0..len / std::mem::size_of::<libc::c_int>() {
                    fds.push(OwnedFd::from_raw_fd(data.add(i).read_unaligned()));
                }
            }
            cmsg = libc::CMSG_NXTHDR(&msg, cmsg);
        }
    }
    Ok((n as usize, fds))
}

/// The peer of a unix socket: (pid, uid, gid).
pub fn peer_cred(sock: libc::c_int) -> io::Result<(u32, u32, u32)> {
    // SAFETY: ucred is plain old data; all-zero is a valid value.
    let mut cred: libc::ucred = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: cred and len are valid out-pointers of the right size.
    check(unsafe {
        libc::getsockopt(
            sock,
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&raw mut cred).cast(),
            &mut len,
        )
    })?;
    Ok((cred.pid as u32, cred.uid, cred.gid))
}

/// The first fd above 2 that is a socket: at the start of a process, one it inherited (the agent's are close-on-exec),
/// as libuv's stdio pipes above 2 are (spawn's stdio: socketpairs).
pub fn inherited_socket() -> Option<libc::c_int> {
    let mut fds: Vec<libc::c_int> = std::fs::read_dir("/proc/self/fd")
        .ok()?
        .filter_map(|e| e.ok()?.file_name().to_str()?.parse().ok())
        .filter(|&fd| fd > 2)
        .collect();
    fds.sort_unstable();
    fds.into_iter().find(|&fd| {
        // SAFETY: stat is plain old data; fstat fills it, or fails for an fd that is gone (read_dir's own).
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        (unsafe { libc::fstat(fd, &mut st) } == 0) && (st.st_mode & libc::S_IFMT) == libc::S_IFSOCK
    })
}

/// Whether fds `a` and `b` are one file (st_dev and st_ino: the same terminal, pipe or file).
pub fn same_file(a: libc::c_int, b: libc::c_int) -> bool {
    let id = |fd| {
        // SAFETY: stat is plain old data; fstat fills it or fails.
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        (unsafe { libc::fstat(fd, &mut st) } == 0).then_some((st.st_dev, st.st_ino))
    };
    matches!((id(a), id(b)), (Some(x), Some(y)) if x == y)
}

pub fn isatty(fd: libc::c_int) -> bool {
    // SAFETY: plain syscall.
    unsafe { libc::isatty(fd) == 1 }
}

/// What `fd` is, as HostSpawn's `stdio` says it (webpod_agent_proto::stdio_kind).
pub fn stdio_kind(fd: libc::c_int) -> u8 {
    use webpod_agent_proto::stdio_kind as k;
    // SAFETY: stat is plain old data; fstat fills it or fails.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return k::OTHER;
    }
    match st.st_mode & libc::S_IFMT {
        libc::S_IFCHR if isatty(fd) => k::TERMINAL,
        libc::S_IFCHR if st.st_rdev == libc::makedev(1, 3) => k::NULL,
        libc::S_IFCHR => k::CHAR,
        libc::S_IFIFO => k::PIPE,
        libc::S_IFSOCK => k::SOCKET,
        libc::S_IFREG => k::FILE,
        libc::S_IFDIR => k::DIR,
        _ => k::OTHER,
    }
}

/// The terminal size of `fd`: (cols, rows).
pub fn get_winsize(fd: libc::c_int) -> io::Result<(u16, u16)> {
    let mut ws = winsize(0, 0);
    // SAFETY: TIOCGWINSZ writes a winsize to the pointer.
    check(unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut ws) })?;
    Ok((ws.ws_col, ws.ws_row))
}

pub fn tcgetattr(fd: libc::c_int) -> io::Result<libc::termios> {
    // SAFETY: termios is plain old data; tcgetattr fills it.
    let mut t: libc::termios = unsafe { std::mem::zeroed() };
    check(unsafe { libc::tcgetattr(fd, &mut t) })?;
    Ok(t)
}

pub fn tcsetattr(fd: libc::c_int, t: &libc::termios) -> io::Result<()> {
    // SAFETY: t is a valid termios.
    check(unsafe { libc::tcsetattr(fd, libc::TCSANOW, t) }).map(drop)
}

/// libuv's raw mode (uv_tty_set_mode UV_TTY_MODE_RAW), what node's setRawMode(true) asks for.
pub fn raw_mode(mut t: libc::termios) -> libc::termios {
    t.c_iflag &= !(libc::BRKINT | libc::ICRNL | libc::INPCK | libc::ISTRIP | libc::IXON);
    t.c_oflag |= libc::ONLCR;
    t.c_cflag |= libc::CS8;
    t.c_lflag &= !(libc::ECHO | libc::ICANON | libc::IEXTEN | libc::ISIG);
    t.c_cc[libc::VMIN] = 1;
    t.c_cc[libc::VTIME] = 0;
    t
}

/// A close-on-exec pipe: (read end, write end).
pub fn pipe() -> io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [-1; 2];
    // SAFETY: fds is a valid out-array of two ints.
    check(unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) })?;
    // SAFETY: both were just returned by pipe2 and are not owned elsewhere.
    Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

/// Waits until one of `fds` is readable (or hung up); returns which, in order.
pub fn poll_any(fds: &[libc::c_int]) -> io::Result<Vec<bool>> {
    let mut p: Vec<libc::pollfd> = fds
        .iter()
        .map(|&fd| libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        })
        .collect();
    loop {
        // SAFETY: p is a valid array of pollfds.
        let n = unsafe { libc::poll(p.as_mut_ptr(), p.len() as libc::nfds_t, -1) };
        if n < 0 {
            let e = io::Error::last_os_error();
            if e.kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return Err(e);
        }
        return Ok(p.iter().map(|x| x.revents != 0).collect());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inherited_socket_finds_a_socket_above_2() {
        let before = inherited_socket();
        let mut fds = [-1; 2];
        // SAFETY: fds is a valid out-array of two ints.
        assert_eq!(
            unsafe { libc::socketpair(libc::AF_UNIX, libc::SOCK_STREAM, 0, fds.as_mut_ptr()) },
            0
        );
        let found = inherited_socket();
        assert!(found.is_some());
        if before.is_none() {
            assert_eq!(found, Some(fds[0].min(fds[1])));
        }
        // A pipe is none.
        let (r, w) = pipe().unwrap();
        for fd in fds {
            // SAFETY: closing the fds socketpair made.
            unsafe { libc::close(fd) };
        }
        assert_eq!(inherited_socket(), before);
        drop((r, w));
    }
}
