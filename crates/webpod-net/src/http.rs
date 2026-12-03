//! HTTP/1.x framing for the transparent proxy: request head parsing, request body decoding and
//! response serialization.

use crate::egress::HttpResponseHead;
use crate::headers::{self, is_hop_by_hop};

/// Maximum size of a request head.
pub const MAX_HEAD: usize = 64 * 1024;
const MAX_HEADERS: usize = 128;

/// How a request body is delimited on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Framing {
    None,
    Length(u64),
    Chunked,
}

#[derive(Debug)]
pub struct RequestHead {
    pub method: String,
    pub target: String,
    pub minor_version: u8,
    pub headers: Vec<(String, String)>,
    pub framing: Framing,
    pub keep_alive: bool,
    pub expect_continue: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum ParseError {
    TooLarge,
    Invalid(&'static str),
}

/// Try to parse a request head from `buf`. Returns the head and its length in bytes, or
/// `Ok(None)` if more data is needed.
pub fn parse_request(buf: &[u8]) -> Result<Option<(RequestHead, usize)>, ParseError> {
    let mut hdrs = [httparse::EMPTY_HEADER; MAX_HEADERS];
    let mut req = httparse::Request::new(&mut hdrs);
    let n = match req.parse(buf) {
        Ok(httparse::Status::Complete(n)) => n,
        Ok(httparse::Status::Partial) => {
            return if buf.len() > MAX_HEAD {
                Err(ParseError::TooLarge)
            } else {
                Ok(None)
            };
        }
        Err(httparse::Error::TooManyHeaders) => return Err(ParseError::TooLarge),
        Err(_) => return Err(ParseError::Invalid("malformed request head")),
    };
    let minor_version = req.version.unwrap_or(1);
    let headers: Vec<(String, String)> = req
        .headers
        .iter()
        .map(|h| {
            (
                h.name.to_string(),
                headers::isomorphic_decode(headers::trim_ows(h.value)),
            )
        })
        .collect();
    let chunked = headers
        .iter()
        .filter(|(n, _)| n.eq_ignore_ascii_case("transfer-encoding"))
        .any(|(_, v)| v.to_ascii_lowercase().contains("chunked"));
    let framing = if chunked {
        Framing::Chunked
    } else if let Some(v) = headers::get(&headers, "content-length") {
        match v.parse::<u64>() {
            Ok(0) => Framing::None,
            Ok(n) => Framing::Length(n),
            Err(_) => return Err(ParseError::Invalid("bad content-length")),
        }
    } else {
        Framing::None
    };
    let keep_alive = if minor_version == 0 {
        headers::has_token(&headers, "connection", "keep-alive")
    } else {
        !headers::has_token(&headers, "connection", "close")
    };
    let expect_continue =
        headers::get(&headers, "expect").is_some_and(|v| v.eq_ignore_ascii_case("100-continue"));
    Ok(Some((
        RequestHead {
            method: req.method.unwrap_or("GET").to_string(),
            target: req.path.unwrap_or("/").to_string(),
            minor_version,
            headers,
            framing,
            keep_alive,
            expect_continue,
        },
        n,
    )))
}

/// Incremental request body decoder (Content-Length or chunked).
#[derive(Debug)]
pub enum BodyDecoder {
    Length(u64),
    Chunked(ChunkState),
    Done,
}

#[derive(Debug)]
pub enum ChunkState {
    Size(Vec<u8>),
    Data(u64),
    DataEnd(u8),
    Trailer(Vec<u8>),
}

impl BodyDecoder {
    pub fn new(framing: Framing) -> Self {
        match framing {
            Framing::None | Framing::Length(0) => BodyDecoder::Done,
            Framing::Length(n) => BodyDecoder::Length(n),
            Framing::Chunked => BodyDecoder::Chunked(ChunkState::Size(Vec::new())),
        }
    }

    pub fn is_done(&self) -> bool {
        matches!(self, BodyDecoder::Done)
    }

    /// Decode as much of `input` as possible, appending body bytes to `out`. Returns the number
    /// of input bytes consumed.
    pub fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<usize, ParseError> {
        let mut pos = 0;
        while pos < input.len() {
            match self {
                BodyDecoder::Done => break,
                BodyDecoder::Length(rem) => {
                    let take = (*rem).min((input.len() - pos) as u64) as usize;
                    out.extend_from_slice(&input[pos..pos + take]);
                    pos += take;
                    *rem -= take as u64;
                    if *rem == 0 {
                        *self = BodyDecoder::Done;
                    }
                }
                BodyDecoder::Chunked(state) => match state {
                    ChunkState::Size(line) => {
                        let b = input[pos];
                        pos += 1;
                        if b == b'\n' {
                            let s = String::from_utf8_lossy(line);
                            let s = s.trim_end_matches('\r');
                            let hex = s.split(';').next().unwrap_or("").trim();
                            let size = u64::from_str_radix(hex, 16)
                                .map_err(|_| ParseError::Invalid("bad chunk size"))?;
                            *state = if size == 0 {
                                ChunkState::Trailer(Vec::new())
                            } else {
                                ChunkState::Data(size)
                            };
                        } else if line.len() > 1024 {
                            return Err(ParseError::Invalid("chunk size line too long"));
                        } else {
                            line.push(b);
                        }
                    }
                    ChunkState::Data(rem) => {
                        let take = (*rem).min((input.len() - pos) as u64) as usize;
                        out.extend_from_slice(&input[pos..pos + take]);
                        pos += take;
                        *rem -= take as u64;
                        if *rem == 0 {
                            *state = ChunkState::DataEnd(0);
                        }
                    }
                    ChunkState::DataEnd(seen) => {
                        let b = input[pos];
                        pos += 1;
                        if b == b'\n' {
                            *state = ChunkState::Size(Vec::new());
                        } else if b != b'\r' || *seen > 0 {
                            return Err(ParseError::Invalid("missing CRLF after chunk"));
                        } else {
                            *seen = 1;
                        }
                    }
                    ChunkState::Trailer(line) => {
                        let b = input[pos];
                        pos += 1;
                        if b == b'\n' {
                            let empty = line.iter().all(|&c| c == b'\r');
                            line.clear();
                            if empty {
                                *self = BodyDecoder::Done;
                            }
                        } else if line.len() > MAX_HEAD {
                            return Err(ParseError::TooLarge);
                        } else {
                            line.push(b);
                        }
                    }
                },
            }
        }
        Ok(pos)
    }
}

/// How the response body is delimited towards the guest.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ResponseFraming {
    /// No body at all (HEAD, 1xx, 204, 304).
    NoBody,
    /// Content-Length; number of bytes still expected.
    Length(u64),
    Chunked,
    /// Delimited by closing the connection (HTTP/1.0 clients).
    Close,
}

/// Serialize a response head for the guest, choosing the body framing.
///
/// - Hop-by-hop headers from upstream are dropped; Connection is set from `keep_alive`.
/// - If the browser already decoded the body (`body_decoded`), Content-Encoding and
///   Content-Length no longer describe the bytes we forward: they are removed (the original
///   coding is kept as `X-Webpod-Content-Encoding`) and the body is sent chunked.
/// - So is a decoded body whose coding is not known: a browser's `fetch` hands over
///   Content-Length (a CORS-safelisted response header) but not Content-Encoding unless the
///   server exposes it, so the length may be the coded body's (a gzip one is shorter than what
///   we forward: framed by it, the body was cut). Only a visible `identity` keeps the length.
pub fn encode_response_head(
    head: &HttpResponseHead,
    request_method: &str,
    client_minor: u8,
    keep_alive: bool,
) -> (Vec<u8>, ResponseFraming, bool) {
    let no_body = request_method.eq_ignore_ascii_case("HEAD")
        || head.status < 200
        || head.status == 204
        || head.status == 304;
    let coding = headers::get(&head.headers, "content-encoding").map(str::trim);
    let encoding = coding
        .filter(|v| !v.eq_ignore_ascii_case("identity"))
        .map(str::to_string);
    let decoded = head.body_decoded && encoding.is_some();
    let unknown = head.body_decoded && coding.is_none();
    let length = if decoded || unknown {
        None
    } else {
        headers::get(&head.headers, "content-length").and_then(|v| v.trim().parse::<u64>().ok())
    };
    let mut keep_alive = keep_alive;
    let framing = if no_body {
        ResponseFraming::NoBody
    } else if let Some(n) = length {
        ResponseFraming::Length(n)
    } else if client_minor >= 1 {
        ResponseFraming::Chunked
    } else {
        keep_alive = false;
        ResponseFraming::Close
    };

    let reason = if head.status_text.is_empty() {
        reason_phrase(head.status)
    } else {
        head.status_text.as_str()
    };
    let mut out = format!("HTTP/1.1 {} ", head.status).into_bytes();
    headers::isomorphic_encode(reason, &mut out);
    out.extend_from_slice(b"\r\n");
    for (name, value) in &head.headers {
        if is_hop_by_hop(name) {
            continue;
        }
        if decoded
            && (name.eq_ignore_ascii_case("content-encoding")
                || name.eq_ignore_ascii_case("content-length"))
        {
            continue;
        }
        if !no_body && length.is_none() && name.eq_ignore_ascii_case("content-length") {
            continue;
        }
        push_header(&mut out, name, value);
    }
    if let (true, Some(enc)) = (decoded, &encoding) {
        push_header(&mut out, "X-Webpod-Content-Encoding", enc);
    }
    if head.redirected {
        push_header(&mut out, "X-Webpod-Redirected", "1");
        if let Some(url) = &head.url {
            push_header(&mut out, "X-Webpod-Final-Url", url);
        }
    }
    if framing == ResponseFraming::Chunked {
        push_header(&mut out, "Transfer-Encoding", "chunked");
    }
    push_header(
        &mut out,
        "Connection",
        if keep_alive { "keep-alive" } else { "close" },
    );
    out.extend_from_slice(b"\r\n");
    (out, framing, keep_alive)
}

fn push_header(out: &mut Vec<u8>, name: &str, value: &str) {
    out.extend_from_slice(name.as_bytes());
    out.extend_from_slice(b": ");
    // Its bytes (a ByteString's), never extra header lines.
    headers::isomorphic_encode(value, out);
    out.extend_from_slice(b"\r\n");
}

/// Append `data` to `out` using `framing`. Returns false if more bytes arrived than the
/// declared Content-Length (the excess is dropped).
pub fn encode_body(framing: &mut ResponseFraming, data: &[u8], out: &mut Vec<u8>) -> bool {
    if data.is_empty() {
        return true;
    }
    match framing {
        ResponseFraming::NoBody => true,
        ResponseFraming::Length(rem) => {
            let take = (*rem).min(data.len() as u64) as usize;
            out.extend_from_slice(&data[..take]);
            *rem -= take as u64;
            take == data.len()
        }
        ResponseFraming::Chunked => {
            out.extend_from_slice(format!("{:x}\r\n", data.len()).as_bytes());
            out.extend_from_slice(data);
            out.extend_from_slice(b"\r\n");
            true
        }
        ResponseFraming::Close => {
            out.extend_from_slice(data);
            true
        }
    }
}

/// A complete, self-contained error response.
pub fn error_response(status: u16, error_kind: &str, message: &str, keep_alive: bool) -> Vec<u8> {
    let body = format!("webpod: {error_kind}: {message}\n");
    // Clients like wget print only the status line: it carries the gist (the body has it all).
    let mut out = format!(
        "HTTP/1.1 {} {} (webpod {error_kind}: {})\r\n",
        status,
        reason_phrase(status),
        status_gist(message)
    )
    .into_bytes();
    push_header(&mut out, "Content-Type", "text/plain; charset=utf-8");
    push_header(&mut out, "Content-Length", &body.len().to_string());
    push_header(&mut out, "X-Webpod-Error", error_kind);
    push_header(
        &mut out,
        "Connection",
        if keep_alive { "keep-alive" } else { "close" },
    );
    out.extend_from_slice(b"\r\n");
    out.extend_from_slice(body.as_bytes());
    out
}

/// The start of an error message (before any parenthesized explanation), fit for a reason phrase.
fn status_gist(message: &str) -> String {
    let gist = message.split(" (").next().unwrap_or(message);
    let mut out: String = gist
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() || c == ' ' {
                c
            } else {
                ' '
            }
        })
        .take(120)
        .collect();
    if gist.chars().count() > 120 {
        out.push_str("...");
    }
    out
}

