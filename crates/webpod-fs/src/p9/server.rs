use std::collections::{HashMap, HashSet};

use super::wire::*;
use crate::workspace::{
    Attr, ContentStore, Errno, Ino, Kind, LogFile, ROOT_INO, SetAttr, TimeSet, Timespec, Workspace,
    XattrFlags,
};

type R<T> = Result<T, Errno>;

const MAX_WALK: usize = 16;
const AT_REMOVEDIR: u32 = 0x200;
const O_ACCMODE: u32 = 3;
const O_RDONLY: u32 = 0;
const O_TRUNC: u32 = 0o1000;
const O_APPEND: u32 = 0o2000;
const V9FS_MAGIC: u32 = 0x0102_1997;
const XATTR_SIZE_MAX: u64 = 64 * 1024;
const GETATTR_BASIC: u64 = 0x7ff;
const NONUNAME: u32 = 0xffff_ffff;
const SESSION_MAGIC: &[u8; 4] = b"WP9S";

// Tsetattr valid bits.
const SA_MODE: u32 = 0x1;
const SA_UID: u32 = 0x2;
const SA_GID: u32 = 0x4;
const SA_SIZE: u32 = 0x8;
const SA_ATIME: u32 = 0x10;
const SA_MTIME: u32 = 0x20;
const SA_ATIME_SET: u32 = 0x80;
const SA_MTIME_SET: u32 = 0x100;

/// A directory entry as sent in `Rreaddir`: name, qid, d_type.
type Listed = (Vec<u8>, [u8; 13], u8);

enum Fid {
    Node {
        ino: Ino,
        uid: u32,
        open: bool,
        /// Directory listing taken at the first `Treaddir` (offset 0): (name, qid, d_type).
        listing: Option<Vec<Listed>>,
    },
    XattrRead {
        data: Vec<u8>,
    },
    XattrWrite {
        ino: Ino,
        name: Vec<u8>,
        size: u64,
        flags: u32,
        buf: Vec<u8>,
    },
}

// Access a request needs (the `rwx` bits of a mode).
const MAY_READ: u32 = 4;
const MAY_WRITE: u32 = 2;
const MAY_EXEC: u32 = 1;
const S_ISGID: u32 = 0o2000;
const S_ISVTX: u32 = 0o1000;
/// The agent's temporary name of a file it replays a page change of (`<name>.~wp`, FsNotify).
const REPLAY_SUFFIX: &[u8] = b".~wp";

/// The identity a session's requests are checked against, as the kernel checks a process's
/// (`access=client` for a client that does not check them itself: a host process).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Creds {
    pub uid: u32,
    pub gid: u32,
    /// Supplementary groups.
    pub groups: Vec<u32>,
}

impl Creds {
    fn in_group(&self, gid: u32) -> bool {
        gid == self.gid || self.groups.contains(&gid)
    }
}

/// One 9P2000.L session (one guest mount, or one host process).
pub struct P9Server {
    fids: HashMap<u32, Fid>,
    msize: u32,
    max_msize: u32,
    /// Checked sessions: every request is checked against these, whatever `Tattach` claims.
    creds: Option<Creds>,
    /// Checked sessions: the access each open fid was opened with.
    access: HashMap<u32, u32>,
    /// Fids opened with `O_APPEND`: their writes go to the end of the file whatever their offset
    /// (as QEMU's local backend, whose `pwrite` on an `O_APPEND` descriptor appends). A host
    /// process then posts its appends without asking for the size first.
    appending: HashSet<u32>,
}

fn need<T>(v: Option<T>) -> R<T> {
    v.ok_or(Errno::EINVAL)
}

/// `~0` ids mean "unspecified": inherit from the parent directory.
fn owner<C: ContentStore, L: LogFile>(
    ws: &Workspace<C, L>,
    dir: Ino,
    uid: u32,
    gid: u32,
) -> R<(u32, u32)> {
    let d = ws.getattr(dir)?;
    Ok((
        if uid == NONUNAME { d.uid } else { uid },
        if gid == NONUNAME { d.gid } else { gid },
    ))
}

/// The access `Tlopen` / `Tlcreate` flags ask for (`MAY_*` bits).
fn open_access(flags: u32) -> u32 {
    let rw = match flags & O_ACCMODE {
        O_RDONLY => MAY_READ,
        1 => MAY_WRITE,
        _ => MAY_READ | MAY_WRITE,
    };
    if flags & O_TRUNC != 0 {
        rw | MAY_WRITE
    } else {
        rw
    }
}

fn makedev(major: u32, minor: u32) -> u64 {
    let (ma, mi) = (u64::from(major), u64::from(minor));
    ((ma & 0xffff_f000) << 32) | ((ma & 0xfff) << 8) | ((mi & 0xffff_ff00) << 12) | (mi & 0xff)
}

impl P9Server {
    /// `max_msize`: the largest message the transport carries (ring payload limit).
    pub fn new(max_msize: u32) -> Self {
        Self {
            fids: HashMap::new(),
            msize: max_msize,
            max_msize,
            creds: None,
            access: HashMap::new(),
            appending: HashSet::new(),
        }
    }

    /// A session whose requests are checked against `creds` (permissions, ownership, sticky
    /// directories), for a client that does not check them itself. The guest's session is not
    /// checked: its kernel does that (`access=client`).
    pub fn with_creds(max_msize: u32, creds: Creds) -> Self {
        Self {
            creds: Some(creds),
            ..Self::new(max_msize)
        }
    }

