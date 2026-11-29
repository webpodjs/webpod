//! Lock-free SPSC message ring in shared memory.
//!
//! Layout (all integers little-endian, offsets in bytes from the start of the region, which must
//! be 64-byte aligned):
//!
//! | Offset | Field | Written by |
//! |---|---|---|
//! | 0 | `magic` = [`MAGIC`] | creator |
//! | 4 | `version` = [`VERSION`] | creator |
//! | 8 | `capacity`: data area size, a power of two | creator |
//! | 64 | `head`: bytes ever written (wrapping `u32`) | producer |
//! | 128 | `tail`: bytes ever read (wrapping `u32`) | consumer |
//! | 192 | `consumer_waiting`: 1 while the consumer sleeps on `head` | both |
//! | 196 | `producer_waiting`: 1 while the producer sleeps on `tail` | both |
//! | 256 | data area, `capacity` bytes | |
//!
//! A record is a `u32` payload length followed by the payload, padded to 4 bytes. A record never
//! wraps: when it does not fit before the end of the data area, the producer writes the length
//! [`PAD`] and continues at offset 0. The producer publishes records by storing `head` with
//! release ordering; the consumer frees them by storing `tail` with release ordering.
//!
//! Sleeping is left to the caller (`Atomics.waitAsync` / `Atomics.notify` in JS, or a futex):
//! a consumer that finds the ring empty calls [`Consumer::prepare_wait`], and if that returns
//! true it waits on the `head` word ([`HEAD_OFFSET`]). [`Producer::commit`] returns true when
//! the consumer has to be woken, so notifications are only sent to sleeping peers.

use core::fmt;
use core::ptr::NonNull;
use core::sync::atomic::{AtomicU32, Ordering};

/// `"WPRG"` in little-endian byte order.
pub const MAGIC: u32 = u32::from_le_bytes(*b"WPRG");
/// Layout version.
pub const VERSION: u32 = 1;
/// Size of the header before the data area.
pub const HEADER_SIZE: usize = 256;
/// Offset of the `head` word; consumers wait on it.
pub const HEAD_OFFSET: usize = 64;
/// Offset of the `tail` word; producers wait on it.
pub const TAIL_OFFSET: usize = 128;
/// Offset of the `consumer_waiting` flag.
pub const CONSUMER_WAITING_OFFSET: usize = 192;
/// Offset of the `producer_waiting` flag.
pub const PRODUCER_WAITING_OFFSET: usize = 196;
/// Record length marking the unused end of the data area.
pub const PAD: u32 = u32::MAX;
/// Smallest supported data area.
pub const MIN_CAPACITY: u32 = 64;
/// Largest supported data area.
pub const MAX_CAPACITY: u32 = 1 << 30;

const LEN_SIZE: u32 = 4;

/// Errors from creating, attaching to or pushing into a ring.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RingError {
    /// The region pointer is not 64-byte aligned.
    Misaligned,
    /// The region is too small for the header and the requested data area.
    RegionTooSmall,
    /// The capacity is not a power of two in `MIN_CAPACITY..=MAX_CAPACITY`.
    BadCapacity(u32),
    /// The region does not start with [`MAGIC`].
    BadMagic(u32),
    /// The region uses another layout version.
    BadVersion(u32),
    /// The message is larger than [`Ring::max_message_len`].
    TooLarge(usize),
    /// Not enough free space right now; retry after the consumer catches up.
    Full,
}

impl fmt::Display for RingError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Misaligned => f.write_str("ring region is not 64-byte aligned"),
            Self::RegionTooSmall => f.write_str("ring region is too small"),
            Self::BadCapacity(c) => write!(f, "bad ring capacity {c}"),
            Self::BadMagic(m) => write!(f, "bad ring magic {m:#010x}"),
            Self::BadVersion(v) => write!(f, "unsupported ring version {v}"),
            Self::TooLarge(n) => write!(f, "message of {n} bytes does not fit the ring"),
            Self::Full => f.write_str("ring is full"),
        }
    }
}

impl core::error::Error for RingError {}

/// A ring living in a shared memory region. Split it into one [`Producer`] and one [`Consumer`].
#[derive(Debug)]
pub struct Ring {
    base: NonNull<u8>,
    capacity: u32,
}

