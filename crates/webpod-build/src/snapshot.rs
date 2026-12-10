//! `webpod-build snapshot`: a boot snapshot of an image, made with native QEMU for the browser engine
//! (docs/design/snapshot.md, route (c) and section 4): the guest booted and held by the initramfs before the pod's data
//! disk (its hold: `pre-root` on the console), so that every pod resumes it, whatever its disk holds.
//!
//! The QEMU command line is the engine's own (`buildArgs` of its `engine-worker.js`, run with
//! node, for the pod's default device table) with only the backends swapped for native ones:
//! ring chardevs become unix sockets, ring block devices files, the shared RAM backend a shared
//! file. Firmware, kernel and initramfs come from the engine's packaged files. The migration runs
//! with `x-ignore-shared`, so the migration file only holds device and CPU state and the RAM
//! image is the backing file itself, exactly what the engine exposes as a region of its memory.
//! The result is self-checked by resuming it in a fresh QEMU; the same files resume in the wasm
//! engine.

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use webpod_fs::image::Manifest;

use crate::oci::Result;

pub struct SnapshotOptions {
    /// Output of `webpod-build build` (root.erofs + root.erofs.wpim); the snapshot goes to
    /// `<image>/boot/`.
    pub image: PathBuf,
    /// The engine build (its dist directory: engine-manifest.json, engine-worker.js and the
    /// packaged guest files).
    pub engine: PathBuf,
    pub qemu: String,
    pub node: String,
    pub ram_mib: u64,
    pub cpus: u32,
    pub data_mib: u64,
    /// Kernel arguments appended to the engine's default command line (`kernelCmdline`).
    pub cmdline: String,
    /// Include the NIC, as a pod with guest networking has (bootPod's default).
    pub net: bool,
    /// Run in the image before the snapshot (e.g. `node -e 0`; the initramfs runs it in a throwaway overlay of the
    /// root disk), whose page cache it keeps: what it read is in the snapshot's RAM instead of fetched on first use
    /// after a resume.
    pub warmup: Option<String>,
    /// The data disk's chunks; the RAM's are the engine's lazy RAM chunks (`ram_chunk_size`).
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

/// The engine build a snapshot is made for.
struct Engine {
    dir: PathBuf,
    manifest: Value,
    /// The engine's `/pack` files (firmware, option ROMs, kernel, initramfs), extracted.
    pack: PathBuf,
}

/// Prints `buildArgs(boot).args` of the engine module given as argv[1]. argv is cleared before
/// the import: qemu-args.js runs its own CLI when argv[1] names it.
const ARGS_JS: &str = r#"import { pathToFileURL } from "node:url";
globalThis.self ??= { postMessage() {} };
const [, module, boot] = process.argv;
process.argv.length = 1;
const { buildArgs } = await import(pathToFileURL(module).href);
process.stdout.write(JSON.stringify(buildArgs(JSON.parse(boot)).args));"#;

impl Engine {
    fn open(dir: &Path, work: &Path) -> Result<Self> {
        let path = dir.join("engine-manifest.json");
        let manifest: Value = serde_json::from_slice(
            &fs::read(&path).map_err(|e| format!("{}: {e}", path.display()))?,
        )
        .map_err(|e| format!("{}: {e}", path.display()))?;
        let file = |k: &str, def: &str| dir.join(manifest[k].as_str().unwrap_or(def));
        let pack = work.join("pack");
        extract_pack(
            &file("dataLoader", "webpod-guest-load.js"),
            &file("data", "webpod-guest.data"),
            &pack,
        )?;
        Ok(Engine {
            dir: dir.to_path_buf(),
            manifest,
            pack,
        })
    }

    /// sha256 (hex) of the engine file behind `what`: `"wasm"`, or the `-kernel` / `-initrd` of
    /// `args` (in the engine's `/pack`), for binding values the manifest does not carry.
    fn hash(&self, what: &str, args: &[String]) -> Result<String> {
        let path = if what == "wasm" {
            self.dir.join(
                self.manifest["wasm"]
                    .as_str()
                    .unwrap_or("qemu-system-x86_64.wasm"),
            )
        } else {
            let v = args
                .iter()
                .position(|a| a == what)
                .and_then(|i| args.get(i + 1))
                .ok_or_else(|| format!("engine args: no {what}"))?;
            v.strip_prefix("/pack/")
                .map(|f| self.pack.join(f))
                .ok_or_else(|| format!("engine args: {what} {v} is not in /pack"))?
        };
        sha256_files(&[&path])
    }

