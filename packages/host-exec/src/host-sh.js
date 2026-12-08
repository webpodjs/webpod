// sh -c on the host. The scripts npm runs, and the other sh -c of host processes (execSync, spawn's shell
// option, a tool's system()), are mostly a few commands joined by && || ; with variables, cd, export, echo and
// redirections to files. A script of that subset (shellPlan) runs as a host node process (shellRunner, with the plan:
// one command after another, each spawned as a host process's child, so routed as any: a node one is another host
// process) instead of the guest's sh, busybox ash: one guest process less, and each node command a host process
// directly, not one the guest's shim sends back (0.1-0.18 s for the guest's sh, 0.1-0.13 s for each node command
// it starts). It does what the guest's busybox ash does with the script: its words and variables (PWD and OLDPWD as
// cd sets them, exported), exit codes and messages; a command a signal ended is 128 + n with the signal's message, the
// last one, which ash runs with exec, ends the runner by that signal; SIGINT, SIGTERM and SIGHUP to the runner go to
// the command that runs, then end the runner. Anything else, and anything in doubt, is no plan: the script runs in the
// guest, as before.
//   shellPlan(script, env, cwd) -> plan | null
//   shellCommands(plan) -> the plan's commands that are no builtins, [name, ...its fixed words] (spawn-route.js's
//     estimate of where they run)
//   SHELL_RUNNER: the runner's source, node -e SHELL_RUNNER -- <script>: the plan made again there from its environment,
//     where NODE_<x> is WEBPOD_SH_NODE_<x> (none of node's variables for the runner itself; its commands get them
//     back). A host process has it as globalThis[Symbol.for("webpod.host")].shell (worker.js): the route's argv is
//     node -e SHELL_EVAL -- <script>, no source, no environment (SHELL_EVAL: that source, or in a guest node the guest's sh)
//
// The subset: lists (; and newlines) of and-or lists (&& ||) of simple commands. A command: assignments, then words
// and redirections (> >> < with a file, 2>&1 1>&2, /dev/null); a word: plain characters, '...', "..." (with \$ \" \\
// \` escapes), backslash escapes, $NAME ${NAME} $?, a leading ~ or ~/. Not: pipes, &, subshells, groups, $( ) and
// backquotes, ${...} forms, positional and special parameters, unquoted glob characters (* ? [) and braces, here
// documents, other redirections, reserved words, functions, ash's other builtins (test, printf, set, read, exec, ...),
// an unquoted $NAME whose value could have glob characters (field splitting is ash's: blanks, IFS is never the
// environment's), a builtin's options other than echo's -n.

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/, NAME_AT = /[A-Za-z_][A-Za-z0-9_]*/y, ASSIGN = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const META = " \t\n;&|<>()";
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "case", "esac", "while", "until", "for", "in", "{", "}", "!", "[[", "]]", "function", "select", "time", "coproc"]);
// The builtins the runner has; busybox ash's others make the script the guest's.
const OWN = new Set([":", "true", "false", "cd", "pwd", "echo", "export", "exit"]);
const ASH = new Set([".", "[", "[[", "alias", "bg", "break", "chdir", "command", "continue", "eval", "exec", "fg", "getopts", "hash", "help", "history", "jobs", "kill", "let", "local", "printf", "read", "readonly", "return", "set", "shift", "source", "test", "times", "trap", "type", "ulimit", "umask", "unalias", "unset", "wait"]);
// Variables ash sets or reads itself (IFS it resets at start; HOSTNAME, LINENO, RANDOM ... it makes); PWD and OLDPWD
// the runner sets as ash does, a script may read but not assign them.
const SPECIAL = new Set(["IFS", "LINENO", "RANDOM", "SECONDS", "PPID", "OPTIND", "OPTARG", "PS1", "PS2", "PS4", "ENV", "CDPATH", "HISTFILE", "HISTSIZE", "MAIL", "MAILCHECK", "MAILPATH", "HOSTNAME", "EPOCHSECONDS", "EPOCHREALTIME", "FUNCNAME", "BASH_XTRACEFD", "TMOUT"]);
const GLOB = /[*?[]/;

// The script's tokens: { t: "word", parts, lead, plain, tilde, line } (parts: strings and { v: NAME | "?", q } { home }; lead
// the unquoted characters it starts with; plain: no quoting or expansion; tilde: an unquoted ~ after its start),
// { t: "redir", fd, op, word }, { t: "&&" | "||" | ";" | "nl" }; null for anything else.
function lex(s) {
  const toks = [], n = s.length;
  let i = 0, line = 0;
  const dollar = (j, q) => {
    const d = s[j + 1];
    if (d === "?") return [{ v: "?", q }, j + 2];
    if (d === "{") {
      const k = s.indexOf("}", j + 2), name = k < 0 ? "" : s.slice(j + 2, k);
      return NAME.test(name) ? [{ v: name, q }, k + 1] : null;
    }
    NAME_AT.lastIndex = j + 1;
    const m = NAME_AT.exec(s);
    return m ? [{ v: m[0], q }, j + 1 + m[0].length] : null;
  };
  const word = () => {
    const parts = [];
    const text = (t) => { if (typeof parts[parts.length - 1] === "string") parts[parts.length - 1] += t; else parts.push(t); };
    let lead = "", plain = true, tilde = false;
    if (s[i] === "~") {
      const d = s[i + 1];
      if (d !== undefined && d !== "/" && !META.includes(d)) return null;
      parts.push({ home: 1 });
      plain = false;
      i++;
    }
    while (i < n && !META.includes(s[i])) {
      const c = s[i];
      if (c === "\\") {
        if (i + 1 >= n) return null;
        if (s[i + 1] === "\n") line++; else text(s[i + 1]);
        plain = false;
        i += 2;
      } else if (c === "'") {
        const j = s.indexOf("'", i + 1);
        if (j < 0) return null;
        const t = s.slice(i + 1, j);
        line += t.split("\n").length - 1;
        text(t);
        plain = false;
        i = j + 1;
      } else if (c === '"') {
        let j = i + 1, buf = "";
        for (;;) {
          if (j >= n) return null;
          const d = s[j];
          if (d === '"') break;
          if (d === "`") return null;
          if (d === "\\" && j + 1 < n && "$`\"\\\n".includes(s[j + 1])) {
            if (s[j + 1] === "\n") line++; else buf += s[j + 1];
            j += 2;
          } else if (d === "$") {
            if (buf) { text(buf); buf = ""; }
            const x = dollar(j, 1);
            if (!x) return null;
            parts.push(x[0]);
            j = x[1];
          } else {
            if (d === "\n") line++;
            buf += d;
            j++;
          }
        }
        text(buf); // (an empty "" too: it makes a field)
        plain = false;
        i = j + 1;
      } else if (c === "$") {
        const x = dollar(i, 0);
        if (!x) return null;
        parts.push(x[0]);
        plain = false;
        i = x[1];
      } else if ("`*?[]{}!".includes(c)) return null;
      else {
        if (c === "~") tilde = true;
        if (plain) lead += c;
        text(c);
        i++;
      }
    }
    return { parts, lead, plain, tilde };
  };
  while (i < n) {
    const c = s[i];
    if (c === " " || c === "\t") { i++; continue; }
    if (c === "\\" && s[i + 1] === "\n") { i += 2; line++; continue; }
    if (c === "#") { while (i < n && s[i] !== "\n") i++; continue; }
    if (c === "\n") { toks.push({ t: "nl" }); i++; line++; continue; }
    if (c === "&" || c === "|") { if (s[i + 1] !== c) return null; toks.push({ t: c + c }); i += 2; continue; }
    if (c === ";") { if (s[i + 1] === ";") return null; toks.push({ t: ";" }); i++; continue; }
    if (c === "(" || c === ")") return null;
    const at = line;
    let fd = -1;
    if (c !== "<" && c !== ">") {
      const w = word();
      if (!w) return null;
      if (!(w.plain && /^[0-9]+$/.test(w.lead) && (s[i] === "<" || s[i] === ">"))) { toks.push({ t: "word", ...w, line: at }); continue; }
      fd = Number(w.lead); // an IO number
    }
    let op;
    if (s.startsWith(">>", i) || s.startsWith(">&", i)) op = s.slice(i, i + 2);
    else if (s[i] === ">") { if (s[i + 1] === "|") return null; op = ">"; }
    else { if ("<>&".includes(s[i + 1])) return null; op = "<"; }
    i += op.length;
    if (fd < 0) fd = op === "<" ? 0 : 1;
    while (s[i] === " " || s[i] === "\t") i++;
    if (i >= n || META.includes(s[i]) || s[i] === "#") return null;
    const w = word();
    if (!w) return null;
    // < at 0; > >> at 1 or 2, with a file (no unquoted expansion in its name; of /dev, null only: /dev/stdout and the like
    // are what the guest's fds are, a socket's ENXIO); >& from 1 or 2 to 1 or 2
    if (op === "<" ? fd !== 0 : fd !== 1 && fd !== 2) return null;
    if (op === ">&" ? !(w.plain && (w.lead === "1" || w.lead === "2")) : w.parts.some((p) => typeof p !== "string" && !p.q && !p.home)) return null;
    const name = w.parts.every((p) => typeof p === "string") ? w.parts.join("") : null;
    if (name?.startsWith("/dev/") && name !== "/dev/null") return null;
    toks.push({ t: "redir", fd, op, word: w, line: at });
  }
  return toks;
}

/** The plan of a script of the subset (header), else null. env: sh's environment; cwd: its directory. */
export function shellPlan(script, env, cwd) {
  // (without PATH ash has its own; without HOME the guest's processes get /root)
  if (typeof script !== "string" || script.length > 65536 || env.PATH === undefined || env.HOME === undefined) return null;
  const toks = lex(script);
  if (!toks) return null;
  // Variables an earlier command may have set: name -> whether every value they may have has no glob characters.
  const assigned = new Map();
  const envSafe = (v) => (v === "PWD" ? !GLOB.test(env.PWD ?? "") && !GLOB.test(cwd) : !GLOB.test(env[v] ?? ""));
  const fixed = (w) => w.parts.every((p) => typeof p === "string");
  const valueSafe = (parts) => parts.every((p) => (typeof p === "string" ? !GLOB.test(p) : p.v === "?"));
  const safe = (name) => (assigned.has(name) ? assigned.get(name) : envSafe(name));
  const sets = (name, parts) => assigned.set(name, safe(name) && valueSafe(parts));
  // A word's fields where they are known now (no $?, no variable an earlier command may have set, no PWD), else null.
  const known = (w) => {
    if (w.parts.some((p) => typeof p !== "string" && (p.home ? assigned.has("HOME") : p.v === "?" || p.v === "PWD" || assigned.has(p.v)))) return null;
    const out = [];
    let cur = null;
    for (const p of w.parts) {
      if (typeof p === "string") { cur = (cur ?? "") + p; continue; }
      const v = p.home ? env.HOME ?? "~" : env[p.v] ?? "";
      if (p.q || p.home) { cur = (cur ?? "") + v; continue; }
      for (const ch of v) {
        if (ch === " " || ch === "\t" || ch === "\n") { if (cur !== null) out.push(cur); cur = null; }
        else cur = (cur ?? "") + ch;
      }
    }
    if (cur !== null) out.push(cur);
    return out;
  };
  // A builtin's leading fields that are options (option(t)) are ones it takes (ok(t)): where a word's fields are not known,
  // it starts with characters other than "-", or with $? or $PWD (digits, a path).
  const options = (words, option, ok) => {
    for (const w of words) {
      const f = known(w);
      if (!f) { const p0 = w.parts[0]; return typeof p0 === "string" ? p0 !== "" && p0[0] !== "-" : p0.v === "?" || p0.v === "PWD"; }
      for (const t of f) { if (!option(t)) return true; if (!ok(t)) return false; }
    }
    return true;
  };
  const assignment = (w) => {
    const m = ASSIGN.exec(w.lead);
    if (!m) return false;
    if (SPECIAL.has(m[1]) || m[1] === "PWD" || m[1] === "OLDPWD" || w.tilde) return null;
    const parts = w.parts.slice();
    parts[0] = parts[0].slice(m[0].length);
    return [m[1], parts];
  };
  let k = 0;
  const command = () => {
    const assigns = [], words = [], redirs = [];
    let line = -1;
    while (toks[k]?.t === "word" || toks[k]?.t === "redir") {
      const x = toks[k++];
      if (line < 0) line = x.line;
      if (x.t === "redir") { redirs.push(x); continue; }
      const a = !words.length && assignment(x);
      if (a === null) return null;
      if (a) assigns.push(a); else words.push(x);
    }
    if (line < 0) return null;
    const all = [...words.map((w) => w.parts), ...assigns.map(([, parts]) => parts), ...redirs.map((r) => r.word.parts)];
    if (all.some((parts) => parts.some((p) => typeof p !== "string" && SPECIAL.has(p.v)))) return null;
    // an unquoted expansion in a word: no glob characters in any value it may have
    for (const w of words) for (const p of w.parts) if (typeof p !== "string" && !p.q && !p.home && p.v !== "?" && !safe(p.v)) return null;
    const cmd = { line, words: words.map((w) => w.parts) };
    if (assigns.length) cmd.assigns = assigns;
    if (redirs.length) cmd.redirs = redirs.map((r) => [r.fd, r.op, r.op === ">&" ? Number(r.word.lead) : r.word.parts]);
    if (!words.length) {
      if (redirs.length) return null;
      for (const [name, parts] of assigns) sets(name, parts);
      return cmd;
    }
    const w0 = words[0];
    if (!fixed(w0)) return null;
    const name = w0.parts.join("");
    if (!name || (w0.plain && RESERVED.has(name)) || ASH.has(name)) return null;
    if (!OWN.has(name)) return cmd;
    if (assigns.length || (redirs.length && (name === ":" || name === "export" || name === "exit"))) return null;
    const args = words.slice(1);
    if (name === "echo" && !options(args, (t) => /^-[neE]+$/.test(t), (t) => !t.includes("e"))) return null;
    if (name === "pwd" && args.length) return null;
    if (name === "cd") {
      if (env.CDPATH || !options(args.slice(0, 1), (t) => t[0] === "-" && t !== "-", () => false)) return null;
      // PWD then the directory it went to (from the one it was in, for a relative one) or the one it was in
      const f = args.length ? known(args[0]) : null, before = safe("PWD");
      const to = !args.length ? safe("HOME") : f?.[0] === "-" ? safe("OLDPWD") : !!f && !f.some((t) => GLOB.test(t));
      assigned.set("OLDPWD", safe("OLDPWD") && before).set("PWD", before && to);
    }
    if (name === "export") {
      if (!args.length) return null;
      cmd.exports = [];
      for (const w of args) {
        const a = w.plain && NAME.test(w.lead) && !SPECIAL.has(w.lead) ? [w.lead, null] : assignment(w);
        if (!a) return null;
        cmd.exports.push(a);
      }
      for (const [n, parts] of cmd.exports) if (parts) sets(n, parts);
    }
    cmd.builtin = name;
    return cmd;
  };
  const list = [];
  let nl = false;
  while (toks[k]?.t === "nl") k++;
  while (k < toks.length) {
    const first = command();
    if (!first) return null;
    const andor = { cmds: [first], ops: [] };
    while (toks[k]?.t === "&&" || toks[k]?.t === "||") {
      andor.ops.push(toks[k++].t);
      while (toks[k]?.t === "nl") k++;
      const c = command();
      if (!c) return null;
      andor.cmds.push(c);
    }
    list.push(andor);
    nl = false;
    if (toks[k]?.t === ";") k++;
    else if (k < toks.length && toks[k].t !== "nl") return null;
    while (toks[k]?.t === "nl") { k++; nl = true; }
  }
  // ash runs the script's last command with exec when no newline follows it
  if (list.length && !nl) list[list.length - 1].cmds.at(-1).tail = true;
  return { env, cwd, list };
}

/** The plan's commands that are no builtins: [name, ...their words that are fixed ("" for the others)]. */
export function shellCommands(plan) {
  return plan.list.flatMap((a) => a.cmds).filter((c) => c.words.length && !c.builtin).map((c) => c.words.map((w) => (w.every((p) => typeof p === "string") ? w.join("") : "")));
}

// The runner: a host node process's program (shellMain's, node -e), with the plan.
function shellRunner(plan) {
  const cp = require("child_process"), fs = require("fs"), os = require("os");
  // musl's strsignal (the guest's ash says these of a command a signal ended) and strerror
  const SIGTEXT = ["Unknown signal", "Hangup", "Interrupt", "Quit", "Illegal instruction", "Trace/breakpoint trap", "Aborted", "Bus error", "Arithmetic exception", "Killed", "User defined signal 1", "Segmentation fault", "User defined signal 2", "Broken pipe", "Alarm clock", "Terminated", "Stack fault", "Child process status", "Continued", "Stopped (signal)", "Stopped", "Stopped (tty input)", "Stopped (tty output)", "Urgent I/O condition", "CPU time limit exceeded", "File size limit exceeded", "Virtual timer expired", "Profiling timer expired", "Window changed", "I/O possible", "Power failure", "Bad system call"];
  const ERRTEXT = { ENOENT: "No such file or directory", ENOTDIR: "Not a directory", EACCES: "Permission denied", EISDIR: "Is a directory", EPERM: "Operation not permitted", EROFS: "Read-only file system", ENOSPC: "No space left on device", ELOOP: "Symbolic link loop", ENAMETOOLONG: "Filename too long", ETXTBSY: "Text file busy", EEXIST: "File exists", ENOEXEC: "Exec format error", E2BIG: "Argument list too long", EMFILE: "No file descriptors available", EBUSY: "Resource busy", EINVAL: "Invalid argument", EIO: "I/O error" };
  const strerror = (e) => ERRTEXT[e && e.code] || String((e && e.code) || e);
  const real = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
  const vars = new Map(), exported = new Set();
  const set = (k, v, exp) => { vars.set(k, v); if (exp) exported.add(k); };
  for (const [k, v] of Object.entries(plan.env)) set(k, v, true);
  // ash's start: PWD the environment's when it is this directory, else its real path (the guest's ash has no SHLVL)
  let pwd = vars.get("PWD"), dir = plan.cwd;
  if (!(pwd && pwd[0] === "/" && real(pwd) !== null && real(pwd) === real(dir))) pwd = real(dir) || dir;
  set("PWD", pwd, true);
  let status = 0, current = null, got = null, overlay = null;
  const FORWARD = ["SIGINT", "SIGTERM", "SIGHUP"];
  const finish = (code) => process.exit(code);
  const die = (sig) => {
    for (const s of FORWARD) process.removeAllListeners(s);
    process.kill(process.pid, sig);
    finish(128 + (os.constants.signals[sig] || 0)); // (one that does not end this process: SIGPIPE)
  };
  // A signal to the runner: to the command that runs, which then ends the script; with none, the runner's end.
  for (const s of FORWARD) process.on(s, () => { got = got || s; if (current) { try { current.kill(s); } catch {} } else die(s); });
  for (const s of [process.stdout, process.stderr]) s.on("error", () => {});
  const look = (k) => (k === "?" ? String(status) : overlay && overlay.has(k) ? overlay.get(k) : vars.get(k));
  const value = (p) => { const v = look(p.home ? "HOME" : p.v); return v === undefined ? (p.home ? "~" : "") : v; };
  const text = (w) => w.map((p) => (typeof p === "string" ? p : value(p))).join("");
  // A word's fields: an unquoted expansion split at blanks.
  const fields = (w) => {
    const out = [];
    let cur = null;
    for (const p of w) {
      if (typeof p === "string") { cur = (cur === null ? "" : cur) + p; continue; }
      const v = value(p);
      if (p.q || p.home) { cur = (cur === null ? "" : cur) + v; continue; }
      for (const ch of v) {
        if (ch === " " || ch === "\t" || ch === "\n") { if (cur !== null) out.push(cur); cur = null; }
        else cur = (cur === null ? "" : cur) + ch;
      }
    }
    if (cur !== null) out.push(cur);
    return out;
  };
  const environ = () => {
    const e = {};
    for (const k of exported) if (vars.has(k)) e[k] = vars.get(k);
    if (overlay) for (const [k, v] of overlay) e[k] = v;
    return e;
  };
  // Where a command's fds go: { own: n } (the runner's), { file: fd } (one the runner opened), { none: true } (/dev/null).
  const emit = (t, data) => {
    if (t.none) return;
    if (t.file !== undefined) { try { fs.writeSync(t.file, data); } catch {} return; }
    (t.own === 2 ? process.stderr : process.stdout).write(data);
  };
  const redirect = (redirs, table, opened) => {
    for (const [fd, op, w] of redirs) {
      if (op === ">&") { table[fd] = table[w]; continue; }
      const name = text(w);
      if (name === "/dev/null") { table[fd] = { none: true }; continue; }
      try {
        const f = fs.openSync(name[0] === "/" ? name : dir + "/" + name, op === "<" ? "r" : op === ">>" ? "a" : "w");
        opened.push(f);
        table[fd] = { file: f };
      } catch (e) {
        const missing = e.code === "ENOENT" || e.code === "ENOTDIR";
        emit(table[2], "sh: can't " + (op === "<" ? "open " : "create ") + name + ": " + (missing ? (op === "<" ? "no such file" : "nonexistent directory") : strerror(e)) + "\n");
        return false;
      }
    }
    return true;
  };
  // ash's updatepwd: where cd goes, from the current directory's name (.. takes its last component off)
  const updatepwd = (dest, cur) => {
    let out, lim;
    if (dest[0] !== "/") { out = cur.endsWith("/") ? cur : cur + "/"; lim = cur.startsWith("//") ? 2 : 1; }
    else if (dest[1] === "/" && dest[2] !== "/") { out = "//"; lim = 2; }
    else { out = "/"; lim = 1; }
    for (const c of dest.split("/")) {
      if (c === "" || c === ".") continue;
      if (c === "..") { while (out.length > lim) { out = out.slice(0, -1); if (out.endsWith("/")) break; } continue; }
      out += c + "/";
    }
    return out.length > lim ? out.slice(0, -1) : out;
  };
  const builtin = (c, argv, table) => {
    const say = (t) => emit(table[1], t), err = (t) => emit(table[2], "sh: " + argv[0] + ": line " + c.line + ": " + t + "\n");
    switch (c.builtin) {
      case ":": case "true": return 0;
      case "false": return 1;
      case "pwd": say(pwd + "\n"); return 0;
      case "echo": {
        let i = 1, nl = true;
        for (; i < argv.length && /^-[nE]+$/.test(argv[i]); i++) if (argv[i].includes("n")) nl = false;
        say(argv.slice(i).join(" ") + (nl ? "\n" : ""));
        return 0;
      }
      case "cd": {
        let dest = argv[1], print = false;
        if (dest === undefined) dest = look("HOME");
        else if (dest === "-") { dest = look("OLDPWD"); print = true; }
        if (!dest) dest = ".";
        const to = updatepwd(dest, pwd);
        let st = null, e = null;
        try { st = fs.statSync(to); } catch (x) { e = x; }
        if (!st || !st.isDirectory()) { err("can't cd to " + dest + ": " + (e ? strerror(e) : "Not a directory")); return 2; }
        set("OLDPWD", pwd, true);
        pwd = to;
        dir = real(to) || to;
        set("PWD", pwd, true);
        if (print) say(pwd + "\n");
        return 0;
      }
      case "export": {
        const values = c.exports.map(([, w]) => (w ? text(w) : null));
        c.exports.forEach(([k], i) => { if (values[i] !== null) vars.set(k, values[i]); exported.add(k); });
        return 0;
      }
      case "exit": {
        const a = argv[1];
        if (a === undefined) finish(status);
        if (!/^[0-9]+$/.test(a)) { err("Illegal number: " + a); finish(2); }
        finish(BigInt(a) > 2147483647n ? 0 : Number(BigInt(a) & 255n)); // (ash's: a number past INT_MAX is 0)
      }
    }
    return 2;
  };
  // A command a signal ended: ash's exec of the last command makes it the runner's end; otherwise 128 + n, said (but
  // SIGINT's and SIGPIPE's) where its stderr went.
  const ended = (c, r, table) => {
    if (r.sig) {
      if (c.tail) die(r.sig);
      if (got) die(got);
      const n = os.constants.signals[r.sig] || 0;
      if (r.sig !== "SIGINT" && r.sig !== "SIGPIPE") emit(table[2], (SIGTEXT[n] || "Unknown signal") + "\n");
      return 128 + n;
    }
    if (got) { if (c.tail) finish(r.code); die(got); }
    return r.code;
  };
  const spawned = (argv, table) => new Promise((resolve) => {
    // (the runner's own fd as it is, another one of them too: 2>&1's, in the order the command writes)
    const stdio = table.map((t, k) => (t.own === k ? "inherit" : t.own !== undefined ? t.own : t.none ? "ignore" : "pipe"));
    let child, done = false;
    const end = (r) => { if (!done) { done = true; current = null; resolve(r); } };
    const failed = (e) => {
      const nf = e && ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"].includes(e.code);
      emit(table[2], "sh: " + argv[0] + ": " + (nf ? "not found" : strerror(e)) + "\n");
      end({ code: nf ? 127 : 126 });
    };
    try { child = cp.spawn(argv[0], argv.slice(1), { cwd: dir, env: environ(), stdio }); } catch (e) { return failed(e); }
    child.on("error", (e) => { if (child.pid === undefined) failed(e); });
    if (child.pid !== undefined) current = child;
    for (const k of [1, 2]) if (stdio[k] === "pipe") child.stdio[k].on("data", (d) => emit(table[k], d));
    // (< file: the whole file at once, as scripts' inputs are small)
    if (stdio[0] === "pipe") { child.stdin.on("error", () => {}); child.stdin.end(fs.readFileSync(table[0].file)); }
    child.on("close", (code, sig) => end({ code, sig }));
  });
  const run = async (c) => {
    if (!c.words.length) {
      for (const [k, w] of c.assigns) vars.set(k, text(w));
      return 0;
    }
    // words, then redirections, then the command's own assignments (each seeing those before it), as ash has them
    const argv = c.words.flatMap(fields);
    const table = [{ own: 0 }, { own: 1 }, { own: 2 }], opened = [];
    try {
      if (c.redirs && !redirect(c.redirs, table, opened)) return 1;
      if (c.builtin) return builtin(c, argv, table);
      if (c.assigns) { overlay = new Map(); for (const [k, w] of c.assigns) overlay.set(k, text(w)); }
      const p = spawned(argv, table);
      overlay = null;
      return ended(c, await p, table);
    } finally {
      overlay = null;
      for (const f of opened) try { fs.closeSync(f); } catch {}
    }
  };
  (async () => {
    for (const a of plan.list) {
      status = await run(a.cmds[0]);
      for (let i = 0; i < a.ops.length; i++) if ((a.ops[i] === "&&") === (status === 0)) status = await run(a.cmds[i + 1]);
    }
    finish(status);
  })().catch((e) => { process.stderr.write("sh: " + String((e && e.message) || e) + "\n"); finish(2); });
}

// The runner's main: the environment as it was (NODE_<x> its WEBPOD_SH_NODE_<x>), the plan of the script made again from
// it (the route's); without one (it cannot be: the same script, environment and directory) the guest's sh runs it.
function shellMain() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("NODE_")) env[k.startsWith("WEBPOD_SH_NODE_") ? k.slice(10) : k] = v;
  const script = process.argv[process.argv.length - 1], plan = shellPlan(script, env, process.cwd());
  if (plan) return shellRunner(plan);
  const c = require("child_process").spawn("/bin/sh", ["-c", script], { stdio: "inherit", env: { ...env, WEBPOD_HOST_SH: "0" } });
  c.on("close", (code, sig) => (sig ? process.kill(process.pid, sig) : process.exit(code)));
  // No sh to run it (a pod without a guest): as a shell that cannot run a script.
  c.on("error", (e) => {
    process.stderr.write("sh: this script is not of the host shell's subset and needs the guest's sh (" + e.message + ")\n");
    process.exit(127);
  });
}