// SAFETY: all shared state is accessed through atomics or through data bytes whose ownership is
// handed over by the head/tail protocol.
unsafe impl Send for Ring {}

impl Ring {
    /// Region size needed for a ring with `capacity` data bytes.
    pub const fn region_size(capacity: u32) -> usize {
        HEADER_SIZE + capacity as usize
    }

    /// Formats a new, empty ring in `len` bytes at `ptr`.
    ///
    /// # Safety
    ///
    /// `ptr..ptr+len` must be valid for reads and writes for as long as the ring and its halves
    /// are used, must not be accessed except through the ring protocol, and no other party may use
    /// the region while it is being initialised.
    pub unsafe fn init(ptr: *mut u8, len: usize, capacity: u32) -> Result<Ring, RingError> {
        let ring = Self::check(ptr, len, capacity)?;
        for off in (0..HEADER_SIZE).step_by(4) {
            ring.word(off).store(0, Ordering::Relaxed);
        }
        ring.word(8).store(capacity, Ordering::Relaxed);
        ring.word(4).store(VERSION, Ordering::Relaxed);
        ring.word(0).store(MAGIC, Ordering::Release);
        Ok(ring)
    }

    /// Attaches to a ring that was formatted by [`Ring::init`] (possibly by another Worker).
    ///
    /// # Safety
    ///
    /// Same requirements as [`Ring::init`], except that the region is already formatted. At most
    /// one producer and one consumer may exist across all parties attached to the region.
    pub unsafe fn attach(ptr: *mut u8, len: usize) -> Result<Ring, RingError> {
        if len < HEADER_SIZE {
            return Err(RingError::RegionTooSmall);
        }
        if ptr as usize % 64 != 0 {
            return Err(RingError::Misaligned);
        }
        // SAFETY: the header is in bounds and aligned, checked above.
        let word = |off: usize| unsafe { &*(ptr.add(off) as *const AtomicU32) };
        let magic = word(0).load(Ordering::Acquire);
        if magic != MAGIC {
            return Err(RingError::BadMagic(magic));
        }
        let version = word(4).load(Ordering::Relaxed);
        if version != VERSION {
            return Err(RingError::BadVersion(version));
        }
        Self::check(ptr, len, word(8).load(Ordering::Relaxed))
    }

    fn check(ptr: *mut u8, len: usize, capacity: u32) -> Result<Ring, RingError> {
        let base = NonNull::new(ptr).ok_or(RingError::Misaligned)?;
        if ptr as usize % 64 != 0 {
            return Err(RingError::Misaligned);
        }
        if !capacity.is_power_of_two() || !(MIN_CAPACITY..=MAX_CAPACITY).contains(&capacity) {
            return Err(RingError::BadCapacity(capacity));
        }
        if len < Self::region_size(capacity) {
            return Err(RingError::RegionTooSmall);
        }
        Ok(Ring { base, capacity })
    }

    /// Data area size in bytes.
    pub fn capacity(&self) -> u32 {
        self.capacity
    }

    /// Largest payload that can always be pushed into an empty ring.
    pub fn max_message_len(&self) -> usize {
        (self.capacity / 2 - LEN_SIZE) as usize
    }

    /// Splits the ring into its two halves.
    pub fn split(self) -> (Producer, Consumer) {
        let shared = Shared {
            base: self.base,
            capacity: self.capacity,
        };
        (Producer { s: shared }, Consumer { s: shared })
    }

    /// The producer half only, for a party that only writes.
    pub fn into_producer(self) -> Producer {
        self.split().0
    }

    /// The consumer half only, for a party that only reads.
    pub fn into_consumer(self) -> Consumer {
        self.split().1
    }

    fn word(&self, off: usize) -> &AtomicU32 {
        // SAFETY: `off` is a 4-aligned header offset inside the checked region.
        unsafe { &*(self.base.as_ptr().add(off) as *const AtomicU32) }
    }
}

#[derive(Debug, Clone, Copy)]
struct Shared {
    base: NonNull<u8>,
    capacity: u32,
}

