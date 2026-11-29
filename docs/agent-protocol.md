# Guest agent protocol

`webpod-agent` runs inside the Linux guest and gives the host process-level control
(spawn, stdio streams, signals, exit status, PTY size), replacing "type into the serial console
and scrape the output" (c2w R3/R4). The wire format lives in `crates/webpod-agent-proto`
(std only, no dependencies, builds for `wasm32-unknown-unknown`) so webpod-host uses the same code.

## Transport

The protocol needs one reliable, ordered byte stream per guest. The agent finds it in this order
(`webpod-agent` with no arguments):

1. **virtio-console port** `/dev/virtio-ports/org.webpod.agent`. This is the phase-one path on
   QEMU-Wasm: a `virtserialport` named `org.webpod.agent` whose chardev backend is a webpod-abi
   ring pair in channel mode. Ring payloads are arbitrary chunks of the byte stream; framing comes
   from this protocol, not from ring message boundaries.
2. **vsock**, connecting to the host (CID 2) on port 1024.

Explicit options: `--device PATH`, `--vsock-connect CID:PORT`, `--vsock-listen PORT`, and
`--stdio` (native tests). Except with `--stdio`, the agent reconnects after the host goes away;
on disconnect it SIGKILLs the processes it started.

## Framing

`u32 LE length` + body; body = one tag byte + fields. Integers little-endian; strings and byte
strings are `u32 LE length` + bytes (strings UTF-8). Body at most 1 MiB; data chunks at most 64 KiB.

| Tag | Host -> guest | Fields |
|---|---|---|
| 0x01 | Hello | version u16 |
| 0x02 | Spawn | id u32, command str, args [str], env [(str, str)], cwd opt str, pty opt (cols u16, rows u16) |
| 0x03 | Stdin | id, data bytes |
| 0x04 | CloseStdin | id |
| 0x05 | Signal | id, signal u8 (Linux number) |
| 0x06 | Resize | id, cols u16, rows u16 |
| 0x07 | OutputAck | id, stream u8 (1 stdout, 2 stderr), bytes u32 |

| Tag | Guest -> host | Fields |
|---|---|---|
| 0x81 | Hello | version u16, agent str |
| 0x82 | Spawned | id, pid u32 |
| 0x83 | SpawnFailed | id, errno i32, message str |
| 0x84 | Output | id, stream u8, data bytes |
| 0x85 | StdinAck | id, bytes u32 |
| 0x86 | Exited | id, kind u8 (0 code, 1 signal), code i32 or signal u8 |
| 0x87 | Error | message str |

`opt` = u8 0/1 then the value; `[T]` = u32 count then elements.

## Semantics

- The guest sends Hello on connect, the host answers with Hello. Version mismatch -> Error.
- Process ids are chosen by the host and unique within a connection.
- With `pty`, the process gets a new session with the PTY as controlling terminal; stdout carries
  the terminal output, stderr is empty, Ctrl-C is just byte 0x03 on stdin, and CloseStdin sends
  EOT (a PTY cannot be half-closed).
- **Flow control**: per process and stream, at most 256 KiB of Output may be unacknowledged by
  OutputAck; the agent stops reading the child's pipe until credit returns, so a slow page
  backpressures the guest process instead of buffering without bound. Symmetrically the host keeps
  at most 256 KiB of Stdin unacknowledged by StdinAck.
- Exited is sent after all Output of that process.

## Building

```sh
rustup target add x86_64-unknown-linux-musl
cargo build -p webpod-agent --release --target x86_64-unknown-linux-musl # static-pie, ~750 KB
```

Native round-trip tests (`cargo test -p webpod-agent`) drive the real binary over `--stdio`.
