//! Header helpers shared by the proxy and egress implementations.
//!
//! Header values and reason phrases are held as browsers' `Headers` hold them, ByteStrings: one char
//! per byte of the field, U+0000 to U+00FF (the Fetch standard's isomorphic decode). [`isomorphic_decode`]
//! makes one from a field's bytes, [`isomorphic_encode`] gives them back.

/// A field value's or a reason phrase's bytes as a ByteString: each byte the char of its value, as a
/// browser's `Headers` and `Response.statusText` have them (a UTF-8 value's bytes are not decoded).
pub fn isomorphic_decode(bytes: &[u8]) -> String {
    bytes.iter().map(|&b| char::from(b)).collect()
}

/// The bytes of a ByteString value: a char up to U+00FF is that byte. A char above it (a caller's own
/// string, no `Headers` value) is its UTF-8. CR and LF are left out, so that a value adds no field line.
pub fn isomorphic_encode(value: &str, out: &mut Vec<u8>) {
    for c in value.chars() {
        match c as u32 {
            0x0a | 0x0d => {}
            u @ 0..=0xff => out.push(u as u8),
            _ => out.extend_from_slice(c.encode_utf8(&mut [0; 4]).as_bytes()),
        }
    }
}

/// A field value without the optional whitespace around it (SP and HTAB only: 0x85 and 0xA0 are bytes
/// of the value).
pub fn trim_ows(v: &[u8]) -> &[u8] {
    let start = v
        .iter()
        .position(|&b| b != b' ' && b != b'\t')
        .unwrap_or(v.len());
    let end = v
        .iter()
        .rposition(|&b| b != b' ' && b != b'\t')
        .map_or(start, |i| i + 1);
    &v[start..end]
}

fn trim_ows_str(v: &str) -> &str {
    v.trim_matches([' ', '\t'])
}

/// Hop-by-hop headers (RFC 9110 §7.6.1) that a proxy must not forward.
pub fn is_hop_by_hop(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "connection"
            | "keep-alive"
            | "proxy-connection"
            | "proxy-authenticate"
            | "proxy-authorization"
            | "te"
            | "trailer"
            | "transfer-encoding"
            | "upgrade"
    )
}

/// Request headers a browser `fetch()` refuses to set (Fetch spec "forbidden request-header").
/// Egress implementations running in a browser drop them; the CORS-proxy egress smuggles them.
pub fn is_forbidden_request_header(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.starts_with("proxy-")
        || n.starts_with("sec-")
        || matches!(
            n.as_str(),
            "accept-charset"
                | "accept-encoding"
                | "access-control-request-headers"
                | "access-control-request-method"
                | "connection"
                | "content-length"
                | "cookie"
                | "cookie2"
                | "date"
                | "dnt"
                | "expect"
                | "host"
                | "keep-alive"
                | "origin"
                | "referer"
                | "set-cookie"
                | "te"
                | "trailer"
                | "transfer-encoding"
                | "upgrade"
                | "via"
        )
}

/// CORS-safelisted request header (Fetch standard): one the browser sends without a preflight.
pub fn is_cors_safelisted(name: &str, value: &str) -> bool {
    // A ByteString's length in bytes is its count of chars.
    if value.chars().count() > 128 {
        return false;
    }
    let unsafe_byte =
        |b: u8| (b < 0x20 && b != b'\t') || b == 0x7f || b"\"():<>?@[\\]{}".contains(&b);
    match name.to_ascii_lowercase().as_str() {
        "accept" => !value.bytes().any(unsafe_byte),
        "accept-language" | "content-language" => value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" *,-.;=".contains(&b)),
        "content-type" => {
            let essence = value
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            !value.bytes().any(unsafe_byte)
                && matches!(
                    essence.as_str(),
                    "application/x-www-form-urlencoded" | "multipart/form-data" | "text/plain"
                )
        }
        // A single "bytes=N-" or "bytes=N-M" range.
        "range" => value.strip_prefix("bytes=").is_some_and(|r| {
            r.split_once('-').is_some_and(|(a, b)| {
                !a.is_empty()
                    && a.bytes().all(|c| c.is_ascii_digit())
                    && b.bytes().all(|c| c.is_ascii_digit())
                    && (b.is_empty() || a.parse::<u64>().ok() <= b.parse::<u64>().ok())
            })
        }),
        _ => false,
    }
}

/// Headers whose value is a comma-separated list (RFC 9110 §5.6.1), so that a value combined by
/// `Headers` ("a, b") can be split back into separate field lines without changing semantics.
fn is_list_header(name: &str) -> bool {
    matches!(
        name.to_ascii_lowercase().as_str(),
        "accept"
            | "accept-encoding"
            | "accept-language"
            | "accept-ranges"
            | "access-control-allow-headers"
            | "access-control-allow-methods"
            | "access-control-expose-headers"
            | "allow"
            | "cache-control"
            | "content-encoding"
            | "content-language"
            | "if-match"
            | "if-none-match"
            | "link"
            | "pragma"
            | "vary"
            | "via"
            | "x-forwarded-for"
    )
}