impl Shared {
    fn word(&self, off: usize) -> &AtomicU32 {
        // SAFETY: `off` is a 4-aligned header offset inside the region checked by `Ring`.
        unsafe { &*(self.base.as_ptr().add(off) as *const AtomicU32) }
    }

    fn data(&self, pos: u32) -> *mut u8 {
        // SAFETY: the offset is masked into the data area.
        unsafe {
            self.base
                .as_ptr()
                .add(HEADER_SIZE + (pos & (self.capacity - 1)) as usize)
        }
    }

    fn head(&self) -> &AtomicU32 {
        self.word(HEAD_OFFSET)
    }

    fn tail(&self) -> &AtomicU32 {
        self.word(TAIL_OFFSET)
    }

    fn consumer_waiting(&self) -> &AtomicU32 {
        self.word(CONSUMER_WAITING_OFFSET)
    }

    fn producer_waiting(&self) -> &AtomicU32 {
        self.word(PRODUCER_WAITING_OFFSET)
    }
}

const fn padded(len: u32) -> u32 {
    (len + 3) & !3
}

/// Writing half of a [`Ring`].
#[derive(Debug)]
pub struct Producer {
    s: Shared,
}

// SAFETY: see `Ring`.
unsafe impl Send for Producer {}

impl Producer {
    /// Largest payload that can always be pushed into an empty ring.
    pub fn max_message_len(&self) -> usize {
        (self.s.capacity / 2 - LEN_SIZE) as usize
    }

    /// Reserves space for a `len`-byte message. Fill [`Grant::buf`] and [`Grant::commit`] it.
    pub fn try_reserve(&mut self, len: usize) -> Result<Grant<'_>, RingError> {
        if len > self.max_message_len() {
            return Err(RingError::TooLarge(len));
        }
        let len = len as u32;
        let cap = self.s.capacity;
        let head = self.s.head().load(Ordering::Relaxed);
        let tail = self.s.tail().load(Ordering::Acquire);
        let free = cap - head.wrapping_sub(tail);
        let record = LEN_SIZE + padded(len);
        let to_end = cap - (head & (cap - 1));
        let skip = if to_end < record { to_end } else { 0 };
        if skip + record > free {
            return Err(RingError::Full);
        }
        Ok(Grant {
            p: self,
            head,
            skip,
            len,
        })
    }

    /// Copies `msg` into the ring. Returns whether the consumer must be notified.
    pub fn try_push(&mut self, msg: &[u8]) -> Result<bool, RingError> {
        let mut grant = self.try_reserve(msg.len())?;
        grant.buf().copy_from_slice(msg);
        Ok(grant.commit())
    }

    /// Call when [`Producer::try_push`] returned [`RingError::Full`], before sleeping on the
    /// `tail` word. Returns false if space was freed meanwhile and the push should be retried
    /// instead of sleeping.
    pub fn prepare_wait(&mut self, len: usize) -> bool {
        self.s.producer_waiting().store(1, Ordering::SeqCst);
        if self.try_reserve(len).is_ok() {
            self.s.producer_waiting().store(0, Ordering::Relaxed);
            return false;
        }
        true
    }
}

/// Space reserved in the ring for one message.
#[derive(Debug)]
pub struct Grant<'a> {
    p: &'a mut Producer,
    head: u32,
    skip: u32,
    len: u32,
}

impl Grant<'_> {
    /// The message bytes, contiguous in shared memory.
    pub fn buf(&mut self) -> &mut [u8] {
        let start = self.head.wrapping_add(self.skip).wrapping_add(LEN_SIZE);
        // SAFETY: the reserved bytes are owned by the producer until `head` is published, and do
        // not wrap.
        unsafe { core::slice::from_raw_parts_mut(self.p.s.data(start), self.len as usize) }
    }

    /// Publishes the message. Returns whether the consumer must be notified.
    pub fn commit(self) -> bool {
        let s = self.p.s;
        if self.skip > 0 {
            write_len(s.data(self.head), PAD);
        }
        let start = self.head.wrapping_add(self.skip);
        write_len(s.data(start), self.len);
        let new_head = start.wrapping_add(LEN_SIZE + padded(self.len));
        s.head().store(new_head, Ordering::SeqCst);
        s.consumer_waiting().swap(0, Ordering::SeqCst) != 0
    }
}

