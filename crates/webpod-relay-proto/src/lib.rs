//! L4 multiplexing relay protocol (OPEN / DATA / FIN / RST / WINDOW) shared by browser, edge and self-hosted relays.
//!
//! Wire format and semantics: docs/design/relay-protocol.md. This crate is I/O free: [`Frame`] encodes to
//! and decodes from one WebSocket binary message; [`policy`] implements the destination policy
//! (SSRF protection) that every relay applies after DNS resolution.

#![no_std]

extern crate alloc;

pub mod policy;

use alloc::string::String;
use alloc::vec::Vec;

/// Protocol version carried in HELLO / WELCOME.
pub const VERSION: u16 = 1;
/// WebSocket subprotocol.
pub const SUBPROTOCOL: &str = "webpod-relay.v1";
/// Default per-stream window in each direction.
pub const DEFAULT_WINDOW: u32 = 256 * 1024;
/// Largest DATA payload for TCP streams.
pub const MAX_DATA: usize = 65536;
/// Largest UDP datagram.
pub const MAX_DATAGRAM: usize = 65507;
/// WELCOME feature bits.
pub const FEATURE_UDP: u32 = 1;
pub const FEATURE_INBOUND: u32 = 2;

/// Stream transport.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Proto {
    Tcp,
    Udp,
}

/// Error codes (RST and GOAWAY).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u16)]
pub enum Code {
    Refused = 1,
    Unreachable = 2,
    Timeout = 3,
    Denied = 4,
    DnsFailed = 5,
    Quota = 6,
    Protocol = 7,
    PeerReset = 8,
    TooManyStreams = 9,
    Unsupported = 10,
    AuthFailed = 11,
    ShuttingDown = 12,
}