    /// Negotiated message size.
    pub fn msize(&self) -> u32 {
        self.msize
    }

    /// The largest message the transport carries (what `new` was given).
    pub fn max_msize(&self) -> u32 {
        self.max_msize
    }

    /// The session for a memory snapshot: the negotiated msize and every fid (inode, owner, open
    /// state, the listing `Treaddir` continues from, xattr transfers in progress). The resumed
    /// guest goes on using its fids against [`P9Server::load_session`] over the workspace
    /// restored from the same snapshot, with [`P9Server::pinned`] pinned.
    ///
    /// Format (little-endian): `"WP9S"`, u32 version 1, u32 msize, u32 fid count, then per fid
    /// (by fid number) u32 fid, u8 kind and its fields: 0 node (u64 inode, u32 uid, u8 open,
    /// u8 listed, if listed u32 count and per entry name[s] qid[13] d_type[1]), 1 xattr read
    /// (u32 length, bytes), 2 xattr write (u64 inode, name[s], u64 size, u32 flags, u32 length,
    /// bytes); name[s] is a 9P string.
    pub fn save_session(&self) -> Vec<u8> {
        let mut e = Enc { buf: Vec::new() };
        e.raw(SESSION_MAGIC).u32(1).u32(self.msize);
        let mut fids: Vec<_> = self.fids.iter().collect();
        fids.sort_unstable_by_key(|(fid, _)| **fid);
        e.u32(fids.len() as u32);
        for (fid, f) in fids {
            e.u32(*fid);
            match f {
                Fid::Node {
                    ino,
                    uid,
                    open,
                    listing,
                } => {
                    e.u8(0).u64(*ino).u32(*uid).u8(u8::from(*open));
                    match listing {
                        None => {
                            e.u8(0);
                        }
                        Some(l) => {
                            e.u8(1).u32(l.len() as u32);
                            for (name, qid, dtype) in l {
                                e.str(name).raw(qid).u8(*dtype);
                            }
                        }
                    }
                }
                Fid::XattrRead { data } => {
                    e.u8(1).u32(data.len() as u32).raw(data);
                }
                Fid::XattrWrite {
                    ino,
                    name,
                    size,
                    flags,
                    buf,
                } => {
                    e.u8(2)
                        .u64(*ino)
                        .str(name)
                        .u64(*size)
                        .u32(*flags)
                        .u32(buf.len() as u32)
                        .raw(buf);
                }
            }
        }
        e.buf
    }

    /// A server continuing a session saved by [`P9Server::save_session`]. Pins nothing: the
    /// workspace is restored with [`P9Server::pinned`] already pinned.
    pub fn load_session(bytes: &[u8], max_msize: u32) -> R<Self> {
        let mut d = Dec::new(bytes);
        if d.bytes(4) != Some(SESSION_MAGIC.as_slice()) || d.u32() != Some(1) {
            return Err(Errno::EINVAL);
        }
        let msize = need(d.u32())?;
        if msize > max_msize {
            return Err(Errno::EINVAL); // the guest would send messages the transport cannot carry
        }
        let mut fids = HashMap::new();
        for _ in 0..need(d.u32())? {
            let fid = need(d.u32())?;
            let f = match need(d.u8())? {
                0 => {
                    let (ino, uid, open) = (need(d.u64())?, need(d.u32())?, need(d.u8())? != 0);
                    let listing = match need(d.u8())? {
                        0 => None,
                        _ => {
                            let n = need(d.u32())? as usize;
                            let mut l = Vec::with_capacity(n.min(4096));
                            for _ in 0..n {
                                let name = need(d.str())?.to_vec();
                                let qid: [u8; 13] = need(d.bytes(13))?.try_into().expect("13");
                                l.push((name, qid, need(d.u8())?));
                            }
                            Some(l)
                        }
                    };
                    Fid::Node {
                        ino,
                        uid,
                        open,
                        listing,
                    }
                }
                1 => {
                    let n = need(d.u32())? as usize;
                    Fid::XattrRead {
                        data: need(d.bytes(n))?.to_vec(),
                    }
                }
                2 => {
                    let (ino, name) = (need(d.u64())?, need(d.str())?.to_vec());
                    let (size, flags, n) = (need(d.u64())?, need(d.u32())?, need(d.u32())?);
                    Fid::XattrWrite {
                        ino,
                        name,
                        size,
                        flags,
                        buf: need(d.bytes(n as usize))?.to_vec(),
                    }
                }
                _ => return Err(Errno::EINVAL),
            };
            if fids.insert(fid, f).is_some() {
                return Err(Errno::EINVAL);
            }
        }
        if !d.rest().is_empty() {
            return Err(Errno::EINVAL);
        }
        Ok(Self {
            fids,
            msize,
            max_msize,
            creds: None,
            access: HashMap::new(),
            appending: HashSet::new(),
        })
    }

    /// Inodes the open fids hold, once per fid (what `Tlopen` / `Tlcreate` pinned).
    pub fn pinned(&self) -> Vec<Ino> {
        self.fids
            .values()
            .filter_map(|f| match f {
                Fid::Node {
                    ino, open: true, ..
                } => Some(*ino),
                _ => None,
            })
            .collect()
    }

