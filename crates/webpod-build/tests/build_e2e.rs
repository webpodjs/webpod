//! End-to-end: synthetic two-layer OCI layout -> `webpod-build build` -> EROFS, checked with
//! `fsck.erofs --extract`. Skipped (with a note) when erofs-utils is not installed.

use std::fs;
use std::io::Write;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

use sha2::{Digest, Sha256};

fn have(tool: &str) -> bool {
    Command::new("sh")
        .arg("-c")
        .arg(format!("command -v {tool}"))
        .output()
        .is_ok_and(|o| o.status.success())
}

fn tmpdir(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("webpod-build-test-{name}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn digest(data: &[u8]) -> String {
    let h = Sha256::digest(data);
    format!(
        "sha256:{}",
        h.iter().map(|b| format!("{b:02x}")).collect::<String>()
    )
}

/// Adds a blob to the layout, returning its descriptor.
fn blob(dir: &Path, media: &str, data: &[u8]) -> serde_json::Value {
    let d = digest(data);
    fs::write(dir.join("blobs/sha256").join(&d[7..]), data).unwrap();
    serde_json::json!({ "mediaType": media, "digest": d, "size": data.len() })
}

struct Layer(tar::Builder<Vec<u8>>);

impl Layer {
    fn new() -> Self {
        Layer(tar::Builder::new(Vec::new()))
    }
    fn entry(
        mut self,
        path: &str,
        t: tar::EntryType,
        mode: u32,
        uid: u64,
        data: &[u8],
        link: Option<&str>,
    ) -> Self {
        let mut h = tar::Header::new_gnu();
        h.set_entry_type(t);
        h.set_mode(mode);
        h.set_uid(uid);
        h.set_gid(uid);
        h.set_mtime(1_600_000_000);
        h.set_size(data.len() as u64);
        match link {
            Some(l) => self.0.append_link(&mut h, path, l).unwrap(),
            None => self.0.append_data(&mut h, path, data).unwrap(),
        }
        self
    }
    fn file(self, path: &str, data: &str) -> Self {
        self.entry(
            path,
            tar::EntryType::Regular,
            0o644,
            0,
            data.as_bytes(),
            None,
        )
    }
    fn dir(self, path: &str) -> Self {
        self.entry(path, tar::EntryType::Directory, 0o755, 0, b"", None)
    }
    /// A file with a PAX xattr record.
    fn xattr_file(mut self, path: &str, key: &str, value: &str) -> Self {
        let rec = format!(" SCHILY.xattr.{key}={value}\n");
        let rec = format!(
            "{}{rec}",
            rec.len() + 2 + if rec.len() + 2 >= 100 { 1 } else { 0 }
        );
        let mut x = tar::Header::new_ustar();
        x.set_entry_type(tar::EntryType::XHeader);
        x.set_size(rec.len() as u64);
        x.set_path("PaxHeader").unwrap();
        x.set_cksum();
        self.0.append(&x, rec.as_bytes()).unwrap();
        self.file(path, "with xattr")
    }
    fn done(self) -> Vec<u8> {
        self.0.into_inner().unwrap()
    }
}

fn layout(dir: &Path) {
    fs::create_dir_all(dir.join("blobs/sha256")).unwrap();
    fs::write(dir.join("oci-layout"), r#"{"imageLayoutVersion":"1.0.0"}"#).unwrap();
    let base = Layer::new()
        .dir("./")
        .dir("bin")
        .entry(
            "bin/tool",
            tar::EntryType::Regular,
            0o4755,
            0,
            b"#!/bin/sh\n",
            None,
        )
        .entry(
            "bin/alias",
            tar::EntryType::Link,
            0o755,
            0,
            b"",
            Some("bin/tool"),
        )
        .entry(
            "bin/sh",
            tar::EntryType::Symlink,
            0o777,
            0,
            b"",
            Some("tool"),
        )
        .dir("etc")
        .file("etc/keep", "keep")
        .file("etc/gone", "gone")
        .dir("cache")
        .file("cache/old", "old")
        .dir("home")
        .entry(
            "home/user",
            tar::EntryType::Directory,
            0o700,
            1000,
            b"",
            None,
        )
        .done();
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&base).unwrap();
    let base_gz = gz.finish().unwrap();
    let top = Layer::new()
        .file("etc/.wh.gone", "")
        .dir("cache")
        .file("cache/.wh..wh..opq", "")
        .file("cache/new", "new")
        .file("etc/keep", "updated")
        .xattr_file("etc/cap", "user.webpod", "yes")
        .done();
    let config = serde_json::json!({
        "architecture": "amd64", "os": "linux", "created": "2024-03-01T00:00:00Z",
        "config": { "Env": ["PATH=/bin", "A=1"], "Cmd": ["/bin/sh"], "WorkingDir": "/home/user", "User": "1000:1000" },
        "rootfs": { "type": "layers", "diff_ids": [digest(&base), digest(&top)] }
    });
    let cfg = blob(
        dir,
        "application/vnd.oci.image.config.v1+json",
        config.to_string().as_bytes(),
    );
    let l1 = blob(dir, "application/vnd.oci.image.layer.v1.tar+gzip", &base_gz);
    let l2 = blob(dir, "application/vnd.oci.image.layer.v1.tar", &top);
    let manifest = serde_json::json!({ "schemaVersion": 2, "mediaType": "application/vnd.oci.image.manifest.v1+json", "config": cfg, "layers": [l1, l2] });
    let m = blob(
        dir,
        "application/vnd.oci.image.manifest.v1+json",
        manifest.to_string().as_bytes(),
    );
    let mut m = m;
    m["platform"] = serde_json::json!({ "os": "linux", "architecture": "amd64" });
    let index = serde_json::json!({ "schemaVersion": 2, "manifests": [m] });
    fs::write(dir.join("index.json"), index.to_string()).unwrap();
}

fn build(src: &Path, out: &Path) -> serde_json::Value {
    let o = Command::new(env!("CARGO_BIN_EXE_webpod-build"))
        .args(["build", &format!("oci:{}", src.display()), "-o"])
        .arg(out)
        .output()
        .unwrap();
    assert!(
        o.status.success(),
        "build failed: {}",
        String::from_utf8_lossy(&o.stderr)
    );
    serde_json::from_slice(&o.stdout).unwrap()
}

#[test]
fn oci_layout_to_erofs() {
    if !have("mkfs.erofs") || !have("fsck.erofs") {
        eprintln!("skipping: erofs-utils not installed");
        return;
    }
    let work = tmpdir("e2e");
    let src = work.join("layout");
    layout(&src);
    let summary = build(&src, &work.join("out"));
    assert_eq!(
        (summary["layers"].as_u64(), summary["whiteouts"].as_u64()),
        (Some(2), Some(2))
    );
    assert_eq!(summary["epoch"].as_i64(), Some(1_709_251_200));

    let root = work.join("x");
    let o = Command::new("fsck.erofs")
        .arg(format!("--extract={}", root.display()))
        .arg(work.join("out/root.erofs"))
        .output()
        .unwrap();
    assert!(
        o.status.success(),
        "fsck: {}",
        String::from_utf8_lossy(&o.stderr)
    );
    let read = |p: &str| fs::read_to_string(root.join(p)).unwrap();
    let meta = |p: &str| fs::symlink_metadata(root.join(p)).unwrap();

    assert_eq!(meta("").permissions().mode() & 0o7777, 0o755);
    assert_eq!(read("etc/keep"), "updated");
    assert!(!root.join("etc/gone").exists(), "whiteout applied");
    assert!(!root.join("cache/old").exists(), "opaque dir applied");
    assert_eq!(read("cache/new"), "new");
    assert_eq!(
        fs::read_link(root.join("bin/sh")).unwrap(),
        Path::new("tool")
    );
    assert_eq!(read("bin/alias"), "#!/bin/sh\n");
    // Owners from the image's inode (fsck.erofs --extract can only chown as root).
    let dump = Command::new("dump.erofs")
        .arg("--path=/home/user")
        .arg(work.join("out/root.erofs"))
        .output()
        .unwrap();
    assert!(
        String::from_utf8_lossy(&dump.stdout).contains("Uid: 1000   Gid: 1000"),
        "{}",
        String::from_utf8_lossy(&dump.stdout)
    );
    assert_eq!(meta("home/user").permissions().mode() & 0o7777, 0o700);
    assert_eq!(
        meta("etc/keep").mtime(),
        1_600_000_000,
        "file mtimes are kept"
    );
    assert!(meta(".webpod").is_dir() && meta("usr/local/share/ca-certificates").is_dir());
    let cfg: serde_json::Value = serde_json::from_str(&read("etc/webpod/image.json")).unwrap();
    assert_eq!(
        cfg,
        serde_json::json!({ "env": ["PATH=/bin", "A=1"], "cmd": ["/bin/sh"], "workingDir": "/home/user", "user": "1000:1000" })
    );
    // Hard links share one inode in the image (the extractor may copy them).
    let dump = Command::new("dump.erofs")
        .arg("--path=/bin/alias")
        .arg(work.join("out/root.erofs"))
        .output()
        .unwrap();
    assert!(
        String::from_utf8_lossy(&dump.stdout).contains("Links: 2"),
        "{}",
        String::from_utf8_lossy(&dump.stdout)
    );
    // setuid survives (fsck.erofs --extract drops it, so look through erofsfuse when possible).
    if have("erofsfuse") && Path::new("/dev/fuse").exists() {
        let mnt = work.join("mnt");
        fs::create_dir_all(&mnt).unwrap();
        let mut child = Command::new("erofsfuse")
            .arg("-f")
            .arg(work.join("out/root.erofs"))
            .arg(&mnt)
            .spawn()
            .unwrap();
        let mut mode = 0;
        for _ in 0..50 {
            if let Ok(m) = fs::metadata(mnt.join("bin/tool")) {
                mode = m.permissions().mode() & 0o7777;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(100));
        }
        // xattrs too (also dropped by the extractor).
        if have("python3") {
            let o = Command::new("python3")
                .args([
                    "-c",
                    "import os,sys; print(os.getxattr(sys.argv[1], 'user.webpod').decode())",
                ])
                .arg(mnt.join("etc/cap"))
                .output()
                .unwrap();
            assert_eq!(
                String::from_utf8_lossy(&o.stdout).trim(),
                "yes",
                "xattr: {}",
                String::from_utf8_lossy(&o.stderr)
            );
        }
        let _ = Command::new("umount").arg(&mnt).status();
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(mode, 0o4755, "setuid bit");
    }

    // The image is a whole number of 4 KiB blocks and has a manifest.
    let len = fs::metadata(work.join("out/root.erofs")).unwrap().len();
    assert_eq!(len % 4096, 0);
    assert!(work.join("out/root.erofs.wpim").exists());

    // Reproducible: a second build is byte-identical.
    build(&src, &work.join("out2"));
    for f in ["root.erofs", "root.erofs.wpim", "image.json"] {
        assert_eq!(
            fs::read(work.join("out").join(f)).unwrap(),
            fs::read(work.join("out2").join(f)).unwrap(),
            "{f} differs"
        );
    }
    let _ = fs::remove_dir_all(&work);
}
