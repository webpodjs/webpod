//! CLI: OCI image -> webpod image (chunked EROFS, kernel, boot snapshot, manifest).

mod binding;
mod build;
mod flatten;
mod oci;
mod snapshot;

use std::fs::File;
use std::io::{self, Read, Write};
use std::process::ExitCode;

use webpod_fs::image::{Manifest, hash_chunk};

const USAGE: &str = "usage:
  webpod-build build <source> -o OUT_DIR [--platform os/arch] [--creds user:pass]
                     [--chunk-size BYTES] [--compress lz4|lz4hc|...] [--add DIR]...
                     [--mkfs PATH] [--keep-tar] [--share webpod-home|webpod-tmp|webpod-trees|webpod-tools]...
                     [--env KEY=VALUE]... [--tools FILE]
      Build a webpod image from an OCI image. <source> is a registry reference
      (alpine:3.20, ghcr.io/org/img@sha256:...), oci:DIR (OCI image layout) or
      docker-archive:FILE (docker save). Writes OUT_DIR/root.erofs, root.erofs.wpim,
      image.json and build.json. --add puts a host directory on top of the image
      (root-owned). --share declares a share (build.json \"shares\"): its pods attach
      that 9P device after the workspace's and its boot snapshot has it (host processes'
      $HOME and /tmp with hostExec; webpod-trees: host processes' read-only trees for
      the guest; webpod-tools: the origin's store of wpm's tool packages, for every pod). --env sets a variable of the image's environment
      (image.json, over its OCI config's). --tools FILE (a JSON list of { name, version,
      integrity, commands }) is build.json \"tools\": tool packages its pods get wpm's launchers
      for, downloaded on first use. build.json \"guestPath\" names what each directory of the
      image's PATH holds (the SDK routes a command with it before the guest is up).
      Needs mkfs.erofs (erofs-utils >= 1.7). Registry
      blobs are cached in $WEBPOD_BUILD_CACHE (default ~/.cache/webpod-build).
  webpod-build prefetch <image.erofs> <trace.json>... [-o OUT]
      Merge boot traces (FS Worker \"trace\" replies: {manifest, chunks}) recorded against
      this image into its prefetch list (default <image>.prefetch.json): chunks in the
      order they were first needed by any trace.
  webpod-build snapshot <image dir> --engine DIR [--qemu PATH] [--node PATH] [--ram MIB]
                        [--cpus N] [--data MIB] [--cmdline STR] [--no-net] [--warmup CMD]
                        [--timeout SECS]
      Boot snapshot of a built image for the browser engine in DIR (its dist:
      engine-manifest.json, qemu-args.js, packaged guest files; 0.5 or later), made with
      native QEMU 8.2 on the engine's own command line (buildArgs, run with node): the
      guest held by the initramfs before the pod's data disk, so that every pod resumes it.
      Writes <image dir>/boot/ (ram.img, data.img: the data disk formatted, devstate.bin,
      their manifests, boot.json with the binding header) after resuming it once as a check.
      The RAM's manifest has the engine's lazy RAM chunks (engine-manifest.json lazyRamChunk:
      64 KiB from 0.5.1; else 256 KiB, the data disk's). On Linux, with userfaultfd, the RAM's
      pack holds what the check's resume touches first (boot.json ram.hot), then what a run
      of --warmup's CMD after it touches (ram.warm).
      --cmdline is appended to the engine's kernel command line (default init_on_free=1).
      Defaults (--ram 1024, --data 2048, a NIC) are bootPod's, so its pods match the
      snapshot's binding (a pod's own data disk must be --data's size); --no-net for pods
      without guest networking. --warmup runs CMD in the image before the snapshot and keeps
      the page cache it filled (e.g. 'node -e 0': node's code is then in the snapshot's RAM
      instead of fetched on its first start after a resume).
  webpod-build manifest <image> [--chunk-size BYTES] [-o OUT]
      Write the chunk manifest of a block image (default chunk size 262144,
      default output <image>.wpim) and print download statistics.
  webpod-build pack <image>
      Write <image>.wpz, the packed form of an image for transport (its distinct chunks,
      each deflate-compressed, behind an index), from <image> and <image>.wpim. build and
      snapshot write it already.";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let res = match args.first().map(String::as_str) {
        Some("manifest") => manifest(&args[1..]),
        Some("build") => build_cmd(&args[1..]),
        Some("prefetch") => prefetch_cmd(&args[1..]),
        Some("snapshot") => snapshot_cmd(&args[1..]),
        Some("pack") => pack_cmd(&args[1..]),
        _ => Err(USAGE.to_string()),
    };
    match res {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("{e}");
            ExitCode::FAILURE
        }
    }
}

