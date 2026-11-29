//! OCI image sources: an OCI image layout directory, a `docker save` archive, or a registry.
//! Everything is resolved to a config plus an ordered list of layer blobs on disk, verified
//! against their digests.

use std::fs::{self, File};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};

use serde_json::Value;
use sha2::{Digest, Sha256};

pub type Result<T> = std::result::Result<T, String>;

const ACCEPT: &str = "application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, \
application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json";

/// A resolved image.
pub struct Image {
    /// The image config (`config.Env`, `config.Cmd`, ..., `created`).
    pub config: Value,
    pub config_digest: String,
    /// Layer blobs, bottom first (compressed or not, see [`open_layer`]).
    pub layers: Vec<PathBuf>,
}

/// `os/arch[/variant]`.
#[derive(Debug, Clone)]
pub struct Platform {
    pub os: String,
    pub arch: String,
    pub variant: Option<String>,
}

impl Platform {
    pub fn parse(s: &str) -> Result<Self> {
        let mut it = s.split('/');
        match (it.next(), it.next(), it.next(), it.next()) {
            (Some(os), Some(arch), variant, None) if !os.is_empty() && !arch.is_empty() => {
                Ok(Self {
                    os: os.into(),
                    arch: arch.into(),
                    variant: variant.map(Into::into),
                })
            }
            _ => Err(format!("bad platform {s:?} (want os/arch[/variant])")),
        }
    }

    fn matches(&self, p: &Value) -> bool {
        p["os"] == self.os.as_str()
            && p["architecture"] == self.arch.as_str()
            && self
                .variant
                .as_ref()
                .is_none_or(|v| p["variant"] == v.as_str())
    }
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn sha256_file(p: &Path) -> io::Result<String> {
    let mut h = Sha256::new();
    io::copy(&mut BufReader::new(File::open(p)?), &mut h)?;
    Ok(format!("sha256:{}", hex(&h.finalize())))
}

fn digest_hex(digest: &str) -> Result<&str> {
    digest
        .strip_prefix("sha256:")
        .filter(|h| h.len() == 64 && h.bytes().all(|b| b.is_ascii_hexdigit()))
        .ok_or_else(|| format!("unsupported digest {digest:?}"))
}

fn read_json(p: &Path) -> Result<Value> {
    let data = fs::read(p).map_err(|e| format!("{}: {e}", p.display()))?;
    serde_json::from_slice(&data).map_err(|e| format!("{}: {e}", p.display()))
}

/// Opens a layer blob, decompressing gzip; detected from the content, not the media type.
pub fn open_layer(p: &Path) -> io::Result<Box<dyn Read>> {
    let mut f = BufReader::new(File::open(p)?);
    let mut magic = [0u8; 4];
    let n = f.read(&mut magic)?;
    let head = io::Cursor::new(magic[..n].to_vec());
    let r = head.chain(f);
    match magic {
        [0x1f, 0x8b, ..] => Ok(Box::new(flate2::read::GzDecoder::new(r))),
        [0x28, 0xb5, 0x2f, 0xfd] => Err(io::Error::other(format!(
            "{}: zstd layers are not supported yet",
            p.display()
        ))),
        _ => Ok(Box::new(r)),
    }
}

/// Picks the manifest for `platform` from an index, or returns the manifest itself.
fn select<'a>(doc: &'a Value, platform: &Platform) -> Result<Option<&'a Value>> {
    let Some(list) = doc["manifests"].as_array() else {
        return Ok(None);
    };
    list.iter()
        .find(|m| platform.matches(&m["platform"]))
        .or_else(|| (list.len() == 1 && m_has_no_platform(&list[0])).then(|| &list[0]))
        .map(Some)
        .ok_or_else(|| format!("no manifest for {}/{}", platform.os, platform.arch))
}

fn m_has_no_platform(m: &Value) -> bool {
    m.get("platform").is_none()
}

