//! WebSocket (RFC 6455) server-side framing for bridging guest WebSocket clients to an egress
//! (browser `WebSocket`, relay).

use ring::digest;

const GUID: &[u8] = b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/// Largest message accepted from the guest; larger ones close the connection with 1009.
pub const MAX_MESSAGE: usize = 16 * 1024 * 1024;

/// A complete WebSocket message.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum WsMessage {
    Text(String),
    Binary(Vec<u8>),
}

/// `Sec-WebSocket-Accept` for a `Sec-WebSocket-Key`.
pub fn accept_key(key: &str) -> String {
    let mut ctx = digest::Context::new(&digest::SHA1_FOR_LEGACY_USE_ONLY);
    ctx.update(key.trim().as_bytes());
    ctx.update(GUID);
    base64_encode(ctx.finish().as_ref())
}

pub(crate) fn base64_encode(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for c in data.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if c.len() > 1 {
            T[(n >> 6) as usize & 63] as char
        } else {
            '='
        });
        out.push(if c.len() > 2 {
            T[n as usize & 63] as char
        } else {
            '='
        });
    }
    out
}

/// Something decoded from the guest's frame stream.
#[derive(Debug, PartialEq, Eq)]
pub enum WsEvent {
    Message(WsMessage),
    Ping(Vec<u8>),
    Pong,
    Close(Option<u16>, String),
}

