use super::wire::*;
use super::*;
use crate::snapshot::{ChunkSink, ChunkSource, MemoryBlobStore};
use crate::testutil::block_on;
use crate::workspace::{
    Errno, MemoryContent, MemoryLogFile, ROOT_INO, Workspace, WorkspaceOptions,
};

type Ws = Workspace<MemoryContent, MemoryLogFile>;

struct Client {
    srv: P9Server,
    ws: Ws,
    tag: u16,
}

/// A decoded reply: type and body.
struct Reply {
    ty: u8,
    body: Vec<u8>,
}

impl Reply {
    fn ok(self, ty: u8) -> Vec<u8> {
        if self.ty == RLERROR {
            panic!(
                "Rlerror {}",
                u32::from_le_bytes(self.body[..4].try_into().unwrap())
            );
        }
        assert_eq!(self.ty, ty + 1);
        self.body
    }
    fn err(self) -> u32 {
        assert_eq!(self.ty, RLERROR, "expected an error");
        u32::from_le_bytes(self.body[..4].try_into().unwrap())
    }
}

fn s(b: &[u8]) -> Vec<u8> {
    let mut v = (b.len() as u16).to_le_bytes().to_vec();
    v.extend_from_slice(b);
    v
}

macro_rules! body {
    ($($part:expr),* $(,)?) => {{
        let mut v: Vec<u8> = Vec::new();
        $(v.extend_from_slice(AsRef::<[u8]>::as_ref(&$part));)*
        v
    }};
}

fn u32b(v: u32) -> [u8; 4] {
    v.to_le_bytes()
}
fn u64b(v: u64) -> [u8; 8] {
    v.to_le_bytes()
}

impl Client {
    fn new() -> Self {
        let ws = block_on(Workspace::open(
            MemoryContent::default(),
            Default::default(),
            WorkspaceOptions::default(),
        ))
        .unwrap();
        let mut c = Client {
            srv: P9Server::new(65536),
            ws,
            tag: 0,
        };
        let r = c
            .call(TVERSION, &body![u32b(1 << 20), s(b"9P2000.L")])
            .ok(TVERSION);
        assert_eq!(&r[..4], &65536u32.to_le_bytes());
        assert_eq!(&r[4..], &s(b"9P2000.L")[..]);
        c.call(
            TATTACH,
            &body![u32b(0), u32b(NOFID), s(b"root"), s(b""), u32b(1000)],
        )
        .ok(TATTACH);
        c
    }

    fn raw(&mut self, msg: &[u8]) -> Option<Vec<u8>> {
        block_on(self.srv.handle(&mut self.ws, msg))
    }

    fn call(&mut self, ty: u8, body: &[u8]) -> Reply {
        self.tag += 1;
        let mut m = ((HEADER + body.len()) as u32).to_le_bytes().to_vec();
        m.push(ty);
        m.extend_from_slice(&self.tag.to_le_bytes());
        m.extend_from_slice(body);
        let r = self.raw(&m).unwrap();
        assert_eq!(
            u32::from_le_bytes(r[..4].try_into().unwrap()) as usize,
            r.len()
        );
        assert_eq!(u16::from_le_bytes([r[5], r[6]]), self.tag);
        Reply {
            ty: r[4],
            body: r[HEADER..].to_vec(),
        }
    }

    fn walk(&mut self, fid: u32, newfid: u32, names: &[&[u8]]) -> Reply {
        let mut b = body![u32b(fid), u32b(newfid), (names.len() as u16).to_le_bytes()];
        for n in names {
            b.extend_from_slice(&s(n));
        }
        self.call(TWALK, &b)
    }

    fn create(&mut self, dirfid: u32, newfid: u32, name: &[u8], data: &[u8]) {
        self.walk(dirfid, newfid, &[]).ok(TWALK);
        self.call(
            TLCREATE,
            &body![u32b(newfid), s(name), u32b(0o102), u32b(0o644), u32b(1000)],
        )
        .ok(TLCREATE);
        let r = self
            .call(
                TWRITE,
                &body![u32b(newfid), u64b(0), u32b(data.len() as u32), data],
            )
            .ok(TWRITE);
        assert_eq!(r, u32b(data.len() as u32));
    }

    fn read(&mut self, fid: u32, offset: u64, count: u32) -> Vec<u8> {
        let r = self
            .call(TREAD, &body![u32b(fid), u64b(offset), u32b(count)])
            .ok(TREAD);
        r[4..].to_vec()
    }

    fn clunk(&mut self, fid: u32) {
        self.call(TCLUNK, &u32b(fid)).ok(TCLUNK);
    }

    fn readdir_from(&mut self, fid: u32, mut offset: u64, count: u32) -> Vec<String> {
        let mut names = Vec::new();
        loop {
            let r = self
                .call(TREADDIR, &body![u32b(fid), u64b(offset), u32b(count)])
                .ok(TREADDIR);
            let n = u32::from_le_bytes(r[..4].try_into().unwrap()) as usize;
            if n == 0 {
                return names;
            }
            let mut d = Dec::new(&r[4..4 + n]);
            while let Some(_qid) = d.bytes(13) {
                offset = d.u64().unwrap();
                d.u8().unwrap();
                names.push(String::from_utf8(d.str().unwrap().to_vec()).unwrap());
            }
        }
    }

    fn readdir_all(&mut self, fid: u32, count: u32) -> Vec<String> {
        let mut names = Vec::new();
        let mut offset = 0u64;
        loop {
            let r = self
                .call(TREADDIR, &body![u32b(fid), u64b(offset), u32b(count)])
                .ok(TREADDIR);
            let n = u32::from_le_bytes(r[..4].try_into().unwrap()) as usize;
            if n == 0 {
                return names;
            }
            let mut d = Dec::new(&r[4..4 + n]);
            while let Some(_qid) = d.bytes(13) {
                offset = d.u64().unwrap();
                d.u8().unwrap();
                names.push(String::from_utf8(d.str().unwrap().to_vec()).unwrap());
            }
        }
    }
}