    /// Drops the fids whose inode `ws` does not have (any more): a session saved against another
    /// copy of the workspace (another tab's, which had not synced it). Pins are not touched.
    /// Returns how many were dropped.
    pub fn retain_existing<C: ContentStore, L: LogFile>(&mut self, ws: &Workspace<C, L>) -> usize {
        let before = self.fids.len();
        self.fids.retain(|_, f| match f {
            Fid::Node { ino, .. } | Fid::XattrWrite { ino, .. } => ws.getattr(*ino).is_ok(),
            Fid::XattrRead { .. } => true,
        });
        before - self.fids.len()
    }

    /// Takes over a session loaded with [`P9Server::load_session`] on a workspace that is
    /// already open: drops the fids of inodes it does not have ([`P9Server::retain_existing`])
    /// and pins the open ones, as `Tlopen` did. Returns how many fids were dropped.
    pub fn adopt<C: ContentStore, L: LogFile>(&mut self, ws: &mut Workspace<C, L>) -> usize {
        let dropped = self.retain_existing(ws);
        for ino in self.pinned() {
            // Exists: retain_existing kept it.
            let _ = ws.pin(ino);
        }
        dropped
    }

    /// Handles one request message and returns its reply, or `None` if the message is too
    /// short to carry a tag (nothing can be answered).
    pub async fn handle<C: ContentStore, L: LogFile>(
        &mut self,
        ws: &mut Workspace<C, L>,
        msg: &[u8],
    ) -> Option<Vec<u8>> {
        if msg.len() < HEADER {
            return None;
        }
        let size = u32::from_le_bytes(msg[0..4].try_into().ok()?) as usize;
        let (ty, tag) = (msg[4], u16::from_le_bytes([msg[5], msg[6]]));
        let res = if size != msg.len() {
            Err(Errno::EINVAL)
        } else {
            self.dispatch(ws, ty, tag, &msg[HEADER..]).await
        };
        Some(res.unwrap_or_else(|e| {
            let mut r = Enc::new(RLERROR, tag);
            r.u32(e.code());
            r.finish()
        }))
    }

    /// The guest paths a request reaches by name (walked, created, linked, renamed, removed), and
    /// whether it only looks them up (`true`) or changes them. `None` when it reaches nothing
    /// by name (requests on open fids work on inodes) or cannot be decoded. The FS Worker holds a
    /// host session's request back while one of them is being replayed in the guest.
    pub fn paths<C: ContentStore, L: LogFile>(
        &self,
        ws: &Workspace<C, L>,
        msg: &[u8],
    ) -> Option<(Vec<Vec<u8>>, bool)> {
        if msg.len() < HEADER {
            return None;
        }
        let mut d = Dec::new(&msg[HEADER..]);
        let ino = |fid: Option<u32>| match self.fids.get(&fid?) {
            Some(Fid::Node { ino, .. }) => Some(*ino),
            _ => None,
        };
        let entry = |dir: Ino, name: &[u8]| ws.entry_path(dir, name);
        Some(match msg[4] {
            TWALK => {
                let dir = ino(d.u32())?;
                d.u32()?;
                let mut p = ws.dir_path(dir);
                let mut out = Vec::new();
                for _ in 0..d.u16()?.min(MAX_WALK as u16) {
                    p.push(b'/');
                    p.extend_from_slice(d.str()?);
                    out.push(p.clone());
                }
                (out, true)
            }
            TLCREATE | TSYMLINK | TMKNOD | TMKDIR | TUNLINKAT => {
                let dir = ino(d.u32())?;
                (vec![entry(dir, d.str()?)], false)
            }
            TLINK => {
                let dir = ino(d.u32())?;
                d.u32()?;
                (vec![entry(dir, d.str()?)], false)
            }
            TRENAMEAT => {
                let odir = ino(d.u32())?;
                let oname = d.str()?;
                let ndir = ino(d.u32())?;
                (vec![entry(odir, oname), entry(ndir, d.str()?)], false)
            }
            TRENAME => {
                let file = ino(d.u32())?;
                let ndir = ino(d.u32())?;
                (vec![ws.dir_path(file), entry(ndir, d.str()?)], false)
            }
            TREMOVE => (vec![ws.dir_path(ino(d.u32())?)], false),
            _ => return None,
        })
    }

    /// Drops every fid (end of session), releasing pins.
    pub async fn reset<C: ContentStore, L: LogFile>(&mut self, ws: &mut Workspace<C, L>) {
        self.access.clear();
        self.appending.clear();
        for (_, fid) in self.fids.drain() {
            if let Fid::Node {
                ino, open: true, ..
            } = fid
            {
                let _ = ws.unpin(ino).await;
            }
        }
    }

    fn node(&self, fid: u32) -> R<(Ino, u32)> {
        match self.fids.get(&fid) {
            Some(Fid::Node { ino, uid, .. }) => Ok((*ino, *uid)),
            Some(_) => Err(Errno::EINVAL),
            None => Err(Errno::EBADF),
        }
    }

    /// Checked sessions: whether `a` grants `want` (`MAY_*` bits) to the session's identity.
    fn may(&self, a: &Attr, want: u32) -> R<()> {
        let Some(c) = &self.creds else {
            return Ok(());
        };
        if c.uid == 0 {
            // Root may do anything but execute a file nobody may execute.
            if want & MAY_EXEC == 0 || a.kind == Kind::Dir || a.perm & 0o111 != 0 {
                return Ok(());
            }
            return Err(Errno::EACCES);
        }
        let bits = if a.uid == c.uid {
            a.perm >> 6
        } else if c.in_group(a.gid) {
            a.perm >> 3
        } else {
            a.perm
        } & 7;
        if bits & want == want {
            Ok(())
        } else {
            Err(Errno::EACCES)
        }
    }