/// An OCI image layout directory (`oci-layout`, `index.json`, `blobs/`).
pub fn from_layout(dir: &Path, platform: &Platform) -> Result<Image> {
    let blob = |d: &str| -> Result<PathBuf> { Ok(dir.join("blobs/sha256").join(digest_hex(d)?)) };
    let mut doc = read_json(&dir.join("index.json"))?;
    // Follow nested indexes down to an image manifest.
    for _ in 0..4 {
        match select(&doc, platform)? {
            Some(m) => {
                doc = read_json(&blob(
                    m["digest"].as_str().ok_or("manifest without digest")?,
                )?)?
            }
            None => break,
        }
    }
    let config_digest = doc["config"]["digest"]
        .as_str()
        .ok_or("manifest without config")?
        .to_string();
    let config = read_json(&blob(&config_digest)?)?;
    let layers = doc["layers"]
        .as_array()
        .ok_or("manifest without layers")?
        .iter()
        .map(|l| blob(l["digest"].as_str().ok_or("layer without digest")?))
        .collect::<Result<Vec<_>>>()?;
    for (p, l) in layers.iter().zip(doc["layers"].as_array().unwrap()) {
        let want = l["digest"].as_str().unwrap_or_default();
        let got = sha256_file(p).map_err(|e| format!("{}: {e}", p.display()))?;
        if got != want {
            return Err(format!("{}: digest {got}, expected {want}", p.display()));
        }
    }
    Ok(Image {
        config,
        config_digest,
        layers,
    })
}

/// A `docker save` archive, unpacked into `work`. Newer archives contain an OCI layout.
pub fn from_docker_archive(tar_path: &Path, work: &Path, platform: &Platform) -> Result<Image> {
    let err = |e: io::Error| format!("{}: {e}", tar_path.display());
    fs::create_dir_all(work).map_err(err)?;
    let mut ar = tar::Archive::new(File::open(tar_path).map_err(err)?);
    for e in ar.entries().map_err(err)? {
        let mut e = e.map_err(err)?;
        if e.header().entry_type().is_file() {
            let rel = e.path().map_err(err)?.into_owned();
            if rel
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)))
            {
                return Err(format!(
                    "{}: unsafe path {}",
                    tar_path.display(),
                    rel.display()
                ));
            }
            let out = work.join(&rel);
            fs::create_dir_all(out.parent().unwrap()).map_err(err)?;
            io::copy(&mut e, &mut File::create(&out).map_err(err)?).map_err(err)?;
        }
    }
    if work.join("index.json").exists() && work.join("blobs").exists() {
        return from_layout(work, platform);
    }
    let manifest = read_json(&work.join("manifest.json"))?;
    let m = &manifest[0];
    let config_file = work.join(m["Config"].as_str().ok_or("manifest.json without Config")?);
    let config = read_json(&config_file)?;
    let config_digest = sha256_file(&config_file).map_err(err)?;
    let layers = m["Layers"]
        .as_array()
        .ok_or("manifest.json without Layers")?
        .iter()
        .map(|l| Ok(work.join(l.as_str().ok_or("bad layer")?)))
        .collect::<Result<Vec<_>>>()?;
    Ok(Image {
        config,
        config_digest,
        layers,
    })
}

/// A parsed image reference: `[registry/]repo[:tag][@digest]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reference {
    pub registry: String,
    pub repo: String,
    pub reference: String,
}

impl Reference {
    pub fn parse(s: &str) -> Result<Self> {
        // A ":tag" is the last ':' after the last '/' (a registry port comes before a '/').
        let strip_tag = |n: &str| -> (String, Option<String>) {
            let slash = n.rfind('/').map_or(0, |i| i + 1);
            match n[slash..].rfind(':') {
                Some(i) => (
                    n[..slash + i].to_string(),
                    Some(n[slash + i + 1..].to_string()),
                ),
                None => (n.to_string(), None),
            }
        };
        let (name, reference) = match s.split_once('@') {
            // name:tag@digest: the digest wins, the tag is informative only.
            Some((n, d)) => (strip_tag(n).0, d.to_string()),
            None => {
                let (n, t) = strip_tag(s);
                (n, t.unwrap_or_else(|| "latest".to_string()))
            }
        };
        let name = name.as_str();
        let (registry, repo) = match name.split_once('/') {
            Some((r, rest)) if r.contains('.') || r.contains(':') || r == "localhost" => {
                (r.to_string(), rest.to_string())
            }
            _ => ("docker.io".to_string(), name.to_string()),
        };
        let repo = if registry == "docker.io" && !repo.contains('/') {
            format!("library/{repo}")
        } else {
            repo
        };
        if repo.is_empty() || reference.is_empty() {
            return Err(format!("bad image reference {s:?}"));
        }
        Ok(Self {
            registry,
            repo,
            reference,
        })
    }

    fn api(&self) -> String {
        let host = if self.registry == "docker.io" {
            "registry-1.docker.io"
        } else {
            &self.registry
        };
        let scheme = if host.starts_with("localhost") || host.starts_with("127.") {
            "http"
        } else {
            "https"
        };
        format!("{scheme}://{host}/v2/{}", self.repo)
    }
}

