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
//! The peer is not trusted. Each half keeps its own index locally and never reads it back from
//! shared memory, and everything the peer writes (its index, record lengths) is validated: a
//! misbehaving peer makes the ring report [`RingError::Corrupt`], never undefined behaviour or a
//! panic.
//!
//! Sleeping is left to the caller (`Atomics.waitAsync` / `Atomics.notify` in JS, or a futex):
//! a consumer that finds the ring empty calls [`Consumer::prepare_wait`], and if that returns
//! `Some(v)` it waits on the `head` word ([`HEAD_OFFSET`]) while it still holds `v` (a producer
//! likewise on the `tail` word). `v` is the value read after the waiting flag was set, so a wake-up
//! between the check and the sleep is never lost. [`Grant::commit`] and
//! [`Message::release`] return true when the peer has to be woken, so notifications are only
//! sent to sleeping peers.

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

/// Errors from creating, attaching to, pushing into or popping from a ring.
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
    /// The peer wrote an impossible index or record length. The ring cannot be used any more.
    Corrupt,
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
            Self::Corrupt => f.write_str("ring corrupted by peer"),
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
        if ptr.is_null() || ptr as usize % 64 != 0 {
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

    /// Splits the ring into its two halves. Each half starts from the index currently stored in
    /// the region, so a party may attach to an active ring.
    pub fn split(self) -> (Producer, Consumer) {
        let s = Shared {
            base: self.base,
            capacity: self.capacity,
        };
        let head = s.head().load(Ordering::Acquire);
        let tail = s.tail().load(Ordering::Acquire);
        (Producer { s, head }, Consumer { s, tail })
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
        let off = HEADER_SIZE + (pos & (self.capacity - 1)) as usize;
        // SAFETY: the offset is masked into the data area.
        unsafe { self.base.as_ptr().add(off) }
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
    head: u32,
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
        let tail = self.s.tail().load(Ordering::Acquire);
        let skip = self.fit(len as u32, tail)?;
        Ok(Grant {
            p: self,
            skip,
            len: len as u32,
        })
    }

    /// The padding skip before a `len`-byte record given the consumer's `tail`.
    fn fit(&self, len: u32, tail: u32) -> Result<u32, RingError> {
        let cap = self.s.capacity;
        let head = self.head;
        let used = head.wrapping_sub(tail);
        if used > cap || tail % 4 != 0 {
            return Err(RingError::Corrupt);
        }
        let free = cap - used;
        let record = LEN_SIZE + padded(len);
        let to_end = cap - (head & (cap - 1));
        let skip = if to_end < record { to_end } else { 0 };
        if skip + record > free {
            return Err(RingError::Full);
        }
        Ok(skip)
    }

    /// Copies `msg` into the ring. Returns whether the consumer must be notified.
    pub fn try_push(&mut self, msg: &[u8]) -> Result<bool, RingError> {
        let mut grant = self.try_reserve(msg.len())?;
        grant.buf().copy_from_slice(msg);
        Ok(grant.commit())
    }

    /// Call when [`Producer::try_push`] returned [`RingError::Full`]. Returns `Some(v)`: sleep on
    /// the `tail` word ([`TAIL_OFFSET`]) while it still holds `v`; or `None` if space was freed
    /// meanwhile (or the ring is corrupt, or `len` can never fit) and the push should be retried.
    pub fn prepare_wait(&mut self, len: usize) -> Option<u32> {
        self.s.producer_waiting().store(1, Ordering::SeqCst);
        let tail = self.s.tail().load(Ordering::SeqCst);
        let fits = len > self.max_message_len()
            || !matches!(self.fit(len as u32, tail), Err(RingError::Full));
        if fits {
            self.s.producer_waiting().store(0, Ordering::Relaxed);
            return None;
        }
        Some(tail)
    }
}

