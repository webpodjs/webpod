//! `webpod-build build`: OCI image -> EROFS root disk + chunk manifest + image config.

use std::fs::{self, File};
use std::io::{self, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use webpod_fs::image::{Manifest, hash_chunk};

use crate::flatten::{Extra, ExtraKind, flatten};
use crate::oci::{self, Image, Platform, Result};

pub enum Source {
    Layout(PathBuf),
    DockerArchive(PathBuf),
    Registry(String),
}

impl Source {
    /// `oci:DIR`, `docker-archive:FILE`, an existing directory / file, or a registry reference.
    pub fn parse(s: &str) -> Self {
        if let Some(p) = s.strip_prefix("oci:") {
            return Source::Layout(p.into());
        }
        if let Some(p) = s.strip_prefix("docker-archive:") {
            return Source::DockerArchive(p.into());
        }
        let p = Path::new(s);
        if p.is_dir() {
            Source::Layout(p.into())
        } else if p.is_file() {
            Source::DockerArchive(p.into())
        } else {
            Source::Registry(s.into())
        }
    }

    fn describe(&self) -> String {
        match self {
            Source::Layout(p) => format!("oci:{}", p.display()),
            Source::DockerArchive(p) => format!("docker-archive:{}", p.display()),
            Source::Registry(r) => r.clone(),
        }
    }
}

pub struct BuildOptions {
    pub source: Source,
    pub out: PathBuf,
    pub platform: Platform,
    pub creds: Option<(String, String)>,
    pub chunk_size: u32,
    /// mkfs.erofs compressor (`lz4`, `lz4hc`, ...); none by default.
    pub compress: Option<String>,
    pub mkfs: String,
    pub keep_tar: bool,
    pub cache: PathBuf,
    /// Host directories added on top of the image, in order (owned by root, mtime = epoch).
    pub add: Vec<PathBuf>,
    /// Host shares the image declares (`build.json` `shares`, [`HOST_SHARES`]): 9P devices its pods attach
    /// after the workspace's, and its boot snapshot has in its device table.
    pub shares: Vec<String>,
    /// Variables set in the image's environment (`--env`), over its OCI config's: `/etc/webpod/image.json`.
    pub env: Vec<(String, String)>,
    /// Tool packages the image's pods get launchers for (`build.json` `tools`, [`check_tools`]): wpm's lazy
    /// installs, downloaded on first use (docs/host-exec.md, "Tools (wpm)").
    pub tools: Option<Value>,
}

/// A `--tools` file: a list of `{ name, version, integrity, commands }` (integrity a sha512 one, commands names).
pub fn check_tools(v: &Value) -> Result<()> {
    let list = v.as_array().ok_or("tools: a JSON list")?;
    for t in list {
        let s = |k: &str| t[k].as_str().filter(|x| !x.is_empty());
        let (Some(name), Some(_), Some(integrity)) = (s("name"), s("version"), s("integrity"))
        else {
            return Err(format!("tools: {t}: needs name, version and integrity"));
        };
        if !package_name(name) {
            return Err(format!("tools: {name:?} is not a package name"));
        }
        if !version(s("version").unwrap_or_default()) {
            return Err(format!("tools: {name}: {} is not a version", t["version"]));
        }
        if !integrity.starts_with("sha512-") {
            return Err(format!("tools: {name}: integrity is not a sha512 one"));
        }
        let ok = |c: &Value| {
            c.as_str().is_some_and(|c| {
                c.bytes()
                    .next()
                    .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
                    && c.bytes().all(|b| {
                        b.is_ascii_lowercase() || b.is_ascii_digit() || b"._+-".contains(&b)
                    })
            })
        };
        if !t["commands"]
            .as_array()
            .is_some_and(|c| !c.is_empty() && c.iter().all(ok))
        {
            return Err(format!(
                "tools: {name}: commands is a list of command names"
            ));
        }
    }
    Ok(())
}

/// npm's package names, as wpm takes them (resolve.js `NAME`): an optional `@scope/`, lower case letters, digits and
/// `-._~`, not starting with `.` or `_`; at most 214 characters.
fn package_name(n: &str) -> bool {
    let part = |p: &str| {
        p.bytes()
            .next()
            .is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"~-".contains(&b))
            && p.bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._~-".contains(&b))
    };
    n.len() <= 214
        && match n.strip_prefix('@').map(|r| r.split_once('/')) {
            Some(Some((scope, name))) => part(scope) && part(name),
            Some(None) => false,
            None => part(n),
        }
}