    fn may_ino<C: ContentStore, L: LogFile>(
        &self,
        ws: &Workspace<C, L>,
        ino: Ino,
        want: u32,
    ) -> R<()> {
        match self.creds {
            None => Ok(()),
            Some(_) => self.may(&ws.getattr(ino)?, want),
        }
    }

    /// `name` in `dir`. Checked sessions (host processes) also find a file the guest is replaying
    /// a page change of: renamed away for a moment (`<name>.~wp`, the agent's FsNotify replay),
    /// it is the same inode under another name.
    fn lookup<C: ContentStore, L: LogFile>(
        &self,
        ws: &Workspace<C, L>,
        dir: Ino,
        name: &[u8],
    ) -> R<Attr> {
        match ws.lookup(dir, name) {
            Err(Errno::ENOENT) if self.creds.is_some() && name != b"." && name != b".." => ws
                .lookup(dir, &[name, REPLAY_SUFFIX].concat())
                .map_err(|_| Errno::ENOENT),
            r => r,
        }
    }

    /// Unchecked, root, or the owner of `a`.
    fn owns(&self, a: &Attr) -> bool {
        self.creds
            .as_ref()
            .is_none_or(|c| c.uid == 0 || c.uid == a.uid)
    }

    /// Removing (or renaming away, or replacing) `name` in `dir`: write and search on the
    /// directory, and in a sticky one, owning the entry or the directory.
    fn may_delete<C: ContentStore, L: LogFile>(
        &self,
        ws: &Workspace<C, L>,
        dir: Ino,
        name: &[u8],
    ) -> R<()> {
        if self.creds.is_none() {
            return Ok(());
        }
        let d = ws.getattr(dir)?;
        self.may(&d, MAY_WRITE | MAY_EXEC)?;
        let e = ws.lookup(dir, name)?;
        if d.perm & S_ISVTX != 0 && !self.owns(&d) && !self.owns(&e) {
            return Err(Errno::EPERM);
        }
        Ok(())
    }

    fn may_rename<C: ContentStore, L: LogFile>(
        &self,
        ws: &Workspace<C, L>,
        (odir, oname): (Ino, &[u8]),
        (ndir, nname): (Ino, &[u8]),
    ) -> R<()> {
        if self.creds.is_none() {
            return Ok(());
        }
        self.may_delete(ws, odir, oname)?;
        self.may_ino(ws, ndir, MAY_WRITE | MAY_EXEC)?;
        match ws.lookup(ndir, nname) {
            Ok(_) => self.may_delete(ws, ndir, nname),
            Err(_) => Ok(()),
        }
    }

    /// The owner of a new entry in `dir`: what the client asked for (`~0`: inherit), or in a
    /// checked session, the session's uid and a group it is in (`~0`: the directory's when it
    /// is set-group-ID, else the session's).
    fn new_owner<C: ContentStore, L: LogFile>(
        &self,
        ws: &Workspace<C, L>,
        dir: Ino,
        uid: u32,
        gid: u32,
    ) -> R<(u32, u32)> {
        let Some(c) = &self.creds else {
            return owner(ws, dir, uid, gid);
        };
        let d = ws.getattr(dir)?;
        self.may(&d, MAY_WRITE | MAY_EXEC)?;
        let setgid = d.perm & S_ISGID != 0;
        let gid = if gid == NONUNAME {
            if setgid { d.gid } else { c.gid }
        } else if c.uid == 0 || c.in_group(gid) || (setgid && gid == d.gid) {
            gid
        } else {
            return Err(Errno::EPERM);
        };
        Ok((c.uid, gid))
    }

    /// Checked sessions: a read or write needs a fid opened for it.
    fn opened_for(&self, fid: u32, want: u32) -> R<()> {
        match self.creds {
            Some(_) if self.access.get(&fid).is_none_or(|a| a & want != want) => Err(Errno::EBADF),
            _ => Ok(()),
        }
    }

    fn new_fid(&mut self, fid: u32, f: Fid) -> R<()> {
        if fid == NOFID || self.fids.contains_key(&fid) {
            return Err(Errno::EBADF);
        }
        self.fids.insert(fid, f);
        Ok(())
    }

