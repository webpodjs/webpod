//! Device side of a virtio 1.x split virtqueue over [`GuestMemory`].
//!
//! Used by engines that expose guest RAM and queue doorbells (see `docs/design/abi.md`, "virtqueue
//! mode"): the engine forwards the guest's queue configuration and kicks, and the host-side
//! device backend pops descriptor chains, processes them and pushes used elements back. All data
//! read from the guest is validated; a malformed queue yields [`QueueError`] instead of a panic.

use core::fmt;

use crate::mem::{GuestMemory, MemError};

/// Descriptor continues in `next`.
pub const VIRTQ_DESC_F_NEXT: u16 = 1;
/// Descriptor is device-writable.
pub const VIRTQ_DESC_F_WRITE: u16 = 2;
/// Descriptor points to an indirect descriptor table.
pub const VIRTQ_DESC_F_INDIRECT: u16 = 4;
/// Driver flag in the available ring: do not interrupt.
pub const VIRTQ_AVAIL_F_NO_INTERRUPT: u16 = 1;
/// Device flag in the used ring: do not notify.
pub const VIRTQ_USED_F_NO_NOTIFY: u16 = 1;
/// Largest queue size allowed by the virtio specification.
pub const MAX_QUEUE_SIZE: u16 = 32768;

/// Errors caused by a malformed queue or by out-of-range guest addresses.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueError {
    /// Queue size is zero, not a power of two or above [`MAX_QUEUE_SIZE`].
    BadSize(u16),
    /// A ring or table address is not suitably aligned.
    Misaligned(u64),
    /// The driver claims more available entries than the queue holds.
    AvailOverrun(u16),
    /// A descriptor index is outside its table.
    BadIndex(u16),
    /// A chain is longer than its table, i.e. it loops.
    ChainLoop,
    /// An indirect descriptor is malformed (nested, empty, chained or misaligned).
    BadIndirect,
    /// A device-readable descriptor follows a device-writable one.
    ReadAfterWrite,
    /// Guest memory access failed.
    Mem(MemError),
}

impl fmt::Display for QueueError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::BadSize(s) => write!(f, "bad queue size {s}"),
            Self::Misaligned(a) => write!(f, "misaligned queue address {a:#x}"),
            Self::AvailOverrun(n) => write!(f, "driver made {n} entries available"),
            Self::BadIndex(i) => write!(f, "descriptor index {i} out of range"),
            Self::ChainLoop => f.write_str("descriptor chain loops"),
            Self::BadIndirect => f.write_str("malformed indirect descriptor"),
            Self::ReadAfterWrite => f.write_str("readable descriptor after writable one"),
            Self::Mem(e) => e.fmt(f),
        }
    }
}

impl core::error::Error for QueueError {}

impl From<MemError> for QueueError {
    fn from(e: MemError) -> Self {
        Self::Mem(e)
    }
}

/// Guest addresses and size of a queue, as written by the driver.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QueueConfig {
    /// Number of entries.
    pub size: u16,
    /// Descriptor table (16-byte aligned).
    pub desc: u64,
    /// Available ring (2-byte aligned).
    pub avail: u64,
    /// Used ring (4-byte aligned).
    pub used: u64,
}

/// One descriptor.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Descriptor {
    /// Guest physical address of the buffer.
    pub addr: u64,
    /// Buffer length.
    pub len: u32,
    /// `VIRTQ_DESC_F_*`.
    pub flags: u16,
    /// Next descriptor when `flags` has [`VIRTQ_DESC_F_NEXT`].
    pub next: u16,
}

impl Descriptor {
    /// Whether the device may write the buffer.
    pub fn is_write_only(&self) -> bool {
        self.flags & VIRTQ_DESC_F_WRITE != 0
    }

    fn load(mem: &impl GuestMemory, gpa: u64) -> Result<Self, MemError> {
        let mut b = [0u8; 16];
        mem.read(gpa, &mut b)?;
        Ok(Self {
            addr: u64::from_le_bytes(b[0..8].try_into().unwrap()),
            len: u32::from_le_bytes(b[8..12].try_into().unwrap()),
            flags: u16::from_le_bytes([b[12], b[13]]),
            next: u16::from_le_bytes([b[14], b[15]]),
        })
    }
}

