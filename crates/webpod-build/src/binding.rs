//! The binding header of memory and boot snapshots (docs/design/snapshot.md, section 2): the
//! machine a snapshot may resume on. PodHost (packages/sdk/src/host/backend.ts) computes the same
//! values; both are tested against docs/design/snapshot-binding-vectors.json.

use std::collections::BTreeMap;

use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::oci::Result;

/// The guest-visible device layout `devices` hashes: one line per device of the host's table,
/// in table order, without sizes, ring capacities or QMP monitors.
pub fn layout(devices: &Value) -> String {
    let empty = Vec::new();
    let mut lines = Vec::new();
    for d in devices.as_array().unwrap_or(&empty) {
        let s = |k: &str| d[k].as_str().unwrap_or_default().to_string();
        match d["class"].as_str().unwrap_or_default() {
            "console" => lines.push("console".to_string()),
            "agent" => lines.push(format!("agent name={}", s("name"))),
            "blk" => lines.push(format!(
                "blk serial={} ro={} bs={}",
                s("serial"),
                u8::from(d["readOnly"].as_bool() == Some(true)),
                d["blockSize"].as_u64().unwrap_or(4096)
            )),
            "9p" => lines.push(format!("9p tag={}", s("id"))),
            "net" => lines.push(format!(
                "net mac={} mtu={}",
                s("mac"),
                d["mtu"].as_u64().unwrap_or(65520)
            )),
            _ => {}
        }
    }
    lines.join("\n")
}

/// Guest RAM in bytes of a boot message's `memory`: `"512M"`, `"1G"` or a number of MiB (as
/// qemu-args.js reads it).
pub fn ram_bytes(memory: &Value) -> Option<u64> {
    let s = match memory {
        Value::Null => "512M".to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => s.clone(),
        _ => return None,
    };
    let (num, unit) = match s.char_indices().find(|(_, c)| !c.is_ascii_digit()) {
        Some((i, _)) => s.split_at(i),
        None => (s.as_str(), ""),
    };
    let mib: u64 = match unit.to_ascii_uppercase().as_str() {
        "" | "M" => 1,
        "G" => 1024,
        _ => return None,
    };
    num.parse::<u64>().ok().map(|n| (n * mib) << 20)
}

fn arg<'a>(args: &'a [String], flag: &str) -> Result<&'a str> {
    args.iter()
        .position(|a| a == flag)
        .and_then(|i| args.get(i + 1))
        .map(String::as_str)
        .ok_or_else(|| format!("engine args: no {flag}"))
}

/// The binding of the machine an engine builds for `boot` (the host's boot message): `manifest`
/// is its engine-manifest.json, `args` its QEMU arguments for `boot` (qemu-args.js buildArgs).
/// `hash` gives the sha256 (hex) of the file behind `"-kernel"`, `"-initrd"` or `"wasm"` when the
/// manifest does not say. `image` (the root image's manifest id) is the caller's to add.
pub fn binding(
    manifest: &Value,
    boot: &Value,
    args: &[String],
    hash: &dyn Fn(&str) -> Result<String>,
) -> Result<BTreeMap<String, String>> {
    let name = manifest["engine"].as_str().unwrap_or("qemu-wasm");
    let build = match &manifest["build"] {
        Value::Object(b) => match (
            b.get("commit").and_then(Value::as_str),
            b.get("wasm").and_then(Value::as_str),
        ) {
            (Some(c), Some(w)) => format!("{c}+{w}"),
            _ => return Err("engine manifest: build needs commit and wasm".into()),
        },
        Value::String(s) => s.clone(),
        _ => format!("sha256:{}", &hash("wasm")?[..16]),
    };
    let kernel = match &manifest["kernel"] {
        Value::Object(k) => match (
            k.get("vmlinux").and_then(Value::as_str),
            k.get("initramfs").and_then(Value::as_str),
        ) {
            (Some(v), Some(i)) => format!("{v}+{i}"),
            _ => return Err("engine manifest: kernel needs vmlinux and initramfs".into()),
        },
        Value::String(s) => s.clone(),
        _ => format!("{}+{}", hash("-kernel")?, hash("-initrd")?),
    };
    let ram = ram_bytes(&boot["memory"]).ok_or_else(|| format!("bad memory {}", boot["memory"]))?;
    let devices = layout(&boot["devices"]);
    let values = [
        ("engine", format!("{name}@{build}")),
        ("machine", arg(args, "-machine")?.to_string()),
        ("cpus", boot["cpus"].as_u64().unwrap_or(1).to_string()),
        ("ram", ram.to_string()),
        (
            "devices",
            Sha256::digest(devices.as_bytes())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect(),
        ),
        ("kernel", kernel),
        ("cmdline", arg(args, "-append")?.replace(' ', "+")),
    ];
    let mut out = BTreeMap::new();
    // The CPU model, for engines that pass one (older ones have no -cpu and no such key).
    let cpu = arg(args, "-cpu").ok().map(|c| ("cpu", c.to_string()));
    for (k, v) in values.into_iter().chain(cpu) {
        if v.len() > 256 || !v.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(format!(
                "binding {k}: {v:?} is not 1-256 printable characters"
            ));
        }
        out.insert(k.to_string(), v);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const VECTORS: &str = include_str!("../../../docs/design/snapshot-binding-vectors.json");

    #[test]
    fn shared_vectors() {
        let v: Value = serde_json::from_str(VECTORS).unwrap();
        let cases = v["cases"].as_array().unwrap();
        assert!(cases.len() >= 3);
        for c in cases {
            let args: Vec<String> = serde_json::from_value(c["args"].clone()).unwrap();
            let no_files = |what: &str| -> Result<String> { Err(format!("vector needs {what}")) };
            let got = binding(&c["manifest"], &c["boot"], &args, &no_files).unwrap();
            let want: BTreeMap<String, String> =
                serde_json::from_value(c["binding"].clone()).unwrap();
            assert_eq!(got, want, "{}", c["name"]);
            assert_eq!(
                layout(&c["boot"]["devices"]),
                c["layout"].as_str().unwrap(),
                "{}",
                c["name"]
            );
        }
    }

    #[test]
    fn fallbacks_hash_the_files() {
        let boot = serde_json::json!({ "memory": 256, "devices": [] });
        let args = ["-machine", "pc", "-append", "a b"].map(String::from);
        let hash =
            |what: &str| -> Result<String> { Ok(format!("{:0>64}", what.trim_start_matches('-'))) };
        let b = binding(&serde_json::json!({}), &boot, &args, &hash).unwrap();
        assert_eq!(
            b["engine"],
            format!("qemu-wasm@sha256:{}", &format!("{:0>64}", "wasm")[..16])
        );
        assert_eq!(b["kernel"], format!("{:0>64}+{:0>64}", "kernel", "initrd"));
        assert_eq!(
            (b["ram"].as_str(), b["cmdline"].as_str(), b["cpus"].as_str()),
            ("268435456", "a+b", "1")
        );
        assert_eq!(ram_bytes(&serde_json::json!("1G")), Some(1 << 30));
        assert_eq!(ram_bytes(&serde_json::json!("12x")), None);
    }
}