    async fn dispatch<C: ContentStore, L: LogFile>(
        &mut self,
        ws: &mut Workspace<C, L>,
        ty: u8,
        tag: u16,
        body: &[u8],
    ) -> R<Vec<u8>> {
        let mut d = Dec::new(body);
        let mut r = Enc::new(ty + 1, tag);
        match ty {
            TVERSION => {
                let msize = need(d.u32())?;
                let version = need(d.str())?;
                self.reset(ws).await;
                self.msize = msize.min(self.max_msize);
                let v: &[u8] = if version.starts_with(b"9P2000.L") {
                    b"9P2000.L"
                } else {
                    b"unknown"
                };
                r.u32(self.msize).str(v);
            }
            TAUTH => return Err(Errno::EOPNOTSUPP),
            TATTACH => {
                let fid = need(d.u32())?;
                let (_afid, _uname, _aname) = (need(d.u32())?, need(d.str())?, need(d.str())?);
                let n_uname = d.u32().unwrap_or(NONUNAME);
                let uid = self.creds.as_ref().map_or(n_uname, |c| c.uid);
                self.new_fid(
                    fid,
                    Fid::Node {
                        ino: ROOT_INO,
                        uid,
                        open: false,
                        listing: None,
                    },
                )?;
                r.raw(&qid_of(&ws.getattr(ROOT_INO)?));
            }
            TFLUSH => {
                need(d.u16())?; // requests are answered in order; nothing to cancel
            }
            TWALK => {
                let (fid, newfid, n) = (need(d.u32())?, need(d.u32())?, need(d.u16())? as usize);
                if n > MAX_WALK {
                    return Err(Errno::EINVAL);
                }
                let (mut ino, uid) = self.node(fid)?;
                if newfid != fid && self.fids.contains_key(&newfid) {
                    return Err(Errno::EBADF);
                }
                let mut qids = Vec::with_capacity(n);
                for i in 0..n {
                    let name = need(d.str())?;
                    // Checked sessions: searching a directory needs its x bit (an error even
                    // past the first name: a partial walk would read as ENOENT). A name below
                    // something else is ENOTDIR before that, as in Linux's path walk: a partial
                    // walk past the first name, whose last qid (a file's) reads as ENOTDIR (a
                    // file nobody may execute was EACCES, for root too).
                    if self.creds.is_some() {
                        let a = ws.getattr(ino)?;
                        if a.kind != Kind::Dir {
                            if i == 0 {
                                return Err(Errno::ENOTDIR);
                            }
                            break;
                        }
                        self.may(&a, MAY_EXEC)?;
                    }
                    match self.lookup(ws, ino, name) {
                        Ok(a) => {
                            qids.push(qid_of(&a));
                            ino = a.ino;
                        }
                        Err(e) if i == 0 => return Err(e),
                        Err(_) => break,
                    }
                }
                if qids.len() == n {
                    if newfid == fid {
                        self.clunk(ws, fid).await?;
                    }
                    self.fids.insert(
                        newfid,
                        Fid::Node {
                            ino,
                            uid,
                            open: false,
                            listing: None,
                        },
                    );
                }
                r.u16(qids.len() as u16);
                for q in &qids {
                    r.raw(q);
                }
            }
            TLOPEN => {
                let (fid, flags) = (need(d.u32())?, need(d.u32())?);
                let (ino, _) = self.node(fid)?;
                let a = ws.getattr(ino)?;
                let want = open_access(flags);
                if self.creds.is_some() {
                    if a.kind == Kind::Dir && want & MAY_WRITE != 0 {
                        return Err(Errno::EISDIR);
                    }
                    self.may(&a, want)?;
                }
                if a.kind == Kind::File && flags & O_TRUNC != 0 && flags & O_ACCMODE != O_RDONLY {
                    ws.setattr(
                        ino,
                        SetAttr {
                            size: Some(0),
                            ..Default::default()
                        },
                    )
                    .await?;
                }
                self.open(ws, fid, ino)?;
                if self.creds.is_some() {
                    self.access.insert(fid, want);
                }
                if flags & O_APPEND != 0 && a.kind == Kind::File {
                    self.appending.insert(fid);
                }
                r.raw(&qid_of(&ws.getattr(ino)?)).u32(0);
            }
            TLCREATE => {
                let fid = need(d.u32())?;
                let name = need(d.str())?;
                let (flags, mode, gid) = (need(d.u32())?, need(d.u32())?, need(d.u32())?);
                let (dir, uid) = self.node(fid)?;
                let (uid, gid) = self.new_owner(ws, dir, uid, gid)?;
                let a = ws.create(dir, name, Kind::File, mode, uid, gid, 0).await?;
                self.fids.insert(
                    fid,
                    Fid::Node {
                        ino: a.ino,
                        uid,
                        open: false,
                        listing: None,
                    },
                );
                self.open(ws, fid, a.ino)?;
                if self.creds.is_some() {
                    // The creator gets the access it asked for, whatever the new mode says.
                    self.access.insert(fid, open_access(flags));
                }
                if flags & O_APPEND != 0 {
                    self.appending.insert(fid);
                }
                r.raw(&qid_of(&a)).u32(0);
            }
            TSYMLINK => {
                let fid = need(d.u32())?;
                let (name, target, gid) = (need(d.str())?, need(d.str())?, need(d.u32())?);
                let (dir, uid) = self.node(fid)?;
                let (uid, gid) = self.new_owner(ws, dir, uid, gid)?;
                r.raw(&qid_of(&ws.symlink(dir, name, target, uid, gid).await?));
            }
            TMKNOD => {
                let fid = need(d.u32())?;
                let name = need(d.str())?;
                let (mode, major, minor, gid) = (
                    need(d.u32())?,
                    need(d.u32())?,
                    need(d.u32())?,
                    need(d.u32())?,
                );
                let (dir, uid) = self.node(fid)?;
                let (uid, gid) = self.new_owner(ws, dir, uid, gid)?;
                let kind = Kind::from_mode(mode).ok_or(Errno::EINVAL)?;
                let device = matches!(kind, Kind::CharDev | Kind::BlockDev);
                if device && self.creds.as_ref().is_some_and(|c| c.uid != 0) {
                    return Err(Errno::EPERM);
                }
                let rdev = if device { makedev(major, minor) } else { 0 };
                r.raw(&qid_of(
                    &ws.create(dir, name, kind, mode, uid, gid, rdev).await?,
                ));
            }
            TMKDIR => {
                let fid = need(d.u32())?;
                let name = need(d.str())?;
                let (mode, gid) = (need(d.u32())?, need(d.u32())?);
                let (dir, uid) = self.node(fid)?;
                let (uid, gid) = self.new_owner(ws, dir, uid, gid)?;
                r.raw(&qid_of(&ws.mkdir(dir, name, mode, uid, gid).await?));
            }
            TRENAME => {
                let (fid, dfid) = (need(d.u32())?, need(d.u32())?);
                let name = need(d.str())?;
                let (ino, _) = self.node(fid)?;
                let (ndir, _) = self.node(dfid)?;
                let (odir, oname) = ws.primary_link(ino).ok_or(Errno::ENOENT)?;
                self.may_rename(ws, (odir, &oname), (ndir, name))?;
                ws.rename(odir, &oname, ndir, name).await?;
            }
            TRENAMEAT => {
                let ofid = need(d.u32())?;
                let oname = need(d.str())?;
                let nfid = need(d.u32())?;
                let nname = need(d.str())?;
                let (odir, _) = self.node(ofid)?;
                let (ndir, _) = self.node(nfid)?;
                self.may_rename(ws, (odir, oname), (ndir, nname))?;
                ws.rename(odir, oname, ndir, nname).await?;
            }
            TUNLINKAT => {
                let fid = need(d.u32())?;
                let name = need(d.str())?;
                let flags = need(d.u32())?;
                let (dir, _) = self.node(fid)?;
                self.may_delete(ws, dir, name)?;
                ws.unlink(dir, name, flags & AT_REMOVEDIR != 0).await?;
            }
            TLINK => {
                let (dfid, fid) = (need(d.u32())?, need(d.u32())?);
                let name = need(d.str())?;
                let (dir, _) = self.node(dfid)?;
                let (ino, _) = self.node(fid)?;
                if self.creds.is_some() {
                    self.may_ino(ws, dir, MAY_WRITE | MAY_EXEC)?;
                    // protected_hardlinks: own the file, or may read and write it.
                    let a = ws.getattr(ino)?;
                    if !self.owns(&a) {
                        self.may(&a, MAY_READ | MAY_WRITE)
                            .map_err(|_| Errno::EPERM)?;
                    }
                }
                ws.link(ino, dir, name).await?;
            }
            TREADLINK => {
                let (ino, _) = self.node(need(d.u32())?)?;
                r.str(&ws.readlink(ino)?);
            }
            TGETATTR => {
                let fid = need(d.u32())?;
                need(d.u64())?;
                let (ino, _) = self.node(fid)?;
                encode_attr(&mut r, &ws.getattr(ino)?);
            }
            TSETATTR => {
                let fid = need(d.u32())?;
                let (valid, mode, uid, gid) = (
                    need(d.u32())?,
                    need(d.u32())?,
                    need(d.u32())?,
                    need(d.u32())?,
                );
                let size = need(d.u64())?;
                let at = Timespec {
                    sec: need(d.u64())? as i64,
                    nsec: need(d.u64())? as u32,
                };
                let mt = Timespec {
                    sec: need(d.u64())? as i64,
                    nsec: need(d.u64())? as u32,
                };
                let (ino, _) = self.node(fid)?;
                let mut mode = mode;
                if let Some(c) = &self.creds {
                    let a = ws.getattr(ino)?;
                    let owner = self.owns(&a);
                    if valid & SA_MODE != 0 && !owner {
                        return Err(Errno::EPERM);
                    }
                    if valid & SA_UID != 0 && uid != a.uid && c.uid != 0 {
                        return Err(Errno::EPERM);
                    }
                    if valid & SA_GID != 0
                        && gid != a.gid
                        && !(c.uid == 0 || owner && c.in_group(gid))
                    {
                        return Err(Errno::EPERM);
                    }
                    if valid & SA_SIZE != 0 {
                        if a.kind == Kind::Dir {
                            return Err(Errno::EISDIR);
                        }
                        if self.opened_for(fid, MAY_WRITE).is_err() {
                            self.may(&a, MAY_WRITE)?;
                        }
                    }
                    if valid & (SA_ATIME_SET | SA_MTIME_SET) != 0 && !owner {
                        return Err(Errno::EPERM);
                    }
                    if valid & (SA_ATIME | SA_MTIME) != 0 && !owner {
                        self.may(&a, MAY_WRITE)?;
                    }
                    // chmod by a non-root caller outside the file's group drops set-group-ID.
                    let group = if valid & SA_GID != 0 { gid } else { a.gid };
                    if c.uid != 0 && !c.in_group(group) {
                        mode &= !S_ISGID;
                    }
                }
                let time = |set: u32, explicit: u32, t: Timespec| {
                    (valid & set != 0).then_some(if valid & explicit != 0 {
                        TimeSet::At(t)
                    } else {
                        TimeSet::Now
                    })
                };
                let s = SetAttr {
                    perm: (valid & SA_MODE != 0).then_some(mode),
                    uid: (valid & SA_UID != 0).then_some(uid),
                    gid: (valid & SA_GID != 0).then_some(gid),
                    size: (valid & SA_SIZE != 0).then_some(size),
                    atime: time(SA_ATIME, SA_ATIME_SET, at),
                    mtime: time(SA_MTIME, SA_MTIME_SET, mt),
                };
                ws.setattr(ino, s).await?;
            }
            TXATTRWALK => {
                let (fid, newfid) = (need(d.u32())?, need(d.u32())?);
                let name = need(d.str())?;
                let (ino, _) = self.node(fid)?;
                if !name.is_empty() {
                    self.may_xattr(ws, ino, name, false)?;
                }
                let data = if name.is_empty() {
                    let mut list = Vec::new();
                    for n in ws.listxattr(ino)? {
                        list.extend_from_slice(&n);
                        list.push(0);
                    }
                    list
                } else {
                    ws.getxattr(ino, name)?
                };
                r.u64(data.len() as u64);
                if newfid != fid && self.fids.contains_key(&newfid) {
                    return Err(Errno::EBADF);
                }
                self.fids.insert(newfid, Fid::XattrRead { data });
            }
            TXATTRCREATE => {
                let fid = need(d.u32())?;
                let name = need(d.str())?.to_vec();
                let (size, flags) = (need(d.u64())?, need(d.u32())?);
                let (ino, _) = self.node(fid)?;
                self.may_xattr(ws, ino, &name, true)?;
                if size > XATTR_SIZE_MAX {
                    return Err(Errno::ENOSPC);
                }
                self.clunk(ws, fid).await?;
                self.fids.insert(
                    fid,
                    Fid::XattrWrite {
                        ino,
                        name,
                        size,
                        flags,
                        buf: Vec::new(),
                    },
                );
            }
            TREADDIR => {
                let fid = need(d.u32())?;
                let (offset, count) = (need(d.u64())?, need(d.u32())?);
                let count = count.min(self.msize.saturating_sub(IOHDR)) as usize;
                let checked = self.creds.is_some();
                let Some(Fid::Node {
                    ino,
                    open: true,
                    listing,
                    ..
                }) = self.fids.get_mut(&fid)
                else {
                    return Err(Errno::EBADF);
                };
                if offset == 0 || listing.is_none() {
                    let me = ws.getattr(*ino)?;
                    let parent = ws.lookup(*ino, b"..")?;
                    let mut l = vec![
                        (b".".to_vec(), qid_of(&me), 4),
                        (b"..".to_vec(), qid_of(&parent), 4),
                    ];
                    let entries = ws.readdir(*ino)?;
                    let names: std::collections::HashSet<&[u8]> =
                        entries.iter().map(|e| e.name.as_slice()).collect();
                    for e in &entries {
                        let a = ws.getattr(e.ino)?;
                        let mut name = e.name.clone();
                        // Checked sessions: a file the guest is replaying is listed under its own
                        // name (see `lookup`).
                        if checked && let Some(base) = name.strip_suffix(REPLAY_SUFFIX) {
                            if names.contains(base) {
                                continue;
                            }
                            name = base.to_vec();
                        }
                        l.push((name, qid_of(&a), e.kind.dtype()));
                    }
                    *listing = Some(l);
                }
                let l = listing.as_ref().expect("set above");
                let mut data = Vec::new();
                for (i, (name, qid, dtype)) in l.iter().enumerate().skip(offset as usize) {
                    if data.len() + 13 + 8 + 1 + 2 + name.len() > count {
                        break;
                    }
                    data.extend_from_slice(qid);
                    data.extend_from_slice(&(i as u64 + 1).to_le_bytes());
                    data.push(*dtype);
                    data.extend_from_slice(&(name.len() as u16).to_le_bytes());
                    data.extend_from_slice(name);
                }
                r.u32(data.len() as u32).raw(&data);
            }
            TFSYNC => {
                let (ino, _) = self.node(need(d.u32())?)?;
                if need(d.u32())? & FSYNC_SYNCFS != 0 {
                    ws.sync().await?;
                } else {
                    ws.fsync(ino).await?;
                }
            }
            TLOCK => {
                self.node(need(d.u32())?)?;
                r.u8(0); // single client: always granted
            }
            TGETLOCK => {
                let fid = need(d.u32())?;
                let (_ty, start, len, proc_id) = (
                    need(d.u8())?,
                    need(d.u64())?,
                    need(d.u64())?,
                    need(d.u32())?,
                );
                let client = need(d.str())?;
                self.node(fid)?;
                r.u8(2).u64(start).u64(len).u32(proc_id).str(client); // F_UNLCK
            }
            TREAD => {
                let fid = need(d.u32())?;
                let (offset, count) = (need(d.u64())?, need(d.u32())?);
                let count = count.min(self.msize.saturating_sub(IOHDR)) as usize;
                let data = match self.fids.get(&fid) {
                    Some(Fid::Node {
                        ino, open: true, ..
                    }) => {
                        self.opened_for(fid, MAY_READ)?;
                        // At most what the file has past offset (Workspace::read returns no more): readFile's
                        // first Tread asks for msize - IOHDR (about 1 MiB) for a module of a few KB, and the
                        // buffer was zeroed whole each time.
                        let left = ws
                            .getattr(*ino)
                            .map_or(count as u64, |a| a.size.saturating_sub(offset));
                        let mut buf = vec![0; left.min(count as u64) as usize];
                        let n = ws.read(*ino, offset, &mut buf).await?;
                        buf.truncate(n);
                        buf
                    }
                    Some(Fid::XattrRead { data }) => {
                        let start = (offset as usize).min(data.len());
                        data[start..(start + count).min(data.len())].to_vec()
                    }
                    _ => return Err(Errno::EBADF),
                };
                r.u32(data.len() as u32).raw(&data);
            }
            TWRITE => {
                let fid = need(d.u32())?;
                let (offset, count) = (need(d.u64())?, need(d.u32())? as usize);
                let data = need(d.bytes(count))?;
                if matches!(self.fids.get(&fid), Some(Fid::Node { open: true, .. })) {
                    self.opened_for(fid, MAY_WRITE)?;
                }
                let append = self.appending.contains(&fid);
                let n = match self.fids.get_mut(&fid) {
                    Some(Fid::Node {
                        ino, open: true, ..
                    }) => {
                        let at = if append {
                            ws.getattr(*ino)?.size
                        } else {
                            offset
                        };
                        ws.write(*ino, at, data).await?
                    }
                    Some(Fid::XattrWrite { size, buf, .. }) => {
                        if offset != buf.len() as u64 || (buf.len() + data.len()) as u64 > *size {
                            return Err(Errno::EINVAL);
                        }
                        buf.extend_from_slice(data);
                        data.len()
                    }
                    _ => return Err(Errno::EBADF),
                };
                r.u32(n as u32);
            }
            TCLUNK => {
                let fid = need(d.u32())?;
                if !self.fids.contains_key(&fid) {
                    return Err(Errno::EBADF);
                }
                self.clunk(ws, fid).await?;
            }
            TREMOVE => {
                let fid = need(d.u32())?;
                let (ino, _) = self.node(fid)?;
                let res = match ws.primary_link(ino) {
                    Some((dir, name)) => match self.may_delete(ws, dir, &name) {
                        Ok(()) => {
                            let is_dir = ws.getattr(ino)?.kind == Kind::Dir;
                            ws.unlink(dir, &name, is_dir).await
                        }
                        Err(e) => Err(e),
                    },
                    None => Err(Errno::ENOENT),
                };
                self.clunk(ws, fid).await?; // clunked even if the remove failed
                res?;
            }
            TSTATFS => {
                self.node(need(d.u32())?)?;
                let s = ws.statfs();
                r.u32(V9FS_MAGIC)
                    .u32(s.block_size)
                    .u64(s.blocks)
                    .u64(s.blocks_free)
                    .u64(s.blocks_free)
                    .u64(s.files)
                    .u64(s.files_free)
                    .u64(0)
                    .u32(s.name_max);
            }
            TLERROR => return Err(Errno::EINVAL),
            _ => return Err(Errno::EOPNOTSUPP),
        }
        Ok(r.finish())
    }