#[test]
fn create_write_read_getattr() {
    let mut c = Client::new();
    c.create(0, 1, b"hello.txt", b"hello 9p");
    c.clunk(1);
    let q = c.walk(0, 2, &[b"hello.txt"]).ok(TWALK);
    assert_eq!(&q[..2], &1u16.to_le_bytes());
    c.call(TLOPEN, &body![u32b(2), u32b(0)]).ok(TLOPEN);
    assert_eq!(c.read(2, 0, 100), b"hello 9p");
    assert_eq!(c.read(2, 6, 100), b"9p");
    assert_eq!(c.read(2, 100, 100), b"");
    let a = c.call(TGETATTR, &body![u32b(2), u64b(0x7ff)]).ok(TGETATTR);
    let mut d = Dec::new(&a);
    assert_eq!(d.u64(), Some(0x7ff));
    d.bytes(13).unwrap();
    assert_eq!(d.u32(), Some(0o100644)); // mode
    assert_eq!(d.u32(), Some(1000)); // uid from attach n_uname
    assert_eq!(d.u32(), Some(1000)); // gid
    assert_eq!(d.u64(), Some(1)); // nlink
    d.u64().unwrap();
    assert_eq!(d.u64(), Some(8)); // size
    c.clunk(2);
}

#[test]
fn reads_get_what_the_file_has_whatever_the_count() {
    // msize 65536: a Tread's count is capped at msize - IOHDR, its buffer at what the file has past offset.
    let mut c = Client::new();
    let big: Vec<u8> = (0..150_000u32).map(|i| (i * 7) as u8).collect();
    c.create(0, 1, b"big", &[]);
    for (i, part) in big.chunks(60_000).enumerate() {
        c.call(
            TWRITE,
            &body![
                u32b(1),
                u64b(i as u64 * 60_000),
                u32b(part.len() as u32),
                part
            ],
        )
        .ok(TWRITE);
    }
    c.clunk(1);
    c.walk(0, 2, &[b"big"]).ok(TWALK);
    c.call(TLOPEN, &body![u32b(2), u32b(0)]).ok(TLOPEN);
    let mut got = Vec::new();
    loop {
        let r = c.read(2, got.len() as u64, u32::MAX);
        if r.is_empty() {
            break;
        }
        assert!(r.len() <= 65536 - 11, "{}", r.len());
        got.extend(r);
    }
    assert_eq!(got, big);
    assert_eq!(c.read(2, 149_990, u32::MAX), &big[149_990..]);
    assert_eq!(c.read(2, 150_000, u32::MAX), b"");
    assert_eq!(c.read(2, u64::MAX, u32::MAX), b"");
    // A file that grows after its open: the next read sees the new size.
    c.walk(0, 3, &[b"big"]).ok(TWALK);
    c.call(TLOPEN, &body![u32b(3), u32b(2)]).ok(TLOPEN);
    c.call(TWRITE, &body![u32b(3), u64b(150_000), u32b(3), b"end"])
        .ok(TWRITE);
    assert_eq!(
        c.read(2, 149_998, u32::MAX),
        [&big[149_998..], &b"end"[..]].concat()
    );
}

#[test]
fn append_writes_go_to_the_end() {
    let mut c = Client::new();
    c.create(0, 1, b"log", b"one\n");
    c.clunk(1);
    // Opened with O_APPEND (O_WRONLY | O_APPEND): every write lands at the end, whatever its offset.
    c.walk(0, 2, &[b"log"]).ok(TWALK);
    c.call(TLOPEN, &body![u32b(2), u32b(0o2001)]).ok(TLOPEN);
    for line in [&b"two\n"[..], b"three\n"] {
        let r = c
            .call(
                TWRITE,
                &body![u32b(2), u64b(0), u32b(line.len() as u32), line],
            )
            .ok(TWRITE);
        assert_eq!(r, u32b(line.len() as u32));
    }
    // Another fid without O_APPEND writes where it says.
    c.walk(0, 3, &[b"log"]).ok(TWALK);
    c.call(TLOPEN, &body![u32b(3), u32b(2)]).ok(TLOPEN);
    c.call(TWRITE, &body![u32b(3), u64b(0), u32b(3), b"ONE"])
        .ok(TWRITE);
    assert_eq!(c.read(3, 0, 100), b"ONE\ntwo\nthree\n");
    c.clunk(2);
    c.clunk(3);
    // Tlcreate with O_APPEND too; the fid number reused afterwards writes at its offset again.
    c.walk(0, 4, &[]).ok(TWALK);
    c.call(
        TLCREATE,
        &body![u32b(4), s(b"new"), u32b(0o2102), u32b(0o644), u32b(1000)],
    )
    .ok(TLCREATE);
    for part in [&b"ab"[..], b"cd"] {
        c.call(TWRITE, &body![u32b(4), u64b(0), u32b(2), part])
            .ok(TWRITE);
    }
    c.clunk(4);
    c.walk(0, 4, &[b"new"]).ok(TWALK);
    c.call(TLOPEN, &body![u32b(4), u32b(2)]).ok(TLOPEN);
    c.call(TWRITE, &body![u32b(4), u64b(0), u32b(1), b"X"])
        .ok(TWRITE);
    assert_eq!(c.read(4, 0, 100), b"Xbcd");
}

#[test]
fn appends_of_two_fids_interleave_in_order() {
    let mut c = Client::new();
    c.create(0, 1, b"log", b"");
    c.clunk(1);
    // Two fids opened with O_APPEND on one file (two writers' descriptors): each write goes after the other's.
    for fid in [2, 3] {
        c.walk(0, fid, &[b"log"]).ok(TWALK);
        c.call(TLOPEN, &body![u32b(fid), u32b(0o2001)]).ok(TLOPEN);
    }
    for i in 0..6u32 {
        let (fid, line) = if i % 2 == 0 {
            (2, format!("a{i}\n"))
        } else {
            (3, format!("b{i}\n"))
        };
        // Their offsets say 0 (a client that does not know the size): the server places them.
        c.call(
            TWRITE,
            &body![u32b(fid), u64b(0), u32b(line.len() as u32), line.as_bytes()],
        )
        .ok(TWRITE);
    }
    assert_eq!(c.read(2, 0, 100), b"a0\nb1\na2\nb3\na4\nb5\n");
    c.clunk(2);
    c.clunk(3);
}

