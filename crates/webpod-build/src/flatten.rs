//! Merges OCI image layers into one tar stream (the root filesystem), applying whiteouts.
//!
//! Two passes over the layers: the first indexes which entry provides each path in the final
//! image (later layers win; `.wh.<name>` removes a lower path and its subtree, `.wh..wh..opq`
//! hides everything below its directory from lower layers, a non-directory replacing a
//! directory hides the directory's lower contents); the second copies exactly the winning
//! entries, in layer order, into the output. Hard links whose target is written later are
//! deferred to the end; links to removed targets are dropped. Output order depends only on the
//! input, so builds are reproducible.

use std::collections::BTreeMap;
use std::io::{self, Read, Write};

use tar::{EntryType, Header};

/// Opens layer `i` (decompressed tar), once per pass.
pub type LayerOpener<'a> = dyn FnMut(usize) -> io::Result<Box<dyn Read + 'a>> + 'a;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Pos {
    layer: usize,
    seq: usize,
}

#[derive(Debug, Clone, Copy)]
struct Winner {
    pos: Pos,
    dir: bool,
}

/// A synthetic entry appended after the layers (webpod paths, image config).
pub struct Extra {
    pub path: Vec<u8>,
    pub kind: ExtraKind,
    pub mode: u32,
}

pub enum ExtraKind {
    Dir,
    File(Vec<u8>),
}

/// What [`flatten`] did.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct Stats {
    pub entries: usize,
    pub whiteouts: usize,
    pub dropped_links: Vec<String>,
}

const WH: &[u8] = b".wh.";
const OPQ: &[u8] = b".wh..wh..opq";

/// Normalizes a tar path: no leading `./` or `/`, no trailing `/`. Empty means the root.
fn normalize(p: &[u8]) -> Vec<u8> {
    let mut s = p;
    loop {
        if let Some(r) = s.strip_prefix(b"./") {
            s = r;
        } else if let Some(r) = s.strip_prefix(b"/") {
            s = r;
        } else {
            break;
        }
    }
    let mut v = s.to_vec();
    while v.last() == Some(&b'/') {
        v.pop();
    }
    if v == b"." { Vec::new() } else { v }
}

fn split_last(p: &[u8]) -> (&[u8], &[u8]) {
    match p.iter().rposition(|&b| b == b'/') {
        Some(i) => (&p[..i], &p[i + 1..]),
        None => (&[], p),
    }
}

fn join(dir: &[u8], name: &[u8]) -> Vec<u8> {
    if dir.is_empty() {
        return name.to_vec();
    }
    let mut v = dir.to_vec();
    v.push(b'/');
    v.extend_from_slice(name);
    v
}

/// Removes every indexed path strictly below `dir` provided by a layer before `layer`.
fn remove_below(index: &mut BTreeMap<Vec<u8>, Winner>, dir: &[u8], layer: usize) {
    let mut lo = dir.to_vec();
    let mut hi = dir.to_vec();
    if !dir.is_empty() {
        lo.push(b'/');
        hi.push(b'0'); // '/' + 1
    }
    let doomed: Vec<Vec<u8>> = if dir.is_empty() {
        index
            .iter()
            .filter(|(_, w)| w.pos.layer < layer)
            .map(|(k, _)| k.clone())
            .collect()
    } else {
        index
            .range(lo..hi)
            .filter(|(_, w)| w.pos.layer < layer)
            .map(|(k, _)| k.clone())
            .collect()
    };
    for k in doomed {
        index.remove(&k);
    }
}

fn is_core(t: EntryType) -> bool {
    matches!(
        t,
        EntryType::Regular
            | EntryType::Continuous
            | EntryType::Directory
            | EntryType::Symlink
            | EntryType::Link
            | EntryType::Char
            | EntryType::Block
            | EntryType::Fifo
    )
}

/// The index of final paths, and the header of the root directory entry (last layer wins).
type Index = (BTreeMap<Vec<u8>, Winner>, Option<Header>);

