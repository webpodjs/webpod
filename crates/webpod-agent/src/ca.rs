//! Installs the Pod's interception CA into the guest's trust stores (report §5.3.4).
//!
//! Everything is additive: the CA is appended to existing bundles, never replacing system roots.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

use crate::certhash;

/// Where the Pod CA alone is written (NODE_EXTRA_CA_CERTS wants only the extra certs).
pub const POD_CA_FILE: &str = "/etc/webpod/pod-ca.pem";
/// The system bundle split into OpenSSL hash-named files (`<subject hash>.<n>`), Pod CA
/// included: with `SSL_CERT_FILE` naming only the Pod CA and `SSL_CERT_DIR` this directory,
/// OpenSSL clients (wget's ssl_client, Python's ssl, ...) load one certificate at start-up and look
/// up others on demand, instead of parsing the whole bundle each time (about 1.7 s under TCG).
const HASH_DIR: &str = "/etc/webpod/certs";
/// In [`HASH_DIR`]: the fingerprint of the bundle it was made from.
const HASH_SOURCE: &str = ".source";
const PROFILE_FILE: &str = "/etc/profile.d/webpod-ca.sh";
const ANCHOR_NAME: &str = "webpod-pod-ca";

/// System bundles, most common first. The first existing one is the bundle the env vars name.
/// (`webpod-build snapshot` warms the same list before a boot snapshot: CA_WARMUP.)
const BUNDLES: &[&str] = &[
    "/etc/ssl/certs/ca-certificates.crt", // Debian, Ubuntu, Alpine, Arch
    "/etc/pki/tls/certs/ca-bundle.crt",   // RHEL, Fedora, CentOS
    "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem", // RHEL extracted
    "/etc/ssl/ca-bundle.pem",             // openSUSE
    "/etc/ssl/cert.pem",                  // Alpine (LibreSSL), others
];

/// Environment added to every process the agent spawns once a CA is installed.
static BASE_ENV: Mutex<Vec<(String, String)>> = Mutex::new(Vec::new());

pub fn base_env() -> Vec<(String, String)> {
    BASE_ENV.lock().unwrap().clone()
}

pub struct Report {
    pub bundle: Option<String>,
    pub warnings: Vec<String>,
    /// The CA needs the slow tools (update-ca-certificates, update-ca-trust, keytool); run
    /// [`settle`] next.
    pub needs_settle: bool,
    /// The bundle changed since [`HASH_DIR`] was made: run [`index`] (after [`settle`]).
    pub needs_index: bool,
}

/// Marks that [`settle`] completed for the CA it contains, so later boots skip it.
const SETTLED_FILE: &str = "/etc/webpod/ca-settled.pem";
static SETTLE_LOCK: Mutex<()> = Mutex::new(());

fn at(root: &Path, path: &str) -> PathBuf {
    root.join(path.trim_start_matches('/'))
}

fn normalize(pem: &str) -> String {
    let mut pem = pem.trim().replace("\r\n", "\n");
    pem.push('\n');
    pem
}

/// FNV-1a, to give each CA its own anchor file name.
fn fingerprint(pem: &str) -> u64 {
    pem.bytes().fold(0xcbf2_9ce4_8422_2325, |h, b| {
        (h ^ u64::from(b)).wrapping_mul(0x100_0000_01b3)
    })
}

/// Appends `pem` to `file` unless already present. Returns whether it wrote.
fn append(file: &Path, pem: &str) -> io::Result<bool> {
    update(file, None, pem)
}

/// Takes `previous` (a CA installed before) out of `file` and appends `pem` unless present: one
/// read and at most one write, which matters for large bundles on a lazily loaded root (the first
/// write copies the file up into the overlay). Returns whether it wrote.
fn update(file: &Path, previous: Option<&str>, pem: &str) -> io::Result<bool> {
    let existing = fs::read_to_string(file)?;
    let mut out = match previous.map(str::trim) {
        Some(p) if existing.contains(p) => existing.replace(&format!("{p}\n"), "").replace(p, ""),
        _ => existing.clone(),
    };
    if !out.contains(pem.trim()) {
        if !out.is_empty() && !out.ends_with('\n') {
            out.push('\n');
        }
        out.push_str(pem);
    }
    if out == existing {
        return Ok(false);
    }
    fs::write(file, out)?;
    Ok(true)
}