#[test]
fn walk_semantics() {
    let mut c = Client::new();
    c.call(TMKDIR, &body![u32b(0), s(b"a"), u32b(0o755), u32b(0)])
        .ok(TMKDIR);
    assert_eq!(c.walk(0, 1, &[b"nope"]).err(), Errno::ENOENT.code());
    // Partial walk: one qid back, newfid not created.
    let r = c.walk(0, 1, &[b"a", b"nope"]).ok(TWALK);
    assert_eq!(&r[..2], &1u16.to_le_bytes());
    assert_eq!(c.call(TCLUNK, &u32b(1)).err(), Errno::EBADF.code());
    // Walk to the same fid replaces it; ".." from the root stays at the root.
    c.walk(0, 5, &[]).ok(TWALK);
    c.walk(5, 5, &[b"a", b"..", b"a"]).ok(TWALK);
    assert_eq!(c.walk(0, 5, &[]).err(), Errno::EBADF.code()); // newfid in use
    let names: Vec<&[u8]> = vec![b"a"; 17];
    assert_eq!(c.walk(0, 6, &names).err(), Errno::EINVAL.code());
}

#[test]
fn readdir_paginates() {
    let mut c = Client::new();
    for i in 0..50 {
        c.create(0, 10, format!("file-{i:02}").as_bytes(), b"x");
        c.clunk(10);
    }
    c.walk(0, 1, &[]).ok(TWALK);
    c.call(TLOPEN, &body![u32b(1), u32b(0o200000)]).ok(TLOPEN);
    let names = c.readdir_all(1, 200); // a few entries per call
    assert_eq!(names.len(), 52);
    assert_eq!(&names[..3], [".", "..", "file-00"]);
    assert_eq!(names[51], "file-49");
}

#[test]
fn namespace_operations() {
    let mut c = Client::new();
    c.call(TMKDIR, &body![u32b(0), s(b"d"), u32b(0o755), u32b(0)])
        .ok(TMKDIR);
    c.create(0, 1, b"f", b"data");
    c.clunk(1);
    c.walk(0, 2, &[b"d"]).ok(TWALK);
    c.walk(0, 3, &[b"f"]).ok(TWALK);
    c.call(TLINK, &body![u32b(2), u32b(3), s(b"hard")])
        .ok(TLINK);
    c.call(TSYMLINK, &body![u32b(0), s(b"sym"), s(b"d/hard"), u32b(0)])
        .ok(TSYMLINK);
    c.walk(0, 4, &[b"sym"]).ok(TWALK);
    let r = c.call(TREADLINK, &u32b(4)).ok(TREADLINK);
    assert_eq!(r, s(b"d/hard"));
    c.call(TRENAMEAT, &body![u32b(0), s(b"f"), u32b(2), s(b"moved")])
        .ok(TRENAMEAT);
    assert_eq!(
        c.call(TUNLINKAT, &body![u32b(0), s(b"d"), u32b(0x200)])
            .err(),
        Errno::ENOTEMPTY.code()
    );
    assert_eq!(
        c.call(TUNLINKAT, &body![u32b(0), s(b"d"), u32b(0)]).err(),
        Errno::EISDIR.code()
    );
    c.call(TUNLINKAT, &body![u32b(2), s(b"moved"), u32b(0)])
        .ok(TUNLINKAT);
    // Legacy Trename uses the fid's link.
    c.call(TRENAME, &body![u32b(3), u32b(0), s(b"back")])
        .ok(TRENAME);
    c.walk(0, 6, &[b"back"]).ok(TWALK);
    c.call(
        TMKNOD,
        &body![
            u32b(0),
            s(b"fifo"),
            u32b(0o010644),
            u32b(0),
            u32b(0),
            u32b(0)
        ],
    )
    .ok(TMKNOD);
    // Tremove clunks the fid even on failure.
    c.walk(0, 7, &[b"d"]).ok(TWALK);
    c.call(TREMOVE, &u32b(6)).ok(TREMOVE);
    assert_eq!(c.walk(0, 8, &[b"back"]).err(), Errno::ENOENT.code());
    let st = c.call(TSTATFS, &u32b(0)).ok(TSTATFS);
    assert_eq!(&st[..4], &0x0102_1997u32.to_le_bytes());
}

#[test]
fn setattr_and_truncate_on_open() {
    let mut c = Client::new();
    c.create(0, 1, b"f", b"0123456789");
    // mode + size + explicit mtime
    let b = body![
        u32b(1),
        u32b(0x1 | 0x8 | 0x20 | 0x100),
        u32b(0o600),
        u32b(0),
        u32b(0),
        u64b(4),
        u64b(0),
        u64b(0),
        u64b(77),
        u64b(9)
    ];
    c.call(TSETATTR, &b).ok(TSETATTR);
    assert_eq!(c.read(1, 0, 100), b"0123");
    let a =
        c.ws.getattr(c.ws.resolve(b"/workspace/f", true).unwrap())
            .unwrap();
    assert_eq!((a.perm, a.mtime.sec, a.mtime.nsec), (0o600, 77, 9));
    c.clunk(1);
    c.walk(0, 2, &[b"f"]).ok(TWALK);
    c.call(TLOPEN, &body![u32b(2), u32b(0o1001)]).ok(TLOPEN); // O_WRONLY|O_TRUNC
    assert_eq!(c.ws.getattr(a.ino).unwrap().size, 0);
}

#[test]
fn xattrs_through_fids() {
    let mut c = Client::new();
    c.create(0, 1, b"f", b"");
    c.walk(1, 2, &[]).ok(TWALK);
    // Set: Txattrcreate + Twrite + Tclunk.
    c.call(
        TXATTRCREATE,
        &body![u32b(2), s(b"user.color"), u64b(4), u32b(0)],
    )
    .ok(TXATTRCREATE);
    c.call(TWRITE, &body![u32b(2), u64b(0), u32b(4), b"blue"])
        .ok(TWRITE);
    c.clunk(2);
    // Get and list: Txattrwalk + Tread.
    let r = c
        .call(TXATTRWALK, &body![u32b(1), u32b(3), s(b"user.color")])
        .ok(TXATTRWALK);
    assert_eq!(r, u64b(4));
    assert_eq!(c.read(3, 0, 100), b"blue");
    c.clunk(3);
    c.call(TXATTRWALK, &body![u32b(1), u32b(3), s(b"")])
        .ok(TXATTRWALK);
    assert_eq!(c.read(3, 0, 100), b"user.color\0");
    c.clunk(3);
    assert_eq!(
        c.call(TXATTRWALK, &body![u32b(1), u32b(4), s(b"user.none")])
            .err(),
        Errno::ENODATA.code()
    );
    // Remove: size 0.
    c.walk(1, 5, &[]).ok(TWALK);
    c.call(
        TXATTRCREATE,
        &body![u32b(5), s(b"user.color"), u64b(0), u32b(0)],
    )
    .ok(TXATTRCREATE);
    c.clunk(5);
    assert_eq!(
        c.call(TXATTRWALK, &body![u32b(1), u32b(4), s(b"user.color")])
            .err(),
        Errno::ENODATA.code()
    );
}