pub fn reason_phrase(status: u16) -> &'static str {
    match status {
        100 => "Continue",
        101 => "Switching Protocols",
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        206 => "Partial Content",
        301 => "Moved Permanently",
        302 => "Found",
        303 => "See Other",
        304 => "Not Modified",
        307 => "Temporary Redirect",
        308 => "Permanent Redirect",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        410 => "Gone",
        413 => "Content Too Large",
        415 => "Unsupported Media Type",
        422 => "Unprocessable Content",
        429 => "Too Many Requests",
        431 => "Request Header Fields Too Large",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        504 => "Gateway Timeout",
        _ => "Unknown",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn head(status: u16, headers: &[(&str, &str)]) -> HttpResponseHead {
        HttpResponseHead {
            status,
            status_text: String::new(),
            headers: headers
                .iter()
                .map(|(a, b)| (a.to_string(), b.to_string()))
                .collect(),
            body_decoded: true,
            redirected: false,
            url: None,
        }
    }

    #[test]
    fn error_status_line_carries_the_gist() {
        let r = error_response(
            502,
            "network",
            "fetch failed: Load failed (CORS refusal, mixed content, DNS or connection failure)",
            false,
        );
        let s = String::from_utf8(r).unwrap();
        assert!(
            s.starts_with(
                "HTTP/1.1 502 Bad Gateway (webpod network: fetch failed: Load failed)\r\n"
            ),
            "{s}"
        );
        assert!(s.ends_with("webpod: network: fetch failed: Load failed (CORS refusal, mixed content, DNS or connection failure)\n"));
        // No line breaks or control characters in the status line, and a bounded length.
        let r = error_response(504, "timeout", &format!("a\r\nb{}", "x".repeat(300)), false);
        let line = String::from_utf8(r)
            .unwrap()
            .lines()
            .next()
            .unwrap()
            .to_string();
        assert!(
            line.starts_with("HTTP/1.1 504 Gateway Timeout (webpod timeout: a  bxxx"),
            "{line}"
        );
        assert!(line.ends_with("...)") && line.len() < 200, "{line}");
    }

    #[test]
    fn parses_request_heads() {
        let raw = b"POST /x?y=1 HTTP/1.1\r\nHost: a.com\r\nContent-Length: 5\r\nExpect: 100-continue\r\n\r\nhello";
        let (h, n) = parse_request(raw).unwrap().unwrap();
        assert_eq!(n, raw.len() - 5);
        assert_eq!(h.method, "POST");
        assert_eq!(h.target, "/x?y=1");
        assert_eq!(h.framing, Framing::Length(5));
        assert!(h.keep_alive && h.expect_continue);
        assert!(
            parse_request(b"GET / HTTP/1.1\r\nHost: a")
                .unwrap()
                .is_none()
        );
        let (h, _) = parse_request(b"GET / HTTP/1.0\r\n\r\n").unwrap().unwrap();
        assert!(!h.keep_alive);
        assert!(parse_request(b"\x16\x03\x01garbage\r\n\r\n").is_err());
    }

    #[test]
    fn decodes_chunked_bodies_incrementally() {
        let raw = b"4;ext=1\r\nWiki\r\n5\r\npedia\r\n0\r\nX-Trailer: 1\r\n\r\nNEXT";
        for split in 0..raw.len() {
            let mut d = BodyDecoder::new(Framing::Chunked);
            let mut out = Vec::new();
            let body_len = raw.len() - 4;
            let a = d.feed(&raw[..split], &mut out).unwrap();
            assert_eq!(a, split.min(body_len));
            let b = d.feed(&raw[a..], &mut out).unwrap();
            assert!(d.is_done(), "split {split}");
            assert_eq!(out, b"Wikipedia");
            assert_eq!(&raw[a + b..], b"NEXT");
        }
    }

    #[test]
    fn length_bodies_stop_at_boundary() {
        let mut d = BodyDecoder::new(Framing::Length(3));
        let mut out = Vec::new();
        assert_eq!(d.feed(b"abcdef", &mut out).unwrap(), 3);
        assert!(d.is_done());
        assert_eq!(out, b"abc");
    }

    #[test]
    fn response_framing() {
        // Not decoded (a CORS proxy's bytes as the target sent them): its length frames the body.
        let (bytes, f, ka) = encode_response_head(
            &HttpResponseHead {
                body_decoded: false,
                ..head(
                    404,
                    &[
                        ("Content-Type", "application/json"),
                        ("Content-Length", "2"),
                    ],
                )
            },
            "GET",
            1,
            true,
        );
        let s = String::from_utf8(bytes).unwrap();
        assert!(s.starts_with("HTTP/1.1 404 Not Found\r\n"));
        assert!(s.contains("Content-Length: 2\r\n"));
        assert_eq!(f, ResponseFraming::Length(2));
        assert!(ka);

        // Decoded, its coding not known (a browser's fetch, Content-Encoding not exposed): the
        // length may be the coded body's, so it goes, the body chunked (PyPI's gzip JSON,
        // cut at its compressed length). A visible identity keeps it.
        let (bytes, f, _) = encode_response_head(
            &head(
                200,
                &[
                    ("Content-Type", "application/json"),
                    ("Content-Length", "9567"),
                ],
            ),
            "GET",
            1,
            true,
        );
        let s = String::from_utf8(bytes).unwrap();
        assert!(!s.contains("Content-Length") && !s.contains("X-Webpod-Content-Encoding"));
        assert!(s.contains("Transfer-Encoding: chunked\r\n"));
        assert_eq!(f, ResponseFraming::Chunked);
        let (_, f, ka) =
            encode_response_head(&head(200, &[("Content-Length", "9567")]), "GET", 0, true);
        assert_eq!(f, ResponseFraming::Close);
        assert!(!ka);
        let (bytes, f, _) = encode_response_head(
            &head(
                200,
                &[("Content-Encoding", "identity"), ("Content-Length", "7")],
            ),
            "GET",
            1,
            true,
        );
        assert!(
            String::from_utf8(bytes)
                .unwrap()
                .contains("Content-Length: 7\r\n")
        );
        assert_eq!(f, ResponseFraming::Length(7));

        // Browser-decoded gzip: drop encoding + length, go chunked.
        let (bytes, f, _) = encode_response_head(
            &head(
                200,
                &[("Content-Encoding", "gzip"), ("Content-Length", "10")],
            ),
            "GET",
            1,
            true,
        );
        let s = String::from_utf8(bytes).unwrap();
        assert!(!s.contains("Content-Length") && !s.contains("\r\nContent-Encoding:"));
        assert!(s.contains("X-Webpod-Content-Encoding: gzip\r\n"));
        assert!(s.contains("Transfer-Encoding: chunked\r\n"));
        assert_eq!(f, ResponseFraming::Chunked);

        // HTTP/1.0 client without length: close-delimited.
        let (_, f, ka) = encode_response_head(&head(200, &[]), "GET", 0, true);
        assert_eq!(f, ResponseFraming::Close);
        assert!(!ka);

        // HEAD keeps Content-Length but has no body.
        let (bytes, f, _) =
            encode_response_head(&head(200, &[("Content-Length", "99")]), "HEAD", 1, true);
        assert!(
            String::from_utf8(bytes)
                .unwrap()
                .contains("Content-Length: 99")
        );
        assert_eq!(f, ResponseFraming::NoBody);

        // Header injection is neutralized; hop-by-hop dropped.
        let (bytes, _, _) = encode_response_head(
            &head(
                200,
                &[("X-A", "1\r\nEvil: 1"), ("Transfer-Encoding", "chunked")],
            ),
            "GET",
            1,
            true,
        );
        let s = String::from_utf8(bytes).unwrap();
        assert!(s.contains("X-A: 1Evil: 1\r\n"));
        assert_eq!(s.matches("Transfer-Encoding").count(), 1);
    }

    #[test]
    fn body_encoding() {
        let mut out = Vec::new();
        let mut f = ResponseFraming::Chunked;
        encode_body(&mut f, b"hello", &mut out);
        assert_eq!(out, b"5\r\nhello\r\n");
        let mut out = Vec::new();
        let mut f = ResponseFraming::Length(3);
        assert!(!encode_body(&mut f, b"hello", &mut out));
        assert_eq!(out, b"hel");
    }
}