impl Code {
    pub fn from_u16(v: u16) -> Option<Code> {
        Some(match v {
            1 => Code::Refused,
            2 => Code::Unreachable,
            3 => Code::Timeout,
            4 => Code::Denied,
            5 => Code::DnsFailed,
            6 => Code::Quota,
            7 => Code::Protocol,
            8 => Code::PeerReset,
            9 => Code::TooManyStreams,
            10 => Code::Unsupported,
            11 => Code::AuthFailed,
            12 => Code::ShuttingDown,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Code::Refused => "connection refused",
            Code::Unreachable => "unreachable",
            Code::Timeout => "timed out",
            Code::Denied => "denied by destination policy",
            Code::DnsFailed => "DNS resolution failed",
            Code::Quota => "quota exceeded",
            Code::Protocol => "protocol error",
            Code::PeerReset => "reset by peer",
            Code::TooManyStreams => "too many streams",
            Code::Unsupported => "unsupported",
            Code::AuthFailed => "authentication failed",
            Code::ShuttingDown => "relay shutting down",
        }
    }
}

/// One protocol frame (one WebSocket binary message).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Frame {
    Hello {
        version: u16,
        token: String,
    },
    Welcome {
        version: u16,
        window: u32,
        max_streams: u16,
        features: u32,
    },
    GoAway {
        code: u16,
        reason: String,
    },
    Ping {
        nonce: u64,
    },
    Pong {
        nonce: u64,
    },
    Open {
        stream: u32,
        proto: Proto,
        port: u16,
        host: String,
    },
    Opened {
        stream: u32,
        addr: core::net::IpAddr,
    },
    Rst {
        stream: u32,
        code: u16,
        reason: String,
    },
    Data {
        stream: u32,
        data: Vec<u8>,
    },
    Fin {
        stream: u32,
    },
    Window {
        stream: u32,
        increment: u32,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DecodeError {
    Truncated,
    UnknownType(u8),
    BadField(&'static str),
}

const T_HELLO: u8 = 0x01;
const T_WELCOME: u8 = 0x02;
const T_GOAWAY: u8 = 0x03;
const T_PING: u8 = 0x08;
const T_PONG: u8 = 0x09;
const T_OPEN: u8 = 0x10;
const T_OPENED: u8 = 0x11;
const T_RST: u8 = 0x12;
const T_DATA: u8 = 0x20;
const T_FIN: u8 = 0x21;
const T_WINDOW: u8 = 0x22;

struct W(Vec<u8>);

impl W {
    fn head(t: u8, stream: u32, extra: usize) -> W {
        let mut v = Vec::with_capacity(6 + extra);
        v.push(t);
        v.push(0);
        v.extend_from_slice(&stream.to_be_bytes());
        W(v)
    }
    fn u8(&mut self, x: u8) -> &mut Self {
        self.0.push(x);
        self
    }
    fn u16(&mut self, x: u16) -> &mut Self {
        self.0.extend_from_slice(&x.to_be_bytes());
        self
    }
    fn u32(&mut self, x: u32) -> &mut Self {
        self.0.extend_from_slice(&x.to_be_bytes());
        self
    }
    fn u64(&mut self, x: u64) -> &mut Self {
        self.0.extend_from_slice(&x.to_be_bytes());
        self
    }
    fn bytes(&mut self, b: &[u8]) -> &mut Self {
        self.0.extend_from_slice(b);
        self
    }
}

struct R<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> R<'a> {
    fn take(&mut self, n: usize) -> Result<&'a [u8], DecodeError> {
        let s = self
            .b
            .get(self.p..self.p + n)
            .ok_or(DecodeError::Truncated)?;
        self.p += n;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, DecodeError> {
        Ok(self.take(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, DecodeError> {
        let s = self.take(2)?;
        Ok(u16::from_be_bytes([s[0], s[1]]))
    }
    fn u32(&mut self) -> Result<u32, DecodeError> {
        let s = self.take(4)?;
        Ok(u32::from_be_bytes([s[0], s[1], s[2], s[3]]))
    }
    fn u64(&mut self) -> Result<u64, DecodeError> {
        let s = self.take(8)?;
        let mut a = [0u8; 8];
        a.copy_from_slice(s);
        Ok(u64::from_be_bytes(a))
    }
    fn rest(&mut self) -> &'a [u8] {
        let s = &self.b[self.p..];
        self.p = self.b.len();
        s
    }
    fn text(&mut self) -> Result<String, DecodeError> {
        let s = self.rest();
        core::str::from_utf8(s)
            .map(String::from)
            .map_err(|_| DecodeError::BadField("utf-8"))
    }
}

impl Frame {
    /// Stream id of the frame (0 for session frames).
    pub fn stream(&self) -> u32 {
        match self {
            Frame::Open { stream, .. }
            | Frame::Opened { stream, .. }
            | Frame::Rst { stream, .. }
            | Frame::Data { stream, .. }
            | Frame::Fin { stream }
            | Frame::Window { stream, .. } => *stream,
            _ => 0,
        }
    }

    pub fn encode(&self) -> Vec<u8> {
        match self {
            Frame::Hello { version, token } => {
                let mut w = W::head(T_HELLO, 0, 4 + token.len());
                w.u16(*version)
                    .u16(token.len() as u16)
                    .bytes(token.as_bytes());
                w.0
            }
            Frame::Welcome {
                version,
                window,
                max_streams,
                features,
            } => {
                let mut w = W::head(T_WELCOME, 0, 12);
                w.u16(*version)
                    .u32(*window)
                    .u16(*max_streams)
                    .u32(*features);
                w.0
            }
            Frame::GoAway { code, reason } => {
                let mut w = W::head(T_GOAWAY, 0, 2 + reason.len());
                w.u16(*code).bytes(reason.as_bytes());
                w.0
            }
            Frame::Ping { nonce } => {
                let mut w = W::head(T_PING, 0, 8);
                w.u64(*nonce);
                w.0
            }
            Frame::Pong { nonce } => {
                let mut w = W::head(T_PONG, 0, 8);
                w.u64(*nonce);
                w.0
            }
            Frame::Open {
                stream,
                proto,
                port,
                host,
            } => {
                let host = &host.as_bytes()[..host.len().min(255)];
                let mut w = W::head(T_OPEN, *stream, 4 + host.len());
                w.u8(match proto {
                    Proto::Tcp => 1,
                    Proto::Udp => 2,
                })
                .u16(*port)
                .u8(host.len() as u8)
                .bytes(host);
                w.0
            }
            Frame::Opened { stream, addr } => {
                let mut w = W::head(T_OPENED, *stream, 17);
                match addr {
                    core::net::IpAddr::V4(a) => w.u8(4).bytes(&a.octets()),
                    core::net::IpAddr::V6(a) => w.u8(6).bytes(&a.octets()),
                };
                w.0
            }
            Frame::Rst {
                stream,
                code,
                reason,
            } => {
                let mut w = W::head(T_RST, *stream, 2 + reason.len());
                w.u16(*code).bytes(reason.as_bytes());
                w.0
            }
            Frame::Data { stream, data } => {
                let mut w = W::head(T_DATA, *stream, data.len());
                w.bytes(data);
                w.0
            }
            Frame::Fin { stream } => W::head(T_FIN, *stream, 0).0,
            Frame::Window { stream, increment } => {
                let mut w = W::head(T_WINDOW, *stream, 4);
                w.u32(*increment);
                w.0
            }
        }
    }

    /// Encode a DATA frame without building a `Frame` (avoids a copy of the payload).
    pub fn encode_data(stream: u32, data: &[u8]) -> Vec<u8> {
        let mut w = W::head(T_DATA, stream, data.len());
        w.bytes(data);
        w.0
    }

    pub fn decode(msg: &[u8]) -> Result<Frame, DecodeError> {
        let mut r = R { b: msg, p: 0 };
        let t = r.u8()?;
        let _flags = r.u8()?;
        let stream = r.u32()?;
        Ok(match t {
            T_HELLO => {
                let version = r.u16()?;
                let n = r.u16()? as usize;
                let token = core::str::from_utf8(r.take(n)?)
                    .map_err(|_| DecodeError::BadField("token"))?
                    .into();
                Frame::Hello { version, token }
            }
            T_WELCOME => Frame::Welcome {
                version: r.u16()?,
                window: r.u32()?,
                max_streams: r.u16()?,
                features: r.u32()?,
            },
            T_GOAWAY => Frame::GoAway {
                code: r.u16()?,
                reason: r.text()?,
            },
            T_PING => Frame::Ping { nonce: r.u64()? },
            T_PONG => Frame::Pong { nonce: r.u64()? },
            T_OPEN => {
                let proto = match r.u8()? {
                    1 => Proto::Tcp,
                    2 => Proto::Udp,
                    _ => return Err(DecodeError::BadField("proto")),
                };
                let port = r.u16()?;
                let n = r.u8()? as usize;
                let host = r.take(n)?;
                if host.is_empty() || !host.iter().all(|c| c.is_ascii_graphic()) {
                    return Err(DecodeError::BadField("host"));
                }
                Frame::Open {
                    stream,
                    proto,
                    port,
                    host: core::str::from_utf8(host)
                        .map_err(|_| DecodeError::BadField("host"))?
                        .into(),
                }
            }
            T_OPENED => {
                let addr = match r.u8()? {
                    4 => {
                        let s = r.take(4)?;
                        core::net::IpAddr::V4(core::net::Ipv4Addr::new(s[0], s[1], s[2], s[3]))
                    }
                    6 => {
                        let mut a = [0u8; 16];
                        a.copy_from_slice(r.take(16)?);
                        core::net::IpAddr::V6(core::net::Ipv6Addr::from(a))
                    }
                    _ => return Err(DecodeError::BadField("family")),
                };
                Frame::Opened { stream, addr }
            }
            T_RST => Frame::Rst {
                stream,
                code: r.u16()?,
                reason: r.text()?,
            },
            T_DATA => Frame::Data {
                stream,
                data: r.rest().into(),
            },
            T_FIN => Frame::Fin { stream },
            T_WINDOW => Frame::Window {
                stream,
                increment: r.u32()?,
            },
            other => return Err(DecodeError::UnknownType(other)),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::vec;

    #[test]
    fn round_trips() {
        let frames = vec![
            Frame::Hello {
                version: 1,
                token: "a.b.c".into(),
            },
            Frame::Welcome {
                version: 1,
                window: DEFAULT_WINDOW,
                max_streams: 256,
                features: FEATURE_UDP,
            },
            Frame::GoAway {
                code: Code::AuthFailed as u16,
                reason: "expired".into(),
            },
            Frame::Ping { nonce: 7 },
            Frame::Pong { nonce: 7 },
            Frame::Open {
                stream: 1,
                proto: Proto::Tcp,
                port: 22,
                host: "github.com".into(),
            },
            Frame::Opened {
                stream: 1,
                addr: "140.82.112.3".parse().unwrap(),
            },
            Frame::Opened {
                stream: 3,
                addr: "2001:db8::1".parse().unwrap(),
            },
            Frame::Rst {
                stream: 1,
                code: Code::Denied as u16,
                reason: "private address".into(),
            },
            Frame::Data {
                stream: 1,
                data: vec![1, 2, 3],
            },
            Frame::Fin { stream: 1 },
            Frame::Window {
                stream: 1,
                increment: 4096,
            },
        ];
        for f in frames {
            let b = f.encode();
            assert_eq!(Frame::decode(&b).unwrap(), f);
        }
        assert_eq!(
            Frame::encode_data(5, b"xy"),
            Frame::Data {
                stream: 5,
                data: b"xy".to_vec()
            }
            .encode()
        );
    }

    #[test]
    fn rejects_garbage() {
        assert_eq!(Frame::decode(&[0x10, 0]), Err(DecodeError::Truncated));
        assert_eq!(
            Frame::decode(&[0x7f, 0, 0, 0, 0, 0]),
            Err(DecodeError::UnknownType(0x7f))
        );
        let mut open = Frame::Open {
            stream: 1,
            proto: Proto::Tcp,
            port: 80,
            host: "a".into(),
        }
        .encode();
        open[6] = 9;
        assert_eq!(Frame::decode(&open), Err(DecodeError::BadField("proto")));
        let bad_host = [0x10, 0, 0, 0, 0, 1, 1, 0, 80, 3, b'a', b' ', b'b'];
        assert_eq!(Frame::decode(&bad_host), Err(DecodeError::BadField("host")));
    }
}