#[test]
fn unlinked_open_file_stays_readable() {
    let mut c = Client::new();
    c.create(0, 1, b"tmp", b"still here");
    c.call(TUNLINKAT, &body![u32b(0), s(b"tmp"), u32b(0)])
        .ok(TUNLINKAT);
    assert_eq!(c.read(1, 0, 100), b"still here");
    c.clunk(1);
    assert!(c.ws.content_mut().objects.is_empty());
}

/// The store as a crash leaves it: what its log had flushed.
fn crashed(c: &mut Client) -> Ws {
    let logs = std::mem::take(c.ws.log_files_mut()).map(|f| MemoryLogFile {
        data: f.durable.clone(),
        durable: f.durable,
    });
    let content = std::mem::take(c.ws.content_mut());
    block_on(Workspace::open(content, logs, WorkspaceOptions::default())).unwrap()
}

fn contents(ws: &mut Ws, path: &[u8]) -> Option<Vec<u8>> {
    let ino = ws.resolve(path, false).ok()?;
    let mut buf = vec![0; ws.getattr(ino).unwrap().size as usize];
    let n = block_on(ws.read(ino, 0, &mut buf)).unwrap();
    buf.truncate(n);
    Some(buf)
}

/// New files not logged yet: one in the root, closed; two in a directory, one closed and one still
/// open (fid 3).
fn new_files(c: &mut Client) {
    mkdir(c, b"d");
    c.create(0, 1, b"top", b"top");
    c.clunk(1);
    c.walk(0, 2, &[b"d"]).ok(TWALK);
    c.create(2, 3, b"open", b"open");
    c.create(2, 4, b"closed", b"closed");
    c.clunk(4);
}

/// A `Tfsync` with `FSYNC_SYNCFS` in its datasync word (the guest's `sync(2)`, `syncfs(2)`) makes
/// the whole store durable, the files still open too; without it, the root's fid is a directory's
/// `fsync` (what a server that does not know the bit does), which makes the root's own entries
/// durable and nothing below.
#[test]
fn syncfs_makes_the_whole_store_durable() {
    let mut c = Client::new();
    new_files(&mut c);
    c.call(TFSYNC, &body![u32b(0), u32b(0)]).ok(TFSYNC);
    let mut ws = crashed(&mut c);
    assert_eq!(
        contents(&mut ws, b"/workspace/top").as_deref(),
        Some(&b"top"[..])
    );
    assert_eq!(contents(&mut ws, b"/workspace/d/closed"), None);
    assert_eq!(contents(&mut ws, b"/workspace/d/open"), None);

    let mut c = Client::new();
    new_files(&mut c);
    c.call(TFSYNC, &body![u32b(0), u32b(FSYNC_SYNCFS)])
        .ok(TFSYNC);
    // The open file's later writes are its own (not durable before its fsync or the next sync).
    c.call(TWRITE, &body![u32b(3), u64b(4), u32b(1), b"!"])
        .ok(TWRITE);
    let mut ws = crashed(&mut c);
    assert_eq!(
        contents(&mut ws, b"/workspace/top").as_deref(),
        Some(&b"top"[..])
    );
    assert_eq!(
        contents(&mut ws, b"/workspace/d/closed").as_deref(),
        Some(&b"closed"[..])
    );
    assert_eq!(
        contents(&mut ws, b"/workspace/d/open").as_deref(),
        Some(&b"open"[..])
    );
}