/// Existing files among `paths`, each once: a symlink (e.g. Alpine's /etc/ssl/cert.pem) and the
/// file it names are the same store.
fn unique_files(paths: impl IntoIterator<Item = PathBuf>) -> Vec<PathBuf> {
    let mut seen = std::collections::HashSet::new();
    paths
        .into_iter()
        .filter(|f| f.is_file() && seen.insert(fs::canonicalize(f).unwrap_or_else(|_| f.clone())))
        .collect()
}

fn write_new(file: &Path, contents: &str) -> io::Result<()> {
    if let Some(dir) = file.parent() {
        fs::create_dir_all(dir)?;
    }
    fs::write(file, contents)
}

fn run(cmd: &mut Command) -> Result<(), String> {
    let out = cmd
        .stdin(Stdio::null())
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() {
        Ok(())
    } else {
        let text = String::from_utf8_lossy(&out.stderr).into_owned()
            + &String::from_utf8_lossy(&out.stdout);
        Err(text.trim().to_string())
    }
}

/// Fast path, plain file operations only: writes the CA file and trust anchors, appends to every
/// bundle and certifi store, and sets the CA environment. Trusted by curl, node, Python, git, ...
/// as soon as it returns. Paths are under `root` (`/` in a real guest).
pub fn install(root: &Path, pem: &str) -> Report {
    let mut warnings = Vec::new();
    if !pem.contains("-----BEGIN CERTIFICATE-----") || pem.contains("PRIVATE KEY") {
        warnings.push("not a PEM certificate (private keys are refused)".into());
        return Report {
            bundle: None,
            warnings,
            needs_settle: false,
            needs_index: false,
        };
    }
    let pem = normalize(pem);
    let mut warn = |what: &str, e: &dyn std::fmt::Display| warnings.push(format!("{what}: {e}"));

    // A different CA installed before (persistent volume, new Pod) is taken out again.
    let previous = fs::read_to_string(at(root, POD_CA_FILE))
        .ok()
        .filter(|p| *p != pem && p.contains("BEGIN CERTIFICATE"));
    if let Err(e) = write_new(&at(root, POD_CA_FILE), &pem) {
        warn(POD_CA_FILE, &e);
    }
    // Persistent anchors, so the CA survives later update-ca-certificates / update-ca-trust runs.
    // The name carries the fingerprint so the tools see a changed CA as removed + added.
    let id = format!("{ANCHOR_NAME}-{:016x}", fingerprint(&pem));
    for (dir, ext) in [
        ("/usr/local/share/ca-certificates", "crt"),
        ("/etc/pki/ca-trust/source/anchors", "pem"),
    ] {
        let dir = at(root, dir);
        if !dir.is_dir() {
            continue;
        }
        let name = format!("{id}.{ext}");
        for old in fs::read_dir(&dir).into_iter().flatten().flatten() {
            let old_name = old.file_name().to_string_lossy().into_owned();
            if old_name.starts_with(ANCHOR_NAME) && old_name != name {
                fs::remove_file(old.path()).ok();
            }
        }
        let anchor = dir.join(name);
        if let Err(e) = write_new(&anchor, &pem) {
            warn(&anchor.to_string_lossy(), &e);
        }
    }
    // One read and at most one write per store: the previous CA out, this one in.
    let mut bundle = None;
    let stores = unique_files(BUNDLES.iter().map(|b| at(root, b)));
    for path in BUNDLES {
        let file = at(root, path);
        if !stores.contains(&file) {
            continue;
        }
        match update(&file, previous.as_deref(), &pem) {
            Ok(_) => {
                bundle.get_or_insert(*path);
            }
            Err(e) => warn(path, &e),
        }
    }
    let bundle = match bundle {
        Some(b) => b,
        None => {
            // No system store at all: the CA becomes the bundle.
            let b = BUNDLES[0];
            if let Err(e) = write_new(&at(root, b), &pem) {
                warn(b, &e);
            }
            b
        }
    };

    for file in unique_files(certifi_bundles(root)) {
        if let Err(e) = update(&file, previous.as_deref(), &pem) {
            warn(&file.to_string_lossy(), &e);
        }
    }

    // A directory made from this very bundle (an earlier boot with the same CA) is used at once.
    let indexed = index_is_current(root, bundle);
    if let Err(e) = set_env(root, ca_env(bundle, indexed)) {
        warn(PROFILE_FILE, &e);
    }

    let live = root == Path::new("/");
    let settled = fs::read_to_string(at(root, SETTLED_FILE)).is_ok_and(|s| s == pem);
    Report {
        bundle: Some(bundle.to_string()),
        warnings,
        needs_settle: live && !settled,
        needs_index: !indexed,
    }
}