/// A semver version, as wpm takes them (resolve.js `VERSION`): `1.2.3`, `-pre.release`, `+build`.
fn version(v: &str) -> bool {
    let (v, build) = v.split_once('+').map_or((v, None), |(a, b)| (a, Some(b)));
    let (core, pre) = v.split_once('-').map_or((v, None), |(a, b)| (a, Some(b)));
    let ids = |s: &str| {
        !s.is_empty()
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
    };
    let nums: Vec<&str> = core.split('.').collect();
    nums.len() == 3
        && nums
            .iter()
            .all(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        && pre.is_none_or(ids)
        && build.is_none_or(ids)
}

/// `env` over image.json's: a variable it has is replaced in place, a new one appended.
pub fn set_env(image_json: &mut Value, env: &[(String, String)]) {
    let list = image_json["env"]
        .as_array_mut()
        .expect("image_json has env");
    for (k, v) in env {
        let kv = json!(format!("{k}={v}"));
        match list.iter_mut().find(|e| {
            e.as_str()
                .is_some_and(|e| e.split_once('=').is_some_and(|(n, _)| n == k))
        }) {
            Some(e) => *e = kv,
            None => list.push(kv),
        }
    }
}

/// The shares an image may declare, served by the FS Worker (`init.shares`): host processes' `$HOME` and
/// `/tmp`, mounted in the guest with `hostExec` only, the read-only trees of host processes
/// (`webpod-trees`), mounted in the guest once there is a tree for it, and the origin's store of wpm's tool
/// packages (`webpod-tools`, at `/run/webpod/tools` with `hostExec`).
pub const HOST_SHARES: [&str; 4] = ["webpod-home", "webpod-tmp", "webpod-trees", "webpod-tools"];

/// A tar layer from a host directory: sorted walk, root ownership, `mtime` for everything.
pub fn dir_layer(dir: &Path, mtime: u64) -> Result<Vec<u8>> {
    use std::os::unix::fs::PermissionsExt;
    let mut b = tar::Builder::new(Vec::new());
    let mut stack = vec![PathBuf::new()];
    while let Some(rel) = stack.pop() {
        let abs = dir.join(&rel);
        let mut names: Vec<_> = fs::read_dir(&abs)
            .map_err(err(&abs))?
            .map(|e| e.map(|e| e.file_name()))
            .collect::<io::Result<_>>()
            .map_err(err(&abs))?;
        names.sort();
        let mut subdirs = Vec::new();
        for name in names {
            let r = rel.join(&name);
            let p = dir.join(&r);
            let m = fs::symlink_metadata(&p).map_err(err(&p))?;
            let mut h = tar::Header::new_gnu();
            h.set_uid(0);
            h.set_gid(0);
            h.set_mtime(mtime);
            h.set_mode(m.permissions().mode() & 0o7777);
            let ft = m.file_type();
            if ft.is_symlink() {
                h.set_entry_type(tar::EntryType::Symlink);
                h.set_size(0);
                let target = fs::read_link(&p).map_err(err(&p))?;
                b.append_link(&mut h, &r, &target).map_err(err(&p))?;
            } else if ft.is_dir() {
                h.set_entry_type(tar::EntryType::Directory);
                h.set_size(0);
                b.append_data(&mut h, &r, io::empty()).map_err(err(&p))?;
                subdirs.push(r);
            } else if ft.is_file() {
                h.set_entry_type(tar::EntryType::Regular);
                h.set_size(m.len());
                b.append_data(&mut h, &r, File::open(&p).map_err(err(&p))?)
                    .map_err(err(&p))?;
            } else {
                return Err(format!(
                    "{}: only files, directories and symlinks can be added",
                    p.display()
                ));
            }
        }
        // Depth-first in name order: push in reverse so the first name is visited first.
        stack.extend(subdirs.into_iter().rev());
    }
    b.into_inner().map_err(|e| e.to_string())
}

/// Unix time of an RFC 3339 timestamp (`2024-01-26T23:44:41.23Z`), seconds, UTC offsets honoured.
pub fn parse_rfc3339(s: &str) -> Option<i64> {
    let b = s.as_bytes();
    let num = |r: std::ops::Range<usize>| -> Option<i64> { s.get(r)?.parse().ok() };
    if b.len() < 20 || b[4] != b'-' || b[7] != b'-' || !matches!(b[10], b'T' | b't' | b' ') {
        return None;
    }
    let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
    let (hh, mm, ss) = (num(11..13)?, num(14..16)?, num(17..19)?);
    let mut rest = &s[19..];
    if let Some(r) = rest.strip_prefix('.') {
        rest = r.trim_start_matches(|c: char| c.is_ascii_digit());
    }
    let offset = match rest {
        "Z" | "z" => 0,
        o if o.len() == 6 && (o.starts_with('+') || o.starts_with('-')) => {
            let v = o[1..3].parse::<i64>().ok()? * 3600 + o[4..6].parse::<i64>().ok()? * 60;
            if o.starts_with('-') { -v } else { v }
        }
        _ => return None,
    };
    // Days from civil (Howard Hinnant).
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    Some(days * 86_400 + hh * 3600 + mm * 60 + ss - offset)
}

/// `/etc/webpod/image.json` (docs/design/agent-protocol.md, "Image defaults").
pub fn image_json(config: &Value) -> Value {
    let c = &config["config"];
    let strings = |v: &Value| -> Vec<String> {
        v.as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default()
    };
    let mut o = json!({ "env": strings(&c["Env"]) });
    for (key, src) in [("workingDir", "WorkingDir"), ("user", "User")] {
        if let Some(v) = c[src].as_str().filter(|v| !v.is_empty()) {
            o[key] = json!(v);
        }
    }
    for (key, src) in [("entrypoint", "Entrypoint"), ("cmd", "Cmd")] {
        if c[src].is_array() {
            o[key] = json!(strings(&c[src]));
        }
    }
    o
}

fn uuid_from(digest: &str) -> String {
    let h = Sha256::digest(digest.as_bytes());
    let x: String = h[..16].iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &x[0..8],
        &x[8..12],
        &x[12..16],
        &x[16..20],
        &x[20..32]
    )
}