/// A memory snapshot: the workspace dump and the 9P session, restored together, and the guest
/// goes on with the fids it had.
#[test]
fn session_survives_a_memory_snapshot() {
    let mut c = Client::new();
    let big: Vec<u8> = (0..40_000u32).map(|i| (i % 251) as u8).collect();
    c.create(0, 1, b"big", &big); // open, contents outside the metadata
    let gone: Vec<u8> = vec![7; 36_000];
    c.create(0, 2, b"gone", &gone);
    c.call(TUNLINKAT, &body![u32b(0), s(b"gone"), u32b(0)])
        .ok(TUNLINKAT); // unlinked while open
    for i in 0..20 {
        c.create(0, 10, format!("f{i:02}").as_bytes(), b"x");
        c.clunk(10);
    }
    c.walk(0, 3, &[]).ok(TWALK);
    c.call(TLOPEN, &body![u32b(3), u32b(0o200000)]).ok(TLOPEN);
    let first = c
        .call(TREADDIR, &body![u32b(3), u64b(0), u32b(120)])
        .ok(TREADDIR); // part of the listing
    let mut d = Dec::new(&first[4..]);
    let mut offset = 0;
    let mut seen = 0;
    while let Some(_qid) = d.bytes(13) {
        offset = d.u64().unwrap();
        d.u8().unwrap();
        d.str().unwrap();
        seen += 1;
    }
    c.walk(1, 4, &[]).ok(TWALK);
    c.call(
        TXATTRCREATE,
        &body![u32b(4), s(b"user.color"), u64b(4), u32b(0)],
    )
    .ok(TXATTRCREATE);
    c.call(TWRITE, &body![u32b(4), u64b(0), u32b(2), b"bl"])
        .ok(TWRITE); // xattr half written
    c.walk(0, 5, &[b"big"]).ok(TWALK); // walked, not open

    let session = c.srv.save_session();
    let mut store = MemoryBlobStore::default();
    let mut sink = ChunkSink::new(&mut store, 65536);
    block_on(c.ws.dump(&mut sink)).unwrap();
    let m = block_on(sink.finish()).unwrap();

    // A new FS Worker: an empty workspace, the dump and the session.
    let srv = P9Server::load_session(&session, 65536).unwrap();
    let mut pins = srv.pinned();
    pins.sort_unstable();
    let ino = |c: &Client, name: &[u8]| c.ws.lookup(ROOT_INO, name).map(|a| a.ino);
    assert_eq!(pins.len(), 3, "big, gone and the directory are open");
    let mut src = ChunkSource::new(&mut store, m.clone());
    let ws = block_on(Workspace::restore(
        MemoryContent::default(),
        Default::default(),
        WorkspaceOptions::default(),
        &mut src,
        &pins,
    ))
    .unwrap();
    let mut r = Client { srv, ws, tag: 100 };
    assert_eq!(r.srv.msize(), 65536);
    assert_eq!(r.read(1, 0, 50_000), big);
    assert_eq!(r.read(2, 0, 50_000), gone, "unlinked but open: still there");
    assert!(ino(&r, b"gone").is_err());
    let rest = r.readdir_from(3, offset, 8192);
    assert_eq!(
        seen + rest.len(),
        2 + 21,
        "the listing goes on where it was"
    );
    assert_eq!(rest.last().map(String::as_str), Some("f19"));
    r.call(TWRITE, &body![u32b(4), u64b(2), u32b(2), b"ue"])
        .ok(TWRITE);
    r.clunk(4);
    let big_ino = ino(&r, b"big").unwrap();
    assert_eq!(r.ws.getxattr(big_ino, b"user.color").unwrap(), b"blue");
    r.call(TLOPEN, &body![u32b(5), u32b(0)]).ok(TLOPEN);
    assert_eq!(r.read(5, 39_990, 100), &big[39_990..]);
    let objects = r.ws.content_mut().objects.len();
    r.clunk(2);
    // (its object once the record of its removal is flushed)
    block_on(r.ws.sync()).unwrap();
    assert_eq!(
        r.ws.content_mut().objects.len(),
        objects - 1,
        "the last clunk deletes it"
    );

    // Without the session the unlinked file is collected, as after a crash.
    let mut src = ChunkSource::new(&mut store, m.clone());
    let mut plain: Ws = block_on(Workspace::restore(
        MemoryContent::default(),
        Default::default(),
        WorkspaceOptions::default(),
        &mut src,
        &[],
    ))
    .unwrap();
    assert_eq!(plain.content_mut().objects.len(), 1, "only big");
    // A session pinning an inode the dump does not have is refused.
    let mut src = ChunkSource::new(&mut store, m);
    let missing: Result<Ws, _> = block_on(Workspace::restore(
        MemoryContent::default(),
        Default::default(),
        WorkspaceOptions::default(),
        &mut src,
        &[9999],
    ));
    assert!(missing.is_err());
}

#[test]
fn bad_sessions_are_refused() {
    let c = Client::new();
    let session = c.srv.save_session();
    assert!(P9Server::load_session(&session, 65536).is_ok());
    assert!(
        P9Server::load_session(&session, 8192).is_err(),
        "msize above the transport's"
    );
    assert!(P9Server::load_session(&session[..session.len() - 1], 65536).is_err());
    let mut longer = session.clone();
    longer.push(0);
    assert!(P9Server::load_session(&longer, 65536).is_err());
    assert!(P9Server::load_session(b"WP9S", 65536).is_err());
    assert!(P9Server::load_session(b"", 65536).is_err());
}

#[test]
fn version_resets_fids_and_bad_messages_get_errors() {
    let mut c = Client::new();
    c.create(0, 1, b"f", b"x");
    c.call(TVERSION, &body![u32b(8192), s(b"9P2000.u")])
        .ok(TVERSION);
    assert_eq!(c.srv.msize(), 8192);
    assert_eq!(c.call(TCLUNK, &u32b(1)).err(), Errno::EBADF.code());
    // Size field disagreeing with the message, truncated bodies, unknown types.
    assert_eq!(c.raw(&[1, 2, 3]), None);
    let mut m = body![u32b(99), [TCLUNK], 7u16.to_le_bytes(), u32b(0)];
    let r = c.raw(&m).unwrap();
    assert_eq!((r[4], &r[5..7]), (RLERROR, &7u16.to_le_bytes()[..]));
    m[..4].copy_from_slice(&u32b(9));
    m.truncate(9);
    assert_eq!(c.raw(&m).unwrap()[4], RLERROR);
    assert_eq!(c.call(250, &[]).err(), Errno::EOPNOTSUPP.code());
}

#[test]
fn random_messages_never_panic() {
    let mut c = Client::new();
    c.create(0, 1, b"f", b"seed");
    let types = [
        TSTATFS,
        TLOPEN,
        TLCREATE,
        TSYMLINK,
        TMKNOD,
        TRENAME,
        TREADLINK,
        TGETATTR,
        TSETATTR,
        TXATTRWALK,
        TXATTRCREATE,
        TREADDIR,
        TFSYNC,
        TLOCK,
        TGETLOCK,
        TLINK,
        TMKDIR,
        TRENAMEAT,
        TUNLINKAT,
        TATTACH,
        TFLUSH,
        TWALK,
        TREAD,
        TWRITE,
        TCLUNK,
        TREMOVE,
    ];
    let mut x: u64 = 0x2545_F491_4F6C_DD1D;
    let mut next = || {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        x
    };
    for _ in 0..20_000 {
        let ty = types[(next() % types.len() as u64) as usize];
        let len = (next() % 48) as usize;
        let mut b: Vec<u8> = (0..len).map(|_| next() as u8).collect();
        // Keep fids small so some requests hit real fids.
        if b.len() >= 4 {
            b[1..4].fill(0);
            b[0] %= 4;
        }
        let _ = c.call(ty, &b);
    }
}

