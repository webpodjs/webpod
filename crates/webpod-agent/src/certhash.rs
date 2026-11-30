//! OpenSSL's certificate directory names: `<subject hash>.<n>` (`openssl rehash`), so a client
//! that is given a directory (`SSL_CERT_DIR`) looks up only the CA it needs instead of parsing a
//! whole bundle at start-up, which takes seconds under emulation.
//!
//! The hash is OpenSSL's `X509_NAME_hash`: SHA-1 over the canonical encoding of the subject
//! (string values as lower-cased UTF8String with whitespace collapsed, the RDN SETs without the
//! outer SEQUENCE), first four bytes as a little-endian number.

use sha1::{Digest, Sha1};

/// One DER element: (tag, header + contents, contents).
type Tlv<'a> = (u8, &'a [u8], &'a [u8]);

fn element(der: &[u8]) -> Option<Tlv<'_>> {
    let tag = *der.first()?;
    let first = *der.get(1)?;
    let (len, header) = if first & 0x80 == 0 {
        (usize::from(first), 2)
    } else {
        let n = usize::from(first & 0x7f);
        if n == 0 || n > 4 {
            return None;
        }
        let mut len = 0usize;
        for &b in der.get(2..2 + n)? {
            len = (len << 8) | usize::from(b);
        }
        (len, 2 + n)
    };
    let all = der.get(..header + len)?;
    Some((tag, all, &all[header..]))
}

/// The elements of a constructed value's contents.
fn children(mut contents: &[u8]) -> Option<Vec<Tlv<'_>>> {
    let mut out = Vec::new();
    while !contents.is_empty() {
        let e = element(contents)?;
        contents = &contents[e.1.len()..];
        out.push(e);
    }
    Some(out)
}

fn encode(tag: u8, contents: &[u8]) -> Vec<u8> {
    let mut out = vec![tag];
    let len = contents.len();
    if len < 0x80 {
        out.push(len as u8);
    } else {
        let bytes: Vec<u8> = len
            .to_be_bytes()
            .into_iter()
            .skip_while(|b| *b == 0)
            .collect();
        out.push(0x80 | bytes.len() as u8);
        out.extend(bytes);
    }
    out.extend_from_slice(contents);
    out
}

/// The value as UTF-8, for the string types OpenSSL canonicalizes (ASN1_MASK_CANON).
fn utf8(tag: u8, v: &[u8]) -> Option<String> {
    match tag {
        // UTF8String, PrintableString, IA5String, VisibleString
        0x0c | 0x13 | 0x16 | 0x1a => Some(String::from_utf8_lossy(v).into_owned()),
        // T61String: OpenSSL reads it as Latin-1.
        0x14 => Some(v.iter().map(|&b| char::from(b)).collect()),
        // BMPString (UTF-16BE)
        0x1e => {
            let units: Vec<u16> = v
                .chunks(2)
                .map(|c| u16::from_be_bytes([c[0], *c.get(1).unwrap_or(&0)]))
                .collect();
            Some(String::from_utf16_lossy(&units))
        }
        // UniversalString (UTF-32BE)
        0x1c => Some(
            v.chunks(4)
                .filter(|c| c.len() == 4)
                .map(|c| u32::from_be_bytes([c[0], c[1], c[2], c[3]]))
                .map(|u| char::from_u32(u).unwrap_or('\u{fffd}'))
                .collect(),
        ),
        _ => None,
    }
}

/// OpenSSL's asn1_string_canon: trim, collapse internal whitespace, lower-case ASCII.
fn canon(s: &str) -> Vec<u8> {
    let space = |b: u8| matches!(b, b' ' | b'\t' | b'\n' | 0x0b | 0x0c | b'\r');
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    let end = bytes.len() - bytes.iter().rev().take_while(|b| space(**b)).count();
    while i < end && space(bytes[i]) {
        i += 1;
    }
    while i < end {
        let b = bytes[i];
        if space(b) {
            out.push(b' ');
            while i < end && space(bytes[i]) {
                i += 1;
            }
            continue;
        }
        out.push(b.to_ascii_lowercase());
        i += 1;
    }
    out
}