/// A validated descriptor chain popped from the available ring.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Chain {
    /// Head index; pass it back to [`SplitQueue::push_used`].
    pub head: u16,
    /// Total length of the device-readable buffers.
    pub readable: u64,
    /// Total length of the device-writable buffers.
    pub writable: u64,
    desc: u64,
    size: u16,
}

impl Chain {
    /// Iterates over the chain's descriptors, following indirect tables.
    pub fn descriptors<'m, M: GuestMemory>(&self, mem: &'m M) -> DescIter<'m, M> {
        DescIter::new(mem, self.desc, self.size, self.head)
    }

    /// Copies the device-readable part of the chain into `buf`; returns the bytes copied.
    pub fn read_to(&self, mem: &impl GuestMemory, buf: &mut [u8]) -> Result<usize, QueueError> {
        let mut done = 0;
        for d in self.descriptors(mem) {
            let d = d?;
            if d.is_write_only() || done == buf.len() {
                break;
            }
            let n = (d.len as usize).min(buf.len() - done);
            mem.read(d.addr, &mut buf[done..done + n])?;
            done += n;
        }
        Ok(done)
    }

    /// Copies `data` into the device-writable part of the chain; returns the bytes copied.
    pub fn write_from(&self, mem: &impl GuestMemory, data: &[u8]) -> Result<usize, QueueError> {
        let mut done = 0;
        for d in self.descriptors(mem) {
            let d = d?;
            if !d.is_write_only() {
                continue;
            }
            if done == data.len() {
                break;
            }
            let n = (d.len as usize).min(data.len() - done);
            mem.write(d.addr, &data[done..done + n])?;
            done += n;
        }
        Ok(done)
    }
}

/// Iterator over a descriptor chain. Yields an error once and then stops on a malformed chain.
#[derive(Debug)]
pub struct DescIter<'m, M> {
    mem: &'m M,
    table: u64,
    table_len: u32,
    next: Option<u16>,
    indirect: bool,
    budget: u32,
    seen_write: bool,
}

impl<'m, M: GuestMemory> DescIter<'m, M> {
    fn new(mem: &'m M, desc: u64, size: u16, head: u16) -> Self {
        Self {
            mem,
            table: desc,
            table_len: size.into(),
            next: Some(head),
            indirect: false,
            budget: size.into(),
            seen_write: false,
        }
    }

    fn step(&mut self) -> Result<Option<Descriptor>, QueueError> {
        loop {
            let Some(idx) = self.next else {
                return Ok(None);
            };
            if u32::from(idx) >= self.table_len {
                return Err(QueueError::BadIndex(idx));
            }
            if self.budget == 0 {
                return Err(QueueError::ChainLoop);
            }
            self.budget -= 1;
            let d = Descriptor::load(self.mem, self.table + 16 * u64::from(idx))?;
            if d.flags & VIRTQ_DESC_F_INDIRECT != 0 {
                let entries = d.len / 16;
                if self.indirect
                    || d.flags & VIRTQ_DESC_F_NEXT != 0
                    || d.len % 16 != 0
                    || entries == 0
                    || entries > u32::from(MAX_QUEUE_SIZE)
                    || d.addr % 16 != 0
                {
                    return Err(QueueError::BadIndirect);
                }
                self.indirect = true;
                self.table = d.addr;
                self.table_len = entries;
                self.budget = entries;
                self.next = Some(0);
                continue;
            }
            self.next = (d.flags & VIRTQ_DESC_F_NEXT != 0).then_some(d.next);
            if d.is_write_only() {
                self.seen_write = true;
            } else if self.seen_write {
                return Err(QueueError::ReadAfterWrite);
            }
            return Ok(Some(d));
        }
    }
}

impl<M: GuestMemory> Iterator for DescIter<'_, M> {
    type Item = Result<Descriptor, QueueError>;

    fn next(&mut self) -> Option<Self::Item> {
        match self.step() {
            Ok(d) => d.map(Ok),
            Err(e) => {
                self.next = None;
                Some(Err(e))
            }
        }
    }
}

/// Device-side state of a split virtqueue.
#[derive(Debug, Clone)]
pub struct SplitQueue {
    cfg: QueueConfig,
    event_idx: bool,
    next_avail: u16,
    next_used: u16,
    signalled_used: u16,
}