    fn open<C: ContentStore, L: LogFile>(
        &mut self,
        ws: &mut Workspace<C, L>,
        fid: u32,
        ino: Ino,
    ) -> R<()> {
        let Some(Fid::Node { open, .. }) = self.fids.get_mut(&fid) else {
            return Err(Errno::EBADF);
        };
        if *open {
            return Err(Errno::EINVAL);
        }
        ws.pin(ino)?;
        *open = true;
        Ok(())
    }

    /// Checked sessions: reading (`set` false) or setting an extended attribute `name` of `ino`.
    /// `user.` ones follow the file's mode, `system.` ones (ACLs) need its owner to set them,
    /// `trusted.` ones root; others (`security.`) may be read by anyone, set only by root.
    fn may_xattr<C: ContentStore, L: LogFile>(
        &self,
        ws: &Workspace<C, L>,
        ino: Ino,
        name: &[u8],
        set: bool,
    ) -> R<()> {
        let Some(c) = &self.creds else {
            return Ok(());
        };
        if c.uid == 0 {
            return Ok(());
        }
        let a = ws.getattr(ino)?;
        if name.starts_with(b"user.") {
            return self.may(&a, if set { MAY_WRITE } else { MAY_READ });
        }
        let root_only = name.starts_with(b"trusted.") || set && !name.starts_with(b"system.");
        if root_only || set && !self.owns(&a) {
            Err(Errno::EPERM)
        } else {
            Ok(())
        }
    }