fn index_layers(layers: usize, open: &mut LayerOpener, stats: &mut Stats) -> io::Result<Index> {
    let mut index: BTreeMap<Vec<u8>, Winner> = BTreeMap::new();
    let mut root = None;
    for layer in 0..layers {
        let mut ar = tar::Archive::new(open(layer)?);
        for (seq, e) in ar.entries()?.enumerate() {
            let e = e?;
            let t = e.header().entry_type();
            if !is_core(t) {
                continue;
            }
            let path = normalize(&e.path_bytes());
            if path.is_empty() {
                if t == EntryType::Directory {
                    root = Some(e.header().clone());
                }
                continue;
            }
            let (dir, name) = split_last(&path);
            if name == OPQ {
                stats.whiteouts += 1;
                remove_below(&mut index, dir, layer);
                continue;
            }
            if let Some(target) = name.strip_prefix(WH) {
                stats.whiteouts += 1;
                let target = join(dir, target);
                if index.get(&target).is_some_and(|w| w.pos.layer < layer) {
                    index.remove(&target);
                }
                remove_below(&mut index, &target, layer);
                continue;
            }
            let is_dir = t == EntryType::Directory;
            if !is_dir && index.get(&path).is_some_and(|w| w.dir) {
                remove_below(&mut index, &path, layer + 1);
            }
            index.insert(
                path,
                Winner {
                    pos: Pos { layer, seq },
                    dir: is_dir,
                },
            );
        }
    }
    Ok((index, root))
}

/// One entry to write: header (type, mode, ids, times, size, device), names, PAX xattrs, data.
struct Out {
    header: Header,
    path: Vec<u8>,
    link: Option<Vec<u8>>,
    xattrs: Vec<(Vec<u8>, Vec<u8>)>,
    data: Vec<u8>,
}

fn pax_record(key: &[u8], value: &[u8]) -> Vec<u8> {
    // "<len> <key>=<value>\n", where len counts the whole record including its own digits.
    let body = key.len() + value.len() + 3; // ' ', '=', '\n'
    let mut len = body + 1;
    while len.to_string().len() + body != len {
        len = body + len.to_string().len();
    }
    let mut r = format!("{len} ").into_bytes();
    r.extend_from_slice(key);
    r.push(b'=');
    r.extend_from_slice(value);
    r.push(b'\n');
    r
}

fn set_name(field: &mut [u8], value: &[u8]) {
    field.fill(0);
    let n = value.len().min(field.len());
    field[..n].copy_from_slice(&value[..n]);
}

fn write_entry<W: Write>(out: &mut tar::Builder<W>, e: &Out) -> io::Result<()> {
    let mut pax = Vec::new();
    if e.path.len() > 99 || !e.path.is_ascii() {
        pax.extend(pax_record(b"path", &e.path));
    }
    if let Some(l) = &e.link {
        if l.len() > 99 || !l.is_ascii() {
            pax.extend(pax_record(b"linkpath", l));
        }
    }
    for (k, v) in &e.xattrs {
        let mut key = b"SCHILY.xattr.".to_vec();
        key.extend_from_slice(k);
        pax.extend(pax_record(&key, v));
    }
    if !pax.is_empty() {
        let mut h = Header::new_ustar();
        h.set_entry_type(EntryType::XHeader);
        h.set_size(pax.len() as u64);
        h.set_mode(0o644);
        h.set_mtime(e.header.mtime().unwrap_or(0));
        set_name(&mut h.as_old_mut().name, b"././@PaxHeader");
        h.set_cksum();
        out.append(&h, pax.as_slice())?;
    }
    let mut h = e.header.clone();
    if let Some(u) = h.as_ustar_mut() {
        u.prefix.fill(0);
    }
    set_name(&mut h.as_old_mut().name, &e.path);
    set_name(
        &mut h.as_old_mut().linkname,
        e.link.as_deref().unwrap_or(b""),
    );
    h.set_size(e.data.len() as u64);
    h.set_cksum();
    out.append(&h, e.data.as_slice())
}

