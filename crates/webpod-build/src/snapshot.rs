//! `webpod-build snapshot`: a boot snapshot ("booted, agent ready") of an image, made with
//! native QEMU (docs/design/snapshot.md, route (c) and section 4).
//!
//! RAM sits on a shared file backend (`memory-backend-file,share=on`) and the migration runs
//! with `x-ignore-shared`, so the migration file only holds device and CPU state and the RAM
//! image is the backing file itself, exactly what the browser engine exposes as a region of its
//! memory. The result is self-checked by resuming it in a fresh QEMU.

use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use webpod_fs::image::Manifest;

use crate::oci::Result;

pub struct SnapshotOptions {
    /// Output of `webpod-build build` (root.erofs + root.erofs.wpim); the snapshot goes to
    /// `<image>/boot/`.
    pub image: PathBuf,
    /// Engine guest files: `bzImage`, `initramfs.cpio.gz` (from the engine build).
    pub engine: PathBuf,
    pub qemu: String,
    pub ram_mib: u64,
    pub cpus: u32,
    pub data_mib: u64,
    pub cmdline: String,
    pub chunk_size: u32,
    pub timeout: Duration,
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn sha256_files(paths: &[&Path]) -> Result<String> {
    let mut h = Sha256::new();
    for p in paths {
        let mut f = File::open(p).map_err(|e| format!("{}: {e}", p.display()))?;
        std::io::copy(&mut f, &mut h).map_err(|e| e.to_string())?;
    }
    Ok(hex(&h.finalize()))
}

struct Machine<'a> {
    o: &'a SnapshotOptions,
    work: PathBuf,
}

