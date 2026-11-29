use core::future::Future;
use core::pin::pin;
use core::task::{Context, Poll, Waker};

/// Polls a future that never actually waits (memory backend) to completion.
pub(crate) fn block_on<F: Future>(fut: F) -> F::Output {
    let mut fut = pin!(fut);
    let mut cx = Context::from_waker(Waker::noop());
    loop {
        if let Poll::Ready(v) = fut.as_mut().poll(&mut cx) {
            return v;
        }
    }
}
