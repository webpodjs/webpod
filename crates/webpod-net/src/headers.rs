//! Header helpers shared by the proxy and egress implementations.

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
    if value.len() > 128 {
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
                let t = cur.trim();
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
    let t = cur.trim();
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