/// Space reserved in the ring for one message. Dropping it without [`Grant::commit`] publishes
/// nothing.
#[derive(Debug)]
#[must_use = "nothing is sent until the grant is committed"]
pub struct Grant<'a> {
    p: &'a mut Producer,
    skip: u32,
    len: u32,
}

impl Grant<'_> {
    /// The message bytes, contiguous in shared memory.
    pub fn buf(&mut self) -> &mut [u8] {
        let start = self.p.head.wrapping_add(self.skip).wrapping_add(LEN_SIZE);
        // SAFETY: the reserved bytes are owned by the producer until `head` is published, and do
        // not wrap.
        unsafe { core::slice::from_raw_parts_mut(self.p.s.data(start), self.len as usize) }
    }

    /// Publishes the message. Returns whether the consumer must be notified.
    pub fn commit(self) -> bool {
        let s = self.p.s;
        if self.skip > 0 {
            write_len(s.data(self.p.head), PAD);
        }
        let start = self.p.head.wrapping_add(self.skip);
        write_len(s.data(start), self.len);
        self.p.head = start.wrapping_add(LEN_SIZE + padded(self.len));
        s.head().store(self.p.head, Ordering::SeqCst);
        s.consumer_waiting().swap(0, Ordering::SeqCst) != 0
    }
}

/// Reading half of a [`Ring`].
#[derive(Debug)]
pub struct Consumer {
    s: Shared,
    tail: u32,
}

// SAFETY: see `Ring`.
unsafe impl Send for Consumer {}

impl Consumer {
    /// Returns the oldest message, `Ok(None)` if the ring is empty, or [`RingError::Corrupt`] if
    /// the producer wrote an invalid index or record.
    ///
    /// The message is only consumed by [`Message::release`]; dropping it leaves it in the ring
    /// and the next call returns it again.
    pub fn try_pop(&mut self) -> Result<Option<Message<'_>>, RingError> {
        let cap = self.s.capacity;
        let mut tail = self.tail;
        let head = self.s.head().load(Ordering::Acquire);
        let mut avail = head.wrapping_sub(tail);
        if avail == 0 {
            return Ok(None);
        }
        if avail > cap || avail % 4 != 0 {
            return Err(RingError::Corrupt);
        }
        let mut len = read_len(self.s.data(tail));
        if len == PAD {
            let skip = cap - (tail & (cap - 1));
            if skip >= avail {
                return Err(RingError::Corrupt);
            }
            tail = tail.wrapping_add(skip);
            avail -= skip;
            len = read_len(self.s.data(tail));
        }
        if len > cap / 2 - LEN_SIZE {
            return Err(RingError::Corrupt);
        }
        let record = LEN_SIZE + padded(len);
        if record > avail || (tail & (cap - 1)) + record > cap {
            return Err(RingError::Corrupt);
        }
        Ok(Some(Message { c: self, tail, len }))
    }

    /// True if the producer has published data that was not consumed yet.
    pub fn has_messages(&self) -> bool {
        self.s.head().load(Ordering::Acquire) != self.tail
    }

    /// Call when [`Consumer::try_pop`] returned `Ok(None)`. Returns `Some(v)`: sleep on the `head`
    /// word ([`HEAD_OFFSET`]) while it still holds `v`; or `None` if a message arrived meanwhile and
    /// the caller should pop instead.
    pub fn prepare_wait(&mut self) -> Option<u32> {
        self.s.consumer_waiting().store(1, Ordering::SeqCst);
        let head = self.s.head().load(Ordering::SeqCst);
        if head != self.tail {
            self.s.consumer_waiting().store(0, Ordering::Relaxed);
            return None;
        }
        Some(head)
    }
}

/// A message read from the ring. Call [`Message::release`] to consume it.
#[derive(Debug)]
#[must_use = "a message stays in the ring until it is released"]
pub struct Message<'a> {
    c: &'a mut Consumer,
    tail: u32,
    len: u32,
}

