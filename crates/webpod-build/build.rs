// On Linux, builds the self-check's RAM touch recorder (src/touch.c) as a shared object that
// `webpod-build snapshot` writes out and preloads into native QEMU. Without a C compiler (or
// elsewhere) the snapshot is made as before, its RAM pack in chunk order.
fn main() {
    println!("cargo:rerun-if-changed=src/touch.c");
    println!("cargo::rustc-check-cfg=cfg(webpod_touch)");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("linux") {
        return;
    }
    let out = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("touch.so");
    let compiler = cc::Build::new().cargo_metadata(false).get_compiler();
    let status = compiler
        .to_command()
        .args(["-shared", "-fPIC", "-O2", "-o"])
        .arg(&out)
        .arg("src/touch.c")
        .args(["-ldl", "-lpthread"])
        .status();
    match status {
        Ok(s) if s.success() => println!("cargo:rustc-cfg=webpod_touch"),
        _ => println!(
            "cargo:warning=webpod-build: src/touch.c not built: boot snapshots get their RAM pack in chunk order"
        ),
    }
}