/// Minimal registry client: anonymous or basic-auth bearer tokens, blobs cached by digest.
struct Registry {
    agent: ureq::Agent,
    r: Reference,
    creds: Option<(String, String)>,
    token: Option<String>,
}

fn auth_param<'a>(header: &'a str, key: &str) -> Option<&'a str> {
    let i = header.find(&format!("{key}=\""))? + key.len() + 2;
    let rest = &header[i..];
    Some(&rest[..rest.find('"')?])
}

impl Registry {
    fn get(&mut self, url: &str, accept: &str) -> Result<ureq::http::Response<ureq::Body>> {
        for attempt in 0..2 {
            let mut req = self.agent.get(url).header("Accept", accept);
            if let Some(t) = &self.token {
                req = req.header("Authorization", format!("Bearer {t}"));
            }
            let resp = req.call().map_err(|e| format!("{url}: {e}"))?;
            if resp.status() == 401 && attempt == 0 {
                let challenge = resp
                    .headers()
                    .get("www-authenticate")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or_default()
                    .to_string();
                self.authenticate(&challenge)?;
                continue;
            }
            if !resp.status().is_success() {
                return Err(format!("{url}: HTTP {}", resp.status()));
            }
            return Ok(resp);
        }
        Err(format!("{url}: unauthorized"))
    }