impl SplitQueue {
    /// Activates a queue. `event_idx` is whether `VIRTIO_F_EVENT_IDX` was negotiated.
    pub fn new(cfg: QueueConfig, event_idx: bool) -> Result<Self, QueueError> {
        if cfg.size == 0 || !cfg.size.is_power_of_two() || cfg.size > MAX_QUEUE_SIZE {
            return Err(QueueError::BadSize(cfg.size));
        }
        for (addr, align) in [(cfg.desc, 16), (cfg.avail, 2), (cfg.used, 4)] {
            if addr % align != 0 {
                return Err(QueueError::Misaligned(addr));
            }
        }
        Ok(Self {
            cfg,
            event_idx,
            next_avail: 0,
            next_used: 0,
            signalled_used: 0,
        })
    }

    /// Queue configuration.
    pub fn config(&self) -> &QueueConfig {
        &self.cfg
    }

    fn size(&self) -> u64 {
        self.cfg.size.into()
    }

    /// Pops the next available chain, or `None` when the driver has not made more available.
    pub fn pop(&mut self, mem: &impl GuestMemory) -> Result<Option<Chain>, QueueError> {
        let avail_idx = mem.read_u16(self.cfg.avail + 2)?;
        let pending = avail_idx.wrapping_sub(self.next_avail);
        if pending == 0 {
            return Ok(None);
        }
        if pending > self.cfg.size {
            return Err(QueueError::AvailOverrun(pending));
        }
        mem.fence();
        let slot = u64::from(self.next_avail) % self.size();
        let head = mem.read_u16(self.cfg.avail + 4 + 2 * slot)?;
        self.next_avail = self.next_avail.wrapping_add(1);
        if self.event_idx {
            mem.write_u16(self.cfg.used + 4 + 8 * self.size(), self.next_avail)?;
        }
        if head >= self.cfg.size {
            return Err(QueueError::BadIndex(head));
        }
        let mut chain = Chain {
            head,
            readable: 0,
            writable: 0,
            desc: self.cfg.desc,
            size: self.cfg.size,
        };
        for d in chain.descriptors(mem) {
            let d = d?;
            if d.is_write_only() {
                chain.writable += u64::from(d.len);
            } else {
                chain.readable += u64::from(d.len);
            }
        }
        Ok(Some(chain))
    }

    /// Returns chain `head` to the driver with `len` bytes written.
    pub fn push_used(
        &mut self,
        mem: &impl GuestMemory,
        head: u16,
        len: u32,
    ) -> Result<(), QueueError> {
        let slot = u64::from(self.next_used) % self.size();
        let elem = self.cfg.used + 4 + 8 * slot;
        mem.write_u32(elem, head.into())?;
        mem.write_u32(elem + 4, len)?;
        mem.fence();
        self.next_used = self.next_used.wrapping_add(1);
        mem.write_u16(self.cfg.used + 2, self.next_used)?;
        Ok(())
    }

    /// Whether the driver wants an interrupt for the used elements pushed since the last call
    /// that returned true. Send [`crate::msg::Kind::QueueInterrupt`] when it does.
    pub fn needs_interrupt(&mut self, mem: &impl GuestMemory) -> Result<bool, QueueError> {
        mem.fence();
        let new = self.next_used;
        let old = self.signalled_used;
        if new == old {
            return Ok(false);
        }
        let notify = if self.event_idx {
            let event = mem.read_u16(self.cfg.avail + 4 + 2 * self.size())?;
            new.wrapping_sub(event).wrapping_sub(1) < new.wrapping_sub(old)
        } else {
            mem.read_u16(self.cfg.avail)? & VIRTQ_AVAIL_F_NO_INTERRUPT == 0
        };
        if notify {
            self.signalled_used = new;
        }
        Ok(notify)
    }

