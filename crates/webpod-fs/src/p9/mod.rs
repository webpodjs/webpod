//! 9P2000.L server for the shared workspace.
//!
//! The engine forwards raw 9P request messages (QEMU's virtio-9p transport with the `webpod`
//! fsdev driver, see `docs/design/workspace-fs.md`); [`P9Server::handle`] answers each with
//! one reply message. Permission checks are done by the guest kernel (`access=client`); a session
//! for a client that does not check them (a host process) is checked against its [`Creds`].

mod server;
#[cfg(test)]
mod tests;
pub mod wire;

pub use server::{Creds, P9Server};