fn extras(image_json: &[u8]) -> Vec<Extra> {
    let dir = |p: &str| Extra {
        path: p.as_bytes().to_vec(),
        kind: ExtraKind::Dir,
        mode: 0o755,
    };
    vec![
        dir(".webpod"),
        dir("etc"),
        dir("etc/webpod"),
        Extra {
            path: b"etc/webpod/image.json".to_vec(),
            kind: ExtraKind::File(image_json.to_vec()),
            mode: 0o644,
        },
        dir("usr"),
        dir("usr/local"),
        dir("usr/local/share"),
        dir("usr/local/share/ca-certificates"),
    ]
}

/// What the image's PATH holds (`build.json` `guestPath`): each absolute directory of `path` (once) -> the names in it,
/// sorted (none when the image has no such directory), one reached through a symbolic link (a merged /usr's
/// /bin -> usr/bin) listed as its target. The SDK routes a command with it while the guest is not up: a wpm launcher
/// that no guest directory before it in PATH shadows runs on the host.
pub fn path_listing<R: io::Read>(tar: R, path: &str) -> io::Result<Value> {
    let mut children: std::collections::BTreeMap<String, std::collections::BTreeSet<String>> =
        std::collections::BTreeMap::new();
    let mut links: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    let mut ar = tar::Archive::new(tar);
    for e in ar.entries()? {
        let e = e?;
        let raw = e.path_bytes();
        let full = abs_path("/", &String::from_utf8_lossy(&raw));
        if full == "/" {
            continue;
        }
        // (its directories too: a tar need not have an entry of each)
        let mut p = full.as_str();
        while let Some(at) = p.rfind('/').filter(|_| p != "/") {
            let (dir, name) = (if at == 0 { "/" } else { &p[..at] }, &p[at + 1..]);
            let known = !children
                .entry(dir.to_string())
                .or_default()
                .insert(name.to_string());
            if known {
                break;
            }
            p = dir;
        }
        if e.header().entry_type() == tar::EntryType::Symlink
            && let Some(t) = e.link_name_bytes()
        {
            links.insert(full.clone(), String::from_utf8_lossy(&t).into_owned());
        }
    }
    // A directory's real path: each component's links followed (at most 16).
    let real = |d: &str| -> String {
        let mut cur = "/".to_string();
        let mut hops = 0;
        for c in d.split('/').filter(|c| !c.is_empty()) {
            let mut next = abs_path(&cur, c);
            while let Some(t) = links.get(&next) {
                hops += 1;
                if hops > 16 {
                    return next;
                }
                next = abs_path(&cur, t);
            }
            cur = next;
        }
        cur
    };
    let mut out = serde_json::Map::new();
    for d in path.split(':').filter(|d| d.starts_with('/')) {
        let d = abs_path("/", d);
        if out.contains_key(&d) {
            continue;
        }
        let names: Vec<&String> = children
            .get(&real(&d))
            .map(|s| s.iter().collect())
            .unwrap_or_default();
        out.insert(d, json!(names));
    }
    Ok(Value::Object(out))
}