fn build_cmd(args: &[String]) -> Result<(), String> {
    let mut source = None;
    let mut out = None;
    let mut platform = "linux/amd64".to_string();
    let mut creds = None;
    let mut chunk_size: u32 = 256 * 1024;
    let mut compress = None;
    let mut mkfs = "mkfs.erofs".to_string();
    let mut keep_tar = false;
    let mut add = Vec::new();
    let mut shares: Vec<String> = Vec::new();
    let mut env = Vec::new();
    let mut tools = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut val = || it.next().cloned().ok_or_else(|| USAGE.to_string());
        match a.as_str() {
            "-o" => out = Some(val()?),
            "--platform" => platform = val()?,
            "--creds" => {
                let v = val()?;
                let (u, p) = v.split_once(':').ok_or("--creds wants user:password")?;
                creds = Some((u.to_string(), p.to_string()));
            }
            "--chunk-size" => {
                let v = val()?;
                chunk_size = v.parse().map_err(|_| format!("bad chunk size {v}"))?;
            }
            "--compress" => compress = Some(val()?),
            "--mkfs" => mkfs = val()?,
            "--keep-tar" => keep_tar = true,
            "--add" => add.push(std::path::PathBuf::from(val()?)),
            "--share" => {
                let v = val()?;
                if !build::HOST_SHARES.contains(&v.as_str()) {
                    return Err(format!(
                        "--share {v}: not a host share ({})",
                        build::HOST_SHARES.join(", ")
                    ));
                }
                if !shares.contains(&v) {
                    shares.push(v);
                }
            }
            "--env" => {
                let v = val()?;
                let (k, x) = v
                    .split_once('=')
                    .filter(|(k, _)| !k.is_empty())
                    .ok_or("--env wants KEY=VALUE")?;
                env.push((k.to_string(), x.to_string()));
            }
            "--tools" => {
                let f = val()?;
                let text = std::fs::read_to_string(&f).map_err(|e| format!("{f}: {e}"))?;
                let v: serde_json::Value =
                    serde_json::from_str(&text).map_err(|e| format!("{f}: {e}"))?;
                build::check_tools(&v).map_err(|e| format!("{f}: {e}"))?;
                tools = Some(v);
            }
            _ if source.is_none() && !a.starts_with('-') => source = Some(a.clone()),
            _ => return Err(USAGE.into()),
        }
    }
    let cache = std::env::var_os("WEBPOD_BUILD_CACHE")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| {
            std::path::PathBuf::from(std::env::var_os("HOME").unwrap_or_default())
                .join(".cache/webpod-build")
        });
    let opts = build::BuildOptions {
        source: build::Source::parse(&source.ok_or(USAGE)?),
        out: out.ok_or(USAGE)?.into(),
        platform: oci::Platform::parse(&platform)?,
        creds,
        chunk_size,
        compress,
        mkfs,
        keep_tar,
        cache,
        add,
        shares,
        env,
        tools,
    };
    let summary = build::build(&opts)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&summary).map_err(|e| e.to_string())?
    );
    Ok(())
}

fn snapshot_cmd(args: &[String]) -> Result<(), String> {
    let mut o = snapshot::SnapshotOptions {
        image: Default::default(),
        engine: Default::default(),
        qemu: "qemu-system-x86_64".into(),
        node: "node".into(),
        // bootPod's defaults (@webpodjs/vite-plugin): a pod booted with them matches the snapshot.
        ram_mib: 1024,
        cpus: 1,
        data_mib: 2048,
        cmdline: "init_on_free=1".into(),
        net: true,
        warmup: None,
        chunk_size: 256 * 1024,
        timeout: std::time::Duration::from_secs(300),
    };
    let mut image = None;
    let mut engine = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        let mut val = || it.next().cloned().ok_or_else(|| USAGE.to_string());
        let num = |v: String| v.parse::<u64>().map_err(|_| format!("bad number {v}"));
        match a.as_str() {
            "--engine" => engine = Some(val()?),
            "--qemu" => o.qemu = val()?,
            "--node" => o.node = val()?,
            "--ram" => o.ram_mib = num(val()?)?,
            "--cpus" => o.cpus = num(val()?)? as u32,
            "--data" => o.data_mib = num(val()?)?,
            "--cmdline" => o.cmdline = val()?,
            "--no-net" => o.net = false,
            "--warmup" => o.warmup = Some(val()?),
            "--timeout" => o.timeout = std::time::Duration::from_secs(num(val()?)?),
            _ if image.is_none() && !a.starts_with('-') => image = Some(a.clone()),
            _ => return Err(USAGE.into()),
        }
    }
    o.image = image.ok_or(USAGE)?.into();
    o.engine = engine.ok_or(USAGE)?.into();
    let header = snapshot::snapshot(&o)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&header).map_err(|e| e.to_string())?
    );
    Ok(())
}