/// Reading half of a [`Ring`].
#[derive(Debug)]
pub struct Consumer {
    s: Shared,
}

// SAFETY: see `Ring`.
unsafe impl Send for Consumer {}

impl Consumer {
    /// Returns the oldest message, or `None` if the ring is empty. The message is freed when the
    /// returned [`Message`] is released or dropped.
    pub fn try_pop(&mut self) -> Option<Message<'_>> {
        let cap = self.s.capacity;
        let mut tail = self.s.tail().load(Ordering::Relaxed);
        let head = self.s.head().load(Ordering::Acquire);
        if head == tail {
            return None;
        }
        let mut len = read_len(self.s.data(tail));
        if len == PAD {
            tail = tail.wrapping_add(cap - (tail & (cap - 1)));
            len = read_len(self.s.data(tail));
        }
        Some(Message { c: self, tail, len })
    }

    /// True if at least one message is waiting.
    pub fn has_messages(&self) -> bool {
        self.s.head().load(Ordering::Acquire) != self.s.tail().load(Ordering::Relaxed)
    }

    /// Call when [`Consumer::try_pop`] returned `None`, before sleeping on the `head` word.
    /// Returns false if a message arrived meanwhile and the caller should pop instead of sleeping.
    pub fn prepare_wait(&mut self) -> bool {
        self.s.consumer_waiting().store(1, Ordering::SeqCst);
        if self.has_messages() {
            self.s.consumer_waiting().store(0, Ordering::Relaxed);
            return false;
        }
        true
    }
}

/// A message read from the ring.
#[derive(Debug)]
pub struct Message<'a> {
    c: &'a mut Consumer,
    tail: u32,
    len: u32,
}

impl Message<'_> {
    /// The message bytes, borrowed from shared memory.
    pub fn bytes(&self) -> &[u8] {
        let start = self.tail.wrapping_add(LEN_SIZE);
        // SAFETY: the bytes were published by the producer and stay ours until `tail` moves.
        unsafe { core::slice::from_raw_parts(self.c.s.data(start), self.len as usize) }
    }

    /// Frees the message. Returns whether the producer must be notified.
    pub fn release(self) -> bool {
        let s = self.c.s;
        let new_tail = self.tail.wrapping_add(LEN_SIZE + padded(self.len));
        core::mem::forget(self);
        s.tail().store(new_tail, Ordering::SeqCst);
        s.producer_waiting().swap(0, Ordering::SeqCst) != 0
    }
}

impl Drop for Message<'_> {
    fn drop(&mut self) {
        let new_tail = self.tail.wrapping_add(LEN_SIZE + padded(self.len));
        self.c.s.tail().store(new_tail, Ordering::SeqCst);
    }
}

fn write_len(p: *mut u8, len: u32) {
    // SAFETY: record headers are 4-aligned and inside the data area owned by the producer.
    unsafe { (p as *mut u32).write(len.to_le()) }
}