#[test]
fn unspecified_ids_inherit_from_parent_and_locks_are_granted() {
    let mut c = Client::new();
    c.call(TMKDIR, &body![u32b(0), s(b"g"), u32b(0o2775), u32b(50)])
        .ok(TMKDIR);
    c.walk(0, 1, &[b"g"]).ok(TWALK);
    c.call(
        TLCREATE,
        &body![u32b(1), s(b"f"), u32b(0o102), u32b(0o644), u32b(NOFID)],
    )
    .ok(TLCREATE);
    let a =
        c.ws.getattr(c.ws.resolve(b"/workspace/g/f", true).unwrap())
            .unwrap();
    assert_eq!((a.uid, a.gid), (1000, 50));
    let r = c
        .call(
            TLOCK,
            &body![u32b(1), [1u8], u32b(0), u64b(0), u64b(0), u32b(1), s(b"c")],
        )
        .ok(TLOCK);
    assert_eq!(r, [0]);
    let r = c
        .call(
            TGETLOCK,
            &body![u32b(1), [1u8], u64b(0), u64b(10), u32b(1), s(b"c")],
        )
        .ok(TGETLOCK);
    assert_eq!(r[0], 2); // F_UNLCK
}

/// Another tab's guest: a second session on the same workspace, with its own fids.
fn second_session(c: &mut Client) -> P9Server {
    let mut b = P9Server::new(65536);
    std::mem::swap(&mut c.srv, &mut b);
    c.call(TVERSION, &body![u32b(1 << 20), s(b"9P2000.L")])
        .ok(TVERSION);
    c.call(
        TATTACH,
        &body![u32b(0), u32b(NOFID), s(b"root"), s(b""), u32b(1000)],
    )
    .ok(TATTACH);
    std::mem::swap(&mut c.srv, &mut b);
    b
}

/// Runs `f` with `other` as the client's session.
fn as_session<T>(c: &mut Client, other: &mut P9Server, f: impl FnOnce(&mut Client) -> T) -> T {
    std::mem::swap(&mut c.srv, other);
    let r = f(c);
    std::mem::swap(&mut c.srv, other);
    r
}

#[test]
fn sessions_share_a_workspace_with_their_own_fids() {
    let mut c = Client::new();
    let mut b = second_session(&mut c);
    c.create(0, 1, b"a", b"from a"); // open in session A
    // Session B reads it, then unlinks it: A still reads it through its open fid.
    as_session(&mut c, &mut b, |c| {
        c.walk(0, 1, &[b"a"]).ok(TWALK); // fid 1 is B's own
        c.call(TLOPEN, &body![u32b(1), u32b(0)]).ok(TLOPEN);
        assert_eq!(c.read(1, 0, 100), b"from a");
        c.clunk(1);
        c.call(TUNLINKAT, &body![u32b(0), s(b"a"), u32b(0)])
            .ok(TUNLINKAT);
    });
    assert_eq!(c.read(1, 0, 100), b"from a");
    // A new Tversion on B (its guest remounts) leaves A's fids alone.
    as_session(&mut c, &mut b, |c| {
        c.call(TVERSION, &body![u32b(1 << 20), s(b"9P2000.L")])
            .ok(TVERSION);
        assert_eq!(c.walk(0, 2, &[]).err(), 9, "B's fids are gone"); // EBADF
    });
    assert_eq!(c.read(1, 0, 100), b"from a");
    c.clunk(1);
    assert!(
        c.ws.content_mut().objects.is_empty(),
        "deleted with A's last pin"
    );
}

/// A tab takes over the workspace from another that had not synced all of it: the fids of
/// what this copy has go on working, the others are dropped.
#[test]
fn adopted_session_keeps_the_fids_of_what_exists() {
    let mut c = Client::new();
    c.create(0, 1, b"kept", b"synced"); // open
    c.walk(0, 2, &[]).ok(TWALK); // the root, walked
    // What the new holder reads back: the workspace as it was synced then.
    let mut store = MemoryBlobStore::default();
    let mut sink = ChunkSink::new(&mut store, 65536);
    block_on(c.ws.dump(&mut sink)).unwrap();
    let m = block_on(sink.finish()).unwrap();
    c.create(0, 3, b"late", b"not synced"); // open, not in that copy
    let session = c.srv.save_session();

    let mut src = ChunkSource::new(&mut store, m);
    let mut srv = P9Server::load_session(&session, 65536).unwrap();
    let pins = srv.pinned();
    let ws = block_on(Workspace::restore(
        MemoryContent::default(),
        Default::default(),
        WorkspaceOptions::default(),
        &mut src,
        &[],
    ))
    .unwrap();
    let mut r = Client {
        srv: P9Server::new(65536),
        ws,
        tag: 100,
    };
    assert_eq!(pins.len(), 2);
    assert_eq!(srv.adopt(&mut r.ws), 1, "the fid of late");
    r.srv = srv;
    assert_eq!(r.read(1, 0, 100), b"synced");
    let late = r.call(TREAD, &body![u32b(3), u64b(0), u32b(100)]);
    assert_eq!(late.err(), 9, "late's fid is gone (EBADF)");
    // kept is pinned again: unlinked, it stays readable until its fid is clunked.
    r.call(TUNLINKAT, &body![u32b(0), s(b"kept"), u32b(0)])
        .ok(TUNLINKAT);
    assert_eq!(r.read(1, 0, 100), b"synced");
}

/// A host process's session: checked against its identity (uid 1000, gid 1000, also in 50).
fn checked_session(c: &mut Client, uid: u32) -> P9Server {
    let creds = Creds {
        uid,
        gid: 1000,
        groups: vec![50],
    };
    let mut b = P9Server::with_creds(65536, creds);
    as_session(c, &mut b, |c| {
        c.call(TVERSION, &body![u32b(1 << 20), s(b"9P2000.L")])
            .ok(TVERSION);
        // Claims root: ignored.
        c.call(
            TATTACH,
            &body![u32b(0), u32b(NOFID), s(b"root"), s(b""), u32b(0)],
        )
        .ok(TATTACH);
    });
    b
}

/// chown and chmod through the (unchecked) guest session.
fn set_owner(c: &mut Client, path: &[&[u8]], uid: u32, gid: u32, mode: u32) {
    c.walk(0, 90, path).ok(TWALK);
    let valid = 0x1 | 0x2 | 0x4;
    c.call(
        TSETATTR,
        &body![
            u32b(90),
            u32b(valid),
            u32b(mode),
            u32b(uid),
            u32b(gid),
            u64b(0),
            u64b(0),
            u64b(0),
            u64b(0),
            u64b(0)
        ],
    )
    .ok(TSETATTR);
    c.clunk(90);
}

