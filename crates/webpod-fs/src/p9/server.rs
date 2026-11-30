use std::collections::HashMap;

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

/// One 9P2000.L session (one guest mount).
pub struct P9Server {
    fids: HashMap<u32, Fid>,
    msize: u32,
    max_msize: u32,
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

    /// Drops every fid (end of session), releasing pins.
    pub async fn reset<C: ContentStore, L: LogFile>(&mut self, ws: &mut Workspace<C, L>) {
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
                let uid = n_uname;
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
                    match ws.lookup(ino, name) {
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
                r.raw(&qid_of(&ws.getattr(ino)?)).u32(0);
            }
            TLCREATE => {
                let fid = need(d.u32())?;
                let name = need(d.str())?;
                let (_flags, mode, gid) = (need(d.u32())?, need(d.u32())?, need(d.u32())?);
                let (dir, uid) = self.node(fid)?;
                let (uid, gid) = owner(ws, dir, uid, gid)?;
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
                r.raw(&qid_of(&a)).u32(0);
            }
            TSYMLINK => {
                let fid = need(d.u32())?;
                let (name, target, gid) = (need(d.str())?, need(d.str())?, need(d.u32())?);
                let (dir, uid) = self.node(fid)?;
                let (uid, gid) = owner(ws, dir, uid, gid)?;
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
                let (uid, gid) = owner(ws, dir, uid, gid)?;
                let kind = Kind::from_mode(mode).ok_or(Errno::EINVAL)?;
                let rdev = if matches!(kind, Kind::CharDev | Kind::BlockDev) {
                    makedev(major, minor)
                } else {
                    0
                };
                r.raw(&qid_of(
                    &ws.create(dir, name, kind, mode, uid, gid, rdev).await?,
                ));
            }
            TMKDIR => {
                let fid = need(d.u32())?;
                let name = need(d.str())?;
                let (mode, gid) = (need(d.u32())?, need(d.u32())?);
                let (dir, uid) = self.node(fid)?;
                let (uid, gid) = owner(ws, dir, uid, gid)?;
                r.raw(&qid_of(&ws.mkdir(dir, name, mode, uid, gid).await?));
            }
            TRENAME => {
                let (fid, dfid) = (need(d.u32())?, need(d.u32())?);
                let name = need(d.str())?;
                let (ino, _) = self.node(fid)?;
                let (ndir, _) = self.node(dfid)?;
                let (odir, oname) = ws.primary_link(ino).ok_or(Errno::ENOENT)?;
                ws.rename(odir, &oname, ndir, name).await?;
            }
            TRENAMEAT => {
                let ofid = need(d.u32())?;
                let oname = need(d.str())?;
                let nfid = need(d.u32())?;
                let nname = need(d.str())?;
                let (odir, _) = self.node(ofid)?;
                let (ndir, _) = self.node(nfid)?;
                ws.rename(odir, oname, ndir, nname).await?;
            }
            TUNLINKAT => {
                let fid = need(d.u32())?;
                let name = need(d.str())?;
                let flags = need(d.u32())?;
                let (dir, _) = self.node(fid)?;
                ws.unlink(dir, name, flags & AT_REMOVEDIR != 0).await?;
            }
            TLINK => {
                let (dfid, fid) = (need(d.u32())?, need(d.u32())?);
                let name = need(d.str())?;
                let (dir, _) = self.node(dfid)?;
                let (ino, _) = self.node(fid)?;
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
                    for e in ws.readdir(*ino)? {
                        let a = ws.getattr(e.ino)?;
                        l.push((e.name, qid_of(&a), e.kind.dtype()));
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
                ws.fsync(ino).await?;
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
                        let mut buf = vec![0; count];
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
                let n = match self.fids.get_mut(&fid) {
                    Some(Fid::Node {
                        ino, open: true, ..
                    }) => ws.write(*ino, offset, data).await?,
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
                    Some((dir, name)) => {
                        let is_dir = ws.getattr(ino)?.kind == Kind::Dir;
                        ws.unlink(dir, &name, is_dir).await
                    }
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

    async fn clunk<C: ContentStore, L: LogFile>(
        &mut self,
        ws: &mut Workspace<C, L>,
        fid: u32,
    ) -> R<()> {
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