    /// The engine's QEMU arguments for `boot` (a host `boot` message).
    fn args(&self, node: &str, boot: &Value) -> Result<Vec<String>> {
        let module = ["qemu-args.js", "engine-args.js", "engine-worker.js"]
            .map(|f| self.dir.join(f))
            .into_iter()
            .find(|p| p.exists())
            .ok_or("engine: no qemu-args.js, engine-args.js or engine-worker.js")?;
        let out = Command::new(node)
            .args(["--input-type=module", "-e", ARGS_JS])
            .arg(&module)
            .arg(boot.to_string())
            .output()
            .map_err(|e| format!("{node}: {e}"))?;
        if !out.status.success() {
            return Err(format!(
                "engine buildArgs: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ));
        }
        serde_json::from_slice(&out.stdout).map_err(|e| format!("engine buildArgs: {e}"))
    }
}

/// Extracts the `/pack/` files of an emscripten file-packager bundle (`data` + its loader's
/// `"files": [{ filename, start, end }]` table) into `out`.
fn extract_pack(loader: &Path, data: &Path, out: &Path) -> Result<()> {
    let js = fs::read_to_string(loader).map_err(|e| format!("{}: {e}", loader.display()))?;
    let table = js
        .find("\"files\"")
        .and_then(|i| {
            let start = i + js[i..].find('[')?;
            Some(&js[start..=start + js[start..].find(']')?])
        })
        .ok_or_else(|| format!("{}: no file table", loader.display()))?;
    let files: Vec<Value> = serde_json::from_str(table).map_err(|e| e.to_string())?;
    let blob = fs::read(data).map_err(|e| format!("{}: {e}", data.display()))?;
    fs::create_dir_all(out).map_err(|e| e.to_string())?;
    for f in files {
        let name = f["filename"].as_str().unwrap_or_default();
        let (Some(rel), Some(start), Some(end)) = (
            name.strip_prefix("/pack/"),
            f["start"].as_u64(),
            f["end"].as_u64(),
        ) else {
            continue;
        };
        if rel.is_empty() || rel.contains('/') || rel.starts_with('.') {
            return Err(format!("engine pack: bad file name {name}"));
        }
        let bytes = blob
            .get(start as usize..end as usize)
            .ok_or_else(|| format!("engine pack: {name} out of range"))?;
        fs::write(out.join(rel), bytes).map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// The pod's default devices (what PodHost asks for with the FS Worker's volumes) plus QMP.
fn device_table(root_size: u64, data_size: u64, net: bool, shares: &[String]) -> Value {
    // As PodHost lays it out (packages/sdk/src/host/controller.ts): console, agent, qmp, the FS
    // Worker's volumes (its disks, the /workspace share, default msize 512 KiB, and the image's
    // host shares after it, as the FS Worker reports them), then the NIC (bootPod attaches the
    // net Worker by default).
    let mut t = json!([
        { "slot": 0, "class": "console", "id": "console0", "capacity": 65536 },
        { "slot": 1, "class": "agent", "id": "agent0", "name": "org.webpod.agent", "capacity": 65536 },
        { "slot": 2, "class": "qmp", "id": "qmp0", "capacity": 65536 },
        { "slot": 3, "class": "blk", "id": "blk0", "serial": "webpod-root", "sizeBytes": root_size,
          "readOnly": true, "blockSize": 4096, "capacity": 1 << 20 },
        { "slot": 4, "class": "blk", "id": "blk1", "serial": "webpod-data", "sizeBytes": data_size,
          "readOnly": false, "blockSize": 4096, "capacity": 1 << 20 },
        { "slot": 5, "class": "9p", "id": "webpod-ws", "msize": 524288, "capacity": 4 << 20 },
    ]);
    let a = t.as_array_mut().expect("array");
    for id in shares {
        let slot = a.len();
        a.push(
            json!({ "slot": slot, "class": "9p", "id": id, "msize": 524288, "capacity": 4 << 20 }),
        );
    }
    if net {
        let slot = a.len();
        a.push(json!(
            { "slot": slot, "class": "net", "id": "net0", "vnet_hdr": false, "mac": "52:54:00:12:34:56", "capacity": 1 << 20 }
        ));
    }
    t
}

/// The host shares an image declares (`build.json` `shares`, `webpod-build build --share`).
fn image_shares(image: &Path) -> Result<Vec<String>> {
    let path = image.join("build.json");
    let Ok(bytes) = fs::read(&path) else {
        return Ok(Vec::new());
    };
    let b: Value =
        serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", path.display()))?;
    Ok(b["shares"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|v| v.as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default())
}

/// The NIC's native backend: a hub port with nothing else on the hub. Not QEMU's user network,
/// whose `slirp` vmstate section the browser engine (netdev webpod) cannot load. The guest has
/// not asked for a lease when the snapshot is taken (pod-init does, after the initramfs' hold).
const NATIVE_NET: &str = "hubport,hubid=0";

/// The CA bundles the agent appends the pod CA to (`ca::BUNDLES`), read in the warmup: the pod's copy-up of them after
/// a resume reads them from the page cache.
const CA_WARMUP: &str = "cat /etc/ssl/certs/ca-certificates.crt /etc/pki/tls/certs/ca-bundle.crt \
    /etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem /etc/ssl/ca-bundle.pem /etc/ssl/cert.pem";

/// What the initramfs says on the console each time it holds (engines/qemu-wasm/guest/init: `webpod: t=… pre-root`).
const HOLD: &str = " pre-root";

/// QEMU option values escape commas by doubling them.
fn opt_path(p: &Path) -> String {
    p.display().to_string().replace(',', ",,")
}

/// Directory (under the run's socket directory) exported to the native 9p device: empty.
const EMPTY_EXPORT: &str = "ws-empty";

/// Files and sockets of one native run.
struct Run<'a> {
    ram: &'a Path,
    root: &'a Path,
    data: &'a Path,
    pack: &'a Path,
    sockets: &'a Path,
}

/// The engine's arguments with native backends; also returns the socket of each chardev device
/// class (console, agent, qmp).
fn native_args(
    wasm: &[String],
    table: &Value,
    run: &Run,
) -> Result<(Vec<String>, BTreeMap<String, PathBuf>)> {
    let empty = Vec::new();
    let devices = table.as_array().unwrap_or(&empty);
    let by_channel = |id: &str| {
        devices
            .iter()
            .find(|d| d["slot"].as_u64().map(|s| format!("wp{s}")).as_deref() == Some(id))
    };
    let mut out = Vec::new();
    let mut sockets = BTreeMap::new();
    let mut it = wasm.iter();
    while let Some(flag) = it.next() {
        if matches!(flag.as_str(), "-nodefaults" | "-no-user-config" | "-S") {
            out.push(flag.clone());
            continue;
        }
        let v = it
            .next()
            .ok_or_else(|| format!("engine args: {flag} without a value"))?;
        let native = match flag.as_str() {
            "-object" if v.starts_with("memory-backend-ram,") => {
                if !v.split(',').any(|o| o == "share=on") {
                    return Err("engine RAM backend is not shared (share=on)".into());
                }
                format!(
                    "memory-backend-file,{},mem-path={}",
                    &v["memory-backend-ram,".len()..],
                    opt_path(run.ram)
                )
            }
            "-L" => format!("{}/", run.pack.display()),
            "-kernel" | "-initrd" => match v.strip_prefix("/pack/") {
                Some(f) => run.pack.join(f).display().to_string(),
                None => return Err(format!("engine args: {flag} {v} is not in /pack")),
            },
            "-chardev" if v.starts_with("webpod,") => {
                let id = v
                    .split(',')
                    .find_map(|o| o.strip_prefix("id="))
                    .ok_or_else(|| format!("engine args: chardev without id: {v}"))?;
                let class = by_channel(id)
                    .and_then(|d| d["class"].as_str())
                    .ok_or_else(|| format!("engine args: chardev {id} is no device"))?;
                let sock = run.sockets.join(format!("{id}.sock"));
                sockets.insert(class.to_string(), sock.clone());
                format!("socket,id={id},path={},server=on,wait=off", opt_path(&sock))
            }
            "-drive" if v.contains("file.driver=webpod") => {
                let channel = v
                    .split(',')
                    .find_map(|o| o.strip_prefix("file.channel="))
                    .ok_or_else(|| format!("engine args: drive without channel: {v}"))?;
                let file = match by_channel(channel).and_then(|d| d["serial"].as_str()) {
                    Some("webpod-root") => run.root,
                    Some("webpod-data") => run.data,
                    s => return Err(format!("engine args: drive {channel}: serial {s:?}")),
                };
                let mut opts: Vec<String> = v
                    .split(',')
                    .filter(|o| !o.starts_with("file."))
                    .map(str::to_string)
                    .collect();
                opts.push("file.driver=file".into());
                opts.push(format!("file.filename={}", opt_path(file)));
                opts.join(",")
            }
            "-netdev" if v.starts_with("webpod,") => {
                let id = v
                    .split(',')
                    .find_map(|o| o.strip_prefix("id="))
                    .ok_or_else(|| format!("engine args: netdev without id: {v}"))?;
                format!("{NATIVE_NET},id={id}")
            }
            // The 9p transport device of the wasm build has the guest-visible layout and the
            // vmstate of QEMU's virtio-9p-pci (its vmsd is named "virtio-9p" too), so natively it
            // is that device on an empty, read-only local export: boot snapshots are taken before
            // the guest mounts the share.
            "-device" if v.starts_with("virtio-9p-webpod-pci,") => {
                let mut id = None;
                let mut opts = vec!["virtio-9p-pci".to_string()];
                for o in v.split(',').skip(1) {
                    if o.starts_with("channel=") || o.starts_with("ring-size=") {
                        continue;
                    }
                    if let Some(i) = o.strip_prefix("id=") {
                        id = Some(i.to_string());
                    }
                    opts.push(o.to_string());
                }
                let id = id.ok_or_else(|| format!("engine args: 9p device without id: {v}"))?;
                out.push("-fsdev".into());
                out.push(format!(
                    "local,id=fs-{id},path={},security_model=none,readonly=on",
                    opt_path(&run.sockets.join(EMPTY_EXPORT))
                ));
                opts.push(format!("fsdev=fs-{id}"));
                opts.join(",")
            }
            "-fsdev" | "-virtfs" if v.starts_with("webpod") => {
                return Err(format!(
                    "engine args: {flag} {v}: no native backend for this device class yet"
                ));
            }
            _ => v.clone(),
        };
        out.push(flag.clone());
        out.push(native);
    }
    for class in ["console", "agent", "qmp"] {
        if !sockets.contains_key(class) {
            return Err(format!("engine args: no {class} chardev"));
        }
    }
    Ok((out, sockets))
}

struct Machine<'a> {
    o: &'a SnapshotOptions,
    engine: &'a Engine,
    table: Value,
    wasm_args: Vec<String>,
    /// The engine's arguments for the check's resume: incoming, and `resumeOnly` (no kernel or initramfs, as the
    /// engine Worker resumes with its ROM package) where the engine's qemu-args.js has it.
    resume_args: Vec<String>,
    work: PathBuf,
}

impl Machine<'_> {
    fn start(
        &self,
        ram_file: &Path,
        data: &Path,
        incoming: bool,
        env: &[(&str, PathBuf)],
    ) -> Result<(Child, BTreeMap<String, PathBuf>)> {
        let root = self.o.image.join("root.erofs");
        fs::create_dir_all(self.work.join(EMPTY_EXPORT)).map_err(|e| e.to_string())?;
        let (args, sockets) = native_args(
            if incoming {
                &self.resume_args
            } else {
                &self.wasm_args
            },
            &self.table,
            &Run {
                ram: ram_file,
                root: &root,
                data,
                pack: &self.engine.pack,
                sockets: &self.work,
            },
        )?;
        for s in sockets.values() {
            let _ = fs::remove_file(s);
        }
        let mut cmd = Command::new(&self.o.qemu);
        cmd.args(&args);
        cmd.envs(env.iter().map(|(k, v)| (k, v)));
        if incoming && !args.iter().any(|a| a == "-incoming") {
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
            .map_err(|e| format!("{}: {e}", self.o.qemu))?;
        let t = Instant::now();
        while !sockets.values().all(|s| s.exists()) {
            if t.elapsed() > Duration::from_secs(10) {
                return Err("QEMU did not create its sockets".into());
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        Ok((child, sockets))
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

/// The guest console (hvc0): the initramfs' lines, then a shell started by the pod init.
struct Console(UnixStream, String);

impl Console {
    fn connect(path: &Path) -> Result<Self> {
        let s = UnixStream::connect(path).map_err(|e| format!("console: {e}"))?;
        s.set_read_timeout(Some(Duration::from_millis(200)))
            .map_err(|e| e.to_string())?;
        Ok(Console(s, String::new()))
    }

    /// Waits until the console has said `needle` `count` times in all (the initramfs says `pre-root` at each hold).
    fn wait(&mut self, needle: &str, count: usize, timeout: Duration) -> Result<()> {
        let t = Instant::now();
        while self.1.matches(needle).count() < count {
            if t.elapsed() > timeout {
                let tail: String = self
                    .1
                    .chars()
                    .rev()
                    .take(600)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                return Err(format!(
                    "console: no {needle:?} within {timeout:?}; it said: {tail}"
                ));
            }
            let mut buf = [0u8; 4096];
            match self.0.read(&mut buf) {
                Ok(0) => return Err("console: closed".into()),
                Ok(n) => self.1.push_str(&String::from_utf8_lossy(&buf[..n])),
                Err(_) => {}
            }
        }
        Ok(())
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

    /// Runs `line` once, the shell answering already (`run` came first), and waits up to `timeout` for its end.
    fn run_once(&mut self, line: &str, timeout: Duration) -> Result<String> {
        let n = line.len() % 900 + 100;
        let expect = format!("WPDONE{n}Z");
        let cmd = format!("{line}; echo WPDONE$(({} + 1))Z\n", n - 1);
        self.0
            .write_all(cmd.as_bytes())
            .map_err(|e| e.to_string())?;
        let t = Instant::now();
        let mut out = Vec::new();
        while t.elapsed() < timeout {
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
        Err(format!("console: {line:?} did not end within {timeout:?}"))
    }
}

/// The agent's port. Stays connected until QEMU exits: the guest must see the host side open
/// when the snapshot is taken, as the browser engine's ring is (else the resumed agent finds its
/// host gone, and nothing tells it the browser is there).
struct Agent(UnixStream);

impl Agent {
    fn connect(path: &Path) -> Result<Self> {
        Ok(Self(
            UnixStream::connect(path).map_err(|e| format!("agent: {e}"))?,
        ))
    }

    /// Waits for a `Hello` frame (`u32 len`, tag 0x81), skipping other frames.
    fn hello(&mut self, timeout: Duration) -> Result<Duration> {
        let t = Instant::now();
        self.0
            .set_read_timeout(Some(timeout))
            .map_err(|e| e.to_string())?;
        loop {
            let mut head = [0u8; 5];
            self.0
                .read_exact(&mut head)
                .map_err(|e| format!("agent: no Hello within {timeout:?}: {e}"))?;
            let len = u32::from_le_bytes([head[0], head[1], head[2], head[3]]) as usize;
            let mut body = vec![0u8; len.saturating_sub(1)];
            self.0
                .read_exact(&mut body)
                .map_err(|e| format!("agent: {e}"))?;
            if head[4] == 0x81 {
                return Ok(t.elapsed());
            }
        }
    }

    /// Sends `msg` and waits for its answer (a Result or CaInstalled of request `req`), skipping other frames.
    fn request(
        &mut self,
        req: u32,
        msg: &webpod_agent_proto::HostMsg,
        timeout: Duration,
    ) -> Result<webpod_agent_proto::GuestMsg> {
        use webpod_agent_proto::{GuestMsg, ReadFrame};
        webpod_agent_proto::write_message(&mut self.0, msg).map_err(|e| format!("agent: {e}"))?;
        self.0
            .set_read_timeout(Some(timeout))
            .map_err(|e| e.to_string())?;
        loop {
            match webpod_agent_proto::read_message_or_skip::<GuestMsg, _>(&mut self.0) {
                Ok(Some(ReadFrame::Message(
                    m @ (GuestMsg::Result { req: r, .. } | GuestMsg::CaInstalled { req: r, .. }),
                ))) if r == req => return Ok(m),
                Ok(Some(_)) => {}
                Ok(None) => return Err("agent: closed".into()),
                Err(e) => return Err(format!("agent: no answer within {timeout:?}: {e}")),
            }
        }
    }

    /// A request answered with a Result: errno 0, or why not.
    fn ok(&mut self, req: u32, msg: &webpod_agent_proto::HostMsg, timeout: Duration) -> Result<()> {
        match self.request(req, msg, timeout)? {
            webpod_agent_proto::GuestMsg::Result { errno: 0, .. } => Ok(()),
            webpod_agent_proto::GuestMsg::Result { errno, message, .. } => {
                Err(format!("errno {errno}: {message}"))
            }
            m => Err(format!("agent: {m:?}")),
        }
    }

    /// mount(2) of 9P share `source` on `target`, as PodHost mounts the shares (packages/sdk/src/host/backend.ts).
    fn mount(
        &mut self,
        req: u32,
        source: &str,
        target: &str,
        msize: u64,
        timeout: Duration,
    ) -> Result<()> {
        let msg = webpod_agent_proto::HostMsg::Mount {
            req,
            source: source.into(),
            target: target.into(),
            fstype: "9p".into(),
            options: format!(
                "trans=virtio,version=9p2000.L,msize={msize},cache=none,access=client,posixacl"
            ),
        };
        self.ok(req, &msg, timeout)
    }

    /// What PodHost asks of a resumed guest besides the mounts: Reseed, and its pod CA's install (a test CA here: the
    /// install's fast path, which a first spawn waits for). The RAM they touch is in the touch order then.
    fn after_hello(&mut self, timeout: Duration) -> Result<()> {
        use webpod_agent_proto::{GuestMsg, HostMsg};
        let unix_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis() as u64;
        let entropy = vec![0x5a; 32];
        self.ok(
            100,
            &HostMsg::Reseed {
                req: 100,
                unix_ms,
                entropy,
            },
            timeout,
        )
        .map_err(|e| format!("reseed: {e}"))?;
        let pem = TEST_CA.to_string();
        match self.request(101, &HostMsg::InstallCa { req: 101, pem }, timeout)? {
            GuestMsg::CaInstalled {
                bundle: Some(_), ..
            } => Ok(()),
            m => Err(format!("CA install: {m:?}")),
        }
    }

    /// A line to the initramfs' hold, which reads the agent's port before the agent runs: `warmup <command>`, `drop`,
    /// `go <unix ms> <entropy>`.
    fn line(&mut self, line: &str) -> Result<()> {
        self.0
            .write_all(format!("{line}\n").as_bytes())
            .map_err(|e| format!("agent: {e}"))
    }

    /// What PodHost sends a guest resumed at the hold: go, with the clock and fresh entropy; the boot goes on and the
    /// agent says Hello.
    fn go(&mut self, timeout: Duration) -> Result<Duration> {
        let ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_millis();
        let mut entropy = [0u8; 32];
        File::open("/dev/urandom")
            .and_then(|mut f| f.read_exact(&mut entropy))
            .map_err(|e| format!("/dev/urandom: {e}"))?;
        self.line(&format!("go {ms} {}", hex(&entropy)))?;
        self.hello(timeout)
    }
}

/// A CA certificate for the self-check's install (its key is nowhere: nothing is signed with it).
const TEST_CA: &str = include_str!("../../webpod-agent/src/testdata/pod-ca.pem");

/// The 9P shares of `table` PodHost mounts after a resume, where it mounts them (the workspace, the image's host
/// shares `webpod-home` and `webpod-tmp`), with their msize.
fn share_mounts(table: &Value) -> Vec<(String, &'static str, u64)> {
    let empty = Vec::new();
    table
        .as_array()
        .unwrap_or(&empty)
        .iter()
        .filter(|d| d["class"] == "9p")
        .filter_map(|d| {
            let id = d["id"].as_str()?;
            let at = match id {
                "webpod-ws" => "/workspace",
                "webpod-home" => "/root",
                "webpod-tmp" => "/tmp",
                _ => return None,
            };
            Some((id.to_string(), at, d["msize"].as_u64().unwrap_or(524288)))
        })
        .collect()
}

/// The order in which a resume first touches its RAM (`src/touch.c`, preloaded into the self-check's QEMU, Linux):
/// QEMU's RAM is an empty file whose pages are read from the snapshot's RAM image as they are first touched, and
/// logged. Elsewhere none: the RAM's pack stays in chunk order.
struct Touch {
    env: Vec<(&'static str, PathBuf)>,
    log: PathBuf,
}

impl Touch {
    #[cfg(webpod_touch)]
    fn new(work: &Path, ram: &Path, image: &Path) -> Result<Option<Self>> {
        const SO: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/touch.so"));
        let so = work.join("touch.so");
        fs::write(&so, SO).map_err(|e| format!("{}: {e}", so.display()))?;
        let size = fs::metadata(image)
            .map_err(|e| format!("{}: {e}", image.display()))?
            .len();
        File::create(ram)
            .and_then(|f| f.set_len(size))
            .map_err(|e| format!("{}: {e}", ram.display()))?;
        let log = work.join("touch.log");
        Ok(Some(Self {
            env: vec![
                ("LD_PRELOAD", so),
                ("WEBPOD_TOUCH_RAM", ram.to_path_buf()),
                ("WEBPOD_TOUCH_SRC", image.to_path_buf()),
                ("WEBPOD_TOUCH_LOG", log.clone()),
            ],
            log,
        }))
    }

    #[cfg(not(webpod_touch))]
    fn new(_work: &Path, _ram: &Path, _image: &Path) -> Result<Option<Self>> {
        Ok(None)
    }

    /// How many pages the log has so far (touch.c writes each as it comes).
    fn pages(&self) -> usize {
        fs::read_to_string(&self.log).map_or(0, |log| {
            log.lines()
                .filter(|l| l.trim().parse::<u64>().is_ok())
                .count()
        })
    }

    /// The chunks of `chunk_size` bytes in the order of their first touch, and how many of them the first `hot` pages
    /// touched (all of them without), or why there is none: touch.c's `#unavailable` (no userfaultfd: it needs root or
    /// vm.unprivileged_userfaultfd=1) or `#error` lines.
    fn chunks(
        &self,
        chunk_size: u32,
        hot: Option<usize>,
    ) -> std::result::Result<(Vec<usize>, usize), String> {
        let log =
            fs::read_to_string(&self.log).map_err(|e| format!("{}: {e}", self.log.display()))?;
        if let Some(why) = log.lines().find(|l| l.starts_with('#')) {
            return Err(why.trim_start_matches('#').to_string());
        }
        let per = (u64::from(chunk_size) / 4096).max(1);
        let mut seen = std::collections::HashSet::new();
        let mut order = Vec::new();
        let mut hot_chunks = None;
        for (i, page) in log
            .lines()
            .filter_map(|l| l.trim().parse::<u64>().ok())
            .enumerate()
        {
            if hot == Some(i) {
                hot_chunks = Some(order.len());
            }
            let c = (page / per) as usize;
            if seen.insert(c) {
                order.push(c);
            }
        }
        if order.is_empty() {
            return Err("the resume touched no page".into());
        }
        let hot_chunks = hot_chunks.filter(|&h| h > 0).unwrap_or(order.len());
        Ok((order, hot_chunks))
    }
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

/// The RAM manifest's chunk size: the engine's lazy RAM chunk (engine-manifest.json's `lazyRamChunk`; QEMU-Wasm's from
/// 0.5.1: 64 KiB), as the FS Worker restores a RAM lazily only where the engine's lazy state has a bit per chunk of its
/// manifest; `default` for an engine that does not say (0.5.0's: 256 KiB, the data disk's).
fn ram_chunk_size(manifest: &Value, default: u32) -> Result<u32> {
    match &manifest["lazyRamChunk"] {
        Value::Null => Ok(default),
        v => match v.as_u64() {
            Some(c) if c.is_power_of_two() && (4096..=1 << 24).contains(&c) => Ok(c as u32),
            _ => Err(format!(
                "engine manifest: lazyRamChunk {v} is not a power of two from 4096 to 16 MiB"
            )),
        },
    }
}

/// Boots to the initramfs' hold, warms up, saves, self-checks; writes `<image>/boot/`.
pub fn snapshot(o: &SnapshotOptions) -> Result<Value> {
    let boot = o.image.join("boot");
    fs::create_dir_all(&boot).map_err(|e| format!("{}: {e}", boot.display()))?;
    let work = std::env::temp_dir().join(format!("webpod-snapshot-{}", std::process::id()));
    let _ = fs::remove_dir_all(&work);
    fs::create_dir_all(&work).map_err(|e| e.to_string())?;
    let engine = Engine::open(&o.engine, &work)?;
    let holds = engine.manifest["features"]
        .as_array()
        .is_some_and(|f| f.iter().any(|v| v == "hold"));
    if !holds {
        return Err(format!(
            "{}: its initramfs has no hold (engine-manifest.json features: hold): boot snapshots need an engine of 0.5 or later",
            o.engine.display()
        ));
    }
    let ram_chunk = ram_chunk_size(&engine.manifest, o.chunk_size)?;
    let root = o.image.join("root.erofs");
    let root_size = fs::metadata(&root)
        .map_err(|e| format!("{}: {e}", root.display()))?
        .len();
    let shares = image_shares(&o.image)?;
    let table = device_table(root_size, o.data_mib << 20, o.net, &shares);
    let boot_msg = json!({
        "memory": format!("{}M", o.ram_mib),
        "cpus": o.cpus,
        "kernelCmdline": o.cmdline,
        "devices": table,
    });
    let wasm_args = engine.args(&o.node, &boot_msg)?;
    let mut resume_msg = boot_msg.clone();
    resume_msg["incoming"] = json!(true);
    resume_msg["resumeOnly"] = json!(true);
    let m = Machine {
        o,
        engine: &engine,
        table: table.clone(),
        wasm_args: wasm_args.clone(),
        resume_args: engine.args(&o.node, &resume_msg)?,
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
    let (mut qa, socks) = m.start(&ram_a, &data, false, &[])?;
    // (the console from the kernel's start: the initramfs says when it holds)
    let mut con = Console::connect(&socks["console"]);
    let mut agent = Agent::connect(&socks["agent"]);
    let result = (|| -> Result<Value> {
        let con = con.as_mut().map_err(|e| e.clone())?;
        let agent = agent.as_mut().map_err(|e| e.clone())?;
        // The initramfs holds before the data disk (formatted there: the data.img fresh pods get); the snapshot is
        // taken in its hold, after the warmup, or with the page cache dropped without one.
        con.wait(HOLD, 1, o.timeout)?;
        let held = t0.elapsed();
        let warm = Instant::now();
        let lines = match &o.warmup {
            // Its page cache stays: it is what the warmup is for. So does the CA bundles' (the agent appends the pod
            // CA to them after a resume, crates/webpod-agent/src/ca.rs).
            Some(w) => vec![format!("warmup {w}"), format!("warmup {CA_WARMUP}")],
            None => vec!["drop".to_string()],
        };
        for (i, l) in lines.iter().enumerate() {
            agent.line(l)?;
            con.wait(HOLD, i + 2, o.timeout)?;
        }
        let warmup_ms = warm.elapsed().as_millis() as u64;
        let mut qmp = Qmp::connect(&socks["qmp"])?;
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
            json!({ "holdMs": held.as_millis() as u64, "bootMs": t0.elapsed().as_millis() as u64, "warmupMs": warmup_ms }),
        )
    })();
    if result.is_err() {
        let _ = qa.kill();
    }
    let _ = qa.wait();
    let timing = result?;
    let ram = boot.join("ram.img");
    let nonzero = sparse_copy(&ram_a, &ram)?;
    let _ = fs::remove_file(&ram_a);

    // Self-check: resume from the artefacts in a fresh QEMU, on copies of the RAM and data disk, as PodHost does
    // after a resume: go, the agent's Hello, Reseed, the pod CA, the shares mounted; then the guest's own look at its
    // root. Where touch.c runs (Linux), the RAM's pages come in as the resumed guest first touches them, which orders
    // the RAM's pack; a check that fails so is run again without it (the order is worth no failed image build).
    let t1 = Instant::now();
    let data_check = work.join("data-check.img");
    // With touch.c it runs the warmup once more after its look at the root, so that what that run touches comes next in
    // the RAM's pack (node's first run after a resume needs most of node-fast's RAM: it then comes in the order node
    // reads it); it resolves to its time and then how many pages the resume had touched before that run.
    let check = |touch: Option<&Touch>| -> Result<(u64, Option<usize>)> {
        if touch.is_none() {
            sparse_copy(&ram, &ram_b)?;
        }
        sparse_copy(&data, &data_check)?;
        let env = touch.map_or(&[][..], |t| &t.env);
        let (mut qb, socks) = m.start(&ram_b, &data_check, true, env)?;
        let r = (|| -> Result<(u64, Option<usize>)> {
            let mut qmp = Qmp::connect(&socks["qmp"])?;
            // Connected before the guest runs, as PodHost's ring is.
            let mut agent = Agent::connect(&socks["agent"])?;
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
            agent
                .go(Duration::from_secs(60))
                .map_err(|e| format!("resumed guest: {e}"))?;
            agent
                .after_hello(Duration::from_secs(30))
                .map_err(|e| format!("resumed guest: {e}"))?;
            for (req, (share, at, msize)) in share_mounts(&table).into_iter().enumerate() {
                agent
                    .mount(req as u32 + 1, &share, at, msize, Duration::from_secs(30))
                    .map_err(|e| format!("resumed guest: mount {share} on {at}: {e}"))?;
            }
            let mut con = Console::connect(&socks["console"])?;
            let out = con.run(
                "cat /etc/webpod/image.json >/dev/null && mount | grep -c ' on / type overlay'",
                Duration::from_secs(30),
            )?;
            if !out.contains("\n1") {
                return Err("resumed guest does not see its overlay root".into());
            }
            let hot = match (touch, &o.warmup) {
                (Some(t), Some(w)) => {
                    let pages = t.pages();
                    con.run_once(&format!("{w} >/dev/null 2>&1"), o.timeout)?;
                    Some(pages)
                }
                _ => None,
            };
            let _ = qmp.cmd("quit", json!({}));
            Ok((t1.elapsed().as_millis() as u64, hot))
        })();
        let _ = qb.kill();
        let _ = qb.wait();
        let _ = fs::remove_file(&ram_b);
        r
    };
    let touch = Touch::new(&work, &ram_b, &ram)?;
    // The RAM pack's order (what the resume touched, then what the warmup's run did), and how many of its chunks are
    // the resume's (boot.json's ram.hot; ram.warm the others).
    let (mut order, mut hot) = (Vec::new(), 0);
    let resume_ms = match &touch {
        Some(t) => match check(Some(t)) {
            Ok((ms, pages)) => {
                match t.chunks(ram_chunk, pages) {
                    Ok(o) => (order, hot) = o,
                    Err(why) => eprintln!(
                        "webpod-build: no RAM touch order ({why}): the RAM pack is in chunk order"
                    ),
                }
                ms
            }
            Err(e) => {
                eprintln!(
                    "webpod-build: the self-check with the RAM touch order failed ({e}): checking without it, the RAM pack in chunk order"
                );
                check(None)?.0
            }
        },
        None => check(None)?.0,
    };

    let ram_m = crate::build::write_manifest(&ram, ram_chunk)?;
    let data_m = crate::build::write_manifest(&data, o.chunk_size)?;
    let (ram_z, order_bytes) = crate::build::write_pack(&ram, &ram_m, &order)?;
    let hot_bytes = crate::build::pack_bytes(&ram, &ram_m, &order[..hot])?;
    let (data_z, _) = crate::build::write_pack(&data, &data_m, &[])?;
    let root_m =
        Manifest::decode(&fs::read(o.image.join("root.erofs.wpim")).map_err(|e| e.to_string())?)
            .map_err(|e| e.to_string())?;
    let dev_bytes = fs::read(boot.join("devstate.bin")).map_err(|e| e.to_string())?;
    let layout = crate::binding::layout(&table);
    let mut binding = crate::binding::binding(&engine.manifest, &boot_msg, &wasm_args, &|what| {
        engine.hash(what, &wasm_args)
    })?;
    binding.insert("image".into(), root_m.id());
    let header = json!({
        "kind": "boot",
        // Taken at the initramfs' hold, before the pod's data disk: a pod with a disk of its own (of the snapshot's
        // size) resumes it too (packages/sdk/src/host/backend.ts).
        "point": "pre-root",
        "binding": binding,
        "boot": boot_msg,
        "layout": layout,
        "native": qemu_version(&o.qemu),
        "ram": { "file": "ram.img", "manifest": ram_m.id(), "size": ram_m.image_size(), "nonZeroBytes": nonzero, "uniqueBytes": ram_m.unique_bytes(), "packed": "ram.img.wpz", "packedBytes": ram_z, "hot": { "chunks": hot, "packedBytes": hot_bytes }, "warm": { "chunks": order.len() - hot, "packedBytes": order_bytes - hot_bytes } },
        "data": { "file": "data.img", "manifest": data_m.id(), "size": data_m.image_size(), "uniqueBytes": data_m.unique_bytes(), "packed": "data.img.wpz", "packedBytes": data_z },
        "devstate": { "file": "devstate.bin", "sha256": hex(&Sha256::digest(&dev_bytes)), "size": dev_bytes.len() },
        "warmup": o.warmup,
        "timing": { "holdMs": timing["holdMs"], "bootMs": timing["bootMs"], "warmupMs": timing["warmupMs"], "nativeResumeCheckMs": resume_ms },
    });
    fs::write(
        boot.join("boot.json"),
        serde_json::to_vec_pretty(&header).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    let _ = fs::remove_dir_all(&work);
    Ok(header)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ram_chunks_are_the_engines_lazy_ram_chunks() {
        let m = json!({ "features": ["lazy-ram", "hold"], "lazyRamChunk": 65536 });
        assert_eq!(ram_chunk_size(&m, 262144).unwrap(), 65536);
        // 0.5.0's engine says none: the data disk's
        assert_eq!(
            ram_chunk_size(&json!({ "features": ["lazy-ram", "hold"] }), 262144).unwrap(),
            262144
        );
        for bad in [json!(65535), json!(2048), json!("64k"), json!(-1)] {
            assert!(
                ram_chunk_size(&json!({ "lazyRamChunk": bad }), 262144).is_err(),
                "{bad}"
            );
        }
    }

    fn wasm_args() -> Vec<String> {
        // engine buildArgs (41bb831 layout, slots as in device_table) for device_table(8138752, 64 MiB).
        [
            "-display", "none", "-nodefaults", "-no-user-config",
            "-object", "memory-backend-ram,id=webpod.ram,size=256M,share=on",
            "-machine", "pc,memory-backend=webpod.ram", "-m", "256M", "-L", "/pack/",
            "-device", "virtio-rng-pci", "-kernel", "/pack/bzImage", "-initrd", "/pack/initramfs.cpio.gz",
            "-append", "console=hvc0 rdinit=/init init_on_free=1",
            "-device", "virtio-serial-pci",
            "-chardev", "webpod,id=wp0,size=65536", "-device", "virtconsole,chardev=wp0",
            "-chardev", "webpod,id=wp1,size=65536", "-device", "virtserialport,chardev=wp1,name=org.webpod.agent",
            "-drive", "if=none,id=dwp3,format=raw,file.driver=webpod,file.channel=wp3,file.size=8138752,file.ring-size=1048576,readonly=on",
            "-device", "virtio-blk-pci,drive=dwp3,serial=webpod-root",
            "-drive", "if=none,id=dwp4,format=raw,file.driver=webpod,file.channel=wp4,file.size=67108864,file.ring-size=1048576,readonly=off,discard=unmap",
            "-device", "virtio-blk-pci,drive=dwp4,serial=webpod-data",
            "-chardev", "webpod,id=wp2,size=65536", "-mon", "chardev=wp2,mode=control",
        ]
        .map(String::from)
        .to_vec()
    }

    #[test]
    fn engine_args_get_native_backends_in_the_same_order() {
        let table = device_table(8138752, 64 << 20, false, &[]);
        let run = Run {
            ram: Path::new("/shm/ram"),
            root: Path::new("/img/root.erofs"),
            data: Path::new("/b,oot/data.img"),
            pack: Path::new("/w/pack"),
            sockets: Path::new("/w"),
        };
        let (args, socks) = native_args(&wasm_args(), &table, &run).unwrap();
        let want = [
            "-display",
            "none",
            "-nodefaults",
            "-no-user-config",
            "-object",
            "memory-backend-file,id=webpod.ram,size=256M,share=on,mem-path=/shm/ram",
            "-machine",
            "pc,memory-backend=webpod.ram",
            "-m",
            "256M",
            "-L",
            "/w/pack/",
            "-device",
            "virtio-rng-pci",
            "-kernel",
            "/w/pack/bzImage",
            "-initrd",
            "/w/pack/initramfs.cpio.gz",
            "-append",
            "console=hvc0 rdinit=/init init_on_free=1",
            "-device",
            "virtio-serial-pci",
            "-chardev",
            "socket,id=wp0,path=/w/wp0.sock,server=on,wait=off",
            "-device",
            "virtconsole,chardev=wp0",
            "-chardev",
            "socket,id=wp1,path=/w/wp1.sock,server=on,wait=off",
            "-device",
            "virtserialport,chardev=wp1,name=org.webpod.agent",
            "-drive",
            "if=none,id=dwp3,format=raw,readonly=on,file.driver=file,file.filename=/img/root.erofs",
            "-device",
            "virtio-blk-pci,drive=dwp3,serial=webpod-root",
            "-drive",
            "if=none,id=dwp4,format=raw,readonly=off,discard=unmap,file.driver=file,file.filename=/b,,oot/data.img",
            "-device",
            "virtio-blk-pci,drive=dwp4,serial=webpod-data",
            "-chardev",
            "socket,id=wp2,path=/w/wp2.sock,server=on,wait=off",
            "-mon",
            "chardev=wp2,mode=control",
        ];
        assert_eq!(args, want);
        assert_eq!(socks["console"], Path::new("/w/wp0.sock"));
        assert_eq!(socks["agent"], Path::new("/w/wp1.sock"));
        assert_eq!(socks["qmp"], Path::new("/w/wp2.sock"));
    }

    #[test]
    fn unsupported_engine_backends_are_refused() {
        let table = device_table(4096, 4096, false, &[]);
        let run = Run {
            ram: Path::new("r"),
            root: Path::new("a"),
            data: Path::new("b"),
            pack: Path::new("p"),
            sockets: Path::new("s"),
        };
        let mut a = wasm_args();
        a[5] = "memory-backend-ram,id=webpod.ram,size=256M".into();
        assert!(
            native_args(&a, &table, &run)
                .unwrap_err()
                .contains("share=on")
        );
        let mut a = wasm_args();
        a.extend(["-netdev".into(), "webpod,id=nwp6,channel=wp6".into()]);
        let (native, _) = native_args(&a, &table, &run).unwrap();
        assert_eq!(
            native[native.len() - 1],
            format!("{NATIVE_NET},id=nwp6"),
            "no vmstate of its own"
        );
        let mut a = wasm_args();
        a.extend(["-fsdev".into(), "webpod,id=f".into()]);
        assert!(
            native_args(&a, &table, &run)
                .unwrap_err()
                .contains("-fsdev")
        );
    }

    #[test]
    fn device_layout_ignores_sizes_and_qmp() {
        assert_eq!(
            crate::binding::layout(&device_table(4096, 1 << 30, false, &[])),
            "console\nagent name=org.webpod.agent\nblk serial=webpod-root ro=1 bs=4096\n\
             blk serial=webpod-data ro=0 bs=4096\n9p tag=webpod-ws"
        );
        assert_eq!(
            crate::binding::layout(&device_table(4096, 1 << 30, false, &[])),
            crate::binding::layout(&device_table(8192, 1 << 20, false, &[]))
        );
        assert!(
            crate::binding::layout(&device_table(4096, 1 << 30, true, &[]))
                .ends_with("\n9p tag=webpod-ws\nnet mac=52:54:00:12:34:56 mtu=65520"),
            "the NIC comes after the FS Worker's volumes, as in PodHost"
        );
    }

    #[test]
    fn host_shares_come_after_the_workspace_and_before_the_nic() {
        let shares = ["webpod-home".to_string(), "webpod-tmp".to_string()];
        let t = device_table(4096, 1 << 30, true, &shares);
        let slots: Vec<u64> = t
            .as_array()
            .unwrap()
            .iter()
            .map(|d| d["slot"].as_u64().unwrap())
            .collect();
        assert_eq!(slots, (0..9).collect::<Vec<_>>());
        assert!(
            crate::binding::layout(&t).ends_with(
                "\n9p tag=webpod-ws\n9p tag=webpod-home\n9p tag=webpod-tmp\nnet mac=52:54:00:12:34:56 mtu=65520"
            ),
            "in the FS Worker's order (init.shares), as PodHost lays them out"
        );
        let dir = std::env::temp_dir().join(format!("webpod-shares-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        assert!(
            image_shares(&dir).unwrap().is_empty(),
            "no build.json: none"
        );
        fs::write(dir.join("build.json"), r#"{"rootSize": 1}"#).unwrap();
        assert!(image_shares(&dir).unwrap().is_empty());
        fs::write(
            dir.join("build.json"),
            r#"{"shares": ["webpod-home", "webpod-tmp"]}"#,
        )
        .unwrap();
        assert_eq!(image_shares(&dir).unwrap(), shares);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_shares_podhost_mounts_after_a_resume() {
        let shares = [
            "webpod-home".to_string(),
            "webpod-tmp".to_string(),
            "webpod-trees".to_string(),
        ];
        let table = device_table(8138752, 64 << 20, true, &shares);
        assert_eq!(
            share_mounts(&table),
            vec![
                ("webpod-ws".to_string(), "/workspace", 524288),
                ("webpod-home".to_string(), "/root", 524288),
                ("webpod-tmp".to_string(), "/tmp", 524288),
            ]
        );
    }

    #[test]
    fn touched_pages_give_chunks_in_first_touch_order() {
        let dir = std::env::temp_dir().join(format!("webpod-touch-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let log = dir.join("touch.log");
        // 4 KiB pages: 64 per 256 KiB chunk
        fs::write(&log, "130\n0\n129\n63\n64\nbad\n4000\n").unwrap();
        let t = Touch {
            env: vec![],
            log: log.clone(),
        };
        assert_eq!(t.chunks(262144, None).unwrap(), (vec![2, 0, 1, 62], 4));
        assert_eq!(
            t.chunks(4096, None).unwrap(),
            (vec![130, 0, 129, 63, 64, 4000], 6)
        );
        assert_eq!(t.pages(), 6);
        // the resume's first 3 pages: 2 of the chunks (the warmup's run touched the others)
        assert_eq!(t.chunks(262144, Some(3)).unwrap(), (vec![2, 0, 1, 62], 2));
        assert_eq!(t.chunks(262144, Some(6)).unwrap(), (vec![2, 0, 1, 62], 4));
        // touch.c's reasons: no order
        fs::write(&log, "#unavailable userfaultfd: Operation not permitted\n").unwrap();
        assert_eq!(
            t.chunks(262144, None).unwrap_err(),
            "unavailable userfaultfd: Operation not permitted"
        );
        fs::write(&log, "130\n#error UFFDIO_COPY: Bad address\n").unwrap();
        assert!(
            t.chunks(262144, None)
                .unwrap_err()
                .starts_with("error UFFDIO_COPY")
        );
        fs::write(&log, "").unwrap();
        assert!(t.chunks(262144, None).is_err());
        fs::remove_file(&log).unwrap();
        assert!(t.chunks(262144, None).is_err(), "no log: no order");
        assert_eq!(t.pages(), 0);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn pack_files_are_extracted() {
        let dir = std::env::temp_dir().join(format!("webpod-pack-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("d.data"), b"BIOSKERNELINITRD").unwrap();
        fs::write(
            dir.join("l.js"),
            r#"loadPackage({"files": [{"filename": "/pack/bios-256k.bin", "start": 0, "end": 4}, {"filename": "/pack/bzImage", "start": 4, "end": 10}, {"filename": "/pack/initramfs.cpio.gz", "start": 10, "end": 16}], "remote_package_size": 16});"#,
        )
        .unwrap();
        extract_pack(&dir.join("l.js"), &dir.join("d.data"), &dir.join("pack")).unwrap();
        assert_eq!(fs::read(dir.join("pack/bios-256k.bin")).unwrap(), b"BIOS");
        assert_eq!(fs::read(dir.join("pack/bzImage")).unwrap(), b"KERNEL");
        assert_eq!(
            fs::read(dir.join("pack/initramfs.cpio.gz")).unwrap(),
            b"INITRD"
        );
        fs::write(
            dir.join("bad.js"),
            r#"{"files": [{"filename": "/pack/../x", "start": 0, "end": 1}]}"#,
        )
        .unwrap();
        assert!(extract_pack(&dir.join("bad.js"), &dir.join("d.data"), &dir.join("p2")).is_err());
        fs::remove_dir_all(&dir).unwrap();
    }
}