/// Writes the profile and the environment of spawned processes.
fn set_env(root: &Path, env: Vec<(String, String)>) -> io::Result<()> {
    let profile: String =
        std::iter::once("# Written by webpod-agent: trust the Pod CA.\n".to_string())
            .chain(env.iter().map(|(k, v)| format!("export {k}={v}\n")))
            .collect();
    let written = write_new(&at(root, PROFILE_FILE), &profile);
    let mut base = BASE_ENV.lock().unwrap();
    base.retain(|(k, _)| !env.iter().any(|(e, _)| e == k));
    base.extend(env);
    written
}

fn bundle_fingerprint(root: &Path, bundle: &str) -> Option<String> {
    fs::read_to_string(at(root, bundle))
        .ok()
        .map(|b| format!("{:016x} {}\n", fingerprint(&b), b.len()))
}

fn index_is_current(root: &Path, bundle: &str) -> bool {
    let source = fs::read_to_string(at(root, HASH_DIR).join(HASH_SOURCE)).ok();
    source.is_some() && source == bundle_fingerprint(root, bundle)
}

/// Splits `bundle` into [`HASH_DIR`] and, once it holds the Pod CA, points `SSL_CERT_FILE` at
/// the Pod CA alone and `SSL_CERT_DIR` at the directory. Run after [`install`] (and after
/// [`settle`], which may rewrite the bundle), in the background; returns warnings.
pub fn index(root: &Path, bundle: &str, pem: &str) -> Vec<String> {
    let mut warnings = Vec::new();
    let Ok(text) = fs::read_to_string(at(root, bundle)) else {
        return vec![format!("{bundle}: unreadable, not indexed")];
    };
    let pem = normalize(pem);
    let pod_der = certhash::pem_certificates(&pem).into_iter().next();
    let pod_hash = pod_der.and_then(|(_, der)| certhash::subject_hash(&der));
    if pod_hash.is_none() {
        // Not a certificate we can name (test fixtures): keep the full bundle.
        return warnings;
    }
    let dir = at(root, HASH_DIR);
    let fresh = dir.with_extension("new");
    let _ = fs::remove_dir_all(&fresh);
    let write = || -> io::Result<usize> {
        fs::create_dir_all(&fresh)?;
        let mut taken = std::collections::HashMap::<u32, u32>::new();
        let mut n = 0;
        for (block, der) in certhash::pem_certificates(&text) {
            let Some(h) = certhash::subject_hash(&der) else {
                continue;
            };
            let i = taken.entry(h).or_insert(0);
            fs::write(fresh.join(format!("{h:08x}.{i}")), block)?;
            *i += 1;
            n += 1;
        }
        fs::write(
            fresh.join(HASH_SOURCE),
            bundle_fingerprint(root, bundle).unwrap_or_default(),
        )?;
        let _ = fs::remove_dir_all(&dir);
        fs::rename(&fresh, &dir)?;
        Ok(n)
    };
    match write() {
        Ok(_) if text.contains(pem.trim()) => {
            if let Err(e) = set_env(root, ca_env(bundle, true)) {
                warnings.push(format!("{PROFILE_FILE}: {e}"));
            }
        }
        Ok(_) => warnings.push(format!("{bundle}: the Pod CA is missing, not indexed")),
        Err(e) => {
            let _ = fs::remove_dir_all(&fresh);
            warnings.push(format!("{HASH_DIR}: {e}"));
        }
    }
    warnings
}