/// `p` (absolute, or relative to the directory `dir`) without `.`, `..` and empty components.
fn abs_path(dir: &str, p: &str) -> String {
    let mut parts: Vec<&str> = Vec::new();
    let start = if p.starts_with('/') { "" } else { dir };
    for c in start.split('/').chain(p.split('/')) {
        match c {
            "" | "." => {}
            ".." => {
                parts.pop();
            }
            c => parts.push(c),
        }
    }
    format!("/{}", parts.join("/"))
}

/// "mkfs.erofs 1.7.1" from the tool's own output.
fn mkfs_version(output: &[u8]) -> String {
    String::from_utf8_lossy(output)
        .lines()
        .find(|l| l.starts_with("mkfs.erofs"))
        .unwrap_or_default()
        .trim()
        .to_string()
}

pub(crate) fn write_manifest(image: &Path, chunk_size: u32) -> Result<Manifest> {
    let err = |e: io::Error| format!("{}: {e}", image.display());
    let data = fs::read(image).map_err(err)?;
    let mut m = Manifest::new(chunk_size, data.len() as u64).map_err(|e| e.to_string())?;
    for i in 0..m.chunk_count() {
        let start = i * chunk_size as usize;
        m.set(i, hash_chunk(&data[start..start + m.chunk_len(i)]));
    }
    let out = PathBuf::from(format!("{}.wpim", image.display()));
    fs::write(&out, m.encode()).map_err(|e| format!("{}: {e}", out.display()))?;
    Ok(m)
}

/// Deflate level of packed images (`.wpz`).
const PACK_LEVEL: u8 = 6;

/// Writes `<image>.wpz`, the packed (transport-compressed) form of `image`, the chunks of `first` first in that order
/// (`webpod_fs::image::pack_in_order`); returns its size and the bytes those chunks take in it.
pub(crate) fn write_pack(image: &Path, manifest: &Manifest, first: &[usize]) -> Result<(u64, u64)> {
    let mut f = io::BufReader::new(File::open(image).map_err(err(image))?);
    let pack = if first.is_empty() {
        webpod_fs::image::pack(&mut f, manifest, PACK_LEVEL)
    } else {
        webpod_fs::image::pack_in_order(&mut f, manifest, PACK_LEVEL, first)
    }
    .map_err(|e| e.to_string())?;
    let out = PathBuf::from(format!("{}.wpz", image.display()));
    fs::write(&out, &pack).map_err(err(&out))?;
    Ok((pack.len() as u64, index_bytes(&pack, manifest, first)))
}

/// The stored bytes of `chunks` (indexes, each distinct one counted once) in `<image>.wpz`, which `write_pack` wrote.
pub(crate) fn pack_bytes(image: &Path, manifest: &Manifest, chunks: &[usize]) -> Result<u64> {
    let path = PathBuf::from(format!("{}.wpz", image.display()));
    let mut index = vec![0u8; 48 + 16 * manifest.chunk_count()];
    File::open(&path)
        .and_then(|mut f| f.read_exact(&mut index))
        .map_err(err(&path))?;
    Ok(index_bytes(&index, manifest, chunks))
}