impl Message<'_> {
    /// The message bytes, borrowed from shared memory. The length is validated; the content is
    /// whatever the peer wrote and must be treated as untrusted input.
    pub fn bytes(&self) -> &[u8] {
        let start = self.tail.wrapping_add(LEN_SIZE);
        // SAFETY: `try_pop` checked that the record lies inside the data area and was published.
        unsafe { core::slice::from_raw_parts(self.c.s.data(start), self.len as usize) }
    }

    /// Consumes the message. Returns whether the producer must be notified.
    pub fn release(self) -> bool {
        let s = self.c.s;
        self.c.tail = self.tail.wrapping_add(LEN_SIZE + padded(self.len));
        s.tail().store(self.c.tail, Ordering::SeqCst);
        s.producer_waiting().swap(0, Ordering::SeqCst) != 0
    }
}

fn write_len(p: *mut u8, len: u32) {
    // SAFETY: record headers are 4-aligned and inside the data area owned by the producer.
    unsafe { (p as *mut u32).write(len.to_le()) }
}

fn read_len(p: *mut u8) -> u32 {
    // SAFETY: record headers are 4-aligned and inside the data area.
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

    fn word(buf: &mut [Line], off: usize) -> &AtomicU32 {
        unsafe { &*(buf.as_mut_ptr().cast::<u8>().add(off) as *const AtomicU32) }
    }

    fn pop(c: &mut Consumer) -> Option<Vec<u8>> {
        let m = c.try_pop().unwrap()?;
        let v = m.bytes().to_vec();
        m.release();
        Some(v)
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
            assert_eq!(pop(&mut c).unwrap(), msg);
            assert!(c.try_pop().unwrap().is_none());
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
            assert_eq!(pop(&mut c).unwrap(), [i; 8]);
        }
        assert!(c.try_pop().unwrap().is_none());
    }

    #[test]
    fn zero_copy_grant_and_empty_message() {
        let mut buf = region(128);
        let (mut p, mut c) = ring(&mut buf, 128).split();
        let mut g = p.try_reserve(5).unwrap();
        g.buf().copy_from_slice(b"hello");
        g.commit();
        drop(p.try_reserve(7).unwrap()); // an uncommitted grant publishes nothing
        p.try_push(&[]).unwrap();
        assert_eq!(pop(&mut c).unwrap(), b"hello");
        assert_eq!(pop(&mut c).unwrap(), b"");
        assert!(c.try_pop().unwrap().is_none());
    }

    #[test]
    fn notification_only_when_peer_waits() {
        let mut buf = region(64);
        let (mut p, mut c) = ring(&mut buf, 64).split();
        assert!(!p.try_push(b"a").unwrap());
        assert!(!c.try_pop().unwrap().unwrap().release());
        assert_eq!(c.prepare_wait(), Some(8)); // head after "a" (4-byte length + padded byte)
        assert!(p.try_push(b"b").unwrap());
        assert!(!p.try_push(b"c").unwrap());
        assert_eq!(c.prepare_wait(), None); // messages pending
        while p.try_push(&[0; 20]).is_ok() {}
        assert!(p.prepare_wait(20).is_some());
        assert!(c.try_pop().unwrap().unwrap().release());
        assert!(!c.try_pop().unwrap().unwrap().release());
    }

    #[test]
    fn wait_values_are_the_words_to_sleep_on() {
        let mut buf = region(64);
        let (mut p, mut c) = ring(&mut buf, 64).split();
        assert_eq!(c.prepare_wait(), Some(0));
        while p.try_push(&[1; 20]).is_ok() {}
        let tail = p.prepare_wait(20).unwrap();
        assert_eq!(tail, word(&mut buf, TAIL_OFFSET).load(Ordering::SeqCst));
        assert!(c.try_pop().unwrap().unwrap().release());
        // the tail moved: a futex wait on the old value returns at once
        assert_ne!(word(&mut buf, TAIL_OFFSET).load(Ordering::SeqCst), tail);
        assert_eq!(p.prepare_wait(20), None);
        assert_eq!(p.prepare_wait(29), None); // can never fit: do not sleep
    }

    #[test]
    fn dropped_message_is_not_consumed() {
        let mut buf = region(64);
        let (mut p, mut c) = ring(&mut buf, 64).split();
        while p.try_push(&[7; 20]).is_ok() {}
        assert!(p.prepare_wait(20).is_some());
        drop(c.try_pop().unwrap().unwrap());
        assert_eq!(p.try_push(&[7; 20]).unwrap_err(), RingError::Full);
        // the release that actually frees space reports the wake-up
        assert!(c.try_pop().unwrap().unwrap().release());
        p.try_push(&[8; 20]).unwrap();
    }

    #[test]
    fn attach_resumes_indices() {
        let mut buf = region(64);
        let (mut p, mut c) = ring(&mut buf, 64).split();
        p.try_push(b"one").unwrap();
        p.try_push(b"two").unwrap();
        assert_eq!(pop(&mut c).unwrap(), b"one");
        let len = buf.len() * 64;
        let r = unsafe { Ring::attach(buf.as_mut_ptr().cast(), len) }.unwrap();
        let (mut p2, mut c2) = r.split();
        p2.try_push(b"three").unwrap();
        assert_eq!(pop(&mut c2).unwrap(), b"two");
        assert_eq!(pop(&mut c2).unwrap(), b"three");
    }

    #[test]
    fn corrupt_peer_indices() {
        let mut buf = region(64);
        let (mut p, mut c) = ring(&mut buf, 64).split();
        // consumer claims to have read more than was written
        word(&mut buf, TAIL_OFFSET).store(8, Ordering::SeqCst);
        assert_eq!(p.try_push(b"x").unwrap_err(), RingError::Corrupt);
        assert_eq!(p.prepare_wait(1), None);
        word(&mut buf, TAIL_OFFSET).store(0, Ordering::SeqCst);
        // producer claims more than the capacity, or a misaligned head
        word(&mut buf, HEAD_OFFSET).store(68, Ordering::SeqCst);
        assert_eq!(c.try_pop().unwrap_err(), RingError::Corrupt);
        word(&mut buf, HEAD_OFFSET).store(6, Ordering::SeqCst);
        assert_eq!(c.try_pop().unwrap_err(), RingError::Corrupt);
    }

    #[test]
    fn corrupt_record_lengths() {
        for (len, head) in [(29u32, 36u32), (8, 8), (PAD, 64)] {
            let mut buf = region(64);
            let (_p, mut c) = ring(&mut buf, 64).split();
            word(&mut buf, HEADER_SIZE).store(len, Ordering::SeqCst);
            word(&mut buf, HEAD_OFFSET).store(head, Ordering::SeqCst);
            assert_eq!(c.try_pop().unwrap_err(), RingError::Corrupt, "len {len:#x}");
        }
        // a record placed so that it would run past the end of the data area
        let mut buf = region(64);
        let (mut p, mut c) = ring(&mut buf, 64).split();
        for _ in 0..3 {
            p.try_push(&[0; 12]).unwrap(); // 16 bytes each
            pop(&mut c).unwrap();
        }
        word(&mut buf, HEADER_SIZE + 48).store(20, Ordering::SeqCst);
        word(&mut buf, HEAD_OFFSET).store(48 + 24 + 16, Ordering::SeqCst);
        assert_eq!(c.try_pop().unwrap_err(), RingError::Corrupt);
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
                    let Some(m) = c.try_pop().unwrap() else {
                        std::hint::spin_loop();
                        continue;
                    };
                    let b = m.bytes();
                    assert_eq!(b.len(), (next % 61) as usize + 4);
                    assert_eq!(u32::from_le_bytes(b[..4].try_into().unwrap()), next);
                    for (j, &x) in b[4..].iter().enumerate() {
                        assert_eq!(x, (next as usize + j) as u8);
                    }
                    m.release();
                    next += 1;
                }
            });
        });
    }
}