    async fn clunk<C: ContentStore, L: LogFile>(
        &mut self,
        ws: &mut Workspace<C, L>,
        fid: u32,
    ) -> R<()> {
        self.access.remove(&fid);
        self.appending.remove(&fid);
        match self.fids.remove(&fid) {
            Some(Fid::Node {
                ino, open: true, ..
            }) => ws.unpin(ino).await,
            Some(Fid::XattrWrite {
                ino,
                name,
                size,
                flags,
                buf,
            }) => {
                if size == 0 {
                    return ws.removexattr(ino, &name).await;
                }
                if buf.len() as u64 != size {
                    return Err(Errno::EINVAL);
                }
                let f = XattrFlags {
                    create: flags & 1 != 0,
                    replace: flags & 2 != 0,
                };
                ws.setxattr(ino, &name, &buf, f).await
            }
            _ => Ok(()),
        }
    }
}

fn encode_attr(r: &mut Enc, a: &Attr) {
    r.u64(GETATTR_BASIC)
        .raw(&qid_of(a))
        .u32(a.mode())
        .u32(a.uid)
        .u32(a.gid);
    r.u64(u64::from(a.nlink))
        .u64(a.rdev)
        .u64(a.size)
        .u64(4096)
        .u64(a.blocks());
    for t in [a.atime, a.mtime, a.ctime, Timespec::default()] {
        r.u64(t.sec as u64).u64(u64::from(t.nsec));
    }
    r.u64(0).u64(0); // gen, data_version
}
