//! CLI: OCI image -> webpod image (chunked EROFS, kernel, boot snapshot, manifest).

use std::fs::File;
use std::io::{self, Read, Write};
use std::process::ExitCode;

use webpod_fs::image::{Manifest, hash_chunk};

const USAGE: &str = "usage:
  webpod-build manifest <image> [--chunk-size BYTES] [-o OUT]
      Write the chunk manifest of a block image (default chunk size 262144,
      default output <image>.wpim) and print download statistics.";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let res = match args.first().map(String::as_str) {
        Some("manifest") => manifest(&args[1..]),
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