/// Slow path, seconds under emulation: regenerates system stores with the distribution tools and
/// imports into each JDK. Run after [`install`] in the background; returns warnings. Records
/// success so the next boot with the same CA skips it.
pub fn settle(pem: &str) -> Vec<String> {
    let _guard = SETTLE_LOCK.lock().unwrap();
    let pem = normalize(pem);
    let mut warnings = Vec::new();
    if Path::new("/usr/local/share/ca-certificates").is_dir()
        && which("update-ca-certificates").is_some()
    {
        if let Err(e) = run(&mut Command::new("update-ca-certificates")) {
            warnings.push(format!("update-ca-certificates: {e}"));
        }
    }
    if Path::new("/etc/pki/ca-trust/source/anchors").is_dir() && which("update-ca-trust").is_some()
    {
        if let Err(e) = run(Command::new("update-ca-trust").arg("extract")) {
            warnings.push(format!("update-ca-trust: {e}"));
        }
    }
    // The tools rebuild bundles from anchors; make sure nothing dropped the CA.
    for path in BUNDLES {
        let file = Path::new(path);
        if file.is_file()
            && let Err(e) = append(file, &pem)
        {
            warnings.push(format!("{path}: {e}"));
        }
    }
    let id = format!("{ANCHOR_NAME}-{:016x}", fingerprint(&pem));
    for keytool in keytools() {
        if let Err(e) = import_java(&keytool, &id) {
            warnings.push(format!("{}: {e}", keytool.to_string_lossy()));
        }
    }
    if warnings.is_empty()
        && let Err(e) = write_new(Path::new(SETTLED_FILE), &pem)
    {
        warnings.push(format!("{SETTLED_FILE}: {e}"));
    }
    warnings
}

/// With `indexed`, OpenSSL's own variables name the Pod CA alone and [`HASH_DIR`]; tools that
/// only take a bundle file keep the full one.
fn ca_env(bundle: &str, indexed: bool) -> Vec<(String, String)> {
    let dir = if indexed {
        HASH_DIR.to_string()
    } else {
        Path::new(bundle)
            .parent()
            .map_or("/etc/ssl/certs".into(), |d| {
                d.to_string_lossy().into_owned()
            })
    };
    let mut env: Vec<(String, String)> = vec![(
        "SSL_CERT_FILE".to_string(),
        if indexed { POD_CA_FILE } else { bundle }.to_string(),
    )];
    env.extend(
        [
            "REQUESTS_CA_BUNDLE",
            "PIP_CERT",
            "CURL_CA_BUNDLE",
            "GIT_SSL_CAINFO",
            "DENO_CERT",
            "AWS_CA_BUNDLE",
            "CARGO_HTTP_CAINFO",
        ]
        .iter()
        .map(|k| (k.to_string(), bundle.to_string())),
    );
    env.push(("SSL_CERT_DIR".into(), dir));
    env.push(("NODE_EXTRA_CA_CERTS".into(), POD_CA_FILE.into()));
    env
}

