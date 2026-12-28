//! The \`node\` shim (host mode): \`/usr/local/bin/node\` is this binary. It checks whether the
//! process can run on the host; if so it hands itself to the
//! agent (src/hostexec.rs) and waits, forwarding signals, then exits as the host process did. Anything
//! else, or a Fallback from the host, runs the guest's node (\`execve\`, argv untouched, the env with
//! \`WEBPOD_GUEST_REASON\`: why it runs there, which a tool launcher says when the guest has no program
//! of its own).

use std::ffi::CString;
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};

use webpod_agent_proto::ExitStatus;

use crate::hostexec::{ToAgent, ToShim, read_frame, socket_path};
use crate::sys;

/// The guest's node: \`WEBPOD_GUEST_NODE\`, else this.
const GUEST_NODE: &str = "/usr/libexec/webpod/node";

/// Signals the shim passes on (SIGWINCH: the agent reads the new size).
const FORWARDED: [libc::c_int; 8] = [
    libc::SIGINT,
    libc::SIGTERM,
    libc::SIGHUP,
    libc::SIGQUIT,
    libc::SIGUSR1,
    libc::SIGUSR2,
    libc::SIGCONT,
    libc::SIGWINCH,
];

/// The inspector's options, which host mode runs with too (the host inspector), when the host announces the runner
/// `node --inspect` (runners_needed): flags or `--opt=v`, and options with a value (`--opt v` or `--opt=v`).
/// (`--experimental-network-inspection`: js-debug's launch adds it; the host inspector has no Network domain)
const INSPECT_FLAGS: &[&str] = &[
    "--inspect",
    "--inspect-brk",
    "--inspect-wait",
    "--experimental-network-inspection",
];
const INSPECT_WITH_VALUE: &[&str] = &["--inspect-port", "--debug-port", "--inspect-publish-uid"];

/// Options host mode runs with; with a value (\`--opt v\` or \`--opt=v\`) or without.
const WITH_VALUE: &[&str] = &[
    "-e",
    "--eval",
    "-p",
    "--print",
    "-r",
    "--require",
    "--import",
    // module hooks, on node's hooks thread (host-exec's impl-esm.js): yarn berry's PnP loader (.pnp.loader.mjs).
    "--experimental-loader",
    "--loader",
    "--input-type",
    "-C",
    "--conditions",
    "--title",
    "--disable-warning",
    "--unhandled-rejections",
    "--dns-result-order",
    "--experimental-default-type",
    "--redirect-warnings",
    // node.cc's.env files: boot.js reads them.
    "--env-file",
    "--env-file-if-exists",
    // node:test's runner (--test) and what it passes on to its children; watch mode (--watch).
    "--test-reporter",
    "--test-reporter-destination",
    "--test-name-pattern",
    "--test-skip-pattern",
    "--test-concurrency",
    "--test-timeout",
    "--test-shard",
    "--test-coverage-include",
    "--test-coverage-exclude",
    "--test-coverage-branches",
    "--test-coverage-functions",
    "--test-coverage-lines",
    "--experimental-test-isolation",
    "--watch-path",
    "--watch-kill-signal",
];
const FLAGS: &[&str] = &[
    "--enable-source-maps",
    "--no-warnings",
    "--trace-warnings",
    "--no-deprecation",
    "--trace-deprecation",
    "--throw-deprecation",
    "--pending-deprecation",
    "--trace-uncaught",
    "--preserve-symlinks",
    "--preserve-symlinks-main",
    "--experimental-require-module",
    "--no-experimental-require-module",
    "--experimental-detect-module",
    "--no-experimental-detect-module",
    "--experimental-import-meta-resolve",
    "--experimental-vm-modules",
    // tuning (the image's node wrapper adds them); nothing to do on the host.
    "--no-maglev",
    "--no-sparkplug",
    "--test",
    "--test-only",
    "--test-force-exit",
    "--test-update-snapshots",
    "--experimental-test-coverage",
    "--experimental-test-snapshots",
    "--experimental-test-module-mocks",
    "--watch",
    "--watch-preserve-output",
];
/// \`--opt=v\` only (V8 tuning the host ignores).
const WITH_EQUALS: &[&str] = &[
    "--invocation-count-for-turbofan",
    "--invocation-count-for-osr",
    "--max-old-space-size",
    "--max-semi-space-size",
    "--stack-size",
];