/// Split a header value that may have been combined from several field lines (as the browser
/// `Headers` object does) back into its members. Commas inside quoted strings and `<...>` (Link
/// targets) are preserved. Headers that are not list-valued are returned unchanged.
pub fn split_header_value(name: &str, value: &str) -> Vec<String> {
    if !is_list_header(name) {
        return vec![value.to_string()];
    }
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    let mut in_angle = false;
    let mut escaped = false;
    for c in value.chars() {
        if escaped {
            escaped = false;
            cur.push(c);
            continue;
        }
        match c {
            '\\' if in_quotes => escaped = true,
            '"' => in_quotes = !in_quotes,
            '<' if !in_quotes => in_angle = true,
            '>' if !in_quotes => in_angle = false,
            ',' if !in_quotes && !in_angle => {
                let t = trim_ows_str(&cur);
                if !t.is_empty() {
                    out.push(t.to_string());
                }
                cur.clear();
                continue;
            }
            _ => {}
        }
        cur.push(c);
    }
    let t = trim_ows_str(&cur);
    if !t.is_empty() {
        out.push(t.to_string());
    }
    if out.is_empty() {
        out.push(String::new());
    }
    out
}

/// Expand combined list-valued headers into one entry per member, keeping order.
pub fn split_combined(headers: Vec<(String, String)>) -> Vec<(String, String)> {
    let mut out = Vec::with_capacity(headers.len());
    for (n, v) in headers {
        for part in split_header_value(&n, &v) {
            out.push((n.clone(), part));
        }
    }
    out
}

pub(crate) fn get<'a>(headers: &'a [(String, String)], name: &str) -> Option<&'a str> {
    headers
        .iter()
        .find(|(n, _)| n.eq_ignore_ascii_case(name))
        .map(|(_, v)| v.as_str())
}

/// Whether a comma-separated header (such as Connection) contains `token`.
pub(crate) fn has_token(headers: &[(String, String)], name: &str, token: &str) -> bool {
    headers
        .iter()
        .filter(|(n, _)| n.eq_ignore_ascii_case(name))
        .flat_map(|(_, v)| v.split(','))
        .any(|t| t.trim().eq_ignore_ascii_case(token))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_list_headers_only() {
        assert_eq!(
            split_header_value("Vary", "Accept, Origin"),
            vec!["Accept", "Origin"]
        );
        assert_eq!(
            split_header_value(
                "Link",
                "<https://a/x,y>; rel=\"next\", <https://b>; rel=\"a,b\""
            ),
            vec!["<https://a/x,y>; rel=\"next\"", "<https://b>; rel=\"a,b\""]
        );
        assert_eq!(
            split_header_value("Date", "Sun, 29 Nov 2026 08:00:00 GMT"),
            vec!["Sun, 29 Nov 2026 08:00:00 GMT"]
        );
        assert_eq!(
            split_header_value("WWW-Authenticate", "Basic realm=\"a\", Bearer"),
            vec!["Basic realm=\"a\", Bearer"]
        );
    }

    #[test]
    fn field_values_are_bytestrings() {
        let bytes = b"\xe4\xb8\xad \x80\x85\x9f \xe9\xff\xa0";
        let s = isomorphic_decode(bytes);
        assert_eq!(s.chars().count(), bytes.len());
        assert!(s.chars().zip(bytes).all(|(c, &b)| c as u32 == u32::from(b)));
        let mut back = Vec::new();
        isomorphic_encode(&s, &mut back);
        assert_eq!(back, bytes);
        // A char above U+00FF (no ByteString) is its UTF-8; CR and LF are left out.
        let mut out = Vec::new();
        isomorphic_encode("\u{4e2d}a\r\nb", &mut out);
        assert_eq!(out, b"\xe4\xb8\xadab");
        // Only SP and HTAB are whitespace around a value: 0x85 and 0xA0 are its bytes.
        assert_eq!(trim_ows(b" \t\x85a\xa0 \t"), b"\x85a\xa0");
        assert_eq!(trim_ows(b" \t "), b"");
        assert_eq!(
            split_header_value("Vary", "Accept\u{a0}, Origin "),
            vec!["Accept\u{a0}", "Origin"]
        );
        // A ByteString's length is its chars (bytes on the wire), not their UTF-8.
        assert!(is_cors_safelisted("Accept", &"\u{e9}".repeat(128)));
    }

    #[test]
    fn forbidden_and_hop_by_hop() {
        assert!(is_cors_safelisted(
            "Accept",
            "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*"
        ));
        assert!(!is_cors_safelisted("Accept", "text/html\"x"));
        assert!(is_cors_safelisted("Accept-Language", "en-US,en;q=0.9"));
        assert!(!is_cors_safelisted("Accept-Language", "en_US"));
        assert!(is_cors_safelisted(
            "Content-Type",
            "text/plain; charset=utf-8"
        ));
        assert!(!is_cors_safelisted("Content-Type", "application/json"));
        assert!(is_cors_safelisted("Range", "bytes=0-"));
        assert!(is_cors_safelisted("Range", "bytes=10-20"));
        assert!(!is_cors_safelisted("Range", "bytes=20-10"));
        assert!(!is_cors_safelisted("Range", "bytes=0-1,5-6"));
        assert!(!is_cors_safelisted("npm-session", "abc"));
        assert!(!is_cors_safelisted("Authorization", "Bearer x"));
        assert!(!is_cors_safelisted("Accept", &"a".repeat(129)));
        assert!(is_forbidden_request_header("Cookie"));
        assert!(is_forbidden_request_header("Sec-Fetch-Mode"));
        assert!(!is_forbidden_request_header("Authorization"));
        assert!(is_hop_by_hop("Transfer-Encoding"));
        assert!(!is_hop_by_hop("Content-Type"));
    }
}