fn pack_cmd(args: &[String]) -> Result<(), String> {
    let [image] = args else {
        return Err(USAGE.into());
    };
    let wpim = format!("{image}.wpim");
    let manifest = Manifest::decode(&std::fs::read(&wpim).map_err(|e| format!("{wpim}: {e}"))?)
        .map_err(|e| e.to_string())?;
    let (packed, _) = build::write_pack(std::path::Path::new(image), &manifest, &[])?;
    println!(
        "{}",
        serde_json::json!({ "pack": format!("{image}.wpz"), "packedBytes": packed, "uniqueBytes": manifest.unique_bytes() })
    );
    Ok(())
}

fn prefetch_cmd(args: &[String]) -> Result<(), String> {
    let mut image = None;
    let mut traces = Vec::new();
    let mut out = None;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "-o" => out = Some(it.next().ok_or(USAGE)?.clone()),
            _ if image.is_none() => image = Some(a.clone()),
            _ => traces.push(a.clone()),
        }
    }
    let image = image.ok_or(USAGE)?;
    if traces.is_empty() {
        return Err(USAGE.into());
    }
    let wpim = format!("{image}.wpim");
    let manifest = Manifest::decode(&std::fs::read(&wpim).map_err(|e| format!("{wpim}: {e}"))?)
        .map_err(|e| e.to_string())?;
    let id = manifest.id();
    let mut seen = std::collections::HashSet::new();
    let mut chunks = Vec::new();
    for t in &traces {
        let v: serde_json::Value =
            serde_json::from_slice(&std::fs::read(t).map_err(|e| format!("{t}: {e}"))?)
                .map_err(|e| format!("{t}: {e}"))?;
        if v["manifest"].as_str() != Some(id.as_str()) {
            return Err(format!(
                "{t}: recorded against another image (manifest {}, this one {id})",
                v["manifest"]
            ));
        }
        for c in v["chunks"]
            .as_array()
            .ok_or_else(|| format!("{t}: no chunks"))?
        {
            let c = c
                .as_u64()
                .filter(|&c| (c as usize) < manifest.chunk_count())
                .ok_or_else(|| format!("{t}: bad chunk {c}"))?;
            if seen.insert(c) {
                chunks.push(c);
            }
        }
    }
    let out = out.unwrap_or_else(|| format!("{image}.prefetch.json"));
    let bytes: u64 = chunks
        .iter()
        .map(|&c| manifest.chunk_len(c as usize) as u64)
        .sum();
    let doc = serde_json::json!({ "manifest": id, "chunks": chunks });
    std::fs::write(&out, doc.to_string()).map_err(|e| format!("{out}: {e}"))?;
    println!(
        "{out}: {} chunks, {bytes} bytes of {} from {} trace(s)",
        chunks.len(),
        manifest.image_size(),
        traces.len()
    );
    Ok(())
}

fn manifest(args: &[String]) -> Result<(), String> {
    let mut image = None;
    let mut out = None;
    let mut chunk_size: u32 = 256 * 1024;
    let mut it = args.iter();
    while let Some(a) = it.next() {
        match a.as_str() {
            "--chunk-size" => {
                let v = it.next().ok_or(USAGE)?;
                chunk_size = v.parse().map_err(|_| format!("bad chunk size {v}"))?;
            }
            "-o" => out = Some(it.next().ok_or(USAGE)?.clone()),
            _ if image.is_none() => image = Some(a.clone()),
            _ => return Err(USAGE.into()),
        }
    }
    let image = image.ok_or(USAGE)?;
    let out = out.unwrap_or_else(|| format!("{image}.wpim"));

    let err = |e: io::Error| format!("{image}: {e}");
    let mut f = File::open(&image).map_err(err)?;
    let size = f.metadata().map_err(err)?.len();
    let mut m = Manifest::new(chunk_size, size).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; chunk_size as usize];
    for i in 0..m.chunk_count() {
        let chunk = &mut buf[..m.chunk_len(i)];
        f.read_exact(chunk).map_err(err)?;
        m.set(i, hash_chunk(chunk));
    }
    File::create(&out)
        .and_then(|mut o| o.write_all(&m.encode()))
        .map_err(|e| format!("{out}: {e}"))?;
    println!(
        "{out}: {} chunks of {chunk_size} B, image {size} B, unique non-zero {} B",
        m.chunk_count(),
        m.unique_bytes()
    );
    Ok(())
}