/// Options that print and exit (host-exec's boot prints them as node does): on the command line only,
/// NODE_OPTIONS may not have them. `--v8-options` prints the engine's flags: the guest's V8.
const INFO: &[&str] = &["-v", "--version", "-h", "--help", "--completion-bash"];

/// Where host mode stands for this command line: the script, or why it cannot run on the host.
#[derive(Debug, PartialEq, Eq)]
pub enum Plan {
    /// \`script\`: the entry (None with -e / -p).
    Host {
        script: Option<String>,
    },
    Guest(String),
}

/// NODE_OPTIONS' words as node splits them (ParseNodeOptionsEnvVar): at spaces, a double-quoted
/// part one word, a backslash in it escaping the next character.
fn node_options_words(text: &str) -> Vec<String> {
    let mut words: Vec<String> = Vec::new();
    let (mut quoted, mut fresh) = (false, true);
    let mut chars = text.chars().peekable();
    while let Some(mut c) = chars.next() {
        if c == '\\' && quoted && chars.peek().is_some() {
            c = chars.next().unwrap_or(c);
        } else if c == ' ' && !quoted {
            fresh = true;
            continue;
        } else if c == '"' {
            quoted = !quoted;
            continue;
        }
        if fresh {
            words.push(String::new());
            fresh = false;
        }
        if let Some(w) = words.last_mut() {
            w.push(c);
        }
    }
    words
}

/// Checks the node options of \`args\` (argv without argv[0]) and NODE_OPTIONS. In
/// argv a word that is no option is the script. In NODE_OPTIONS node stops at one and ignores the
/// rest; this passes over it and checks the rest, so that in doubt the process runs in the guest.
pub fn plan(args: &[String], node_options: Option<&str>, stdin_tty: bool) -> Plan {
    let mut eval = false;
    // --version and the like: nothing to run, no REPL nor stdin either.
    let mut info = false;
    // --test: node:test's runner, whose arguments are the test files' patterns (no script, nor stdin).
    let mut test = false;
    let check = |opts: &[String],
                 in_env: bool,
                 eval: &mut bool,
                 info: &mut bool,
                 test: &mut bool|
     -> Result<Option<usize>, String> {
        let mut i = 0;
        while i < opts.len() {
            let a = opts[i].as_str();
            if a == "--" {
                return Ok(Some(i + 1));
            }
            if !a.starts_with('-') || a == "-" {
                if in_env {
                    i += 1;
                    continue;
                }
                return Ok(Some(i));
            }
            let (name, has_value) = match a.split_once('=') {
                Some((n, _)) => (n, true),
                None => (a, false),
            };
            let name = if name == "-pe" { "-e" } else { name };
            if matches!(name, "-e" | "--eval" | "-p" | "--print") {
                *eval = true;
            }
            if name == "--test" && !has_value {
                *test = true;
            }
            if WITH_VALUE.contains(&name) || INSPECT_WITH_VALUE.contains(&name) {
                if !has_value {
                    i += 1;
                }
            } else if INSPECT_FLAGS.contains(&name) {
            } else if !in_env && !has_value && INFO.contains(&name) {
                *info = true;
            } else if !(FLAGS.contains(&name) && !has_value
                || WITH_EQUALS.contains(&name) && has_value)
            {
                return Err(format!(
                    "node option {a}{}",
                    if in_env { " (NODE_OPTIONS)" } else { "" }
                ));
            }
            i += 1;
        }
        Ok(None)
    };
    if let Some(env) = node_options {
        if let Err(why) = check(
            &node_options_words(env),
            true,
            &mut eval,
            &mut info,
            &mut test,
        ) {
            return Plan::Guest(why);
        }
    }
    match check(args, false, &mut eval, &mut info, &mut test) {
        Err(why) => Plan::Guest(why),
        Ok(_) if test && !eval => Plan::Host { script: None },
        Ok(Some(i)) if !eval && args.get(i).is_some_and(|s| s != "-") => Plan::Host {
            script: Some(args[i].clone()),
        },
        Ok(_) if eval || info => Plan::Host { script: None },
        Ok(_) if stdin_tty => Plan::Guest("the REPL".into()),
        Ok(_) => Plan::Guest("a script on stdin".into()),
    }
}

