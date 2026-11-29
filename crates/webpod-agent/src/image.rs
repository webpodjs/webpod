//! Image defaults from `/etc/webpod/image.json` (written by webpod-build from the OCI config):
//! base environment, working directory and user for every spawn.

use std::fs;
use std::path::Path;
use std::sync::OnceLock;

pub const IMAGE_CONFIG: &str = "/etc/webpod/image.json";
const DEFAULT_PATH: &str = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

#[derive(Debug, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageConfig {
    #[serde(default)]
    pub env: Vec<String>,
    pub working_dir: Option<String>,
    pub user: Option<String>,
}

/// Loaded once; `WEBPOD_AGENT_IMAGE_CONFIG` overrides the path (tests).
pub fn config() -> &'static Option<ImageConfig> {
    static CONFIG: OnceLock<Option<ImageConfig>> = OnceLock::new();
    CONFIG.get_or_init(|| {
        let path =
            std::env::var_os("WEBPOD_AGENT_IMAGE_CONFIG").unwrap_or_else(|| IMAGE_CONFIG.into());
        let text = fs::read_to_string(&path).ok()?;
        match serde_json::from_str(&text) {
            Ok(c) => Some(c),
            Err(e) => {
                eprintln!("webpod-agent: ignoring {}: {e}", Path::new(&path).display());
                None
            }
        }
    })
}

/// The image's environment as pairs, with a default PATH when it sets none.
pub fn base_env(config: &ImageConfig) -> Vec<(String, String)> {
    let mut env: Vec<(String, String)> = config
        .env
        .iter()
        .filter_map(|kv| {
            kv.split_once('=')
                .map(|(k, v)| (k.to_string(), v.to_string()))
        })
        .collect();
    if !env.iter().any(|(k, _)| k == "PATH") {
        env.push(("PATH".into(), DEFAULT_PATH.into()));
    }
    env
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Identity {
    pub uid: u32,
    pub gid: u32,
    pub groups: Vec<u32>,
    pub name: Option<String>,
    pub home: Option<String>,
}

/// Resolves `uid[:gid]` / `name[:group]` against `root`'s /etc/passwd and /etc/group, like a
/// container runtime does for the OCI User field.
pub fn resolve_user(root: &Path, spec: &str) -> Result<Identity, String> {
    let passwd = fs::read_to_string(root.join("etc/passwd")).unwrap_or_default();
    let group = fs::read_to_string(root.join("etc/group")).unwrap_or_default();
    let users: Vec<Vec<&str>> = passwd
        .lines()
        .map(|l| l.split(':').collect())
        .filter(|f: &Vec<&str>| f.len() >= 7)
        .collect();
    let groups: Vec<Vec<&str>> = group
        .lines()
        .map(|l| l.split(':').collect())
        .filter(|f: &Vec<&str>| f.len() >= 4)
        .collect();

    let (user_part, group_part) = match spec.split_once(':') {
        Some((u, g)) => (u, Some(g)),
        None => (spec, None),
    };
    let entry = users
        .iter()
        .find(|f| f[0] == user_part || (user_part.parse::<u32>().is_ok() && f[2] == user_part));
    let uid = match (user_part.parse::<u32>(), entry) {
        (Ok(uid), _) => uid,
        (Err(_), Some(f)) => f[2]
            .parse()
            .map_err(|_| format!("bad uid for {user_part}"))?,
        (Err(_), None) => return Err(format!("unknown user {user_part}")),
    };
    let gid = match group_part {
        Some(g) => match g.parse::<u32>() {
            Ok(gid) => gid,
            Err(_) => groups
                .iter()
                .find(|f| f[0] == g)
                .and_then(|f| f[2].parse().ok())
                .ok_or_else(|| format!("unknown group {g}"))?,
        },
        None => entry.and_then(|f| f[3].parse().ok()).unwrap_or(uid),
    };
    let name = entry.map(|f| f[0].to_string());
    let mut supplementary: Vec<u32> = vec![gid];
    if let Some(n) = &name {
        for f in &groups {
            if f[3].split(',').any(|m| m == n)
                && let Ok(g) = f[2].parse::<u32>()
                && !supplementary.contains(&g)
            {
                supplementary.push(g);
            }
        }
    }
    Ok(Identity {
        uid,
        gid,
        groups: supplementary,
        home: entry.map(|f| f[5].to_string()),
        name,
    })
}