/// Flattens `layers` layers (bottom first) into `out`, then appends `extras` whose paths
/// are not already present.
pub fn flatten<W: Write>(
    layers: usize,
    open: &mut LayerOpener,
    extras: &[Extra],
    out: W,
) -> io::Result<(W, Stats)> {
    let mut stats = Stats::default();
    let (index, root) = index_layers(layers, open, &mut stats)?;
    let mut builder = tar::Builder::new(out);
    // The root directory first, so its owner and mode do not default to mkfs's (0777).
    let root = root.unwrap_or_else(|| {
        let mut h = Header::new_ustar();
        h.set_entry_type(EntryType::Directory);
        h.set_mode(0o755);
        h.set_uid(0);
        h.set_gid(0);
        h.set_mtime(0);
        h
    });
    let root = Out {
        header: root,
        path: b"./".to_vec(),
        link: None,
        xattrs: Vec::new(),
        data: Vec::new(),
    };
    write_entry(&mut builder, &root)?;
    let mut deferred: Vec<(Pos, Out)> = Vec::new();
    for layer in 0..layers {
        let mut ar = tar::Archive::new(open(layer)?);
        for (seq, e) in ar.entries()?.enumerate() {
            let mut e = e?;
            let pos = Pos { layer, seq };
            let path = normalize(&e.path_bytes());
            if !index.get(&path).is_some_and(|w| w.pos == pos) {
                continue;
            }
            let header = e.header().clone();
            let link = e.link_name_bytes().map(|l| {
                if header.entry_type() == EntryType::Link {
                    normalize(&l)
                } else {
                    l.into_owned()
                }
            });
            let mut xattrs = Vec::new();
            if let Some(exts) = e.pax_extensions()? {
                for ext in exts {
                    let ext = ext?;
                    if let Some(k) = ext.key_bytes().strip_prefix(b"SCHILY.xattr.") {
                        xattrs.push((k.to_vec(), ext.value_bytes().to_vec()));
                    }
                }
            }
            let mut data = Vec::new();
            if matches!(
                header.entry_type(),
                EntryType::Regular | EntryType::Continuous
            ) {
                e.read_to_end(&mut data)?;
            }
            let entry = Out {
                header,
                path,
                link,
                xattrs,
                data,
            };
            if entry.header.entry_type() == EntryType::Link {
                let target = entry.link.clone().unwrap_or_default();
                match index.get(&target) {
                    Some(w) if w.pos < pos => {}
                    Some(w) => {
                        deferred.push((w.pos, entry));
                        continue;
                    }
                    None => {
                        stats
                            .dropped_links
                            .push(String::from_utf8_lossy(&entry.path).into_owned());
                        continue;
                    }
                }
            }
            write_entry(&mut builder, &entry)?;
            stats.entries += 1;
        }
    }
    deferred.sort_by_key(|(p, _)| *p);
    for (_, e) in deferred {
        write_entry(&mut builder, &e)?;
        stats.entries += 1;
    }
    for x in extras {
        let path = normalize(&x.path);
        if index.contains_key(&path) {
            continue;
        }
        let mut h = Header::new_ustar();
        h.set_mode(x.mode);
        h.set_uid(0);
        h.set_gid(0);
        h.set_mtime(0);
        let data = match &x.kind {
            ExtraKind::Dir => {
                h.set_entry_type(EntryType::Directory);
                Vec::new()
            }
            ExtraKind::File(d) => {
                h.set_entry_type(EntryType::Regular);
                d.clone()
            }
        };
        write_entry(
            &mut builder,
            &Out {
                header: h,
                path,
                link: None,
                xattrs: Vec::new(),
                data,
            },
        )?;
        stats.entries += 1;
    }
    Ok((builder.into_inner()?, stats))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A layer under construction.
    struct L(tar::Builder<Vec<u8>>);

    impl L {
        fn new() -> Self {
            L(tar::Builder::new(Vec::new()))
        }
        fn raw(
            mut self,
            path: &str,
            t: EntryType,
            mode: u32,
            data: &[u8],
            link: &str,
            xattrs: &[(&str, &str)],
        ) -> Self {
            let mut h = Header::new_ustar();
            h.set_entry_type(t);
            h.set_mode(mode);
            h.set_uid(1000);
            h.set_gid(1000);
            h.set_mtime(1_700_000_000);
            let e = Out {
                header: h,
                path: path.as_bytes().to_vec(),
                link: (!link.is_empty()).then(|| link.as_bytes().to_vec()),
                xattrs: xattrs
                    .iter()
                    .map(|(k, v)| (k.as_bytes().to_vec(), v.as_bytes().to_vec()))
                    .collect(),
                data: data.to_vec(),
            };
            write_entry(&mut self.0, &e).unwrap();
            self
        }
        fn file(self, path: &str, data: &str) -> Self {
            self.raw(path, EntryType::Regular, 0o644, data.as_bytes(), "", &[])
        }
        fn dir(self, path: &str) -> Self {
            self.raw(path, EntryType::Directory, 0o755, b"", "", &[])
        }
        fn done(self) -> Vec<u8> {
            self.0.into_inner().unwrap()
        }
    }

    struct Got {
        path: String,
        kind: EntryType,
        data: String,
        link: String,
        mode: u32,
        uid: u64,
        xattrs: Vec<(String, String)>,
    }

    fn run(layers: Vec<Vec<u8>>, extras: &[Extra]) -> (Vec<Got>, Stats) {
        let mut open = |i: usize| -> io::Result<Box<dyn Read>> {
            Ok(Box::new(io::Cursor::new(layers[i].clone())))
        };
        let (out, stats) = flatten(layers.len(), &mut open, extras, Vec::new()).unwrap();
        let mut ar = tar::Archive::new(io::Cursor::new(out));
        let mut got = Vec::new();
        for e in ar.entries().unwrap() {
            let mut e = e.unwrap();
            let mut xattrs = Vec::new();
            if let Some(x) = e.pax_extensions().unwrap() {
                for x in x {
                    let x = x.unwrap();
                    if let Some(k) = x.key().unwrap().strip_prefix("SCHILY.xattr.") {
                        xattrs.push((k.to_string(), x.value().unwrap().to_string()));
                    }
                }
            }
            let mut data = String::new();
            let h = e.header().clone();
            let path = String::from_utf8(e.path_bytes().into_owned()).unwrap();
            if path == "./" {
                continue; // the root, checked separately
            }
            let link = e
                .link_name_bytes()
                .map(|l| String::from_utf8(l.into_owned()).unwrap())
                .unwrap_or_default();
            e.read_to_string(&mut data).unwrap();
            got.push(Got {
                path,
                kind: h.entry_type(),
                data,
                link,
                mode: h.mode().unwrap(),
                uid: h.uid().unwrap(),
                xattrs,
            });
        }
        (got, stats)
    }

    fn paths(g: &[Got]) -> Vec<&str> {
        g.iter().map(|g| g.path.as_str()).collect()
    }

    #[test]
    fn later_layers_win_and_whiteouts_remove() {
        let base = L::new()
            .dir("./etc/")
            .file("./etc/a", "a1")
            .file("./etc/b", "b1")
            .dir("usr")
            .dir("usr/lib")
            .file("usr/lib/x", "x")
            .done();
        let top = L::new()
            .file("etc/a", "a2")
            .file("etc/.wh.b", "")
            .file("usr/.wh.lib", "")
            .file("new", "n")
            .done();
        let (g, s) = run(vec![base, top], &[]);
        assert_eq!(paths(&g), ["etc", "usr", "etc/a", "new"]);
        assert_eq!(g[2].data, "a2");
        assert_eq!(s.whiteouts, 2);
    }

    #[test]
    fn opaque_dirs_hide_lower_contents_only() {
        let base = L::new()
            .dir("d")
            .file("d/old", "o")
            .dir("d/sub")
            .file("d/sub/deep", "x")
            .file("keep", "k")
            .done();
        let top = L::new()
            .dir("d")
            .file("d/new", "n")
            .file("d/.wh..wh..opq", "")
            .done();
        let (g, _) = run(vec![base, top], &[]);
        assert_eq!(paths(&g), ["keep", "d", "d/new"]);
    }

    #[test]
    fn file_replacing_directory_hides_its_contents() {
        let base = L::new().dir("x").file("x/inner", "i").done();
        let top = L::new().file("x", "now a file").done();
        let (g, _) = run(vec![base, top], &[]);
        assert_eq!(paths(&g), ["x"]);
        assert_eq!(g[0].kind, EntryType::Regular);
    }

    #[test]
    fn hard_links_are_kept_deferred_or_dropped() {
        let base = L::new()
            .file("bin/busybox", "bb")
            .raw("bin/sh", EntryType::Link, 0o755, b"", "bin/busybox", &[])
            .file("lib/gone", "g")
            .raw(
                "lib/link-to-gone",
                EntryType::Link,
                0o644,
                b"",
                "lib/gone",
                &[],
            )
            .file("t", "old")
            .raw("t2", EntryType::Link, 0o644, b"", "t", &[])
            .done();
        // Upper layer removes one target and replaces another (link must follow the new one).
        let top = L::new().file("lib/.wh.gone", "").file("t", "new").done();
        let (g, s) = run(vec![base, top], &[]);
        assert_eq!(paths(&g), ["bin/busybox", "bin/sh", "t", "t2"]);
        assert_eq!(
            (g[1].kind, g[1].link.as_str()),
            (EntryType::Link, "bin/busybox")
        );
        assert_eq!(g[2].data, "new");
        assert_eq!((g[3].kind, g[3].link.as_str()), (EntryType::Link, "t"));
        assert_eq!(s.dropped_links, ["lib/link-to-gone"]);
    }

    #[test]
    fn metadata_long_paths_xattrs_symlinks_devices() {
        let long = format!("{}/file", "very-long-directory-name".repeat(6));
        let layer = L::new()
            .raw(
                &long,
                EntryType::Regular,
                0o4755,
                b"data",
                "",
                &[("security.capability", "cap"), ("user.k", "v")],
            )
            .raw(
                "lnk",
                EntryType::Symlink,
                0o777,
                b"",
                &format!("../{long}"),
                &[],
            )
            .raw("dev/null", EntryType::Char, 0o666, b"", "", &[])
            .done();
        let (g, _) = run(vec![layer], &[]);
        assert_eq!(g[0].path, long);
        assert_eq!(
            (g[0].mode, g[0].uid, g[0].data.as_str()),
            (0o4755, 1000, "data")
        );
        assert_eq!(
            g[0].xattrs,
            [
                ("security.capability".into(), "cap".into()),
                ("user.k".into(), "v".into())
            ]
        );
        assert_eq!(
            (g[1].kind, g[1].link.clone()),
            (EntryType::Symlink, format!("../{long}"))
        );
        assert_eq!(g[2].kind, EntryType::Char);
    }

    #[test]
    fn extras_only_where_missing_and_output_is_deterministic() {
        let layer = L::new().dir("etc").file("etc/hostname", "h").done();
        let extras = [
            Extra {
                path: b"etc".to_vec(),
                kind: ExtraKind::Dir,
                mode: 0o700,
            },
            Extra {
                path: b".webpod".to_vec(),
                kind: ExtraKind::Dir,
                mode: 0o755,
            },
            Extra {
                path: b"etc/webpod/image.json".to_vec(),
                kind: ExtraKind::File(b"{}".to_vec()),
                mode: 0o644,
            },
        ];
        let (g, _) = run(vec![layer.clone()], &extras);
        assert_eq!(
            paths(&g),
            ["etc", "etc/hostname", ".webpod", "etc/webpod/image.json"]
        );
        assert_eq!(g[0].mode, 0o755, "existing dir keeps its mode");
        let mut open = |_: usize| -> io::Result<Box<dyn Read>> {
            Ok(Box::new(io::Cursor::new(layer.clone())))
        };
        let a = flatten(1, &mut open, &extras, Vec::new()).unwrap().0;
        let b = flatten(1, &mut open, &extras, Vec::new()).unwrap().0;
        assert_eq!(a, b);
    }

    #[test]
    fn root_entry_comes_first_with_the_last_layer_mode() {
        let base = L::new()
            .raw("./", EntryType::Directory, 0o700, b"", "", &[])
            .file("a", "a")
            .done();
        let top = L::new()
            .raw("./", EntryType::Directory, 0o755, b"", "", &[])
            .done();
        let layers = [base, top];
        let mut open = |i: usize| -> io::Result<Box<dyn Read>> {
            Ok(Box::new(io::Cursor::new(layers[i].clone())))
        };
        let out = flatten(2, &mut open, &[], Vec::new()).unwrap().0;
        let mut ar = tar::Archive::new(io::Cursor::new(out));
        let first = ar.entries().unwrap().next().unwrap().unwrap();
        assert_eq!(
            (first.path_bytes().as_ref(), first.header().mode().unwrap()),
            (&b"./"[..], 0o755)
        );
        // No root entry at all: a synthetic 0755 one, skipped by run().
        let (g, _) = run(vec![L::new().file("x", "x").done()], &[]);
        assert_eq!(paths(&g), ["x"]);
    }

    #[test]
    fn pax_record_lengths() {
        for v in ["", "x", &"y".repeat(90), &"z".repeat(995)] {
            let r = pax_record(b"path", v.as_bytes());
            let n: usize = std::str::from_utf8(&r[..r.iter().position(|&b| b == b' ').unwrap()])
                .unwrap()
                .parse()
                .unwrap();
            assert_eq!(n, r.len());
        }
    }
}