/// The runners of HostExecInfo a command line needs besides `node`: `node --test` for node:test's runner and
/// the options it passes on (`--test*`, `--experimental-test*`), `node --watch` for watch mode's (`--watch*`), in
/// argv's options or NODE_OPTIONS'. A host that does not announce one runs such a command line as plain node (an older
/// SDK: `node --test` without a script fails, `--watch` runs the program once), so the agent leaves it to the guest.
pub fn runners_needed(args: &[String], node_options: Option<&str>) -> Vec<&'static str> {
    let mut out = Vec::new();
    let env = node_options.map(node_options_words).unwrap_or_default();
    for (opts, in_env) in [(&env[..], true), (args, false)] {
        let mut i = 0;
        while i < opts.len() {
            let a = opts[i].as_str();
            if a == "--" {
                break;
            }
            if !a.starts_with('-') || a == "-" {
                if in_env {
                    i += 1;
                    continue;
                }
                break;
            }
            let (name, has_value) = a.split_once('=').map_or((a, false), |(n, _)| (n, true));
            let runner = if name.starts_with("--test") || name.starts_with("--experimental-test") {
                Some("node --test")
            } else if name.starts_with("--watch") {
                Some("node --watch")
            } else if INSPECT_FLAGS.contains(&name)
                || name == "--inspect-port"
                || name == "--debug-port"
            {
                Some("node --inspect")
            } else {
                None
            };
            if let Some(r) = runner
                && !out.contains(&r)
            {
                out.push(r);
            }
            if (WITH_VALUE.contains(&name) || INSPECT_WITH_VALUE.contains(&name)) && !has_value {
                i += 1;
            }
            i += 1;
        }
    }
    out
}

/// The package a path is in (\`node_modules/<name>\` or \`node_modules/@scope/name\`).
fn package_of(path: &str) -> Option<String> {
    let rest = &path[path.rfind("/node_modules/")? + "/node_modules/".len()..];
    let mut parts = rest.split('/');
    let first = parts.next()?;
    if first.starts_with('@') {
        Some(format!("{first}/{}", parts.next()?))
    } else {
        Some(first.to_string())
    }
}

/// \`*\` within a path segment, \`**\` across them.
fn glob(pattern: &str, path: &str) -> bool {
    fn m(p: &[u8], s: &[u8]) -> bool {
        match p {
            [] => s.is_empty(),
            [b'*', b'*', rest @ ..] => (0..=s.len()).any(|k| m(rest, &s[k..])),
            [b'*', rest @ ..] => (0..=s.len())
                .take_while(|&k| k == 0 || s[k - 1] != b'/')
                .any(|k| m(rest, &s[k..])),
            [c, rest @ ..] => s.first() == Some(c) && m(rest, &s[1..]),
        }
    }
    m(pattern.as_bytes(), path.as_bytes())
}

/// Patterns of the learned table that do not count (the SDK learns them no more): corepack's
/// \`enable\` falls back, writing the image's /usr/local/bin, while its package managers run on the host.
const NOT_LEARNED: &[&str] = &["corepack"];

/// The fallback tables ({ "guest": [pattern] }): the image's, the project's, the learned one. A
/// pattern with a \`/\` is a glob on the entry's real path, one without names its package or file;
/// \`@scope/name\` is a package too (the SDK learns scoped packages so).
fn listed(script: &str, root: &Path, home: Option<&str>) -> Option<String> {
    let mut tables = vec![
        (root.join("etc/webpod/host-exec.json"), false),
        (root.join("workspace/.webpod/host-exec.json"), false),
    ];
    if let Some(home) = home {
        tables.push((
            root.join(home.trim_start_matches('/'))
                .join(".cache/webpod/host-exec-fallback.json"),
            true,
        ));
    }
    let pkg = package_of(script);
    let file = Path::new(script)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("");
    for (t, learned) in tables {
        let Ok(text) = std::fs::read_to_string(&t) else {
            continue;
        };
        let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        for p in v["guest"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|p| p.as_str())
            .filter(|p| !(learned && NOT_LEARNED.contains(p)))
        {
            let scoped = p.starts_with('@') && p.matches('/').count() == 1;
            let hit = if p.contains('/') && !scoped {
                glob(p, script)
            } else {
                pkg.as_deref() == Some(p) || file == p
            };
            if hit {
                return Some(format!("{p} in {}", t.display()));
            }
        }
    }
    None
}