/// certifi bundles of system and user Python installs (including pip's vendored copy).
fn certifi_bundles(root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for base in [
        "/usr/lib",
        "/usr/lib64",
        "/usr/local/lib",
        "/root/.local/lib",
        "/opt/conda/lib",
    ] {
        let Ok(entries) = fs::read_dir(at(root, base)) else {
            continue;
        };
        for entry in entries.flatten() {
            if !entry.file_name().to_string_lossy().starts_with("python") {
                continue;
            }
            for pkgs in ["site-packages", "dist-packages"] {
                for rel in ["certifi/cacert.pem", "pip/_vendor/certifi/cacert.pem"] {
                    let file = entry.path().join(pkgs).join(rel);
                    if file.is_file() {
                        found.push(file);
                    }
                }
            }
        }
    }
    found
}

fn which(name: &str) -> Option<PathBuf> {
    std::env::var_os("PATH")
        .into_iter()
        .flat_map(|p| std::env::split_paths(&p).collect::<Vec<_>>())
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

fn keytools() -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = which("keytool").into_iter().collect();
    if let Some(home) = std::env::var_os("JAVA_HOME") {
        candidates.push(Path::new(&home).join("bin/keytool"));
    }
    for base in ["/usr/lib/jvm", "/opt/java", "/usr/java"] {
        if let Ok(entries) = fs::read_dir(base) {
            candidates.extend(entries.flatten().map(|e| e.path().join("bin/keytool")));
        }
    }
    let mut seen = Vec::new();
    candidates
        .into_iter()
        .filter_map(|p| fs::canonicalize(&p).ok())
        .filter(|p| p.is_file())
        .filter(|p| {
            let new = !seen.contains(p);
            seen.push(p.clone());
            new
        })
        .collect()
}

/// Drops JDK aliases of earlier Pod CAs (Debian's jks hook adds `debian:<anchor>.pem` entries and
/// does not always remove them when the anchor goes away).
fn remove_stale_java(keytool: &Path, current: &str) {
    let Ok(out) = Command::new(keytool)
        .args(["-list", "-cacerts", "-storepass", "changeit"])
        .stdin(Stdio::null())
        .output()
    else {
        return;
    };
    let listing = String::from_utf8_lossy(&out.stdout);
    for alias in listing.lines().filter_map(|l| l.split(',').next()) {
        if alias.contains(ANCHOR_NAME) && alias != ANCHOR_NAME && !alias.contains(current) {
            run(Command::new(keytool).args([
                "-delete",
                "-cacerts",
                "-storepass",
                "changeit",
                "-alias",
                alias,
            ]))
            .ok();
        }
    }
}

fn import_java(keytool: &Path, current: &str) -> Result<(), String> {
    remove_stale_java(keytool, current);
    // Replace, not keep: the alias may hold an older Pod CA.
    let delete = |store: &[&str]| {
        let mut cmd = Command::new(keytool);
        cmd.args(["-delete", "-storepass", "changeit", "-alias", ANCHOR_NAME])
            .args(store);
        run(&mut cmd).ok();
    };
    let import = |store: &[&str]| {
        delete(store);
        let mut cmd = Command::new(keytool);
        cmd.args([
            "-importcert",
            "-noprompt",
            "-storepass",
            "changeit",
            "-alias",
            ANCHOR_NAME,
            "-file",
            POD_CA_FILE,
        ]);
        cmd.args(store);
        run(&mut cmd)
    };
    let ok_if_present = |r: Result<(), String>| match r {
        Err(e) if e.contains("already exists") => Ok(()),
        r => r,
    };
    // JDK 9+: -cacerts names the JDK's own store.
    match ok_if_present(import(&["-cacerts"])) {
        Ok(()) => Ok(()),
        Err(first) => {
            // JDK 8: find the store next to the binary.
            let jdk = keytool
                .parent()
                .and_then(Path::parent)
                .ok_or(first.clone())?;
            let store = [
                jdk.join("lib/security/cacerts"),
                jdk.join("jre/lib/security/cacerts"),
            ]
            .into_iter()
            .find(|p| p.is_file())
            .ok_or(first)?;
            ok_if_present(import(&["-keystore", &store.to_string_lossy()]))
        }
    }
}