/// From a pack's index (16 bytes a chunk after a 48-byte header, its offset and stored length first).
fn index_bytes(pack: &[u8], manifest: &Manifest, chunks: &[usize]) -> u64 {
    let mut offsets = std::collections::HashSet::new();
    let mut bytes = 0u64;
    for &i in chunks.iter().filter(|&&i| i < manifest.chunk_count()) {
        let at = 48 + 16 * i;
        let offset = u64::from_le_bytes(pack[at..at + 8].try_into().expect("8 bytes"));
        let len = u32::from_le_bytes(pack[at + 8..at + 12].try_into().expect("4 bytes"));
        if len > 0 && offsets.insert(offset) {
            bytes += u64::from(len);
        }
    }
    bytes
}

fn err(p: &Path) -> impl FnOnce(io::Error) -> String + '_ {
    move |e| format!("{}: {e}", p.display())
}

/// Runs the whole build; returns the `build.json` summary.
pub fn build(o: &BuildOptions) -> Result<Value> {
    fs::create_dir_all(&o.out).map_err(err(&o.out))?;
    let image: Image = match &o.source {
        Source::Layout(p) => oci::from_layout(p, &o.platform)?,
        Source::DockerArchive(p) => {
            oci::from_docker_archive(p, &o.out.join(".docker-archive"), &o.platform)?
        }
        Source::Registry(r) => oci::from_registry(r, &o.cache, &o.platform, o.creds.clone())?,
    };
    let mut cfg = image_json(&image.config);
    set_env(&mut cfg, &o.env);
    let cfg_bytes = serde_json::to_vec_pretty(&cfg).map_err(|e| e.to_string())?;
    fs::write(o.out.join("image.json"), &cfg_bytes).map_err(err(&o.out))?;

    let epoch = std::env::var("SOURCE_DATE_EPOCH")
        .ok()
        .and_then(|v| v.parse().ok())
        .or_else(|| image.config["created"].as_str().and_then(parse_rfc3339))
        .unwrap_or(0)
        .max(0);
    let added = o
        .add
        .iter()
        .map(|d| dir_layer(d, epoch as u64))
        .collect::<Result<Vec<_>>>()?;

    let tar_path = o.out.join("root.tar");
    let tar_file = BufWriter::new(File::create(&tar_path).map_err(err(&tar_path))?);
    let layers = image.layers.clone();
    let mut open = |i: usize| -> io::Result<Box<dyn io::Read>> {
        match layers.get(i) {
            Some(p) => oci::open_layer(p),
            None => Ok(Box::new(io::Cursor::new(added[i - layers.len()].clone()))),
        }
    };
    let total = layers.len() + added.len();
    let (w, stats) = flatten(total, &mut open, &extras(&cfg_bytes), tar_file)
        .map_err(|e| format!("flatten: {e}"))?;
    w.into_inner()
        .map_err(|e| e.into_error().to_string())?
        .sync_all()
        .map_err(err(&tar_path))?;
    let _ = fs::remove_dir_all(o.out.join(".docker-archive"));

    let uuid = uuid_from(&image.config_digest);
    let erofs = o.out.join("root.erofs");
    let _ = fs::remove_file(&erofs);
    let mut cmd = Command::new(&o.mkfs);
    // SOURCE_DATE_EPOCH (not -T): fixes the build time and clamps only newer mtimes, so files
    // keep their own timestamps and the output stays reproducible.
    cmd.env("SOURCE_DATE_EPOCH", epoch.to_string())
        .arg(format!("-U{uuid}"))
        .arg("--tar=f")
        .arg("-Enoinline_data");
    if let Some(z) = &o.compress {
        cmd.arg(format!("-z{z}"));
    }
    cmd.arg(&erofs).arg(&tar_path);
    let res = cmd
        .output()
        .map_err(|e| format!("{}: {e} (install erofs-utils >= 1.7)", o.mkfs))?;
    if !res.status.success() {
        return Err(format!(
            "mkfs.erofs failed: {}",
            String::from_utf8_lossy(&res.stderr).trim()
        ));
    }
    // Whole 4 KiB blocks, so the disk size is a multiple of any sane block size.
    let f = fs::OpenOptions::new()
        .write(true)
        .open(&erofs)
        .map_err(err(&erofs))?;
    let len = f.metadata().map_err(err(&erofs))?.len();
    f.set_len(len.div_ceil(4096) * 4096).map_err(err(&erofs))?;
    drop(f);
    let manifest = write_manifest(&erofs, o.chunk_size)?;
    let (packed, _) = write_pack(&erofs, &manifest, &[])?;
    let path = cfg["env"].as_array().and_then(|env| {
        env.iter()
            .filter_map(|e| e.as_str()?.strip_prefix("PATH="))
            .next_back()
            .map(String::from)
    });
    let guest_path = match &path {
        Some(p) => Some(
            path_listing(
                io::BufReader::new(File::open(&tar_path).map_err(err(&tar_path))?),
                p,
            )
            .map_err(|e| format!("{}: {e}", tar_path.display()))?,
        ),
        None => None,
    };
    if !o.keep_tar {
        fs::remove_file(&tar_path).map_err(err(&tar_path))?;
    }

    let summary = json!({
        "source": o.source.describe(),
        "configDigest": image.config_digest,
        "platform": format!("{}/{}", o.platform.os, o.platform.arch),
        "layers": image.layers.len(),
        "added": o.add.iter().map(|d| d.display().to_string()).collect::<Vec<_>>(),
        "entries": stats.entries,
        "whiteouts": stats.whiteouts,
        "droppedLinks": stats.dropped_links,
        "epoch": epoch,
        "uuid": uuid,
        "rootSize": manifest.image_size(),
        "chunkSize": manifest.chunk_size(),
        "uniqueBytes": manifest.unique_bytes(),
        "packedBytes": packed,
        "compress": o.compress,
        "mkfs": mkfs_version(&[res.stdout.as_slice(), res.stderr.as_slice()].concat()),
        "webpodBuild": env!("CARGO_PKG_VERSION"),
    });
    let mut summary = summary;
    if !o.shares.is_empty() {
        summary["shares"] = json!(o.shares);
    }
    if let Some(g) = guest_path {
        summary["guestPath"] = g;
    }
    if let Some(t) = o
        .tools
        .as_ref()
        .filter(|t| t.as_array().is_some_and(|a| !a.is_empty()))
    {
        summary["tools"] = t.clone();
    }
    let mut f = File::create(o.out.join("build.json")).map_err(err(&o.out))?;
    f.write_all(&serde_json::to_vec_pretty(&summary).map_err(|e| e.to_string())?)
        .map_err(err(&o.out))?;
    Ok(summary)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc3339() {
        assert_eq!(parse_rfc3339("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(
            parse_rfc3339("2024-01-26T23:44:41.234567Z"),
            Some(1_706_312_681)
        );
        assert_eq!(
            parse_rfc3339("2024-01-27T00:44:41+01:00"),
            Some(1_706_312_681)
        );
        assert_eq!(parse_rfc3339("2000-02-29T12:00:00Z"), Some(951_825_600));
        assert_eq!(parse_rfc3339("yesterday"), None);
    }

    #[test]
    fn image_config_mapping() {
        let c = json!({"config": {"Env": ["PATH=/usr/bin", "LANG=C"], "WorkingDir": "/app", "User": "", "Cmd": ["node"], "Entrypoint": null}});
        assert_eq!(
            image_json(&c),
            json!({"env": ["PATH=/usr/bin", "LANG=C"], "workingDir": "/app", "cmd": ["node"]})
        );
        assert_eq!(image_json(&json!({})), json!({"env": []}));
    }

    #[test]
    fn env_over_the_image_config() {
        let mut c = json!({"env": ["PATH=/usr/bin", "LANG=C"]});
        set_env(
            &mut c,
            &[
                ("PATH".into(), "/root/.webpod/bin:/usr/bin".into()),
                ("X".into(), "a=b".into()),
            ],
        );
        assert_eq!(
            c,
            json!({"env": ["PATH=/root/.webpod/bin:/usr/bin", "LANG=C", "X=a=b"]})
        );
    }

    #[test]
    fn tools_lists() {
        let ok = json!([{"name": "@webpodjs/tool-git", "version": "2.52.0-wp.1", "integrity": "sha512-x", "commands": ["git"]}]);
        assert!(check_tools(&ok).is_ok());
        assert!(check_tools(&json!({})).is_err());
        assert!(
            check_tools(
                &json!([{"name": "a", "version": "1", "integrity": "sha1-x", "commands": ["a"]}])
            )
            .is_err()
        );
        assert!(
            check_tools(
                &json!([{"name": "a", "version": "1", "integrity": "sha512-x", "commands": ["A"]}])
            )
            .is_err()
        );
        assert!(
            check_tools(
                &json!([{"name": "a", "version": "1", "integrity": "sha512-x", "commands": []}])
            )
            .is_err()
        );
        assert!(
            check_tools(&json!([{"name": "a", "integrity": "sha512-x", "commands": ["a"]}]))
                .is_err()
        );
    }

    #[test]
    fn dir_layers_are_sorted_and_owned_by_root() {
        let d = std::env::temp_dir().join(format!("webpod-dir-layer-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("usr/local/bin")).unwrap();
        fs::write(d.join("usr/local/bin/b"), "b").unwrap();
        fs::write(d.join("a"), "a").unwrap();
        std::os::unix::fs::symlink("../lib/x.js", d.join("usr/local/bin/pnpm")).unwrap();
        let layer = dir_layer(&d, 42).unwrap();
        let mut ar = tar::Archive::new(io::Cursor::new(layer.clone()));
        let got: Vec<(String, u64, u64)> = ar
            .entries()
            .unwrap()
            .map(|e| {
                let e = e.unwrap();
                (
                    e.path().unwrap().display().to_string(),
                    e.header().uid().unwrap(),
                    e.header().mtime().unwrap(),
                )
            })
            .collect();
        let names: Vec<&str> = got.iter().map(|g| g.0.as_str()).collect();
        assert_eq!(
            names,
            [
                "a",
                "usr",
                "usr/local",
                "usr/local/bin",
                "usr/local/bin/b",
                "usr/local/bin/pnpm"
            ]
        );
        assert!(got.iter().all(|g| g.1 == 0 && g.2 == 42));
        assert_eq!(dir_layer(&d, 42).unwrap(), layer, "deterministic");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn path_listing_names_each_directory_of_path() {
        let mut b = tar::Builder::new(Vec::new());
        let mut add = |path: &str, kind: tar::EntryType, link: Option<&str>| {
            let mut h = tar::Header::new_ustar();
            h.set_entry_type(kind);
            h.set_size(0);
            h.set_mode(0o755);
            if let Some(l) = link {
                h.set_link_name(l).unwrap();
            }
            b.append_data(&mut h, path, io::empty()).unwrap();
        };
        add("./usr", tar::EntryType::Directory, None);
        add("./usr/bin", tar::EntryType::Directory, None);
        add("./usr/bin/git", tar::EntryType::Regular, None);
        add(
            "./usr/bin/awk",
            tar::EntryType::Symlink,
            Some("/bin/busybox"),
        );
        add("bin", tar::EntryType::Symlink, Some("usr/bin"));
        add("usr/local/bin/node", tar::EntryType::Regular, None);
        add("usr/local/bin/sub/x", tar::EntryType::Regular, None);
        add("lib64", tar::EntryType::Symlink, Some("../../lib64"));
        let tar = b.into_inner().unwrap();
        let got = path_listing(
            io::Cursor::new(tar),
            "/usr/local/sbin:/root/.webpod/bin:/usr/local/bin:/usr/bin:/bin/:relative:/usr/bin:/lib64",
        )
        .unwrap();
        assert_eq!(
            got,
            json!({
                "/usr/local/sbin": [],
                "/root/.webpod/bin": [],
                "/usr/local/bin": ["node", "sub"],
                "/usr/bin": ["awk", "git"],
                "/bin": ["awk", "git"],
                "/lib64": [],
            })
        );
        assert_eq!(abs_path("/usr", "../x/./y"), "/x/y");
        assert_eq!(abs_path("/a", "/b//c/"), "/b/c");
    }

    #[test]
    fn uuid_is_stable() {
        assert_eq!(uuid_from("sha256:x"), uuid_from("sha256:x"));
        assert_eq!(uuid_from("sha256:x").len(), 36);
    }
}