/// Protocol violation; the connection must be closed with this code.
#[derive(Debug, PartialEq, Eq)]
pub struct WsViolation(pub u16, pub &'static str);

/// Frame decoder with fragment reassembly. The default decodes masked client-to-server frames;
/// [`FrameDecoder::server_frames`] decodes unmasked server-to-client frames.
#[derive(Debug, Default)]
pub struct FrameDecoder {
    fragments: Option<(u8, Vec<u8>)>,
    unmasked: bool,
}

impl FrameDecoder {
    /// Decoder for frames sent by a server (unmasked), for WebSocket clients.
    pub fn server_frames() -> Self {
        Self {
            fragments: None,
            unmasked: true,
        }
    }

    /// Decode every complete frame in `buf`, appending events. Returns the number of bytes
    /// consumed; the rest must be fed again with more data.
    pub fn decode(&mut self, buf: &[u8], events: &mut Vec<WsEvent>) -> Result<usize, WsViolation> {
        let mut pos = 0;
        while let Some((frame, n)) = parse_frame(&buf[pos..], !self.unmasked)? {
            pos += n;
            let Frame {
                fin,
                opcode,
                payload,
            } = frame;
            match opcode {
                0x8 => {
                    let (code, reason) = match payload.len() {
                        0 => (None, String::new()),
                        1 => return Err(WsViolation(1002, "bad close payload")),
                        _ => {
                            let code = u16::from_be_bytes([payload[0], payload[1]]);
                            let reason = String::from_utf8(payload[2..].to_vec())
                                .map_err(|_| WsViolation(1007, "close reason not UTF-8"))?;
                            (Some(code), reason)
                        }
                    };
                    events.push(WsEvent::Close(code, reason));
                    // Nothing may follow a close frame.
                    return Ok(buf.len());
                }
                0x9 => events.push(WsEvent::Ping(payload)),
                0xA => events.push(WsEvent::Pong),
                0x1 | 0x2 => {
                    if self.fragments.is_some() {
                        return Err(WsViolation(1002, "new message inside fragmented message"));
                    }
                    if fin {
                        events.push(WsEvent::Message(message(opcode, payload)?));
                    } else {
                        self.fragments = Some((opcode, payload));
                    }
                }
                0x0 => {
                    let Some((op, mut data)) = self.fragments.take() else {
                        return Err(WsViolation(1002, "continuation without message"));
                    };
                    data.extend_from_slice(&payload);
                    if data.len() > MAX_MESSAGE {
                        return Err(WsViolation(1009, "message too big"));
                    }
                    if fin {
                        events.push(WsEvent::Message(message(op, data)?));
                    } else {
                        self.fragments = Some((op, data));
                    }
                }
                _ => return Err(WsViolation(1002, "unknown opcode")),
            }
        }
        Ok(pos)
    }
}

fn message(opcode: u8, data: Vec<u8>) -> Result<WsMessage, WsViolation> {
    if opcode == 0x1 {
        String::from_utf8(data)
            .map(WsMessage::Text)
            .map_err(|_| WsViolation(1007, "text message not UTF-8"))
    } else {
        Ok(WsMessage::Binary(data))
    }
}

struct Frame {
    fin: bool,
    opcode: u8,
    payload: Vec<u8>,
}

fn parse_frame(buf: &[u8], masked: bool) -> Result<Option<(Frame, usize)>, WsViolation> {
    if buf.len() < 2 {
        return Ok(None);
    }
    let fin = buf[0] & 0x80 != 0;
    if buf[0] & 0x70 != 0 {
        return Err(WsViolation(1002, "reserved bits set"));
    }
    let opcode = buf[0] & 0x0f;
    if (buf[1] & 0x80 != 0) != masked {
        return Err(WsViolation(
            1002,
            if masked {
                "client frame not masked"
            } else {
                "server frame masked"
            },
        ));
    }
    let mut pos = 2;
    let len = match buf[1] & 0x7f {
        126 => {
            if buf.len() < 4 {
                return Ok(None);
            }
            pos = 4;
            u64::from(u16::from_be_bytes([buf[2], buf[3]]))
        }
        127 => {
            if buf.len() < 10 {
                return Ok(None);
            }
            pos = 10;
            let mut b = [0u8; 8];
            b.copy_from_slice(&buf[2..10]);
            u64::from_be_bytes(b)
        }
        n => u64::from(n),
    };
    if opcode >= 0x8 && (len > 125 || !fin) {
        return Err(WsViolation(1002, "invalid control frame"));
    }
    if len > MAX_MESSAGE as u64 {
        return Err(WsViolation(1009, "frame too big"));
    }
    let len = len as usize;
    let mask_len = if masked { 4 } else { 0 };
    if buf.len() < pos + mask_len + len {
        return Ok(None);
    }
    let mask = if masked {
        [buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]]
    } else {
        [0; 4]
    };
    pos += mask_len;
    let payload: Vec<u8> = buf[pos..pos + len]
        .iter()
        .enumerate()
        .map(|(i, b)| b ^ mask[i % 4])
        .collect();
    Ok(Some((
        Frame {
            fin,
            opcode,
            payload,
        },
        pos + len,
    )))
}

