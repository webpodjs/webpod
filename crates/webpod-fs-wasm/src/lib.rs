//! The FS Worker's wasm module. Re-exports the wasm-bindgen API of `webpod-fs`
//! (`BlockVolumes`, `WorkspaceFs`, `SnapshotStore`); built by `packages/fs-worker/build.sh`.

#[cfg(target_arch = "wasm32")]
pub use webpod_fs::web::bindings::{BlockVolumes, SnapshotStore, WorkspaceFs};