    /// Asks the driver to stop (false) or resume (true) kicking. With event index the device
    /// publishes its avail position instead; this only affects drivers without it.
    pub fn set_notify(&self, mem: &impl GuestMemory, enabled: bool) -> Result<(), QueueError> {
        if !self.event_idx {
            let flags = if enabled { 0 } else { VIRTQ_USED_F_NO_NOTIFY };
            mem.write_u16(self.cfg.used, flags)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mem::SliceMemory;
    use std::vec;
    use std::vec::Vec;

    const SIZE: u16 = 8;
    const DESC: u64 = 0x1000;
    const AVAIL: u64 = 0x2000;
    const USED: u64 = 0x3000;
    const DATA: u64 = 0x4000;

    struct Driver {
        _ram: Vec<u8>,
        mem: SliceMemory,
        avail_idx: u16,
    }

    impl Driver {
        fn new() -> Self {
            let mut ram = vec![0u8; 0x10000];
            let mem = unsafe { SliceMemory::new(0, ram.as_mut_ptr(), ram.len()) };
            Self {
                _ram: ram,
                mem,
                avail_idx: 0,
            }
        }

        fn desc(&self, table: u64, i: u16, addr: u64, len: u32, flags: u16, next: u16) {
            let mut b = [0u8; 16];
            b[0..8].copy_from_slice(&addr.to_le_bytes());
            b[8..12].copy_from_slice(&len.to_le_bytes());
            b[12..14].copy_from_slice(&flags.to_le_bytes());
            b[14..16].copy_from_slice(&next.to_le_bytes());
            self.mem.write(table + 16 * u64::from(i), &b).unwrap();
        }

        fn offer(&mut self, head: u16) {
            let slot = u64::from(self.avail_idx % SIZE);
            self.mem.write_u16(AVAIL + 4 + 2 * slot, head).unwrap();
            self.avail_idx = self.avail_idx.wrapping_add(1);
            self.mem.write_u16(AVAIL + 2, self.avail_idx).unwrap();
        }

        fn queue(&self, event_idx: bool) -> SplitQueue {
            let cfg = QueueConfig {
                size: SIZE,
                desc: DESC,
                avail: AVAIL,
                used: USED,
            };
            SplitQueue::new(cfg, event_idx).unwrap()
        }
    }

    #[test]
    fn rejects_bad_config() {
        let cfg = QueueConfig {
            size: 6,
            desc: DESC,
            avail: AVAIL,
            used: USED,
        };
        assert_eq!(
            SplitQueue::new(cfg, false).unwrap_err(),
            QueueError::BadSize(6)
        );
        let cfg = QueueConfig {
            size: 8,
            desc: DESC + 8,
            avail: AVAIL,
            used: USED,
        };
        assert_eq!(
            SplitQueue::new(cfg, false).unwrap_err(),
            QueueError::Misaligned(DESC + 8)
        );
    }

    #[test]
    fn request_response_roundtrip() {
        let mut d = Driver::new();
        let mut q = d.queue(false);
        assert_eq!(q.pop(&d.mem).unwrap(), None);
        d.mem.write(DATA, b"ping!").unwrap();
        d.desc(DESC, 0, DATA, 3, VIRTQ_DESC_F_NEXT, 5);
        d.desc(DESC, 5, DATA + 3, 2, VIRTQ_DESC_F_NEXT, 2);
        d.desc(DESC, 2, DATA + 0x100, 16, VIRTQ_DESC_F_WRITE, 0);
        d.offer(0);
        let c = q.pop(&d.mem).unwrap().unwrap();
        assert_eq!((c.head, c.readable, c.writable), (0, 5, 16));
        let mut buf = [0u8; 8];
        assert_eq!(c.read_to(&d.mem, &mut buf).unwrap(), 5);
        assert_eq!(&buf[..5], b"ping!");
        assert_eq!(c.write_from(&d.mem, b"pong").unwrap(), 4);
        q.push_used(&d.mem, c.head, 4).unwrap();
        assert_eq!(d.mem.read_u16(USED + 2).unwrap(), 1);
        assert_eq!(d.mem.read_u32(USED + 4).unwrap(), 0);
        assert_eq!(d.mem.read_u32(USED + 8).unwrap(), 4);
        let mut out = [0u8; 4];
        d.mem.read(DATA + 0x100, &mut out).unwrap();
        assert_eq!(&out, b"pong");
        assert!(q.needs_interrupt(&d.mem).unwrap());
        assert!(!q.needs_interrupt(&d.mem).unwrap());
        assert_eq!(q.pop(&d.mem).unwrap(), None);
    }

    #[test]
    fn indirect_table() {
        let mut d = Driver::new();
        let mut q = d.queue(false);
        let table = 0x5000;
        d.desc(table, 0, DATA, 10, VIRTQ_DESC_F_NEXT, 1);
        d.desc(table, 1, DATA + 0x100, 20, VIRTQ_DESC_F_WRITE, 0);
        d.desc(DESC, 3, table, 32, VIRTQ_DESC_F_INDIRECT, 0);
        d.offer(3);
        let c = q.pop(&d.mem).unwrap().unwrap();
        assert_eq!((c.head, c.readable, c.writable), (3, 10, 20));
        assert_eq!(c.descriptors(&d.mem).count(), 2);
    }

    #[test]
    fn malformed_chains_are_errors() {
        let mut d = Driver::new();
        let mut q = d.queue(false);
        // loop 0 -> 1 -> 0
        d.desc(DESC, 0, DATA, 1, VIRTQ_DESC_F_NEXT, 1);
        d.desc(DESC, 1, DATA, 1, VIRTQ_DESC_F_NEXT, 0);
        d.offer(0);
        assert_eq!(q.pop(&d.mem).unwrap_err(), QueueError::ChainLoop);
        // next out of range
        d.desc(DESC, 2, DATA, 1, VIRTQ_DESC_F_NEXT, 9);
        d.offer(2);
        assert_eq!(q.pop(&d.mem).unwrap_err(), QueueError::BadIndex(9));
        // readable after writable
        d.desc(DESC, 3, DATA, 1, VIRTQ_DESC_F_WRITE | VIRTQ_DESC_F_NEXT, 4);
        d.desc(DESC, 4, DATA, 1, 0, 0);
        d.offer(3);
        assert_eq!(q.pop(&d.mem).unwrap_err(), QueueError::ReadAfterWrite);
        // nested indirect
        d.desc(0x5000, 0, 0x6000, 16, VIRTQ_DESC_F_INDIRECT, 0);
        d.desc(DESC, 5, 0x5000, 16, VIRTQ_DESC_F_INDIRECT, 0);
        d.offer(5);
        assert_eq!(q.pop(&d.mem).unwrap_err(), QueueError::BadIndirect);
        // head out of range
        d.offer(200);
        assert_eq!(q.pop(&d.mem).unwrap_err(), QueueError::BadIndex(200));
        // descriptor buffer outside RAM
        d.desc(DESC, 6, 0xffff_0000, 4, 0, 0);
        d.offer(6);
        let c = q.pop(&d.mem).unwrap().unwrap();
        assert!(matches!(
            c.read_to(&d.mem, &mut [0; 4]),
            Err(QueueError::Mem(_))
        ));
        // driver overrun
        d.mem
            .write_u16(AVAIL + 2, d.avail_idx.wrapping_add(SIZE + 1))
            .unwrap();
        assert_eq!(
            q.pop(&d.mem).unwrap_err(),
            QueueError::AvailOverrun(SIZE + 1)
        );
    }

    #[test]
    fn event_idx_suppression() {
        let mut d = Driver::new();
        let mut q = d.queue(true);
        let used_event = AVAIL + 4 + 2 * u64::from(SIZE);
        for i in 0..4 {
            d.desc(DESC, i, DATA, 1, VIRTQ_DESC_F_WRITE, 0);
            d.offer(i);
        }
        // driver wants an interrupt only after the 3rd used element (used_event = 2)
        d.mem.write_u16(used_event, 2).unwrap();
        for expect in [false, false, true, false] {
            let c = q.pop(&d.mem).unwrap().unwrap();
            q.push_used(&d.mem, c.head, 1).unwrap();
            assert_eq!(q.needs_interrupt(&d.mem).unwrap(), expect);
        }
        assert_eq!(d.mem.read_u16(USED + 4 + 8 * u64::from(SIZE)).unwrap(), 4);
    }

    #[test]
    fn no_interrupt_flag() {
        let mut d = Driver::new();
        let mut q = d.queue(false);
        d.mem.write_u16(AVAIL, VIRTQ_AVAIL_F_NO_INTERRUPT).unwrap();
        d.desc(DESC, 0, DATA, 1, 0, 0);
        d.offer(0);
        let c = q.pop(&d.mem).unwrap().unwrap();
        q.push_used(&d.mem, c.head, 0).unwrap();
        assert!(!q.needs_interrupt(&d.mem).unwrap());
        q.set_notify(&d.mem, false).unwrap();
        assert_eq!(d.mem.read_u16(USED).unwrap(), VIRTQ_USED_F_NO_NOTIFY);
    }
}