fn trace(why: &str) {
    if std::env::var_os("WEBPOD_NODE_TRACE").is_some() {
        eprintln!("webpod: node runs in the guest: {why}");
    }
}

/// Runs the guest's node in place of this process.
fn exec_guest(argv: &[String], why: &str) -> ! {
    trace(why);
    // The mask is inherited across exec: what the shim blocked goes back.
    // SAFETY: sigset_t is plain old data; the calls only read and write it.
    unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        libc::pthread_sigmask(libc::SIG_SETMASK, &set, std::ptr::null_mut());
    }
    let node = std::env::var("WEBPOD_GUEST_NODE").unwrap_or_else(|_| GUEST_NODE.into());
    let c = |s: &str| CString::new(s).unwrap_or_default();
    let path = c(&node);
    let args: Vec<CString> = argv.iter().map(|a| c(a)).collect();
    let mut ptrs: Vec<*const libc::c_char> = args.iter().map(|a| a.as_ptr()).collect();
    ptrs.push(std::ptr::null());
    let mut env: Vec<CString> = std::env::vars_os()
        .filter(|(k, _)| k != "WEBPOD_GUEST_REASON")
        .filter_map(|(k, v)| {
            let mut kv = k.into_encoded_bytes();
            kv.push(b'=');
            kv.extend(v.into_encoded_bytes());
            CString::new(kv).ok()
        })
        .collect();
    env.push(c(&format!("WEBPOD_GUEST_REASON={why}")));
    let mut envp: Vec<*const libc::c_char> = env.iter().map(|e| e.as_ptr()).collect();
    envp.push(std::ptr::null());
    // SAFETY: path, ptrs and envp are NUL-terminated and outlive the call.
    unsafe { libc::execve(path.as_ptr(), ptrs.as_ptr(), envp.as_ptr()) };
    eprintln!("webpod: cannot run {node}: {}", io::Error::last_os_error());
    std::process::exit(127);
}

fn exit_as(status: ExitStatus) -> ! {
    match status {
        ExitStatus::Code(c) => std::process::exit(c),
        ExitStatus::Signal(s) => {
            let sig = libc::c_int::from(s);
            // SAFETY: back to the default action, unblocked, then raised: the parent sees WIFSIGNALED.
            unsafe {
                libc::signal(sig, libc::SIG_DFL);
                let mut set: libc::sigset_t = std::mem::zeroed();
                libc::sigemptyset(&mut set);
                libc::sigaddset(&mut set, sig);
                libc::pthread_sigmask(libc::SIG_UNBLOCK, &set, std::ptr::null_mut());
                libc::raise(sig);
            }
            std::process::exit(128 + sig);
        }
    }
}

