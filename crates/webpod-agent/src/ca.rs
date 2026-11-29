//! Installs the Pod's interception CA into the guest's trust stores (report §5.3.4).
//!
//! Everything is additive: the CA is appended to existing bundles, never replacing system roots.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Mutex;

/// Where the Pod CA alone is written (NODE_EXTRA_CA_CERTS wants only the extra certs).
pub const POD_CA_FILE: &str = "/etc/webpod/pod-ca.pem";
const PROFILE_FILE: &str = "/etc/profile.d/webpod-ca.sh";
const ANCHOR_NAME: &str = "webpod-pod-ca";

/// System bundles, most common first. The first existing one is the bundle the env vars name.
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
}

fn at(root: &Path, path: &str) -> PathBuf {
    root.join(path.trim_start_matches('/'))
}

fn normalize(pem: &str) -> String {
    let mut pem = pem.trim().replace("\r\n", "\n");
    pem.push('\n');
    pem
}

/// Appends `pem` to `file` unless already present. Returns whether it wrote.
fn append(file: &Path, pem: &str) -> io::Result<bool> {
    let existing = fs::read_to_string(file)?;
    if existing.contains(pem.trim()) {
        return Ok(false);
    }
    let sep = if existing.is_empty() || existing.ends_with('\n') {
        ""
    } else {
        "\n"
    };
    let mut out = existing;
    out.push_str(sep);
    out.push_str(pem);
    fs::write(file, out)?;
    Ok(true)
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

/// Installs `pem` under `root` (`/` in a real guest). Trust-store tools (update-ca-certificates,
/// update-ca-trust, keytool) only run when `root` is `/`.
pub fn install(root: &Path, pem: &str) -> Report {
    let mut warnings = Vec::new();
    if !pem.contains("-----BEGIN CERTIFICATE-----") || pem.contains("PRIVATE KEY") {
        warnings.push("not a PEM certificate (private keys are refused)".into());
        return Report {
            bundle: None,
            warnings,
        };
    }
    let pem = normalize(pem);
    let live = root == Path::new("/");
    let mut warn = |what: &str, e: &dyn std::fmt::Display| warnings.push(format!("{what}: {e}"));

    if let Err(e) = write_new(&at(root, POD_CA_FILE), &pem) {
        warn(POD_CA_FILE, &e);
    }

    // Persistent anchors, so the CA survives a later update-ca-certificates run.
    let debian_dir = at(root, "/usr/local/share/ca-certificates");
    if debian_dir.is_dir() || (live && which("update-ca-certificates").is_some()) {
        let anchor = debian_dir.join(format!("{ANCHOR_NAME}.crt"));
        match write_new(&anchor, &pem) {
            Ok(()) if live => {
                if let Err(e) = run(&mut Command::new("update-ca-certificates")) {
                    warn("update-ca-certificates", &e);
                }
            }
            Ok(()) => {}
            Err(e) => warn(&anchor.to_string_lossy(), &e),
        }
    }
    let rhel_dir = at(root, "/etc/pki/ca-trust/source/anchors");
    if rhel_dir.is_dir() {
        let anchor = rhel_dir.join(format!("{ANCHOR_NAME}.pem"));
        match write_new(&anchor, &pem) {
            Ok(()) if live => {
                if let Err(e) = run(Command::new("update-ca-trust").arg("extract")) {
                    warn("update-ca-trust", &e);
                }
            }
            Ok(()) => {}
            Err(e) => warn(&anchor.to_string_lossy(), &e),
        }
    }

    // Append to every bundle present (the tools above may be missing or have failed).
    let mut bundle = None;
    for path in BUNDLES {
        let file = at(root, path);
        if !file.is_file() {
            continue;
        }
        match append(&file, &pem) {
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

    for file in certifi_bundles(root) {
        if let Err(e) = append(&file, &pem) {
            warn(&file.to_string_lossy(), &e);
        }
    }

    if live {
        for keytool in keytools() {
            if let Err(e) = import_java(&keytool) {
                warn(&keytool.to_string_lossy(), &e);
            }
        }
    }

    let env = ca_env(bundle);
    let profile: String =
        std::iter::once("# Written by webpod-agent: trust the Pod CA.\n".to_string())
            .chain(env.iter().map(|(k, v)| format!("export {k}={v}\n")))
            .collect();
    if let Err(e) = write_new(&at(root, PROFILE_FILE), &profile) {
        warn(PROFILE_FILE, &e);
    }
    let mut base = BASE_ENV.lock().unwrap();
    base.retain(|(k, _)| !env.iter().any(|(e, _)| e == k));
    base.extend(env);

    Report {
        bundle: Some(bundle.to_string()),
        warnings,
    }
}

fn ca_env(bundle: &str) -> Vec<(String, String)> {
    let dir = Path::new(bundle)
        .parent()
        .map_or("/etc/ssl/certs".into(), |d| {
            d.to_string_lossy().into_owned()
        });
    let mut env: Vec<(String, String)> = [
        "SSL_CERT_FILE",
        "REQUESTS_CA_BUNDLE",
        "PIP_CERT",
        "CURL_CA_BUNDLE",
        "GIT_SSL_CAINFO",
        "DENO_CERT",
        "AWS_CA_BUNDLE",
        "CARGO_HTTP_CAINFO",
    ]
    .iter()
    .map(|k| (k.to_string(), bundle.to_string()))
    .collect();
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

fn import_java(keytool: &Path) -> Result<(), String> {
    let import = |store: &[&str]| {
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
