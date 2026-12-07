//! Engine <-> host ABI for webpod.
//!
//! An emulation engine (QEMU-Wasm, a future Rust JIT) and the Rust device backends meet at this
//! boundary. It has three parts, each usable on its own:
//!
//! - [`ring`]: a lock-free single-producer/single-consumer message ring laid out in shared memory
//!   (a `SharedArrayBuffer` between Workers). The byte layout is specified in `docs/design/abi.md` so the
//!   engine side can be implemented in C or JS.
//! - [`mem`] and [`virtqueue`]: guest physical memory access and a virtio 1.x split virtqueue,
//!   for engines that expose guest RAM and queue doorbells and let the host run the device.
//! - [`msg`]: fixed-size doorbell and interrupt messages that travel over a ring.
//! - [`blk`]: block request / completion encoding for channel mode.
//!
//! The crate is `no_std` and allocation-free so that every engine and Worker can link it.

#![no_std]

#[cfg(test)]
extern crate std;

pub mod blk;
pub mod mem;
pub mod msg;
pub mod ring;
pub mod virtqueue;

pub use mem::{GuestMemory, MemError};
pub use ring::{Consumer, Producer, Ring, RingError};
