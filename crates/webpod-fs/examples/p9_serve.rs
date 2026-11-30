//! Serves an in-memory workspace over 9P2000.L on a Unix socket, for testing the server with
//! independent clients (see `tests/p9-go`).
//!
//! cargo run -p webpod-fs --example p9_serve -- /tmp/p9.sock
//!
//! With `P9_RECORD=<prefix>`, the request messages of the n-th connection are appended to
//! `<prefix>.<n>` as received (each starts with its 9P size), for replaying a client's trace
//! against another server.

use std::future::Future;
use std::io::{Read, Write};
use std::os::unix::net::UnixListener;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use webpod_fs::p9::P9Server;
use webpod_fs::workspace::{MemoryContent, MemoryLogFile, Workspace, WorkspaceOptions};

/// The in-memory backends never wait, so polling once is enough.
fn block_on<F: Future>(f: F) -> F::Output {
    let mut f = pin!(f);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = f.as_mut().poll(&mut cx) {
            return v;
        }
    }
}

fn main() -> std::io::Result<()> {
    let path = std::env::args()
        .nth(1)
        .expect("usage: p9_serve <socket path>");
    let record = std::env::var("P9_RECORD").ok();
    let _ = std::fs::remove_file(&path);
    let listener = UnixListener::bind(&path)?;
    let mut ws = block_on(Workspace::open(
        MemoryContent::default(),
        <[MemoryLogFile; 2]>::default(),
        WorkspaceOptions::default(),
    ))
    .expect("open workspace");
    eprintln!("serving 9P2000.L on {path}");
    for (n, conn) in listener.incoming().enumerate() {
        let mut conn = conn?;
        let mut trace = match &record {
            Some(p) => Some(std::io::BufWriter::new(std::fs::File::create(format!(
                "{p}.{n}"
            ))?)),
            None => None,
        };
        let mut srv = P9Server::new(1 << 20);
        loop {
            let mut size = [0u8; 4];
            if conn.read_exact(&mut size).is_err() {
                break;
            }
            let n = u32::from_le_bytes(size) as usize;
            if !(7..=(2 << 20)).contains(&n) {
                break;
            }
            let mut msg = vec![0u8; n];
            msg[..4].copy_from_slice(&size);
            conn.read_exact(&mut msg[4..])?;
            if let Some(t) = trace.as_mut() {
                t.write_all(&msg)?;
            }
            if let Some(reply) = block_on(srv.handle(&mut ws, &msg)) {
                conn.write_all(&reply)?;
            }
        }
        block_on(srv.reset(&mut ws));
    }
    Ok(())
}
