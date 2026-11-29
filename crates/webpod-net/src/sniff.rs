//! Protocol detection on the first bytes of a guest TCP connection.

#[derive(Debug, PartialEq, Eq)]
pub enum Sniffed {
    Http,
    /// TLS ClientHello; carries the SNI host name if present.
    Tls(Option<String>),
    Other,
}

const METHODS: &[&str] = &[
    "GET",
    "POST",
    "PUT",
    "DELETE",
    "HEAD",
    "OPTIONS",
    "PATCH",
    "CONNECT",
    "TRACE",
    "PROPFIND",
    "PROPPATCH",
    "MKCOL",
    "COPY",
    "MOVE",
    "LOCK",
    "UNLOCK",
    "REPORT",
    "SEARCH",
    "PURGE",
    "MKACTIVITY",
    "CHECKOUT",
    "MERGE",
];

/// Classify a connection from its first bytes; `None` means more data is needed.
pub fn sniff(buf: &[u8]) -> Option<Sniffed> {
    if buf.is_empty() {
        return None;
    }
    if buf[0] == 0x16 {
        return match client_hello_sni(buf) {
            SniResult::NeedMore => None,
            SniResult::Done(sni) => Some(Sniffed::Tls(sni)),
            SniResult::NotClientHello => Some(Sniffed::Other),
        };
    }
    let mut maybe = false;
    for m in METHODS {
        let m = m.as_bytes();
        if buf.len() > m.len() {
            if buf.starts_with(m) && buf[m.len()] == b' ' {
                return Some(Sniffed::Http);
            }
        } else if m.starts_with(buf) {
            maybe = true;
        }
    }
    if maybe { None } else { Some(Sniffed::Other) }
}

#[derive(Debug, PartialEq, Eq)]
pub enum SniResult {
    NeedMore,
    NotClientHello,
    Done(Option<String>),
}

/// Extract the server_name extension from a TLS ClientHello at the start of `buf`.
pub fn client_hello_sni(buf: &[u8]) -> SniResult {
    if buf.len() < 5 {
        return SniResult::NeedMore;
    }
    if buf[0] != 0x16 || buf[1] != 0x03 {
        return SniResult::NotClientHello;
    }
    let rec_len = u16::from_be_bytes([buf[3], buf[4]]) as usize;
    if buf.len() < 5 + rec_len {
        return SniResult::NeedMore;
    }
    match parse_hello(&buf[5..5 + rec_len]) {
        Some(sni) => SniResult::Done(sni),
        None => SniResult::NotClientHello,
    }
}

struct Reader<'a> {
    b: &'a [u8],
    p: usize,
}

impl<'a> Reader<'a> {
    fn u8(&mut self) -> Option<u8> {
        let v = *self.b.get(self.p)?;
        self.p += 1;
        Some(v)
    }
    fn u16(&mut self) -> Option<usize> {
        Some(((self.u8()? as usize) << 8) | self.u8()? as usize)
    }
    fn u24(&mut self) -> Option<usize> {
        Some(((self.u8()? as usize) << 16) | self.u16()?)
    }
    fn take(&mut self, n: usize) -> Option<&'a [u8]> {
        let s = self.b.get(self.p..self.p + n)?;
        self.p += n;
        Some(s)
    }
}

fn parse_hello(rec: &[u8]) -> Option<Option<String>> {
    let mut r = Reader { b: rec, p: 0 };
    if r.u8()? != 1 {
        return None;
    }
    let len = r.u24()?;
    // A ClientHello split over several records is rare; parse what we have.
    let body = r.take(len.min(rec.len() - 4))?;
    let mut r = Reader { b: body, p: 0 };
    r.take(2 + 32)?;
    let sid = r.u8()? as usize;
    r.take(sid)?;
    let cs = r.u16()?;
    r.take(cs)?;
    let comp = r.u8()? as usize;
    r.take(comp)?;
    if r.p >= body.len() {
        return Some(None);
    }
    let ext_len = r.u16()?;
    let exts = r.take(ext_len.min(body.len() - r.p))?;
    let mut r = Reader { b: exts, p: 0 };
    while r.p + 4 <= exts.len() {
        let ty = r.u16()?;
        let len = r.u16()?;
        let data = r.take(len)?;
        if ty == 0 {
            let mut d = Reader { b: data, p: 0 };
            let list = d.u16()?;
            let list = d.take(list)?;
            let mut d = Reader { b: list, p: 0 };
            while d.p < list.len() {
                let name_type = d.u8()?;
                let n = d.u16()?;
                let name = d.take(n)?;
                if name_type == 0 {
                    return Some(Some(String::from_utf8_lossy(name).to_ascii_lowercase()));
                }
            }
        }
    }
    Some(None)
}

#[cfg(test)]
pub(crate) fn build_client_hello(sni: &str) -> Vec<u8> {
    let name = sni.as_bytes();
    let mut ext = Vec::new();
    ext.extend_from_slice(&[0, 0]);
    let sn_len = name.len() + 5;
    ext.extend_from_slice(&(sn_len as u16).to_be_bytes());
    ext.extend_from_slice(&((name.len() + 3) as u16).to_be_bytes());
    ext.push(0);
    ext.extend_from_slice(&(name.len() as u16).to_be_bytes());
    ext.extend_from_slice(name);
    let mut body = vec![3, 3];
    body.extend_from_slice(&[0u8; 32]);
    body.push(0);
    body.extend_from_slice(&[0, 2, 0x13, 0x01]);
    body.extend_from_slice(&[1, 0]);
    body.extend_from_slice(&(ext.len() as u16).to_be_bytes());
    body.extend_from_slice(&ext);
    let mut hs = vec![1];
    hs.extend_from_slice(&(body.len() as u32).to_be_bytes()[1..]);
    hs.extend_from_slice(&body);
    let mut rec = vec![0x16, 3, 1];
    rec.extend_from_slice(&(hs.len() as u16).to_be_bytes());
    rec.extend_from_slice(&hs);
    rec
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_http_tls_and_other() {
        assert_eq!(sniff(b"GE"), None);
        assert_eq!(sniff(b"GET / HTTP/1.1\r\n"), Some(Sniffed::Http));
        assert_eq!(sniff(b"OPTIONS * HTTP/1.1"), Some(Sniffed::Http));
        assert_eq!(sniff(b"SSH-2.0-OpenSSH"), Some(Sniffed::Other));
        assert_eq!(sniff(b"GETX"), Some(Sniffed::Other));
        let hello = build_client_hello("Example.com");
        assert_eq!(sniff(&hello[..10]), None);
        assert_eq!(
            sniff(&hello),
            Some(Sniffed::Tls(Some("example.com".into())))
        );
    }
}