export const SHELL_RUNNER = [
  "const NAME = " + NAME + ", NAME_AT = " + NAME_AT + ", ASSIGN = " + ASSIGN + ", GLOB = " + GLOB + ", META = " + JSON.stringify(META) + ";",
  ...Object.entries({ RESERVED, OWN, ASH, SPECIAL }).map(([k, v]) => "const " + k + " = new Set(" + JSON.stringify([...v]) + ");"),
  lex.toString(), shellPlan.toString(), shellRunner.toString(), shellMain.toString(), "shellMain();",
].join("\n");
// What the route's node -e runs: the runner's source, its Worker's; in a node that is no host process (the controller
// runs a host process again in the guest when it falls back) the guest's sh runs the script, in its environment.
function shellEval() {
  const host = globalThis[Symbol.for("webpod.host")];
  if (host && host.shell) return eval(host.shell);
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("NODE_")) env[k.startsWith("WEBPOD_SH_NODE_") ? k.slice(10) : k] = v;
  const c = require("child_process").spawn("/bin/sh", ["-c", process.argv[process.argv.length - 1]], { stdio: "inherit", env });
  c.on("close", (code, sig) => (sig ? process.kill(process.pid, sig) : process.exit(code)));
}
export const SHELL_EVAL = "(" + shellEval.toString() + ")()";