pub fn main() -> ! {
    let argv: Vec<String> = std::env::args().collect();
    let guest = |why: &str| -> ! { exec_guest(&argv, why) };
    if std::env::var("WEBPOD_NODE").is_ok_and(|v| v == "guest") {
        guest("WEBPOD_NODE=guest");
    }
    if std::env::var("WEBPOD_INSPECT").is_ok_and(|v| v == "guest")
        && runners_needed(&argv[1..], std::env::var("NODE_OPTIONS").ok().as_deref())
            .contains(&"node --inspect")
    {
        guest("WEBPOD_INSPECT=guest");
    }
    if std::env::var_os("NODE_CHANNEL_FD").is_some() {
        guest("an IPC channel (NODE_CHANNEL_FD)");
    }
    // spawn's stdio pipes above 2 (socketpairs from a guest parent): the agent takes fds 0 to 2 only.
    if let Some(fd) = sys::inherited_socket() {
        guest(&format!("an inherited socket at fd {fd} (stdio above 2)"));
    }
    let Ok(cwd) = std::env::current_dir() else {
        guest("no cwd")
    };
    let cwd = cwd.to_string_lossy().into_owned();
    let script = match plan(
        &argv[1..],
        std::env::var("NODE_OPTIONS").ok().as_deref(),
        sys::isatty(0),
    ) {
        Plan::Guest(why) => guest(&why),
        Plan::Host { script } => script.map(|s| {
            let p = Path::new(&cwd).join(&s);
            std::fs::canonicalize(&p)
                .unwrap_or(p)
                .to_string_lossy()
                .into_owned()
        }),
    };
    if let Some(s) = &script {
        let root =
            PathBuf::from(std::env::var_os("WEBPOD_AGENT_SYSROOT").unwrap_or_else(|| "/".into()));
        if let Some(why) = listed(s, &root, std::env::var("HOME").ok().as_deref()) {
            guest(&why);
        }
    }
    let Ok(mut conn) = UnixStream::connect(socket_path()) else {
        guest("no agent")
    };

    // Forwarded signals are taken by a thread (sigwait), so they are blocked before it starts.
    // SAFETY: sigset_t is plain old data; pthread_sigmask only reads it.
    let set = unsafe {
        let mut set: libc::sigset_t = std::mem::zeroed();
        libc::sigemptyset(&mut set);
        for s in FORWARDED {
            libc::sigaddset(&mut set, s);
        }
        libc::pthread_sigmask(libc::SIG_BLOCK, &set, std::ptr::null_mut());
        set
    };
    let env: Vec<(String, String)> = std::env::vars().collect();
    let spawn = ToAgent::Spawn {
        argv: argv.clone(),
        env,
        cwd,
        entry: script,
    };
    let frame = spawn.to_frame();
    let sent = sys::send_with_fds(conn.as_raw_fd(), &frame, &[0, 1, 2])
        .and_then(|n| conn.write_all(&frame[n..]));
    if sent.is_err() {
        guest("the agent did not take the process");
    }
    let mut signals = match conn.try_clone() {
        Ok(c) => c,
        Err(_) => guest("no agent"),
    };
    std::thread::spawn(move || {
        loop {
            let mut sig = 0;
            // SAFETY: set is a valid sigset_t; sig a valid out-pointer.
            if unsafe { libc::sigwait(&set, &mut sig) } == 0
                && signals
                    .write_all(&ToAgent::Signal(sig as u8).to_frame())
                    .is_err()
            {
                return;
            }
        }
    });
    let mut started = false;
    loop {
        let msg = read_frame(&mut conn)
            .ok()
            .flatten()
            .and_then(|b| ToShim::decode(&b).ok());
        match msg {
            Some(ToShim::Started) => started = true,
            Some(ToShim::Fallback(why)) if !started => guest(&why),
            Some(ToShim::Fallback(_)) => {}
            Some(ToShim::Exited(status)) => exit_as(status),
            // The agent is gone: before the start nothing happened yet, after it the page went away.
            None if !started => guest("the agent went away"),
            None => exit_as(ExitStatus::Signal(libc::SIGHUP as u8)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn runners_needed_by_test_and_watch() {
        assert!(runners_needed(&s(&["app.js", "--watch"]), None).is_empty());
        assert!(runners_needed(&s(&["-r", "x", "--no-warnings", "app.js"]), None).is_empty());
        assert_eq!(runners_needed(&s(&["--test"]), None), ["node --test"]);
        assert_eq!(
            runners_needed(
                &s(&["--test-reporter", "spec", "--test-name-pattern=x", "test/"]),
                None
            ),
            ["node --test"]
        );
        assert_eq!(
            runners_needed(&s(&["--experimental-test-coverage", "t.js"]), None),
            ["node --test"]
        );
        assert_eq!(
            runners_needed(&s(&["--watch", "--watch-path=src", "a.js"]), None),
            ["node --watch"]
        );
        assert_eq!(
            runners_needed(&s(&["a.js"]), Some("--test-only")),
            ["node --test"]
        );
        assert_eq!(
            runners_needed(&s(&["--watch", "a.js"]), Some("--test-only")),
            ["node --test", "node --watch"]
        );
        // A --require's value is not an option.
        assert!(runners_needed(&s(&["-r", "--watch", "a.js"]), None).is_empty());
        assert_eq!(
            runners_needed(&s(&["--inspect-brk=0", "a.js"]), None),
            ["node --inspect"]
        );
        assert_eq!(
            runners_needed(
                &s(&["a.js"]),
                Some("--require /x/bootloader.js --inspect-port=0")
            ),
            ["node --inspect"]
        );
        // --inspect-port's value is not the script.
        assert!(runners_needed(&s(&["--inspect-publish-uid", "http", "a.js"]), None).is_empty());
    }

    #[test]
    fn plans() {
        let host = |p: Option<&str>| Plan::Host {
            script: p.map(str::to_string),
        };
        assert_eq!(
            plan(&s(&["app.js", "--inspect"]), None, false),
            host(Some("app.js"))
        );
        assert_eq!(
            plan(&s(&["-r", "x", "--no-warnings", "app.js"]), None, false),
            host(Some("app.js"))
        );
        assert_eq!(plan(&s(&["-e", "1"]), None, false), host(None));
        assert_eq!(plan(&s(&["--version"]), None, true), host(None));
        assert_eq!(plan(&s(&["-v"]), None, false), host(None));
        assert_eq!(plan(&s(&["--help"]), None, true), host(None));
        assert_eq!(
            plan(&s(&["-h", "app.js"]), None, false),
            host(Some("app.js"))
        );
        assert_eq!(plan(&s(&["--completion-bash"]), None, false), host(None));
        assert!(matches!(
            plan(&s(&["app.js"]), Some("--version"), false),
            Plan::Guest(_)
        ));
        assert!(matches!(
            plan(&s(&["--v8-options"]), None, false),
            Plan::Guest(_)
        ));
        assert_eq!(plan(&s(&["-p", "1+1"]), None, false), host(None));
        assert_eq!(plan(&s(&["--eval=1", "a"]), None, false), host(None));
        assert_eq!(
            plan(
                &s(&[
                    "--no-maglev",
                    "--invocation-count-for-turbofan=3000",
                    "a.js"
                ]),
                None,
                false
            ),
            host(Some("a.js"))
        );
        assert_eq!(plan(&s(&["--", "-x.js"]), None, false), host(Some("-x.js")));
        // The inspector's options: on the host, which must run `node --inspect` (runners_needed).
        assert_eq!(
            plan(&s(&["--inspect", "app.js"]), None, false),
            host(Some("app.js"))
        );
        assert_eq!(
            plan(&s(&["--inspect-brk=9229", "app.js"]), None, false),
            host(Some("app.js"))
        );
        assert_eq!(
            plan(
                &s(&["--inspect-port", "0", "--inspect-wait", "app.js"]),
                None,
                false
            ),
            host(Some("app.js"))
        );
        assert!(matches!(
            plan(&s(&["--jitless", "app.js"]), None, false),
            Plan::Guest(_)
        ));
        // vm.SourceTextModule (jest's ESM mode): host processes have vm modules.
        assert_eq!(
            plan(&s(&["--experimental-vm-modules", "app.js"]), None, false),
            host(Some("app.js"))
        );
        assert_eq!(
            plan(&s(&["app.js"]), Some("--experimental-vm-modules"), false),
            host(Some("app.js"))
        );
        assert!(matches!(
            plan(&s(&["--frobnicate", "app.js"]), None, false),
            Plan::Guest(_)
        ));
        assert!(matches!(
            plan(&s(&["app.js"]), Some("--cpu-prof"), false),
            Plan::Guest(_)
        ));
        assert_eq!(
            plan(
                &s(&["app.js"]),
                Some("--max-old-space-size=4096 -r ./x"),
                false
            ),
            host(Some("app.js"))
        );
        // NODE_OPTIONS' words as node splits them (a quoted value is one), a word that is no option
        // passed over.
        assert_eq!(
            node_options_words(r#" --require "a b.js"  -r "c\"d" x"#),
            s(&["--require", "a b.js", "-r", r#"c"d"#, "x"])
        );
        assert_eq!(
            plan(
                &s(&["app.js"]),
                Some(r#"--require "a b.js" --jitless"#),
                false
            ),
            Plan::Guest("node option --jitless (NODE_OPTIONS)".into())
        );
        assert_eq!(
            plan(&s(&["app.js"]), Some("word --jitless"), false),
            Plan::Guest("node option --jitless (NODE_OPTIONS)".into())
        );
        assert_eq!(
            plan(
                &s(&["app.js"]),
                Some(r#"--require "a b.js" --inspect"#),
                false
            ),
            host(Some("app.js"))
        );
        assert_eq!(
            plan(
                &s(&["app.js"]),
                Some(r#"--require "a b.js" --no-warnings"#),
                false
            ),
            host(Some("app.js"))
        );
        assert_eq!(
            plan(
                &s(&["--env-file=.env", "--env-file-if-exists", "x.env", "a.js"]),
                None,
                false
            ),
            host(Some("a.js"))
        );
        // Module hooks: yarn berry's PnP sets NODE_OPTIONS for the node processes it runs.
        assert_eq!(
            plan(&s(&["--loader", "ts-node/esm", "a.js"]), None, false),
            host(Some("a.js"))
        );
        assert_eq!(
            plan(
                &s(&["a.js"]),
                Some("--require /w/.pnp.cjs --experimental-loader /w/.pnp.loader.mjs"),
                false
            ),
            host(Some("a.js"))
        );
        // node:test's runner (its arguments are patterns) and watch mode.
        assert_eq!(plan(&s(&["--test"]), None, false), host(None));
        assert_eq!(
            plan(
                &s(&[
                    "--test",
                    "--test-reporter",
                    "spec",
                    "--test-name-pattern=x",
                    "test/"
                ]),
                None,
                true
            ),
            host(None)
        );
        assert_eq!(
            plan(
                &s(&["--experimental-test-coverage", "--test"]),
                Some("--test-only"),
                false
            ),
            host(None)
        );
        assert_eq!(
            plan(
                &s(&["--test-only", "--test-force-exit", "t.js"]),
                None,
                false
            ),
            host(Some("t.js"))
        );
        assert_eq!(
            plan(&s(&["--watch", "--watch-path=src", "a.js"]), None, false),
            host(Some("a.js"))
        );
        assert_eq!(
            plan(
                &s(&["--watch-preserve-output", "--watch", "a.js"]),
                None,
                false
            ),
            host(Some("a.js"))
        );
        assert!(matches!(
            plan(&s(&["--watch"]), None, false),
            Plan::Guest(_)
        ));
        assert!(matches!(
            plan(&s(&["--check", "a.js"]), None, false),
            Plan::Guest(_)
        ));
        assert!(matches!(plan(&s(&[]), None, true), Plan::Guest(_)));
        assert!(matches!(plan(&s(&["-"]), None, false), Plan::Guest(_)));
        assert!(matches!(plan(&s(&["-i"]), None, false), Plan::Guest(_)));
    }

    #[test]
    fn tables() {
        assert_eq!(
            package_of("/w/node_modules/a/node_modules/@s/b/bin/x.js").as_deref(),
            Some("@s/b")
        );
        assert_eq!(
            package_of("/w/node_modules/next/dist/bin/next").as_deref(),
            Some("next")
        );
        assert_eq!(package_of("/w/app.js"), None);
        assert!(glob(
            "**/node-gyp/**",
            "/w/node_modules/node-gyp/bin/node-gyp.js"
        ));
        assert!(glob("/w/*.js", "/w/a.js"));
        assert!(!glob("/w/*.js", "/w/d/a.js"));
        let root = std::env::temp_dir().join(format!("webpod-shim-tables-{}", std::process::id()));
        std::fs::create_dir_all(root.join("workspace/.webpod")).unwrap();
        std::fs::write(
            root.join("workspace/.webpod/host-exec.json"),
            r#"{ "guest": ["next", "**/tools/*.js"] }"#,
        )
        .unwrap();
        assert!(listed("/workspace/node_modules/next/dist/bin/next", &root, None).is_some());
        assert!(listed("/workspace/tools/gen.js", &root, None).is_some());
        assert!(listed("/workspace/app.js", &root, None).is_none());
        std::fs::remove_dir_all(root).ok();
    }

    /// The learned table's corepack does not count; the project's table naming it does.
    #[test]
    fn learned_corepack_does_not_count() {
        let root = std::env::temp_dir().join(format!("webpod-shim-learned-{}", std::process::id()));
        std::fs::create_dir_all(root.join("root/.cache/webpod")).unwrap();
        std::fs::write(
            root.join("root/.cache/webpod/host-exec-fallback.json"),
            r#"{ "guest": ["corepack", "vitest"] }"#,
        )
        .unwrap();
        let corepack = "/usr/local/lib/node_modules/corepack/dist/pnpm.js";
        assert!(listed(corepack, &root, Some("/root")).is_none());
        assert!(
            listed(
                "/workspace/node_modules/vitest/vitest.mjs",
                &root,
                Some("/root")
            )
            .is_some()
        );
        std::fs::create_dir_all(root.join("workspace/.webpod")).unwrap();
        std::fs::write(
            root.join("workspace/.webpod/host-exec.json"),
            r#"{ "guest": ["corepack"] }"#,
        )
        .unwrap();
        assert!(listed(corepack, &root, Some("/root")).is_some());
        std::fs::remove_dir_all(root).ok();
    }

    /// docs/host-exec.md's example table, and a file name.
    #[test]
    fn docs_table() {
        let root = std::env::temp_dir().join(format!("webpod-shim-docs-{}", std::process::id()));
        std::fs::create_dir_all(root.join("workspace/.webpod")).unwrap();
        std::fs::write(
            root.join("workspace/.webpod/host-exec.json"),
            r#"{ "guest": ["prisma", "@my-org/codegen", "/workspace/scripts/**", "build"] }"#,
        )
        .unwrap();
        for hit in [
            "/workspace/node_modules/prisma/build/index.js",
            "/workspace/node_modules/@my-org/codegen/bin/cli.js",
            "/workspace/scripts/db/seed.mjs",
            "/workspace/tools/build.mjs",
        ] {
            assert!(listed(hit, &root, None).is_some(), "{hit}");
        }
        for miss in [
            "/workspace/node_modules/@my-org/other/cli.js",
            "/workspace/app/scripts/x.js",
        ] {
            assert!(listed(miss, &root, None).is_none(), "{miss}");
        }
        std::fs::remove_dir_all(root).ok();
    }

    /// node-fast's table (webpodjs/webpod-images' node-fast/add/etc/webpod/host-exec.json, a copy in
    /// tests/fixtures): the node workers a guest next's turbopack starts for its loaders (next build's
    /// and next dev's), not a standalone build's server or next itself.
    #[test]
    fn node_fast_table() {
        let root =
            std::env::temp_dir().join(format!("webpod-shim-node-fast-{}", std::process::id()));
        std::fs::create_dir_all(root.join("etc/webpod")).unwrap();
        std::fs::write(
            root.join("etc/webpod/host-exec.json"),
            include_str!("../tests/fixtures/node-fast-host-exec.json"),
        )
        .unwrap();
        let pool = "pool_entry-[turbopack-node]_transforms_webpack-loaders_ts_21971j8nic2qx._.js";
        for hit in [
            format!("/workspace/app/.next/build/chunks/{pool}"),
            format!("/workspace/app/.next/dev/build/chunks/{pool}"),
            "/workspace/app/node_modules/node-gyp/bin/node-gyp.js".into(),
        ] {
            assert!(listed(&hit, &root, None).is_some(), "{hit}");
        }
        for miss in [
            "/workspace/app/.next/standalone/server.js",
            "/workspace/app/node_modules/next/dist/bin/next",
            "/workspace/app/.next/server/app/page.js",
        ] {
            assert!(listed(miss, &root, None).is_none(), "{miss}");
        }
        std::fs::remove_dir_all(root).ok();
    }
}
