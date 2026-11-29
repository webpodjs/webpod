//! Guest physical memory access.

use core::fmt;

/// A guest physical address range that is not backed by RAM.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemError {
    /// First byte of the access.
    pub gpa: u64,
    /// Length of the access.
    pub len: usize,
}

impl fmt::Display for MemError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "guest access out of range: {:#x}+{}", self.gpa, self.len)
    }
}

impl core::error::Error for MemError {}

/// Guest physical memory as seen by a device backend.
///
/// Engines implement this over their RAM: directly when guest RAM lives in the backend's own
/// linear memory, or through a `Uint8Array` view when it lives in another Worker's
/// `SharedArrayBuffer`. Accesses are plain byte copies; [`GuestMemory::fence`] orders them
/// against the guest's view as virtio requires.
pub trait GuestMemory {
    /// Copies `buf.len()` bytes at `gpa` into `buf`.
    fn read(&self, gpa: u64, buf: &mut [u8]) -> Result<(), MemError>;

    /// Copies `buf` to `gpa`.
    fn write(&self, gpa: u64, buf: &[u8]) -> Result<(), MemError>;

    /// Full memory barrier between earlier and later guest memory accesses.
    fn fence(&self) {
        core::sync::atomic::fence(core::sync::atomic::Ordering::SeqCst);
    }

    /// Reads a little-endian `u16`.
    fn read_u16(&self, gpa: u64) -> Result<u16, MemError> {
        let mut b = [0; 2];
        self.read(gpa, &mut b)?;
        Ok(u16::from_le_bytes(b))
    }

    /// Reads a little-endian `u32`.
    fn read_u32(&self, gpa: u64) -> Result<u32, MemError> {
        let mut b = [0; 4];
        self.read(gpa, &mut b)?;
        Ok(u32::from_le_bytes(b))
    }

    /// Reads a little-endian `u64`.
    fn read_u64(&self, gpa: u64) -> Result<u64, MemError> {
        let mut b = [0; 8];
        self.read(gpa, &mut b)?;
        Ok(u64::from_le_bytes(b))
    }

    /// Writes a little-endian `u16`.
    fn write_u16(&self, gpa: u64, v: u16) -> Result<(), MemError> {
        self.write(gpa, &v.to_le_bytes())
    }

    /// Writes a little-endian `u32`.
    fn write_u32(&self, gpa: u64, v: u32) -> Result<(), MemError> {
        self.write(gpa, &v.to_le_bytes())
    }
}

/// Guest RAM that is a contiguous range of the current address space, starting at guest physical
/// address `base`.
#[derive(Debug)]
pub struct SliceMemory {
    base: u64,
    ptr: *mut u8,
    len: usize,
}

impl SliceMemory {
    /// # Safety
    ///
    /// `ptr..ptr+len` must stay valid for reads and writes while this value is used. The guest
    /// may access it concurrently; reads may then observe torn values, which callers must
    /// validate like any other guest-controlled data.
    pub unsafe fn new(base: u64, ptr: *mut u8, len: usize) -> Self {
        Self { base, ptr, len }
    }

    fn offset(&self, gpa: u64, len: usize) -> Result<usize, MemError> {
        let err = MemError { gpa, len };
        let off = gpa.checked_sub(self.base).ok_or(err)?;
        let off = usize::try_from(off).map_err(|_| err)?;
        if off.checked_add(len).is_none_or(|end| end > self.len) {
            return Err(err);
        }
        Ok(off)
    }
}

impl GuestMemory for SliceMemory {
    fn read(&self, gpa: u64, buf: &mut [u8]) -> Result<(), MemError> {
        let off = self.offset(gpa, buf.len())?;
        // SAFETY: bounds checked; validity guaranteed by `new`'s contract.
        unsafe { core::ptr::copy_nonoverlapping(self.ptr.add(off), buf.as_mut_ptr(), buf.len()) };
        Ok(())
    }

    fn write(&self, gpa: u64, buf: &[u8]) -> Result<(), MemError> {
        let off = self.offset(gpa, buf.len())?;
        // SAFETY: bounds checked; validity guaranteed by `new`'s contract.
        unsafe { core::ptr::copy_nonoverlapping(buf.as_ptr(), self.ptr.add(off), buf.len()) };
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounds() {
        let mut ram = [0u8; 16];
        let m = unsafe { SliceMemory::new(0x1000, ram.as_mut_ptr(), ram.len()) };
        m.write_u32(0x100c, 0xdead_beef).unwrap();
        assert_eq!(m.read_u32(0x100c).unwrap(), 0xdead_beef);
        assert_eq!(m.read_u16(0x100e).unwrap(), 0xdead);
        assert!(m.read_u32(0x100d).is_err());
        assert!(m.read_u16(0xfff).is_err());
        assert!(m.write(u64::MAX, &[0]).is_err());
        assert!(m.read(0x1010, &mut []).is_ok());
    }
}