fn read_len(p: *mut u8) -> u32 {
    // SAFETY: record headers are 4-aligned and were published by the producer.
    u32::from_le(unsafe { (p as *const u32).read() })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::vec::Vec;

    #[repr(C, align(64))]
    struct Line([u8; 64]);

    fn region(capacity: u32) -> Vec<Line> {
        let lines = Ring::region_size(capacity).div_ceil(64);
        (0..lines).map(|_| Line([0xAA; 64])).collect()
    }

    fn ring(buf: &mut [Line], capacity: u32) -> Ring {
        let len = buf.len() * 64;
        unsafe { Ring::init(buf.as_mut_ptr().cast(), len, capacity) }.unwrap()
    }

    #[test]
    fn rejects_bad_regions() {
        let mut buf = region(256);
        let ptr: *mut u8 = buf.as_mut_ptr().cast();
        let len = buf.len() * 64;
        unsafe {
            assert_eq!(
                Ring::init(ptr, len, 100).unwrap_err(),
                RingError::BadCapacity(100)
            );
            assert_eq!(
                Ring::init(ptr, len, 512).unwrap_err(),
                RingError::RegionTooSmall
            );
            assert_eq!(
                Ring::init(ptr.add(4), len - 4, 64).unwrap_err(),
                RingError::Misaligned
            );
            assert_eq!(
                Ring::attach(ptr, len).unwrap_err(),
                RingError::BadMagic(0xAAAA_AAAA)
            );
            Ring::init(ptr, len, 256).unwrap();
            assert_eq!(Ring::attach(ptr, len).unwrap().capacity(), 256);
        }
    }

    #[test]
    fn push_pop_wraps_with_padding() {
        let mut buf = region(64);
        let (mut p, mut c) = ring(&mut buf, 64).split();
        assert_eq!(p.max_message_len(), 28);
        assert_eq!(p.try_push(&[0; 29]).unwrap_err(), RingError::TooLarge(29));
        for round in 0..100u8 {
            let msg: Vec<u8> = (0..(round as usize % 29))
                .map(|i| i as u8 ^ round)
                .collect();
            p.try_push(&msg).unwrap();
            let m = c.try_pop().unwrap();
            assert_eq!(m.bytes(), &msg[..]);
            m.release();
            assert!(c.try_pop().is_none());
        }
    }

    #[test]
    fn full_and_drained() {
        let mut buf = region(64);
        let (mut p, mut c) = ring(&mut buf, 64).split();
        let mut n = 0;
        while p.try_push(&[n; 8]).is_ok() {
            n += 1;
        }
        assert_eq!(n, 5); // 5 records of 12 bytes in 64
        assert_eq!(p.try_push(&[0; 8]).unwrap_err(), RingError::Full);
        for i in 0..n {
            assert_eq!(c.try_pop().unwrap().bytes(), &[i; 8]);
        }
        assert!(c.try_pop().is_none());
    }

    #[test]
    fn zero_copy_grant_and_empty_message() {
        let mut buf = region(128);
        let (mut p, mut c) = ring(&mut buf, 128).split();
        let mut g = p.try_reserve(5).unwrap();
        g.buf().copy_from_slice(b"hello");
        g.commit();
        p.try_push(&[]).unwrap();
        assert_eq!(c.try_pop().unwrap().bytes(), b"hello");
        assert_eq!(c.try_pop().unwrap().bytes(), b"");
        assert!(c.try_pop().is_none());
    }

    #[test]
    fn notification_only_when_peer_waits() {
        let mut buf = region(64);
        let (mut p, mut c) = ring(&mut buf, 64).split();
        assert!(!p.try_push(b"a").unwrap());
        c.try_pop().unwrap().release();
        assert!(c.prepare_wait());
        assert!(p.try_push(b"b").unwrap());
        assert!(!p.try_push(b"c").unwrap());
        assert!(!c.prepare_wait()); // messages pending
        while p.try_push(&[0; 20]).is_ok() {}
        assert!(p.prepare_wait(20));
        let m = c.try_pop().unwrap();
        assert!(m.release());
        assert!(!c.try_pop().unwrap().release());
    }

    #[test]
    fn threaded_stress() {
        let mut buf = region(1024);
        let (mut p, mut c) = ring(&mut buf, 1024).split();
        const N: u32 = 200_000;
        std::thread::scope(|s| {
            s.spawn(move || {
                let mut msg = [0u8; 64];
                for i in 0..N {
                    let len = (i % 61) as usize + 4;
                    msg[..4].copy_from_slice(&i.to_le_bytes());
                    for (j, b) in msg[4..len].iter_mut().enumerate() {
                        *b = (i as usize + j) as u8;
                    }
                    while p.try_push(&msg[..len]).is_err() {
                        std::hint::spin_loop();
                    }
                }
            });
            s.spawn(move || {
                let mut next = 0u32;
                while next < N {
                    let Some(m) = c.try_pop() else {
                        std::hint::spin_loop();
                        continue;
                    };
                    let b = m.bytes();
                    assert_eq!(b.len(), (next % 61) as usize + 4);
                    assert_eq!(u32::from_le_bytes(b[..4].try_into().unwrap()), next);
                    for (j, &x) in b[4..].iter().enumerate() {
                        assert_eq!(x, (next as usize + j) as u8);
                    }
                    next += 1;
                }
            });
        });
    }
}