    fn authenticate(&mut self, challenge: &str) -> Result<()> {
        let realm = auth_param(challenge, "realm")
            .ok_or_else(|| format!("unsupported auth challenge {challenge:?}"))?;
        let mut url = format!("{realm}?scope=repository:{}:pull", self.r.repo);
        if let Some(service) = auth_param(challenge, "service") {
            url.push_str(&format!("&service={service}"));
        }
        let mut req = self.agent.get(&url);
        if let Some((u, p)) = &self.creds {
            let basic = base64(format!("{u}:{p}").as_bytes());
            req = req.header("Authorization", format!("Basic {basic}"));
        }
        let mut resp = req.call().map_err(|e| format!("{url}: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("token request: HTTP {}", resp.status()));
        }
        let body: Value =
            serde_json::from_slice(&resp.body_mut().read_to_vec().map_err(|e| e.to_string())?)
                .map_err(|e| e.to_string())?;
        let token = body["token"]
            .as_str()
            .or(body["access_token"].as_str())
            .ok_or("no token in auth response")?;
        self.token = Some(token.to_string());
        Ok(())
    }

    fn json(&mut self, url: &str) -> Result<Value> {
        let mut resp = self.get(url, ACCEPT)?;
        let body = resp
            .body_mut()
            .with_config()
            .limit(16 << 20)
            .read_to_vec()
            .map_err(|e| format!("{url}: {e}"))?;
        serde_json::from_slice(&body).map_err(|e| format!("{url}: {e}"))
    }

    /// Downloads a blob into `cache` (verified), unless already there.
    fn blob(&mut self, digest: &str, cache: &Path) -> Result<PathBuf> {
        let path = cache.join("blobs/sha256").join(digest_hex(digest)?);
        if path.exists() && sha256_file(&path).ok().as_deref() == Some(digest) {
            return Ok(path);
        }
        fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        let url = format!("{}/blobs/{digest}", self.r.api());
        let resp = self.get(&url, "*/*")?;
        let tmp = path.with_extension("part");
        let mut out = File::create(&tmp).map_err(|e| format!("{}: {e}", tmp.display()))?;
        let mut h = Sha256::new();
        let mut reader = resp.into_body().into_reader();
        let mut buf = vec![0u8; 1 << 16];
        loop {
            let n = reader.read(&mut buf).map_err(|e| format!("{url}: {e}"))?;
            if n == 0 {
                break;
            }
            h.update(&buf[..n]);
            out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
        }
        let got = format!("sha256:{}", hex(&h.finalize()));
        if got != digest {
            let _ = fs::remove_file(&tmp);
            return Err(format!("{url}: digest {got}, expected {digest}"));
        }
        fs::rename(&tmp, &path).map_err(|e| e.to_string())?;
        Ok(path)
    }
}

fn base64(data: &[u8]) -> String {
    const T: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut s = String::new();
    for c in data.chunks(3) {
        let n = (u32::from(c[0]) << 16)
            | (u32::from(*c.get(1).unwrap_or(&0)) << 8)
            | u32::from(*c.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= c.len() {
                s.push(T[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                s.push('=');
            }
        }
    }
    s
}

/// Trust anchors: the PEM bundle in `SSL_CERT_FILE` or the system bundle (so corporate or
/// proxy CAs installed on the machine are honoured), else the built-in Mozilla roots.
fn root_certs() -> ureq::tls::RootCerts {
    let candidates = std::env::var_os("SSL_CERT_FILE")
        .map(PathBuf::from)
        .into_iter()
        .chain(
            [
                "/etc/ssl/certs/ca-certificates.crt",
                "/etc/pki/tls/certs/ca-bundle.crt",
                "/etc/ssl/cert.pem",
            ]
            .map(PathBuf::from),
        );
    for path in candidates {
        let Ok(pem) = fs::read(&path) else { continue };
        let certs: Vec<_> = ureq::tls::parse_pem(&pem)
            .filter_map(|item| match item {
                Ok(ureq::tls::PemItem::Certificate(c)) => Some(c),
                _ => None,
            })
            .collect();
        if !certs.is_empty() {
            return ureq::tls::RootCerts::new_with_certs(&certs);
        }
    }
    ureq::tls::RootCerts::WebPki
}

/// Pulls `reference` into `cache` (blobs by digest, reused across builds).
pub fn from_registry(
    reference: &str,
    cache: &Path,
    platform: &Platform,
    creds: Option<(String, String)>,
) -> Result<Image> {
    let r = Reference::parse(reference)?;
    let tls = ureq::tls::TlsConfig::builder()
        .root_certs(root_certs())
        .build();
    let config = ureq::Agent::config_builder()
        .http_status_as_error(false)
        .tls_config(tls)
        .build();
    let mut reg = Registry {
        agent: config.into(),
        r: r.clone(),
        creds,
        token: None,
    };
    let mut doc = reg.json(&format!("{}/manifests/{}", r.api(), r.reference))?;
    for _ in 0..4 {
        match select(&doc, platform)? {
            Some(m) => {
                let d = m["digest"]
                    .as_str()
                    .ok_or("manifest without digest")?
                    .to_string();
                doc = reg.json(&format!("{}/manifests/{d}", r.api()))?;
            }
            None => break,
        }
    }
    let config_digest = doc["config"]["digest"]
        .as_str()
        .ok_or("manifest without config")?
        .to_string();
    let config = read_json(&reg.blob(&config_digest, cache)?)?;
    let layers = doc["layers"]
        .as_array()
        .ok_or("manifest without layers")?
        .iter()
        .map(|l| reg.blob(l["digest"].as_str().ok_or("layer without digest")?, cache))
        .collect::<Result<Vec<_>>>()?;
    Ok(Image {
        config,
        config_digest,
        layers,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn references() {
        let r = |s| Reference::parse(s).unwrap();
        assert_eq!(
            r("alpine"),
            Reference {
                registry: "docker.io".into(),
                repo: "library/alpine".into(),
                reference: "latest".into()
            }
        );
        assert_eq!(r("node:22-alpine").reference, "22-alpine");
        assert_eq!(r("ghcr.io/org/img:v1").registry, "ghcr.io");
        assert_eq!(r("localhost:5000/x@sha256:abc").reference, "sha256:abc");
        assert_eq!(r("localhost:5000/x").repo, "x");
        assert_eq!(r("user/app").repo, "user/app");
        assert_eq!(r("localhost:5000/x").api(), "http://localhost:5000/v2/x");
        let pinned = r("alpine:3.20@sha256:d9e8");
        assert_eq!(
            (pinned.repo.as_str(), pinned.reference.as_str()),
            ("library/alpine", "sha256:d9e8")
        );
        assert_eq!(r("localhost:5000/x:v2").reference, "v2");
    }

    #[test]
    fn auth_challenges_and_base64() {
        let c = r#"Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/alpine:pull""#;
        assert_eq!(auth_param(c, "realm"), Some("https://auth.docker.io/token"));
        assert_eq!(auth_param(c, "service"), Some("registry.docker.io"));
        assert_eq!(base64(b"user:pass"), "dXNlcjpwYXNz");
        assert_eq!(base64(b"ab"), "YWI=");
    }

    #[test]
    fn platforms() {
        let p = Platform::parse("linux/arm64/v8").unwrap();
        assert!(p.matches(
            &serde_json::json!({"os": "linux", "architecture": "arm64", "variant": "v8"})
        ));
        assert!(
            !Platform::parse("linux/amd64")
                .unwrap()
                .matches(&serde_json::json!({"os": "linux", "architecture": "arm64"}))
        );
        assert!(Platform::parse("linux").is_err());
    }
}