fn mkdir(c: &mut Client, name: &[u8]) {
    c.call(TMKDIR, &body![u32b(0), s(name), u32b(0o755), u32b(1000)])
        .ok(TMKDIR);
}

fn getattr_owner(c: &mut Client, path: &[&[u8]]) -> (u32, u32, u32) {
    c.walk(0, 91, path).ok(TWALK);
    let r = c.call(TGETATTR, &body![u32b(91), u64b(0x7ff)]).ok(TGETATTR);
    c.clunk(91);
    let at = |o: usize| u32::from_le_bytes(r[o..o + 4].try_into().unwrap());
    // valid[8] qid[13] mode[4] uid[4] gid[4]
    (at(21), at(25), at(29))
}

const EACCES: u32 = 13;
const EPERM: u32 = 1;
const EBADF: u32 = 9;

/// A name below a file in a host process's walk: ENOTDIR, as Linux's path walk has it before any
/// permission (a file nobody may execute was EACCES, for root too, which node's callers do not take
/// for "not there"); a directory it may not search stays EACCES.
#[test]
fn host_sessions_walk_below_a_file_is_enotdir() {
    let mut c = Client::new();
    set_owner(&mut c, &[], 1000, 1000, 0o755);
    c.create(0, 1, b"f", b"data");
    c.clunk(1);
    set_owner(&mut c, &[b"f"], 1000, 1000, 0o644);
    mkdir(&mut c, b"private");
    set_owner(&mut c, &[b"private"], 0, 0, 0o700);
    for uid in [1000, 0] {
        let mut host = checked_session(&mut c, uid);
        as_session(&mut c, &mut host, |c| {
            // Past the first name: a partial walk, the file's qid last.
            let r = c.walk(0, 1, &[b"f", b"x", b"y"]).ok(TWALK);
            assert_eq!(&r[..2], &1u16.to_le_bytes());
            assert_eq!(c.call(TCLUNK, &u32b(1)).err(), Errno::EBADF.code());
            // From the file itself: ENOTDIR.
            c.walk(0, 2, &[b"f"]).ok(TWALK);
            assert_eq!(c.walk(2, 3, &[b"x"]).err(), Errno::ENOTDIR.code());
            c.clunk(2);
            let private = c.walk(0, 1, &[b"private", b"x"]);
            if uid == 0 {
                assert_eq!(&private.ok(TWALK)[..2], &1u16.to_le_bytes());
            } else {
                assert_eq!(private.err(), EACCES);
            }
        });
    }
}

#[test]
fn host_sessions_are_checked_against_their_identity() {
    let mut c = Client::new();
    set_owner(&mut c, &[], 1000, 1000, 0o755);
    c.create(0, 1, b"secret", b"root only");
    c.clunk(1);
    set_owner(&mut c, &[b"secret"], 0, 0, 0o600);
    mkdir(&mut c, b"private");
    set_owner(&mut c, &[b"private"], 0, 0, 0o700);
    c.create(0, 1, b"group", b"for group 50");
    c.clunk(1);
    set_owner(&mut c, &[b"group"], 0, 50, 0o640);
    mkdir(&mut c, b"tmp");
    set_owner(&mut c, &[b"tmp"], 0, 0, 0o1777);
    let mut host = checked_session(&mut c, 1000);
    as_session(&mut c, &mut host, |c| {
        // Reading a root file of mode 0600, searching a root directory of mode 0700: EACCES.
        c.walk(0, 1, &[b"secret"]).ok(TWALK);
        assert_eq!(c.call(TLOPEN, &body![u32b(1), u32b(0)]).err(), EACCES);
        c.clunk(1);
        assert_eq!(c.walk(0, 1, &[b"private", b"anything"]).err(), EACCES);
        // Group 50 (supplementary) may read the group file, not write it.
        c.walk(0, 1, &[b"group"]).ok(TWALK);
        assert_eq!(c.call(TLOPEN, &body![u32b(1), u32b(2)]).err(), EACCES);
        c.call(TLOPEN, &body![u32b(1), u32b(0)]).ok(TLOPEN);
        assert_eq!(c.read(1, 0, 100), b"for group 50");
        // Opened read-only: no writes through the fid.
        let w = c.call(TWRITE, &body![u32b(1), u64b(0), u32b(1), [b'x']]);
        assert_eq!(w.err(), EBADF);
        // Not the owner: no chmod, no chown.
        let setattr = |valid: u32, mode: u32, uid: u32| {
            body![
                u32b(1),
                u32b(valid),
                u32b(mode),
                u32b(uid),
                u32b(0),
                u64b(0),
                u64b(0),
                u64b(0),
                u64b(0),
                u64b(0)
            ]
        };
        assert_eq!(c.call(TSETATTR, &setattr(0x1, 0o666, 0)).err(), EPERM);
        assert_eq!(c.call(TSETATTR, &setattr(0x2, 0, 1000)).err(), EPERM);
        c.clunk(1);
        // Creating in the root (0755, owned by 1000): owned by the
        // session's uid whatever Tattach said, in its group; a group it is not in: EPERM.
        c.create(0, 1, b"mine", b"host");
        c.clunk(1);
        c.walk(0, 1, &[]).ok(TWALK);
        let other_group = c.call(
            TLCREATE,
            &body![u32b(1), s(b"theirs"), u32b(0o102), u32b(0o644), u32b(7)],
        );
        assert_eq!(other_group.err(), EPERM);
        c.clunk(1);
        // A sticky directory: its own files may be removed, others' not.
        c.walk(0, 2, &[b"tmp"]).ok(TWALK);
        c.walk(2, 1, &[]).ok(TWALK);
        c.call(
            TLCREATE,
            &body![
                u32b(1),
                s(b"own"),
                u32b(0o102),
                u32b(0o644),
                u32b(0xffff_ffff)
            ],
        )
        .ok(TLCREATE);
        c.clunk(1);
        c.call(TUNLINKAT, &body![u32b(2), s(b"own"), u32b(0)])
            .ok(TUNLINKAT);
    });
    assert_eq!(getattr_owner(&mut c, &[b"mine"]), (0o100644, 1000, 1000));
    // Someone else's file in the sticky directory.
    c.walk(0, 3, &[b"tmp"]).ok(TWALK);
    c.walk(3, 4, &[]).ok(TWALK);
    c.call(
        TLCREATE,
        &body![u32b(4), s(b"theirs"), u32b(0o102), u32b(0o666), u32b(0)],
    )
    .ok(TLCREATE);
    c.clunk(4);
    c.clunk(3);
    set_owner(&mut c, &[b"tmp", b"theirs"], 2000, 2000, 0o666);
    as_session(&mut c, &mut host, |c| {
        assert_eq!(
            c.call(TUNLINKAT, &body![u32b(2), s(b"theirs"), u32b(0)])
                .err(),
            EPERM
        );
        // Nor renamed away.
        let r = c.call(
            TRENAMEAT,
            &body![u32b(2), s(b"theirs"), u32b(0), s(b"stolen")],
        );
        assert_eq!(r.err(), EPERM);
        // A file it may not write: no truncation by path either.
        c.walk(0, 1, &[b"secret"]).ok(TWALK);
        let trunc = body![
            u32b(1),
            u32b(0x8),
            u32b(0),
            u32b(0),
            u32b(0),
            u64b(0),
            u64b(0),
            u64b(0),
            u64b(0),
            u64b(0)
        ];
        assert_eq!(c.call(TSETATTR, &trunc).err(), EACCES);
        c.clunk(1);
    });
    // A root session reads what the user's may not; the guest's session is not checked.
    let mut root = checked_session(&mut c, 0);
    as_session(&mut c, &mut root, |c| {
        c.walk(0, 1, &[b"secret"]).ok(TWALK);
        c.call(TLOPEN, &body![u32b(1), u32b(0)]).ok(TLOPEN);
        assert_eq!(c.read(1, 0, 100), b"root only");
        c.clunk(1);
        assert_eq!(c.walk(0, 1, &[b"private"]).ok(TWALK).len(), 2 + 13);
        c.clunk(1);
    });
    c.walk(0, 1, &[b"secret"]).ok(TWALK);
    c.call(TLOPEN, &body![u32b(1), u32b(2)]).ok(TLOPEN);
    c.clunk(1);
}