impl Machine<'_> {
    /// Device arguments; their text is part of the binding (`devices`).
    fn devices(&self, data: &Path) -> Vec<String> {
        let root = self.o.image.join("root.erofs");
        vec![
            "-drive".into(),
            format!(
                "file={},if=none,id=root,format=raw,readonly=on",
                root.display()
            ),
            "-device".into(),
            "virtio-blk-pci,drive=root,serial=webpod-root".into(),
            "-drive".into(),
            format!("file={},if=none,id=data,format=raw", data.display()),
            "-device".into(),
            "virtio-blk-pci,drive=data,serial=webpod-data".into(),
            "-device".into(),
            "virtio-serial-pci".into(),
            "-chardev".into(),
            format!(
                "socket,id=con,path={},server=on,wait=off",
                self.sock("con").display()
            ),
            "-device".into(),
            "virtconsole,chardev=con".into(),
            "-chardev".into(),
            format!(
                "socket,id=agent,path={},server=on,wait=off",
                self.sock("agent").display()
            ),
            "-device".into(),
            "virtserialport,chardev=agent,name=org.webpod.agent".into(),
        ]
    }

    /// The device layout without host paths, for the binding hash.
    fn device_layout() -> &'static str {
        "virtio-blk-pci serial=webpod-root ro; virtio-blk-pci serial=webpod-data; virtio-serial-pci: \
         virtconsole, virtserialport name=org.webpod.agent"
    }

    fn sock(&self, name: &str) -> PathBuf {
        self.work.join(format!("{name}.sock"))
    }

    fn start(&self, ram_file: &Path, data: &Path, incoming: bool) -> Result<Child> {
        for s in ["con", "agent", "qmp"] {
            let _ = fs::remove_file(self.sock(s));
        }
        let o = self.o;
        let mut cmd = Command::new(&o.qemu);
        cmd.args([
            "-M",
            "pc",
            "-accel",
            "tcg",
            "-cpu",
            "qemu64",
            "-nodefaults",
            "-display",
            "none",
        ])
        .args([
            "-smp",
            &o.cpus.to_string(),
            "-m",
            &format!("{}M", o.ram_mib),
        ])
        .arg("-object")
        .arg(format!(
            "memory-backend-file,id=ram0,size={}M,mem-path={},share=on",
            o.ram_mib,
            ram_file.display()
        ))
        .args(["-machine", "memory-backend=ram0"])
        .arg("-kernel")
        .arg(o.engine.join("bzImage"))
        .arg("-initrd")
        .arg(o.engine.join("initramfs.cpio.gz"))
        .args(["-append", &o.cmdline])
        .args(self.devices(data))
        .arg("-qmp")
        .arg(format!(
            "unix:{},server=on,wait=off",
            self.sock("qmp").display()
        ));
        if incoming {
            cmd.args(["-incoming", "defer"]);
        }
        let child = cmd
            .stdout(Stdio::null())
            .stderr(
                File::create(self.work.join(if incoming {
                    "qemu-resume.log"
                } else {
                    "qemu.log"
                }))
                .map_err(|e| e.to_string())?,
            )
            .spawn()
            .map_err(|e| format!("{}: {e}", o.qemu))?;
        let t = Instant::now();
        while !["con", "agent", "qmp"]
            .iter()
            .all(|s| self.sock(s).exists())
        {
            if t.elapsed() > Duration::from_secs(10) {
                return Err("QEMU did not create its sockets".into());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok(child)
    }
}

struct Qmp {
    r: BufReader<UnixStream>,
    w: UnixStream,
}

impl Qmp {
    fn connect(path: &Path) -> Result<Self> {
        let s = UnixStream::connect(path).map_err(|e| format!("qmp: {e}"))?;
        let mut q = Qmp {
            r: BufReader::new(s.try_clone().map_err(|e| e.to_string())?),
            w: s,
        };
        q.line()?; // greeting
        q.cmd("qmp_capabilities", json!({}))?;
        Ok(q)
    }

    fn line(&mut self) -> Result<Value> {
        let mut l = String::new();
        self.r.read_line(&mut l).map_err(|e| format!("qmp: {e}"))?;
        serde_json::from_str(&l).map_err(|e| format!("qmp: {e}: {l}"))
    }

    fn cmd(&mut self, name: &str, args: Value) -> Result<Value> {
        writeln!(self.w, "{}", json!({ "execute": name, "arguments": args }))
            .map_err(|e| e.to_string())?;
        loop {
            let v = self.line()?;
            if let Some(e) = v.get("error") {
                return Err(format!("qmp {name}: {e}"));
            }
            if let Some(r) = v.get("return") {
                return Ok(r.clone());
            }
        }
    }

    fn wait_status(
        &mut self,
        cmd: &str,
        key: &str,
        done: &[&str],
        timeout: Duration,
    ) -> Result<String> {
        let t = Instant::now();
        loop {
            let s = self.cmd(cmd, json!({}))?[key]
                .as_str()
                .unwrap_or_default()
                .to_string();
            if done.contains(&s.as_str()) {
                return Ok(s);
            }
            if t.elapsed() > timeout {
                return Err(format!("{cmd}: still {s}"));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

/// The guest console (hvc0, a shell started by the pod init).
struct Console(UnixStream);

impl Console {
    fn connect(path: &Path) -> Result<Self> {
        let s = UnixStream::connect(path).map_err(|e| format!("console: {e}"))?;
        s.set_read_timeout(Some(Duration::from_millis(200)))
            .map_err(|e| e.to_string())?;
        Ok(Console(s))
    }

    /// Runs `line` until the shell answers; the marker is computed by the shell, so the tty
    /// echo of the typed command never matches.
    fn run(&mut self, line: &str, timeout: Duration) -> Result<String> {
        let n = line.len() % 900 + 100;
        let expect = format!("WPDONE{n}Z");
        let cmd = format!("{line}; echo WPDONE$(({} + 1))Z\n", n - 1);
        let t = Instant::now();
        let mut out = Vec::new();
        while t.elapsed() < timeout {
            self.0
                .write_all(cmd.as_bytes())
                .map_err(|e| e.to_string())?;
            let resend = Instant::now();
            while resend.elapsed() < Duration::from_secs(3) {
                let mut buf = [0u8; 4096];
                match self.0.read(&mut buf) {
                    Ok(n) if n > 0 => out.extend_from_slice(&buf[..n]),
                    _ => {}
                }
                let text = String::from_utf8_lossy(&out);
                if text.contains(&expect) {
                    return Ok(text.into_owned());
                }
            }
        }
        Err(format!("console: no answer to {line:?}"))
    }
}

/// Waits for the agent's `Hello` frame (`u32 len`, tag 0x81) on its port.
fn wait_agent(path: &Path, timeout: Duration) -> Result<Duration> {
    let t = Instant::now();
    let mut s = UnixStream::connect(path).map_err(|e| format!("agent: {e}"))?;
    s.set_read_timeout(Some(timeout))
        .map_err(|e| e.to_string())?;
    let mut head = [0u8; 5];
    s.read_exact(&mut head)
        .map_err(|e| format!("agent: no Hello within {timeout:?}: {e}"))?;
    if head[4] != 0x81 {
        return Err(format!(
            "agent: unexpected first message tag {:#x}",
            head[4]
        ));
    }
    Ok(t.elapsed())
}

/// Copies the non-zero 4 KiB pages of `src` into a sparse file `dst` of the same size.
fn sparse_copy(src: &Path, dst: &Path) -> Result<u64> {
    let mut i = File::open(src).map_err(|e| format!("{}: {e}", src.display()))?;
    let size = i.metadata().map_err(|e| e.to_string())?.len();
    let mut o = File::create(dst).map_err(|e| format!("{}: {e}", dst.display()))?;
    o.set_len(size).map_err(|e| e.to_string())?;
    let mut page = vec![0u8; 4096];
    let mut nonzero = 0;
    let mut off = 0;
    while off < size {
        let n = ((size - off) as usize).min(4096);
        i.read_exact(&mut page[..n]).map_err(|e| e.to_string())?;
        if page[..n].iter().any(|&b| b != 0) {
            o.seek(SeekFrom::Start(off)).map_err(|e| e.to_string())?;
            o.write_all(&page[..n]).map_err(|e| e.to_string())?;
            nonzero += n as u64;
        }
        off += n as u64;
    }
    Ok(nonzero)
}

/// `qemu-8.2.2` from "QEMU emulator version 8.2.2 (...)" (binding values have no spaces).
fn qemu_version(qemu: &str) -> String {
    let out = Command::new(qemu)
        .arg("--version")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let v = out
        .split_whitespace()
        .skip_while(|w| *w != "version")
        .nth(1)
        .unwrap_or("unknown");
    format!("qemu-{v}")
}

/// Boots, waits for the agent, quiesces, saves, self-checks; writes `<image>/boot/`.
pub fn snapshot(o: &SnapshotOptions) -> Result<Value> {
    let boot = o.image.join("boot");
    fs::create_dir_all(&boot).map_err(|e| format!("{}: {e}", boot.display()))?;
    let work = std::env::temp_dir().join(format!("webpod-snapshot-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let m = Machine {
        o,
        work: work.clone(),
    };
    let shm = if Path::new("/dev/shm").is_dir() {
        PathBuf::from("/dev/shm")
    } else {
        work.clone()
    };
    let ram_a = shm.join(format!("webpod-ram-{}-a", std::process::id()));
    let ram_b = shm.join(format!("webpod-ram-{}-b", std::process::id()));
    let data = boot.join("data.img");
    File::create(&data)
        .and_then(|f| f.set_len(o.data_mib << 20))
        .map_err(|e| format!("{}: {e}", data.display()))?;

    let t0 = Instant::now();
    let mut qa = m.start(&ram_a, &data, false)?;
    let result = (|| -> Result<Value> {
        let ready = wait_agent(&m.sock("agent"), o.timeout)?;
        let mut con = Console::connect(&m.sock("con"))?;
        con.run(
            "sync; echo 3 > /proc/sys/vm/drop_caches",
            Duration::from_secs(30),
        )?;
        let mut qmp = Qmp::connect(&m.sock("qmp"))?;
        qmp.cmd("stop", json!({}))?;
        qmp.cmd(
            "migrate-set-capabilities",
            json!({ "capabilities": [{ "capability": "x-ignore-shared", "state": true }] }),
        )?;
        let dev = boot.join("devstate.bin");
        let _ = fs::remove_file(&dev);
        qmp.cmd(
            "migrate",
            json!({ "uri": format!("file:{}", dev.display()) }),
        )?;
        let st = qmp.wait_status(
            "query-migrate",
            "status",
            &["completed", "failed"],
            Duration::from_secs(60),
        )?;
        if st != "completed" {
            return Err(format!("migration {st}"));
        }
        let _ = qmp.cmd("quit", json!({}));
        Ok(
            json!({ "agentReadyMs": ready.as_millis() as u64, "bootMs": t0.elapsed().as_millis() as u64 }),
        )
    })();
    let _ = qa.wait();
    let timing = result?;
    let ram = boot.join("ram.img");
    let nonzero = sparse_copy(&ram_a, &ram)?;
    let _ = fs::remove_file(&ram_a);

    // Self-check: resume from the artefacts in a fresh QEMU, on copies of the RAM and data disk.
    let t1 = Instant::now();
    sparse_copy(&ram, &ram_b)?;
    let data_check = work.join("data-check.img");
    sparse_copy(&data, &data_check)?;
    let mut qb = m.start(&ram_b, &data_check, true)?;
    let check = (|| -> Result<u64> {
        let mut qmp = Qmp::connect(&m.sock("qmp"))?;
        qmp.cmd(
            "migrate-set-capabilities",
            json!({ "capabilities": [{ "capability": "x-ignore-shared", "state": true }] }),
        )?;
        let dev = boot.join("devstate.bin");
        qmp.cmd(
            "migrate-incoming",
            json!({ "uri": format!("file:{}", dev.display()) }),
        )?;
        qmp.wait_status(
            "query-status",
            "status",
            &["paused", "running"],
            Duration::from_secs(30),
        )?;
        qmp.cmd("cont", json!({}))?;
        let mut con = Console::connect(&m.sock("con"))?;
        let out = con.run(
            "cat /etc/webpod/image.json >/dev/null && mount | grep -c ' on / type overlay'",
            Duration::from_secs(30),
        )?;
        let _ = qmp.cmd("quit", json!({}));
        if !out.contains("\n1") {
            return Err("resumed guest does not see its overlay root".into());
        }
        Ok(t1.elapsed().as_millis() as u64)
    })();
    let _ = qb.kill();
    let _ = qb.wait();
    let _ = fs::remove_file(&ram_b);
    let resume_ms = check?;

    let ram_m = crate::build::write_manifest(&ram, o.chunk_size)?;
    let data_m = crate::build::write_manifest(&data, o.chunk_size)?;
    let root_m =
        Manifest::decode(&fs::read(o.image.join("root.erofs.wpim")).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    let dev_bytes = fs::read(boot.join("devstate.bin")).map_err(|e| e.to_string())?;
    let header = json!({
        "kind": "boot",
        "binding": {
            "engine": format!("native:{}", qemu_version(&o.qemu)),
            "machine": "pc,tcg,qemu64",
            "cpus": o.cpus.to_string(),
            "ram": (o.ram_mib << 20).to_string(),
            "devices": hex(&Sha256::digest(Machine::device_layout())),
            "kernel": sha256_files(&[&o.engine.join("bzImage"), &o.engine.join("initramfs.cpio.gz")])?,
            "cmdline": o.cmdline.replace(' ', "+"),
            "image": root_m.id(),
        },
        "ram": { "file": "ram.img", "manifest": ram_m.id(), "size": ram_m.image_size(), "nonZeroBytes": nonzero, "uniqueBytes": ram_m.unique_bytes() },
        "data": { "file": "data.img", "manifest": data_m.id(), "size": data_m.image_size(), "uniqueBytes": data_m.unique_bytes() },
        "devstate": { "file": "devstate.bin", "sha256": hex(&Sha256::digest(&dev_bytes)), "size": dev_bytes.len() },
        "timing": { "agentReadyMs": timing["agentReadyMs"], "bootMs": timing["bootMs"], "nativeResumeCheckMs": resume_ms },
    });
    fs::write(
        boot.join("boot.json"),
        serde_json::to_vec_pretty(&header).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let _ = fs::remove_dir_all(&work);
    Ok(header)
}
