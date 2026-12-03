// wprobe: a WASI preview1 test program for host-exec's light WASI runner. One subcommand per behaviour.
use std::io::{Read, Write};

#[link(wasm_import_module = "wasi_snapshot_preview1")]
extern "C" {
    fn fd_fdstat_get(fd: u32, buf: *mut u8) -> u16;
    fn fd_filestat_get(fd: u32, buf: *mut u8) -> u16;
}

// fd's file type and rights as wasi-stdio-types case shows them: fdstat's errno and type, whether it seeks
// (FD_SEEK, FD_TELL), filestat's errno and type.
fn show(fd: u32) -> String {
    let mut st = [0u8; 24];
    let mut fs = [0u8; 64];
    let e1 = unsafe { fd_fdstat_get(fd, st.as_mut_ptr()) };
    let rights = u64::from_le_bytes(st[8..16].try_into().unwrap());
    let e2 = unsafe { fd_filestat_get(fd, fs.as_mut_ptr()) };
    format!("{} {} {} {} {}", e1, st[0], if rights & 0x24 == 0 { "stream" } else { "seeks" }, e2, fs[16])
}

fn main() {
    // webpod's crt-cwd: WASI p1 has no cwd, the runner passes it as PWD.
    if let Ok(p) = std::env::var("PWD") { if p.starts_with('/') { let _ = std::env::set_current_dir(p); } }
    let a: Vec<String> = std::env::args().collect();
    let arg = |i: usize| a.get(i).map(String::as_str).unwrap_or("");
    let out = std::io::stdout();
    let mut o = out.lock();
    match arg(1) {
        "args" => { writeln!(o, "{}", a[2..].join("|")).unwrap(); }
        "argv0" => { writeln!(o, "{}", a[0]).unwrap(); }
        "env" => { writeln!(o, "{}", std::env::var(arg(2)).unwrap_or_else(|_| "<unset>".into())).unwrap(); }
        "pwd" => { writeln!(o, "{}", std::env::current_dir().unwrap().display()).unwrap(); }
        "cat" => { for f in &a[2..] { match std::fs::read(f) { Ok(b) => o.write_all(&b).unwrap(), Err(e) => { eprintln!("wprobe: {}: {}", f, e); std::process::exit(1); } } } }
        "write" => { std::fs::write(arg(2), arg(3)).unwrap(); }
        "ls" => { let mut v: Vec<String> = std::fs::read_dir(arg(2)).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect(); v.sort(); writeln!(o, "{}", v.join(" ")).unwrap(); }
        "upper" => { let mut s = String::new(); std::io::stdin().read_to_string(&mut s).unwrap(); write!(o, "{}", s.to_uppercase()).unwrap(); }
        "lines" => { let mut n = 0; for l in std::io::stdin().lines() { n += 1; writeln!(o, "{}: {}", n, l.unwrap()).unwrap(); o.flush().unwrap(); } }
        "stderr" => { eprintln!("{}", arg(2)); }
        "exit" => { std::process::exit(arg(2).parse().unwrap()); }
        "abort" => { std::process::abort(); }
        "sleep" => { std::thread::sleep(std::time::Duration::from_millis(arg(2).parse().unwrap())); writeln!(o, "slept").unwrap(); }
        "yes" => { loop { if writeln!(o, "y").is_err() { std::process::exit(3); } } }
        "version" => { writeln!(o, "wprobe 0.1.0").unwrap(); }
        "stdio" => { for fd in 0..3 { writeln!(o, "{} {}", fd, show(fd)).unwrap(); } }
        x => { eprintln!("wprobe: unknown command {:?}", x); std::process::exit(2); }
    }
}