#[test]
fn paths_a_request_reaches_by_name() {
    let mut c = Client::new();
    mkdir(&mut c, b"d");
    c.walk(0, 1, &[b"d"]).ok(TWALK);
    let msg = |ty: u8, body: &[u8]| {
        let mut m = ((HEADER + body.len()) as u32).to_le_bytes().to_vec();
        m.push(ty);
        m.extend_from_slice(&1u16.to_le_bytes());
        m.extend_from_slice(body);
        m
    };
    let paths = |c: &Client, m: &[u8]| {
        c.srv.paths(&c.ws, m).map(|(p, read)| {
            let p: Vec<String> = p
                .into_iter()
                .map(|p| String::from_utf8(p).unwrap())
                .collect();
            (p, read)
        })
    };
    let walk = msg(
        TWALK,
        &body![u32b(0), u32b(2), 2u16.to_le_bytes(), s(b"d"), s(b"f")],
    );
    assert_eq!(
        paths(&c, &walk),
        Some((vec!["/workspace/d".into(), "/workspace/d/f".into()], true))
    );
    let create = msg(
        TLCREATE,
        &body![u32b(1), s(b"n"), u32b(0), u32b(0o644), u32b(0)],
    );
    assert_eq!(
        paths(&c, &create),
        Some((vec!["/workspace/d/n".into()], false))
    );
    let rename = msg(TRENAMEAT, &body![u32b(1), s(b"a"), u32b(0), s(b"b")]);
    assert_eq!(
        paths(&c, &rename),
        Some((vec!["/workspace/d/a".into(), "/workspace/b".into()], false))
    );
    let unlink = msg(TUNLINKAT, &body![u32b(0), s(b"d"), u32b(0x200)]);
    assert_eq!(
        paths(&c, &unlink),
        Some((vec!["/workspace/d".into()], false))
    );
    let read = msg(TREAD, &body![u32b(1), u64b(0), u32b(10)]);
    assert_eq!(paths(&c, &read), None, "open fids work on inodes");
    let unknown_fid = msg(TUNLINKAT, &body![u32b(77), s(b"x"), u32b(0)]);
    assert_eq!(paths(&c, &unknown_fid), None);
}

#[test]
fn host_sessions_find_a_file_the_guest_is_replaying() {
    let mut c = Client::new();
    c.create(0, 1, b"f", b"data");
    c.clunk(1);
    // The agent's replay of a page create: renamed away for a moment.
    c.call(TRENAMEAT, &body![u32b(0), s(b"f"), u32b(0), s(b"f.~wp")])
        .ok(TRENAMEAT);
    assert_eq!(
        c.walk(0, 1, &[b"f"]).err(),
        2,
        "the guest's session: ENOENT"
    );
    let mut host = checked_session(&mut c, 0);
    as_session(&mut c, &mut host, |c| {
        c.walk(0, 1, &[b"f"]).ok(TWALK);
        c.call(TLOPEN, &body![u32b(1), u32b(0)]).ok(TLOPEN);
        assert_eq!(c.read(1, 0, 100), b"data");
        c.walk(0, 2, &[]).ok(TWALK);
        c.call(TLOPEN, &body![u32b(2), u32b(0)]).ok(TLOPEN);
        let names = c.readdir_all(2, 8192);
        assert!(
            names.contains(&"f".to_string()) && !names.iter().any(|n| n.ends_with(".~wp")),
            "{names:?}"
        );
        c.clunk(2);
        assert_eq!(c.walk(0, 3, &[b"g"]).err(), 2);
    });
    // Linked back: both names for a moment; listed once.
    c.walk(0, 4, &[b"f.~wp"]).ok(TWALK);
    c.call(TLINK, &body![u32b(0), u32b(4), s(b"f")]).ok(TLINK);
    c.clunk(4);
    as_session(&mut c, &mut host, |c| {
        c.walk(0, 2, &[]).ok(TWALK);
        c.call(TLOPEN, &body![u32b(2), u32b(0)]).ok(TLOPEN);
        let names = c.readdir_all(2, 8192);
        assert_eq!(
            names.iter().filter(|n| n.starts_with('f')).count(),
            1,
            "{names:?}"
        );
        c.clunk(2);
    });
}
