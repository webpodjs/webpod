//! 9P2000.L server for the shared workspace.
//!
//! The engine forwards raw 9P request messages (QEMU's virtio-9p transport with the `webpod`
//! fsdev driver, see `docs/design/workspace-fs.md`); [`P9Server::handle`] answers each with
//! one reply message. Permission checks are done by the guest kernel (`access=client`).

mod server;
#[cfg(test)]
mod tests;
pub mod wire;

pub use server::P9Server;
