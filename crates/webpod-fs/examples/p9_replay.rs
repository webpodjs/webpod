//! Replays a 9P request trace (recorded by `p9_serve` with `P9_RECORD`) against an in-memory
//! workspace and prints, per message type, the count, the errors and the server time.
//!
//!     cargo run --release -p webpod-fs --example p9_replay -- /tmp/trace.2

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::pin;
use std::task::{Context, Poll, Waker};
use std::time::Instant;

use webpod_fs::p9::P9Server;
use webpod_fs::workspace::{MemoryContent, MemoryLogFile, Workspace, WorkspaceOptions};

fn block_on<F: Future>(f: F) -> F::Output {
    let mut f = pin!(f);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = f.as_mut().poll(&mut cx) {
            return v;
        }
    }
}

fn main() {
    let path = std::env::args().nth(1).expect("usage: p9_replay <trace>");
    let trace = std::fs::read(&path).expect("read trace");
    let mut msgs = Vec::new();
    let mut o = 0;
    while o + 4 <= trace.len() {
        let n = u32::from_le_bytes(trace[o..o + 4].try_into().unwrap()) as usize;
        msgs.push(&trace[o..o + n]);
        o += n;
    }
    let mut ws = block_on(Workspace::open(
        MemoryContent::default(),
        <[MemoryLogFile; 2]>::default(),
        WorkspaceOptions::default(),
    ))
    .expect("open workspace");
    let mut srv = P9Server::new(1 << 20);
    // type -> (count, errors, nanoseconds)
    let mut by: BTreeMap<u8, (u64, u64, u128)> = BTreeMap::new();
    let t0 = Instant::now();
    for m in &msgs {
        let t = Instant::now();
        let r = block_on(srv.handle(&mut ws, m)).expect("reply");
        let e = by.entry(m[4]).or_default();
        e.0 += 1;
        e.1 += u64::from(r[4] == 7);
        e.2 += t.elapsed().as_nanos();
    }
    let total = t0.elapsed();
    println!(
        "{} messages in {:.1} ms ({:.2} us each)",
        msgs.len(),
        total.as_secs_f64() * 1e3,
        total.as_secs_f64() * 1e6 / msgs.len() as f64
    );
    for (ty, (n, err, ns)) in by {
        println!(
            "type {ty:3}: {n:6} msgs, {err:5} errors, {:8.2} us each",
            ns as f64 / 1e3 / n as f64
        );
    }
}