/// Encode an unmasked server-to-client frame.
pub fn encode_frame(opcode: u8, payload: &[u8], out: &mut Vec<u8>) {
    out.push(0x80 | opcode);
    let len = payload.len();
    if len < 126 {
        out.push(len as u8);
    } else if len <= 0xffff {
        out.push(126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    out.extend_from_slice(payload);
}

pub fn encode_message(msg: &WsMessage, out: &mut Vec<u8>) {
    match msg {
        WsMessage::Text(t) => encode_frame(0x1, t.as_bytes(), out),
        WsMessage::Binary(b) => encode_frame(0x2, b, out),
    }
}

pub fn encode_close(code: Option<u16>, reason: &str, out: &mut Vec<u8>) {
    let mut p = Vec::new();
    if let Some(c) = code {
        p.extend_from_slice(&c.to_be_bytes());
        // Control frames carry at most 125 bytes.
        let mut r = reason;
        while r.len() > 123 {
            let mut cut = 123;
            while !r.is_char_boundary(cut) {
                cut -= 1;
            }
            r = &r[..cut];
        }
        p.extend_from_slice(r.as_bytes());
    }
    encode_frame(0x8, &p, out);
}

/// Encode a masked client frame (tests and guest-side tools).
pub fn encode_client_frame(fin: bool, opcode: u8, payload: &[u8], mask: [u8; 4]) -> Vec<u8> {
    let mut out = vec![if fin { 0x80 } else { 0 } | opcode];
    let len = payload.len();
    if len < 126 {
        out.push(0x80 | len as u8);
    } else if len <= 0xffff {
        out.push(0x80 | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0x80 | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    out.extend_from_slice(&mask);
    out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rfc_accept_key() {
        assert_eq!(
            accept_key("dGhlIHNhbXBsZSBub25jZQ=="),
            "s3pPLMBiTxaQ9kYGzzhZRbK+xOo="
        );
        assert_eq!(base64_encode(b"ab"), "YWI=");
        assert_eq!(base64_encode(b"a"), "YQ==");
    }

    #[test]
    fn decodes_fragmented_and_control_frames() {
        let mut stream = encode_client_frame(false, 0x1, b"Hel", [1, 2, 3, 4]);
        stream.extend(encode_client_frame(true, 0x9, b"p", [9, 9, 9, 9]));
        stream.extend(encode_client_frame(true, 0x0, b"lo", [5, 6, 7, 8]));
        let big = vec![7u8; 70_000];
        stream.extend(encode_client_frame(true, 0x2, &big, [1, 1, 1, 1]));
        let mut close = vec![0x0f, 0xa1];
        close.extend_from_slice(b"bye");
        stream.extend(encode_client_frame(true, 0x8, &close, [3, 3, 3, 3]));

        let mut d = FrameDecoder::default();
        let mut pending: Vec<u8> = Vec::new();
        let mut events = Vec::new();
        // Feed in small pieces to exercise partial input.
        for piece in stream.chunks(997) {
            pending.extend_from_slice(piece);
            let n = d.decode(&pending, &mut events).unwrap();
            pending.drain(..n);
        }
        assert!(pending.is_empty());
        assert_eq!(
            events,
            vec![
                WsEvent::Ping(b"p".to_vec()),
                WsEvent::Message(WsMessage::Text("Hello".into())),
                WsEvent::Message(WsMessage::Binary(big)),
                WsEvent::Close(Some(4001), "bye".into()),
            ]
        );
    }

    #[test]
    fn rejects_unmasked_and_bad_utf8() {
        let mut ev = Vec::new();
        let mut d = FrameDecoder::default();
        assert_eq!(d.decode(&[0x81, 0x01, b'a'], &mut ev).unwrap_err().0, 1002);
        let f = encode_client_frame(true, 0x1, &[0xff, 0xfe], [0, 0, 0, 0]);
        assert_eq!(
            FrameDecoder::default().decode(&f, &mut ev).unwrap_err().0,
            1007
        );
    }

    #[test]
    fn client_side_decoding_of_server_frames() {
        let mut out = Vec::new();
        encode_frame(0x1, b"hi", &mut out);
        encode_close(Some(1000), "x", &mut out);
        let mut ev = Vec::new();
        let n = FrameDecoder::server_frames().decode(&out, &mut ev).unwrap();
        assert_eq!(n, out.len());
        assert_eq!(
            ev,
            vec![
                WsEvent::Message(WsMessage::Text("hi".into())),
                WsEvent::Close(Some(1000), "x".into())
            ]
        );
        let masked = encode_client_frame(true, 0x1, b"a", [1, 2, 3, 4]);
        assert!(
            FrameDecoder::server_frames()
                .decode(&masked, &mut ev)
                .is_err()
        );
    }

    #[test]
    fn server_frames() {
        let mut out = Vec::new();
        encode_frame(0x2, &[0u8; 300], &mut out);
        assert_eq!(&out[..4], &[0x82, 126, 1, 44]);
        let mut out = Vec::new();
        encode_close(Some(1000), &"é".repeat(100), &mut out);
        assert!(out.len() <= 127);
    }
}