/// The subject Name of a DER certificate (the whole TLV).
fn subject(cert: &[u8]) -> Option<&[u8]> {
    let (_, _, cert) = element(cert)?;
    let (_, _, tbs) = element(cert)?;
    let fields = children(tbs)?;
    // [0] version is optional; then serial, signature, issuer, validity, subject.
    let skip = usize::from(fields.first()?.0 == 0xa0);
    Some(fields.get(skip + 4)?.1)
}

/// `openssl x509 -subject_hash` of a DER certificate.
pub fn subject_hash(cert: &[u8]) -> Option<u32> {
    let (tag, _, rdns) = element(subject(cert)?)?;
    if tag != 0x30 {
        return None;
    }
    let mut canonical = Vec::new();
    for (tag, _, set) in children(rdns)? {
        if tag != 0x31 {
            return None;
        }
        let mut avas = Vec::new();
        for (tag, _, ava) in children(set)? {
            if tag != 0x30 {
                return None;
            }
            let parts = children(ava)?;
            let (oid, (vtag, vall, v)) = (parts.first()?.1, *parts.get(1)?);
            let value = match utf8(vtag, v) {
                Some(s) => encode(0x0c, &canon(&s)),
                None => vall.to_vec(),
            };
            avas.push(encode(0x30, &[oid, &value].concat()));
        }
        avas.sort();
        canonical.extend(encode(0x31, &avas.concat()));
    }
    let d = Sha1::digest(&canonical);
    Some(u32::from_le_bytes([d[0], d[1], d[2], d[3]]))
}

/// The DER certificates of a PEM bundle (undecodable blocks are skipped).
pub fn pem_certificates(pem: &str) -> Vec<(String, Vec<u8>)> {
    let mut out = Vec::new();
    let mut block: Option<String> = None;
    for line in pem.lines() {
        let line = line.trim();
        if line == "-----BEGIN CERTIFICATE-----" {
            block = Some(format!("{line}\n"));
        } else if let Some(mut b) = block.take() {
            b.push_str(line);
            b.push('\n');
            if line == "-----END CERTIFICATE-----" {
                let body: String = b.lines().filter(|l| !l.starts_with("-----")).collect();
                if let Some(der) = base64(&body) {
                    out.push((b, der));
                }
            } else {
                block = Some(b);
            }
        }
    }
    out
}

fn base64(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            _ => return None,
        };
        acc = (acc << 6) | u32::from(v);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Hashes from `openssl x509 -noout -subject_hash`.
    const POD_CA: &str = include_str!("testdata/pod-ca.pem");
    const ISRG_ROOT_X1: &str = include_str!("testdata/isrg-root-x1.pem");
    const CERTUM: &str = include_str!("testdata/certum-trusted-network-ca.pem");

    fn hash(pem: &str) -> String {
        let certs = pem_certificates(pem);
        assert_eq!(certs.len(), 1);
        format!("{:08x}", subject_hash(&certs[0].1).unwrap())
    }

    #[test]
    fn matches_openssl_subject_hash() {
        // O=webpod, CN=webpod Pod CA (the subject of every pod CA, webpod-net tls.rs).
        assert_eq!(hash(POD_CA), "fed0a49a");
        assert_eq!(hash(ISRG_ROOT_X1), "4042bcee");
        // OU, and a CN with spaces and capitals.
        assert_eq!(hash(CERTUM), "48bec511");
    }

    #[test]
    fn canonical_strings() {
        assert_eq!(canon("  Foo   Bar\tBAZ "), b"foo bar baz");
        assert_eq!(canon("   "), b"");
    }

    #[test]
    fn garbage_is_no_hash() {
        assert!(
            pem_certificates("-----BEGIN CERTIFICATE-----\nU1lTVEVN\n-----END CERTIFICATE-----\n")
                .iter()
                .all(|(_, der)| subject_hash(der).is_none())
        );
    }
}
