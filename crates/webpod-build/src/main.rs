//! CLI: OCI image -> webpod image (chunked EROFS, kernel, boot snapshot, manifest).

mod build;
mod flatten;
mod oci;

use std::fs::File;
use std::io::{self, Read, Write};
use std::process::ExitCode;

use webpod_fs::image::{Manifest, hash_chunk};

const USAGE: &str = "usage:
  webpod-build build <source> -o OUT_DIR [--platform os/arch] [--creds user:pass]
                     [--chunk-size BYTES] [--compress lz4|lz4hc|...] [--add DIR]...
                     [--mkfs PATH] [--keep-tar]
      Build a webpod image from an OCI image. <source> is a registry reference
      (alpine:3.20, ghcr.io/org/img@sha256:...), oci:DIR (OCI image layout) or
      docker-archive:FILE (docker save). Writes OUT_DIR/root.erofs, root.erofs.wpim,
      image.json and build.json. --add puts a host directory on top of the image
      (root-owned). Needs mkfs.erofs (erofs-utils >= 1.7). Registry
      blobs are cached in $WEBPOD_BUILD_CACHE (default ~/.cache/webpod-build).
  webpod-build manifest <image> [--chunk-size BYTES] [-o OUT]
      Write the chunk manifest of a block image (default chunk size 262144,
      default output <image>.wpim) and print download statistics.";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let res = match args.first().map(String::as_str) {
        Some("manifest") => manifest(&args[1..]),
        Some("build") => build_cmd(&args[1..]),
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
    };
    let summary = build::build(&opts)?;
    println!(
        "{}",
        serde_json::to_string_pretty(&summary).map_err(|e| e.to_string())?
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
