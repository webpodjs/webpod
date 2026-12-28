// The host shell (docs/design/host-terminal.md, section 4): a POSIX sh, as busybox ash runs it, in JavaScript, for pods
// without a guest. It runs as a host node process (node -e WSH_EVAL -- <sh's arguments>): its commands are that
// process's children (routed as any: node, a wasm program, a tool's command), its builtins and subshells run in its own
// process (a subshell on a copy of the shell's state: no fork), its pipelines' stages at once, a builtin's or a
// subshell's through streams. Interactive on a terminal (or -i): node's readline for the line, its history and
// completion. WSH_SOURCE is the whole of it as one function's source (wshMain), which the host process's Worker has
// (worker.js: globalThis[Symbol.for("webpod.host")].wsh); it needs node's own modules only, so it runs in node as well.

function wshMain() {
  "use strict";
  const fs = require("fs"), cp = require("child_process"), pathm = require("path"), os = require("os");
  const { PassThrough } = require("stream");
  const te = new TextEncoder(), td = new TextDecoder();

  // ---------------------------------------------------------------- errors and control flow
  class ShellExit { constructor(code) { this.code = code; } }
  class LoopCtl { constructor(kind, n) { this.kind = kind; this.n = n; } }
  class ReturnCtl { constructor(code) { this.code = code; } }
  class SyntaxErr extends Error { constructor(msg, incomplete) { super(msg); this.incomplete = !!incomplete; } }
  /** An expansion that fails (\${x?}, a bad substitution, a readonly assignment): a non-interactive shell exits. */
  class ExpandErr extends Error { constructor(msg, code = 2) { super(msg); this.code = code; } }

  const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
  const RESERVED = new Set(["if", "then", "else", "elif", "fi", "do", "done", "case", "esac", "while", "until", "for", "in", "{", "}", "!"]);
  const OPS = ["&&", "||", ";;", "<<-", "<<", ">>", "<&", ">&", "<>", ">|", "&", ";", "|", "<", ">", "(", ")"];
  const META = " \t\n;&|<>()";

  // ---------------------------------------------------------------- lexer
  // Tokens: { t: "WORD", v: raw text (quotes kept), line } | { t: "IO", v: fd } | { t: "OP", v } | { t: "NL" } | { t: "EOF" }.
  // Here documents' bodies are read at the newline after their operator (pending), into their node.
  class Lexer {
    constructor(src, pos = 0) { this.s = src; this.i = pos; this.line = 1; this.pending = []; this.buf = []; }
    peek(k = 0) { while (this.buf.length <= k) this.buf.push(this.lex()); return this.buf[k]; }
    next() { return this.buf.length ? this.buf.shift() : this.lex(); }
    /** The source position where the next unread token starts (no lookahead outstanding). */
    pos() { return this.buf.length ? this.buf[0].at : this.i; }
    lex() {
      const s = this.s;
      for (;;) {
        const c = s[this.i];
        if (c === " " || c === "\t") { this.i++; continue; }
        if (c === "\\" && s[this.i + 1] === "\n") { this.i += 2; this.line++; continue; }
        if (c === "#") { while (this.i < s.length && s[this.i] !== "\n") this.i++; continue; }
        break;
      }
      const at = this.i;
      if (this.i >= s.length) { if (this.pending.length) this.bodies(); return { t: "EOF", at }; }
      const c = s[this.i];
      if (c === "\n") { this.i++; this.line++; if (this.pending.length) this.bodies(); return { t: "NL", at }; }
      for (const op of OPS) if (s.startsWith(op, this.i)) { this.i += op.length; return { t: "OP", v: op, at }; }
      const line = this.line, v = this.word();
      if (/^[0-9]+$/.test(v) && (s[this.i] === "<" || s[this.i] === ">")) return { t: "IO", v: Number(v), at };
      return { t: "WORD", v, at, line };
    }
    word() {
      const s = this.s, start = this.i;
      let out = "";
      while (this.i < s.length && !META.includes(s[this.i])) {
        const c = s[this.i];
        if (c === "\\") {
          if (s[this.i + 1] === "\n") { this.i += 2; this.line++; continue; }
          if (this.i + 1 >= s.length) { out += "\\"; this.i++; continue; }
          out += s.slice(this.i, this.i + 2); this.i += 2; continue;
        }
        if (c === "'") {
          const j = s.indexOf("'", this.i + 1);
          if (j < 0) throw new SyntaxErr("unterminated quoted string", true);
          out += s.slice(this.i, j + 1); this.line += count(s, this.i, j); this.i = j + 1; continue;
        }
        if (c === '"') { const j = this.dquote(this.i + 1); out += s.slice(this.i, j); this.i = j; continue; }
        if (c === "`") { const j = this.backquote(this.i + 1); out += s.slice(this.i, j); this.i = j; continue; }
        if (c === "$") { const j = this.dollar(this.i); out += s.slice(this.i, j); this.i = j; continue; }
        out += c; this.i++;
      }
      if (this.i === start) throw new SyntaxErr("syntax error: unexpected " + JSON.stringify(s[this.i]));
      return out;
    }
    /** After the opening ": where the closing one ends. */
    dquote(i) {
      const s = this.s;
      while (i < s.length) {
        const c = s[i];
        if (c === '"') return i + 1;
        if (c === "\\") { i += 2; continue; }
        if (c === "`") { i = this.backquote(i + 1); continue; }
        if (c === "$") { i = this.dollar(i); continue; }
        if (c === "\n") this.line++;
        i++;
      }
      throw new SyntaxErr("unterminated quoted string", true);
    }
    backquote(i) {
      const s = this.s;
      while (i < s.length) {
        if (s[i] === "\\") { i += 2; continue; }
        if (s[i] === "`") return i + 1;
        if (s[i] === "\n") this.line++;
        i++;
      }
      throw new SyntaxErr("unterminated `", true);
    }
    /** At a $: where what it starts ends. */
    dollar(i) {
      const s = this.s;
      if (s.startsWith("$((", i)) {
        const j = arithEnd(s, i + 3);
        if (j >= 0) return j;
      }
      if (s[i + 1] === "(") return subEnd(s, i + 2);
      if (s[i + 1] === "{") {
        let j = i + 2, depth = 1;
        while (j < s.length) {
          const c = s[j];
          if (c === "\\") { j += 2; continue; }
          if (c === "'") { const k = s.indexOf("'", j + 1); if (k < 0) break; j = k + 1; continue; }
          if (c === '"') { j = this.dquote(j + 1); continue; }
          if (c === "`") { j = this.backquote(j + 1); continue; }
          if (c === "$") { j = this.dollar(j); continue; }
          if (c === "{") depth++;
          else if (c === "}" && --depth === 0) return j + 1;
          j++;
        }
        throw new SyntaxErr("missing }", true);
      }
      return i + 1;
    }
    /** Here documents' bodies, after their line. */
    bodies() {
      const s = this.s;
      for (const h of this.pending.splice(0)) {
        const lines = [];
        for (;;) {
          if (this.i >= s.length) break;
          let j = s.indexOf("\n", this.i);
          if (j < 0) j = s.length;
          let line = s.slice(this.i, j);
          this.i = Math.min(j + 1, s.length);
          this.line++;
          if (h.strip) line = line.replace(/^\t+/, "");
          if (line === h.delim) { h.done = true; break; }
          lines.push(line);
        }
        h.body = lines.length ? lines.join("\n") + "\n" : "";
        // (an interactive shell's here document that has not ended yet: more lines to come)
        if (!h.done && this.strictHeredoc) throw new SyntaxErr("here document not ended", true);
      }
    }
  }
  const count = (s, a, b) => { let n = 0; for (let k = a; k < b; k++) if (s[k] === "\n") n++; return n; };
  /** After $(( : the end of its )), or -1 when it is no arithmetic (a $( ( ...) ) subshell). */
  function arithEnd(s, i) {
    let depth = 0;
    for (; i < s.length; i++) {
      const c = s[i];
      if (c === "(") depth++;
      else if (c === ")") { if (depth > 0) depth--; else return s[i + 1] === ")" ? i + 2 : -1; }
      else if (c === "\\") i++;
      else if (c === "'" || c === '"') { const k = s.indexOf(c, i + 1); if (k < 0) return -1; i = k; }
    }
    throw new SyntaxErr("missing ))", true);
  }
  /** After $( : the end of its ), by parsing what is inside (a case's patterns have their own parentheses). */
  function subEnd(s, i) {
    const p = new Parser(s, i);
    p.list(new Set(), true);
    const t = p.lx.next();
    if (t.t === "EOF") throw new SyntaxErr("missing )", true);
    if (t.t !== "OP" || t.v !== ")") throw new SyntaxErr("syntax error: unexpected " + desc(t));
    return t.at + 1;
  }
  const desc = (t) => (t.t === "EOF" ? "end of file" : t.t === "NL" ? "newline" : JSON.stringify(t.v));

  // ---------------------------------------------------------------- parser
  // Nodes: { k: "list", items: [{ node, bg }] } | { k: "andor", first, rest: [[op, pipeline]] }
  // | { k: "pipe", bang, cmds } | { k: "simple", assigns, words, redirs, line } | { k: "brace" | "sub", body, redirs }
  // | { k: "if", arms: [[cond, body]], else } | { k: "while" | "until", cond, body } | { k: "for", name, words, body }
  // | { k: "case", word, arms: [{ pats, body }] } | { k: "func", name, body }. A redirection: { fd, op, word, here? }.
  class Parser {
    constructor(src, pos = 0) { this.lx = new Lexer(src, pos); this.src = src; }
    program() {
      const l = this.list(new Set(), false);
      const t = this.lx.peek();
      if (t.t !== "EOF") throw new SyntaxErr("syntax error: unexpected " + desc(t));
      return l;
    }
    isWord(t, v) { return t.t === "WORD" && t.v === v; }
    nls() { while (this.lx.peek().t === "NL") this.lx.next(); }
    /** A list, up to a reserved word of stop, ")" (inner: a $( )'s end too), ";;", or the end. */
    list(stop, inner) {
      const items = [];
      for (;;) {
        this.nls();
        const t = this.lx.peek();
        if (t.t === "EOF") break;
        if (t.t === "OP" && (t.v === ")" || t.v === ";;")) break;
        if (t.t === "WORD" && stop.has(t.v)) break;
        const node = this.andor();
        const s = this.lx.peek();
        if (s.t === "OP" && (s.v === ";" || s.v === "&")) { this.lx.next(); items.push({ node, bg: s.v === "&" }); continue; }
        items.push({ node, bg: false });
        if (s.t === "NL") continue;
        break;
      }
      return { k: "list", items };
    }
    andor() {
      const first = this.pipeline(), rest = [];
      for (;;) {
        const t = this.lx.peek();
        if (t.t !== "OP" || (t.v !== "&&" && t.v !== "||")) break;
        this.lx.next(); this.nls();
        rest.push([t.v, this.pipeline()]);
      }
      return { k: "andor", first, rest };
    }
    pipeline() {
      let bang = false;
      if (this.isWord(this.lx.peek(), "!")) { this.lx.next(); bang = true; }
      const cmds = [this.command()];
      while (this.lx.peek().t === "OP" && this.lx.peek().v === "|") { this.lx.next(); this.nls(); cmds.push(this.command()); }
      return { k: "pipe", bang, cmds };
    }
    expectWord(v) {
      this.nls();
      const t = this.lx.next();
      if (!this.isWord(t, v)) throw new SyntaxErr("syntax error: unexpected " + desc(t) + " (expecting \"" + v + "\")", t.t === "EOF");
    }
    command() {
      const t = this.lx.peek();
      if (t.t === "EOF") throw new SyntaxErr("syntax error: unexpected end of file", true);
      if (t.t === "OP" && t.v === "(") {
        this.lx.next();
        const body = this.list(new Set(), true);
        const e = this.lx.next();
        if (e.t !== "OP" || e.v !== ")") throw new SyntaxErr("syntax error: unexpected " + desc(e) + " (expecting \")\")", e.t === "EOF");
        return { k: "sub", body, redirs: this.redirs() };
      }
      if (t.t === "WORD") {
        switch (t.v) {
          case "{": { this.lx.next(); const body = this.list(new Set(["}"])); this.expectWord("}"); return { k: "brace", body, redirs: this.redirs() }; }
          case "if": return this.ifClause();
          case "while": case "until": {
            this.lx.next();
            const cond = this.list(new Set(["do"])); this.expectWord("do");
            const body = this.list(new Set(["done"])); this.expectWord("done");
            return { k: t.v, cond, body, redirs: this.redirs() };
          }
          case "for": return this.forClause();
          case "case": return this.caseClause();
          case "then": case "else": case "elif": case "fi": case "do": case "done": case "esac": case "}": case "in":
            throw new SyntaxErr("syntax error: unexpected \"" + t.v + "\"");
        }
        // name() compound
        const n = this.lx.peek(1);
        if (NAME.test(t.v) && n.t === "OP" && n.v === "(") {
          this.lx.next(); this.lx.next();
          const c = this.lx.next();
          if (c.t !== "OP" || c.v !== ")") throw new SyntaxErr("syntax error: unexpected " + desc(c) + " (expecting \")\")");
          this.nls();
          const body = this.command();
          if (body.k === "simple") throw new SyntaxErr("syntax error: a function's body is a compound command");
          return { k: "func", name: t.v, body };
        }
      }
      return this.simple();
    }
    ifClause() {
      this.lx.next();
      const arms = [];
      let els = null;
      for (;;) {
        const cond = this.list(new Set(["then"])); this.expectWord("then");
        const body = this.list(new Set(["elif", "else", "fi"]));
        arms.push([cond, body]);
        this.nls();
        const t = this.lx.next();
        if (this.isWord(t, "elif")) continue;
        if (this.isWord(t, "else")) { els = this.list(new Set(["fi"])); this.expectWord("fi"); break; }
        if (this.isWord(t, "fi")) break;
        throw new SyntaxErr("syntax error: unexpected " + desc(t) + " (expecting \"fi\")", t.t === "EOF");
      }
      return { k: "if", arms, else: els, redirs: this.redirs() };
    }
    forClause() {
      this.lx.next();
      const n = this.lx.next();
      if (n.t !== "WORD" || !NAME.test(n.v)) throw new SyntaxErr("syntax error: bad for loop variable");
      let words = null;
      let t = this.lx.peek();
      if (t.t === "OP" && t.v === ";") { this.lx.next(); }
      else {
        this.nls();
        t = this.lx.peek();
        if (this.isWord(t, "in")) {
          this.lx.next();
          words = [];
          while (this.lx.peek().t === "WORD") words.push(this.lx.next().v);
          const e = this.lx.next();
          if (!(e.t === "NL" || (e.t === "OP" && e.v === ";"))) throw new SyntaxErr("syntax error: unexpected " + desc(e), e.t === "EOF");
        }
      }
      this.expectWord("do");
      const body = this.list(new Set(["done"])); this.expectWord("done");
      return { k: "for", name: n.v, words, body, redirs: this.redirs() };
    }
    caseClause() {
      this.lx.next();
      const w = this.lx.next();
      if (w.t !== "WORD") throw new SyntaxErr("syntax error: unexpected " + desc(w), w.t === "EOF");
      this.expectWord("in");
      const arms = [];
      for (;;) {
        this.nls();
        let t = this.lx.peek();
        if (this.isWord(t, "esac")) { this.lx.next(); break; }
        if (t.t === "EOF") throw new SyntaxErr("syntax error: unexpected end of file (expecting \"esac\")", true);
        if (t.t === "OP" && t.v === "(") { this.lx.next(); t = this.lx.peek(); }
        const pats = [];
        for (;;) {
          const p = this.lx.next();
          if (p.t !== "WORD") throw new SyntaxErr("syntax error: unexpected " + desc(p) + " in a case pattern", p.t === "EOF");
          pats.push(p.v);
          const s = this.lx.next();
          if (s.t === "OP" && s.v === "|") continue;
          if (s.t === "OP" && s.v === ")") break;
          throw new SyntaxErr("syntax error: unexpected " + desc(s) + " (expecting \")\")", s.t === "EOF");
        }
        const body = this.list(new Set(["esac"]));
        arms.push({ pats, body });
        const e = this.lx.peek();
        if (e.t === "OP" && e.v === ";;") { this.lx.next(); continue; }
        this.nls();
        if (this.isWord(this.lx.peek(), "esac")) { this.lx.next(); break; }
        const x = this.lx.peek();
        throw new SyntaxErr("syntax error: unexpected " + desc(x) + " (expecting \";;\")", x.t === "EOF");
      }
      return { k: "case", word: w.v, arms, redirs: this.redirs() };
    }
    redir() {
      let fd = null;
      if (this.lx.peek().t === "IO") fd = this.lx.next().v;
      const op = this.lx.next();
      const w = this.lx.next();
      if (w.t !== "WORD") throw new SyntaxErr("syntax error: unexpected " + desc(w) + " after " + op.v, w.t === "EOF");
      const r = { fd, op: op.v, word: w.v };
      if (op.v === "<<" || op.v === "<<-") {
        const quoted = /['"\\]/.test(w.v);
        r.here = { delim: quoteRemoval(w.v), strip: op.v === "<<-", quoted, body: null };
        this.lx.pending.push(r.here);
      }
      return r;
    }
    isRedir(t) { return t.t === "IO" || (t.t === "OP" && ["<", ">", ">>", "<&", ">&", "<>", ">|", "<<", "<<-"].includes(t.v)); }
    redirs() {
      const out = [];
      while (this.isRedir(this.lx.peek())) out.push(this.redir());
      return out;
    }
    simple() {
      const assigns = [], words = [], redirs = [];
      let line = 0;
      for (;;) {
        const t = this.lx.peek();
        if (this.isRedir(t)) { redirs.push(this.redir()); continue; }
        if (t.t !== "WORD") break;
        if (!line) line = t.line;
        this.lx.next();
        const eq = t.v.indexOf("=");
        if (!words.length && eq > 0 && NAME.test(t.v.slice(0, eq))) assigns.push([t.v.slice(0, eq), t.v.slice(eq + 1)]);
        else words.push(t.v);
      }
      if (!assigns.length && !words.length && !redirs.length) {
        const t = this.lx.peek();
        throw new SyntaxErr("syntax error: unexpected " + desc(t), t.t === "EOF");
      }
      return { k: "simple", assigns, words, redirs, line };
    }
  }
  /** A here document's delimiter, or a word with quotes removed only. */
  function quoteRemoval(w) {
    let out = "";
    for (let i = 0; i < w.length; i++) {
      const c = w[i];
      if (c === "'") { const j = w.indexOf("'", i + 1); out += w.slice(i + 1, j); i = j; }
      else if (c === '"') continue;
      else if (c === "\\") { out += w[i + 1] ?? ""; i++; }
      else out += c;
    }
    return out;
  }

  // ---------------------------------------------------------------- words: their parts
  // A part: { t: "lit", s, q } | { t: "param", name, op, arg, len, q } | { t: "cmd", src, q } | { t: "arith", expr, q }
  // | { t: "tilde", user }. q: inside double quotes (or quoted by ' or \: a lit's).
  function parseParts(raw, opts = {}) {
    const parts = [];
    const lit = (s, q) => { const l = parts[parts.length - 1]; if (l && l.t === "lit" && l.q === q) l.s += s; else parts.push({ t: "lit", s, q }); };
    let i = 0;
    // A leading ~ (and, in an assignment's value, one after each unquoted :).
    const tilde = () => {
      let j = i + 1;
      while (j < raw.length && /[A-Za-z0-9_.-]/.test(raw[j])) j++;
      if (j < raw.length && raw[j] !== "/" && !(opts.assign && raw[j] === ":")) return false;
      parts.push({ t: "tilde", user: raw.slice(i + 1, j) });
      i = j;
      return true;
    };
    if (opts.tilde !== false && raw[0] === "~" && tilde()) {}
    while (i < raw.length) {
      const c = raw[i];
      if (c === "'") { const j = raw.indexOf("'", i + 1); lit(raw.slice(i + 1, j < 0 ? raw.length : j), true); parts[parts.length - 1].quoted = true; i = j < 0 ? raw.length : j + 1; continue; }
      if (c === '"') {
        // (a quoted part makes a field, even an empty one; but "$@" alone, which is as many as there are parameters)
        const n = parts.length, j = dqParts(raw, i + 1, parts), inner = parts.slice(n);
        if (!(inner.length === 1 && inner[0].t === "param" && inner[0].name === "@" && !inner[0].len)) parts.splice(n, 0, { t: "lit", s: "", q: true });
        i = j;
        continue;
      }
      if (c === "\\") { if (i + 1 < raw.length) lit(raw[i + 1], true); i += 2; continue; }
      if (c === "$") { i = dollarPart(raw, i, parts, false); continue; }
      if (c === "`") { i = backquotePart(raw, i + 1, parts, false); continue; }
      if (c === ":" && opts.assign && raw[i + 1] === "~") { lit(":", false); i++; if (!tilde()) { lit("~", false); i++; } continue; }
      lit(c, false); i++;
    }
    return parts;
  }
  /** Inside "...", from i: its parts (quoted); where the closing quote ends. */
  function dqParts(raw, i, parts) {
    const lit = (s) => { const l = parts[parts.length - 1]; if (l && l.t === "lit" && l.q) l.s += s; else parts.push({ t: "lit", s, q: true }); };
    while (i < raw.length && raw[i] !== '"') {
      const c = raw[i];
      if (c === "\\") {
        const d = raw[i + 1];
        if (d === "$" || d === "`" || d === '"' || d === "\\") { lit(d); i += 2; continue; }
        if (d === "\n") { i += 2; continue; }
        lit("\\"); i++; continue;
      }
      if (c === "$") { i = dollarPart(raw, i, parts, true); continue; }
      if (c === "`") { i = backquotePart(raw, i + 1, parts, true); continue; }
      lit(c); i++;
    }
    return i + 1;
  }
  function backquotePart(raw, i, parts, q) {
    let src = "";
    while (i < raw.length && raw[i] !== "`") {
      if (raw[i] === "\\" && (raw[i + 1] === "$" || raw[i + 1] === "`" || raw[i + 1] === "\\" || (q && raw[i + 1] === '"'))) { src += raw[i + 1]; i += 2; continue; }
      src += raw[i++];
    }
    parts.push({ t: "cmd", src, q });
    return i + 1;
  }
  const SPECIAL_PARAM = /^[@*#?$!0-]/;
  function dollarPart(raw, i, parts, q) {
    if (raw.startsWith("$((", i)) {
      const j = arithEnd(raw, i + 3);
      if (j >= 0) { parts.push({ t: "arith", expr: raw.slice(i + 3, j - 2), q }); return j; }
    }
    if (raw[i + 1] === "(") { const j = subEnd(raw, i + 2); parts.push({ t: "cmd", src: raw.slice(i + 2, j - 1), q }); return j; }
    if (raw[i + 1] === "{") {
      const lx = new Lexer(raw, 0), j = lx.dollar(i);
      parts.push({ ...braceParam(raw.slice(i + 2, j - 1)), q });
      return j;
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]|[@*#?$!0-])/.exec(raw.slice(i + 1));
    if (!m) { const l = parts[parts.length - 1]; if (l && l.t === "lit" && l.q === q) l.s += "$"; else parts.push({ t: "lit", s: "$", q }); return i + 1; }
    parts.push({ t: "param", name: m[1], q });
    return i + 1 + m[1].length;
  }
  /** The inside of \${...}. */
  function braceParam(s) {
    if (s.length > 1 && s[0] === "#") {
      const m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!0-])$/.exec(s.slice(1));
      if (m) return { t: "param", name: m[1], len: true };
    }
    const m = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!0-])/.exec(s);
    if (!m) throw new ExpandErr("bad substitution");
    const rest = s.slice(m[1].length);
    if (!rest) return { t: "param", name: m[1] };
    const op = /^(:[-=?+]|[-=?+]|%%|%|##|#|\/\/|\/#|\/%|\/|:)/.exec(rest);
    if (!op) throw new ExpandErr("bad substitution");
    return { t: "param", name: m[1], op: op[1], arg: rest.slice(op[1].length) };
  }

  // ---------------------------------------------------------------- patterns
  /** A pattern (quoted characters escaped with \) as a RegExp source; path: * and ? do not match /. */
  function patternSource(p, path) {
    let out = "";
    const any = path ? "[^/]" : "[\\s\\S]";
    for (let i = 0; i < p.length; i++) {
      const c = p[i];
      if (c === "\\") { i++; out += reEsc(p[i] ?? "\\"); continue; }
      if (c === "*") { out += any + "*"; continue; }
      if (c === "?") { out += any; continue; }
      if (c === "[") {
        const b = bracket(p, i);
        if (b) { out += b.re; i = b.end; continue; }
        out += "\\["; continue;
      }
      out += reEsc(c);
    }
    return out;
  }
  const reEsc = (c) => c.replace(/[\\^$.*+?()[\]{}|\/-]/g, "\\$&");
  const CLASSES = { alpha: "a-zA-Z", digit: "0-9", alnum: "a-zA-Z0-9", upper: "A-Z", lower: "a-z", space: " \\t\\n\\r\\f\\v", blank: " \\t", punct: "!-\\/:-@\\[-\`{-~", xdigit: "0-9A-Fa-f", cntrl: "\\x00-\\x1f\\x7f", print: "\\x20-\\x7e", graph: "\\x21-\\x7e", word: "A-Za-z0-9_" };
  function bracket(p, i) {
    let j = i + 1, neg = false, body = "";
    if (p[j] === "!" || p[j] === "^") { neg = true; j++; }
    let first = true;
    for (; j < p.length; j++) {
      const c = p[j];
      if (c === "]" && !first) return { re: "[" + (neg ? "^" : "") + body + "]", end: j };
      first = false;
      if (c === "[" && p[j + 1] === ":") {
        const k = p.indexOf(":]", j + 2);
        if (k > 0 && CLASSES[p.slice(j + 2, k)] !== undefined) { body += CLASSES[p.slice(j + 2, k)]; j = k + 1; continue; }
      }
      if (c === "\\") { j++; body += reEsc(p[j] ?? "\\"); continue; }
      if (c === "-" && body && p[j + 1] !== "]") { body += "-"; continue; }
      body += c === "]" ? "\\]" : reEsc(c);
    }
    return null;
  }
  const hasGlob = (p) => { for (let i = 0; i < p.length; i++) { if (p[i] === "\\") { i++; continue; } if (p[i] === "*" || p[i] === "?" || p[i] === "[") return true; } return false; };
  const unescape = (p) => p.replace(/\\([\s\S])/g, "$1");
  const matchAll = (pat, s) => new RegExp("^" + patternSource(pat, false) + "$").test(s);

  /** Pathname expansion of a pattern (relative to cwd): the matches, sorted, or null when none. */
  function glob(pat, cwd) {
    const abs = pat.startsWith("/");
    const segs = pat.split("/").filter((x, k) => x !== "" || k === 0);
    let found = [abs ? "/" : ""];
    for (let k = abs ? 1 : 0; k < segs.length; k++) {
      const seg = segs[k], last = k === segs.length - 1, next = [];
      for (const base of found) {
        const dir = base === "" ? cwd : pathm.resolve(cwd, base);
        if (!hasGlob(seg)) {
          const name = unescape(seg), p = base === "" ? name : base === "/" ? "/" + name : base + "/" + name;
          if (last ? exists(pathm.resolve(cwd, p)) : isDir(pathm.resolve(cwd, p))) next.push(p);
          continue;
        }
        let names;
        try { names = fs.readdirSync(dir); } catch { continue; }
        const re = new RegExp("^" + patternSource(seg, true) + "$"), dot = seg.startsWith(".") || seg.startsWith("\\.");
        for (const name of names.sort()) {
          if (name.startsWith(".") && !dot) continue;
          if (!re.test(name)) continue;
          const p = base === "" ? name : base === "/" ? "/" + name : base + "/" + name;
          if (!last && !isDir(pathm.resolve(cwd, p))) continue;
          next.push(p);
        }
      }
      found = next;
      if (!found.length) return null;
    }
    if (pat.endsWith("/")) found = found.map((f) => f + "/");
    return found.length ? found : null;
  }
  const exists = (p) => { try { fs.lstatSync(p); return true; } catch { return false; } };
  const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

  // ---------------------------------------------------------------- arithmetic
  function arith(sh, expr) {
    const toks = [];
    const re = /\s*(0[xX][0-9a-fA-F]+|[0-9]+#[0-9a-zA-Z]+|[0-9]+|[A-Za-z_][A-Za-z0-9_]*|<<=|>>=|\*\*|&&|\|\||<<|>>|<=|>=|==|!=|\+=|-=|\*=|\/=|%=|&=|\^=|\|=|\+\+|--|[-+*\/%<>&|^!~?:=(),])/y;
    let m;
    re.lastIndex = 0;
    while (re.lastIndex < expr.length) {
      const at = re.lastIndex;
      m = re.exec(expr);
      if (!m) { if (/^\s*$/.test(expr.slice(at))) break; throw new ExpandErr("arithmetic syntax error"); }
      toks.push(m[1]);
    }
    let k = 0;
    const peek = () => toks[k], take = () => toks[k++];
    const num = (s) => {
      if (s === "" || s === undefined) return 0n;
      s = String(s).trim();
      if (/^-?[0-9]+$/.test(s)) return BigInt(s);
      if (/^-?0[xX][0-9a-fA-F]+$/.test(s)) return s[0] === "-" ? -BigInt(s.slice(1)) : BigInt(s);
      if (/^-?0[0-7]+$/.test(s)) return BigInt((s[0] === "-" ? "-0o" : "0o") + s.replace(/^-?0/, ""));
      if (NAME.test(s)) return num(sh.get(s));
      try { return arith(sh, s); } catch { throw new ExpandErr("arithmetic syntax error"); }
    };
    const lit = (t) => {
      if (/^0[xX]/.test(t)) return BigInt(t);
      const b = /^([0-9]+)#([0-9a-zA-Z]+)$/.exec(t);
      if (b) return [...b[2]].reduce((a, ch) => a * BigInt(b[1]) + BigInt(parseInt(ch, 36)), 0n);
      if (/^0[0-9]+$/.test(t)) { if (!/^0[0-7]+$/.test(t)) throw new ExpandErr("arithmetic syntax error"); return BigInt("0o" + t.slice(1)); }
      return BigInt(t);
    };
    const set = (name, v) => { sh.assign(name, String(v)); return v; };
    const BIN = [["||"], ["&&"], ["|"], ["^"], ["&"], ["==", "!="], ["<", "<=", ">", ">="], ["<<", ">>"], ["+", "-"], ["*", "/", "%"]];
    const apply = (op, a, b) => {
      switch (op) {
        case "||": return a || b ? 1n : 0n; case "&&": return a && b ? 1n : 0n;
        case "|": return a | b; case "^": return a ^ b; case "&": return a & b;
        case "==": return a === b ? 1n : 0n; case "!=": return a !== b ? 1n : 0n;
        case "<": return a < b ? 1n : 0n; case "<=": return a <= b ? 1n : 0n; case ">": return a > b ? 1n : 0n; case ">=": return a >= b ? 1n : 0n;
        case "<<": return BigInt.asIntN(64, a << b); case ">>": return a >> b;
        case "+": return BigInt.asIntN(64, a + b); case "-": return BigInt.asIntN(64, a - b); case "*": return BigInt.asIntN(64, a * b);
        case "/": if (b === 0n) throw new ExpandErr("division by zero"); return a / b;
        case "%": if (b === 0n) throw new ExpandErr("division by zero"); return a % b;
        case "**": return a ** b;
      }
    };
    // (evaluating: false while skipping the side not taken of && || ?:)
    let live = true;
    const assignment = () => {
      const t = peek();
      if (t && NAME.test(t) && /^(=|\+=|-=|\*=|\/=|%=|<<=|>>=|&=|\^=|\|=)$/.test(toks[k + 1] ?? "")) {
        take(); const op = take(); const v = assignment();
        if (!live) return 0n;
        return set(t, op === "=" ? v : apply(op.slice(0, -1), num(sh.get(t)), v));
      }
      return ternary();
    };
    const ternary = () => {
      const c = binary(0);
      if (peek() !== "?") return c;
      take();
      const was = live;
      live = was && c !== 0n; const a = assignment();
      if (take() !== ":") throw new ExpandErr("arithmetic syntax error: expecting :");
      live = was && c === 0n; const b = ternary();
      live = was;
      return c !== 0n ? a : b;
    };
    const binary = (lvl) => {
      if (lvl === BIN.length) return power();
      let a = binary(lvl + 1);
      while (BIN[lvl].includes(peek())) {
        const op = take();
        if (op === "||" || op === "&&") {
          const was = live;
          live = was && (op === "||" ? a === 0n : a !== 0n);
          const b = binary(lvl + 1);
          live = was;
          a = op === "||" ? (a !== 0n || b !== 0n ? 1n : 0n) : a !== 0n && b !== 0n ? 1n : 0n;
          continue;
        }
        const b = binary(lvl + 1);
        a = live ? apply(op, a, b) : 0n;
      }
      return a;
    };
    const power = () => { const a = unary(); if (peek() === "**") { take(); const b = power(); return live ? apply("**", a, b) : 0n; } return a; };
    const unary = () => {
      const t = peek();
      if (t === "-") { take(); return -unary(); }
      if (t === "+") { take(); return unary(); }
      if (t === "!") { take(); return unary() === 0n ? 1n : 0n; }
      if (t === "~") { take(); return ~unary(); }
      if (t === "++" || t === "--") { take(); const n = take(); if (!NAME.test(n ?? "")) throw new ExpandErr("arithmetic syntax error"); const v = num(sh.get(n)) + (t === "++" ? 1n : -1n); return live ? set(n, v) : v; }
      return postfix();
    };
    const postfix = () => {
      const t = take();
      if (t === undefined) throw new ExpandErr("arithmetic syntax error");
      if (t === "(") { const v = assignment(); if (take() !== ")") throw new ExpandErr("arithmetic syntax error: missing )"); return v; }
      if (NAME.test(t)) {
        const v = num(sh.get(t));
        if (sh.opts.u && sh.get(t) === undefined && live) throw new ExpandErr(t + ": parameter not set");
        if (peek() === "++" || peek() === "--") { const op = take(); if (live) set(t, v + (op === "++" ? 1n : -1n)); }
        return v;
      }
      if (/^[0-9]/.test(t)) return lit(t);
      throw new ExpandErr("arithmetic syntax error");
    };
    if (!toks.length) return 0n;
    const v = assignment();
    if (k < toks.length) throw new ExpandErr("arithmetic syntax error");
    return v;
  }

  // ---------------------------------------------------------------- the shell's state
  // fds: shell fd -> { os: n } (an fd of this process: 0-2 as it got them, a file it opened) | { w: stream } | { r: reader }.
  class Reader {
    // A readable of a pipeline's stage (a PassThrough), read a byte at a time for read, as a whole for cat.
    constructor(stream) { this.s = stream; this.buf = []; this.ended = false; this.waiters = []; stream.on("data", (d) => { this.buf.push(Buffer.from(d)); this.wake(); }); stream.on("end", () => { this.ended = true; this.wake(); }); stream.on("error", () => { this.ended = true; this.wake(); }); }
    wake() { for (const w of this.waiters.splice(0)) w(); }
    async chunk() {
      while (!this.buf.length && !this.ended) await new Promise((r) => this.waiters.push(r));
      return this.buf.length ? this.buf.shift() : null;
    }
    unshift(b) { if (b.length) this.buf.unshift(b); }
  }
  class Shell {
    constructor() {
      this.vars = new Map(); this.exported = new Set(); this.readonly = new Set();
      this.funcs = new Map(); this.aliases = new Map();
      this.params = []; this.name = "sh";
      this.opts = { e: false, u: false, x: false, f: false, n: false, v: false, C: false, a: false, pipefail: false };
      this.cwd = process.cwd(); this.status = 0; this.lastBg = null;
      this.traps = new Map();
      this.fds = new Map([[0, { os: 0 }], [1, { os: 1 }], [2, { os: 2 }]]);
      this.locals = null; this.loops = 0; this.funcDepth = 0; this.noErrexit = 0;
      this.interactive = false; this.sub = false; this.jobs = null; this.line = 0;
      this.hash = new Map();
    }
    clone() {
      const c = Object.create(Shell.prototype);
      Object.assign(c, this);
      c.vars = new Map(this.vars); c.exported = new Set(this.exported); c.readonly = new Set(this.readonly);
      c.funcs = new Map(this.funcs); c.aliases = new Map(this.aliases); c.params = [...this.params];
      c.opts = { ...this.opts }; c.traps = new Map(); c.fds = new Map(this.fds); c.locals = null;
      c.sub = true; c.interactive = false; c.hash = new Map(this.hash);
      return c;
    }
    get(name) { return this.vars.get(name); }
    assign(name, value, opts = {}) {
      if (this.readonly.has(name)) throw new ExpandErr(name + ": is read only");
      this.vars.set(name, value);
      if (this.opts.a || opts.export) this.exported.add(name);
      if (name === "PATH") this.hash.clear();
    }
    unset(name) {
      if (this.readonly.has(name)) throw new ExpandErr(name + ": is read only");
      this.vars.delete(name); this.exported.delete(name);
      if (name === "PATH") this.hash.clear();
    }
    env(extra) {
      const e = {};
      for (const k of this.exported) { const v = this.vars.get(k); if (v !== undefined) e[k] = v; }
      if (extra) for (const [k, v] of extra) e[k] = v;
      return e;
    }
    flags() { return Object.entries(this.opts).filter(([k, v]) => v && k.length === 1).map(([k]) => k).join("") + (this.interactive ? "i" : ""); }
    get ifs() { const v = this.vars.get("IFS"); return v === undefined ? " \t\n" : v; }
    resolve(p) { return pathm.resolve(this.cwd, p); }
  }

  const SIGNALS = os.constants.signals;
  const SIGNAME = Object.fromEntries(Object.entries(SIGNALS).map(([k, v]) => [v, k]));

  // ---------------------------------------------------------------- output and input of builtins
  function fdOf(sh, n) { return sh.fds.get(n); }
  async function write(sh, n, data) {
    const f = fdOf(sh, n);
    if (!f) throw Object.assign(new Error("Bad file descriptor"), { code: "EBADF" });
    const b = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
    if (!b.length) return;
    if (f.os !== undefined) { let o = 0; while (o < b.length) { await fifoRoom(f.os); o += fs.writeSync(f.os, b, o, b.length - o); } return; }
    if (f.w) {
      if (f.w.destroyed || f.w.writableEnded) throw Object.assign(new Error("Broken pipe"), { code: "EPIPE" });
      if (!f.w.write(b)) await new Promise((r) => { const done = () => { f.w.off("drain", done); f.w.off("close", done); r(); }; f.w.on("drain", done); f.w.on("close", done); });
      return;
    }
    throw Object.assign(new Error("Bad file descriptor"), { code: "EBADF" });
  }
  // A FIFO (host-exec's fifo.js, on a pod's host): its open waits for the other end, its reads for bytes and its writes for
  // room without holding the shell, whose jobs run in this process (`echo x > fifo &` then `cat fifo`). Elsewhere
  // (plain node), and for anything else: what fs does.
  const hostApi = () => globalThis[Symbol.for("webpod.host")];
  const isFifo = (p) => { try { return fs.statSync(p).isFIFO(); } catch { return false; } };
  const OPEN_FLAGS = { r: 0, w: 0o1101, a: 0o2101 };
  async function openPath(path, flags, mode = 0o666) {
    const v = hostApi();
    if (!v?.openAsync || !isFifo(path)) return fs.openSync(path, flags, mode);
    return v.openAsync(path, typeof flags === "string" ? OPEN_FLAGS[flags] : flags, mode);
  }
  async function fifoBytes(fd) { const w = hostApi()?.whenReadable?.(fd); if (w) await w; }
  async function fifoRoom(fd) { const w = hostApi()?.whenWritable?.(fd); if (w) await w; }
  /** A builtin's reads: up to max bytes, null at the end. */
  async function readSome(sh, n, max = 65536) {
    const f = fdOf(sh, n);
    if (!f) throw Object.assign(new Error("Bad file descriptor"), { code: "EBADF" });
    if (f.os !== undefined) {
      const b = Buffer.alloc(max);
      let k;
      for (;;) { await fifoBytes(f.os); try { k = fs.readSync(f.os, b, 0, max, null); break; } catch (e) { if (e.code === "EAGAIN") { await new Promise((r) => setTimeout(r, 10)); continue; } if (e.code === "EOF") return null; throw e; } }
      return k > 0 ? b.subarray(0, k) : null;
    }
    if (f.r) return f.r.chunk();
    throw Object.assign(new Error("Bad file descriptor"), { code: "EBADF" });
  }
  /** A line for read (its newline included when there is one), a byte at a time from an fd (others' input stays). */
  async function readLine(sh, n, delim = "\n") {
    const f = fdOf(sh, n);
    const bytes = [];
    if (f && f.os !== undefined) {
      const b = Buffer.alloc(1);
      for (;;) {
        let k;
        await fifoBytes(f.os);
        try { k = fs.readSync(f.os, b, 0, 1, null); } catch (e) { if (e.code === "EAGAIN") { await new Promise((r) => setTimeout(r, 10)); continue; } throw e; }
        if (k <= 0) return bytes.length ? Buffer.from(bytes).toString() : null;
        bytes.push(b[0]);
        if (b[0] === delim.charCodeAt(0)) return Buffer.from(bytes).toString();
      }
    }
    if (f && f.r) {
      for (;;) {
        const c = await f.r.chunk();
        if (!c) return bytes.length ? Buffer.from(bytes).toString() : null;
        const at = c.indexOf(delim.charCodeAt(0));
        if (at < 0) { bytes.push(...c); continue; }
        bytes.push(...c.subarray(0, at + 1));
        f.r.unshift(c.subarray(at + 1));
        return Buffer.from(bytes).toString();
      }
    }
    throw Object.assign(new Error("Bad file descriptor"), { code: "EBADF" });
  }
  const errText = (e) => {
    const map = { ENOENT: "No such file or directory", EACCES: "Permission denied", EEXIST: "File exists", ENOTDIR: "Not a directory", EISDIR: "Is a directory", ENOTEMPTY: "Directory not empty", EROFS: "Read-only file system", EPERM: "Operation not permitted", EBADF: "Bad file descriptor", EINVAL: "Invalid argument", EXDEV: "Invalid cross-device link", ENOSPC: "No space left on device", ELOOP: "Symbolic link loop", ENAMETOOLONG: "File name too long", EPIPE: "Broken pipe", ENXIO: "No such device or address" };
    return map[e?.code] ?? String(e?.message ?? e);
  };
  const say = (sh, s) => write(sh, 1, s).catch(() => {});
  const complain = (sh, s) => write(sh, 2, s.endsWith("\n") ? s : s + "\n").catch(() => {});
  /** sh's messages: "sh: <where>: <what>", the line in a script as ash says it. */
  const msg = (sh, what) => complain(sh, sh.name + ": " + (!sh.interactive && sh.line ? "line " + sh.line + ": " : "") + what);

  // ---------------------------------------------------------------- expansion
  /** A word's parts evaluated: chunks { s, q } (q: no splitting, no globbing), { split } (an unquoted expansion's text), { at } ("$@"). */
  async function evalParts(sh, parts, inQuotes) {
    const out = [];
    for (const p of parts) {
      if (p.t === "lit") { out.push({ s: p.s, q: p.q || inQuotes, lit: !p.q && !inQuotes }); continue; }
      if (p.t === "tilde") {
        const home = p.user === "" ? sh.get("HOME") ?? "" : p.user === "root" ? "/root" : null;
        out.push(home === null ? { s: "~" + p.user, q: true } : { s: home, q: true });
        continue;
      }
      const q = p.q || inQuotes;
      if (p.t === "cmd") { out.push(q ? { s: await capture(sh, p.src), q: true } : { split: await capture(sh, p.src) }); continue; }
      if (p.t === "arith") {
        const e = (await evalParts(sh, parseParts(p.expr, { tilde: false }), true)).map((c) => c.s ?? "").join("");
        const v = String(arith(sh, e));
        out.push(q ? { s: v, q: true } : { split: v });
        continue;
      }
      out.push(...(await paramValue(sh, p, q)));
    }
    return out;
  }
  const isSet = (sh, name) => {
    if (/^[0-9]+$/.test(name)) return name === "0" || Number(name) <= sh.params.length;
    if (SPECIAL_PARAM.test(name)) return name === "!" ? sh.lastBg !== null : true;
    return sh.vars.has(name);
  };
  function scalar(sh, name) {
    switch (name) {
      case "#": return String(sh.params.length);
      case "?": return String(sh.status);
      case "-": return sh.flags();
      case "$": return String(sh.pid);
      case "!": return sh.lastBg === null ? "" : String(sh.lastBg);
      case "0": return sh.name;
      case "@": case "*": return sh.params.join(sh.ifs[0] ?? "");
    }
    if (/^[0-9]+$/.test(name)) return sh.params[Number(name) - 1];
    return sh.vars.get(name);
  }
  async function argChunks(sh, arg, q) {
    return evalParts(sh, parseParts(arg, { tilde: true }), q);
  }
  const chunksText = (cs) => cs.map((c) => (c.at ? c.at.join(" ") : c.s ?? c.split)).join("");
  async function argPattern(sh, arg, q) {
    const cs = await evalParts(sh, parseParts(arg, { tilde: true }), false);
    return cs.map((c) => (c.at ? c.at.join(" ") : c.q && !c.lit ? (c.s ?? "").replace(/[\\*?[\]]/g, "\\$&") : c.s ?? c.split)).join("");
  }
  async function paramValue(sh, p, q) {
    const name = p.name;
    const set = isSet(sh, name);
    if (p.len) {
      if (sh.opts.u && !set && name !== "@" && name !== "*") throw new ExpandErr(name + ": parameter not set");
      const v = name === "@" || name === "*" ? String(sh.params.length) : [...(scalar(sh, name) ?? "")].length.toString();
      return [q ? { s: v, q: true } : { split: v }];
    }
    const whole = () => {
      if (name === "@" || (name === "*" && !q)) return q ? [{ at: [...sh.params], q: true }] : [{ at: [...sh.params], q: false }];
      const v = scalar(sh, name);
      if (v === undefined && sh.opts.u && !(name === "@" || name === "*")) throw new ExpandErr(name + ": parameter not set");
      return [q ? { s: v ?? "", q: true } : { split: v ?? "" }];
    };
    const op = p.op;
    if (!op) return whole();
    const v = scalar(sh, name);
    const nul = !set || ((v ?? "") === "" && (name !== "@" && name !== "*" ? true : sh.params.length === 0));
    switch (op) {
      case ":-": case "-": return (op === ":-" ? nul : !set) ? argChunks(sh, p.arg, q) : whole();
      case ":+": case "+": return (op === ":+" ? nul : !set) ? [] : argChunks(sh, p.arg, q);
      case ":=": case "=": {
        if (!(op === ":=" ? nul : !set)) return whole();
        if (!NAME.test(name)) throw new ExpandErr(name + ": bad variable name");
        const val = chunksText(await argChunks(sh, p.arg, true));
        sh.assign(name, val);
        return [q ? { s: val, q: true } : { split: val }];
      }
      case ":?": case "?": {
        if (!(op === ":?" ? nul : !set)) return whole();
        const m = p.arg ? chunksText(await argChunks(sh, p.arg, true)) : "parameter not set";
        throw new ExpandErr(name + ": " + m, 2);
      }
      case ":": {
        const [off, len] = splitTop(p.arg);
        const s = [...(v ?? "")];
        let o = Number(arith(sh, chunksText(await argChunks(sh, off, true))));
        if (o < 0) o = Math.max(0, s.length + o);
        let r = s.slice(o);
        if (len !== null) { let l = Number(arith(sh, chunksText(await argChunks(sh, len, true)))); r = l < 0 ? s.slice(o, Math.max(o, s.length + l)) : r.slice(0, l); }
        const val = r.join("");
        return [q ? { s: val, q: true } : { split: val }];
      }
    }
    if (sh.opts.u && !set) throw new ExpandErr(name + ": parameter not set");
    const pat = await argPattern(sh, op.startsWith("/") ? p.arg.split(/(?<!\\)\//)[0] : p.arg, q);
    const each = (s) => {
      if (op === "#" || op === "##") {
        for (let k = op === "#" ? 0 : s.length; op === "#" ? k <= s.length : k >= 0; k += op === "#" ? 1 : -1) if (matchAll(pat, s.slice(0, k))) return s.slice(k);
        return s;
      }
      if (op === "%" || op === "%%") {
        for (let k = op === "%" ? s.length : 0; op === "%" ? k >= 0 : k <= s.length; k += op === "%" ? -1 : 1) if (matchAll(pat, s.slice(k))) return s.slice(0, k);
        return s;
      }
      return null;
    };
    if (op === "#" || op === "##" || op === "%" || op === "%%") {
      if (name === "@" || name === "*") { const vals = sh.params.map(each); return [name === "@" || !q ? { at: vals, q } : { s: vals.join(sh.ifs[0] ?? ""), q: true }]; }
      const val = each(v ?? "");
      return [q ? { s: val, q: true } : { split: val }];
    }
    // \${x/p/r}, //, /#, /%: ash's
    const slash = p.arg.search(/(?<!\\)\//);
    const rep = slash < 0 ? "" : chunksText(await argChunks(sh, p.arg.slice(slash + 1), true));
    const src = patternSource(pat, false);
    const re = new RegExp(op === "/#" ? "^(?:" + src + ")" : op === "/%" ? "(?:" + src + ")$" : src, op === "//" ? "g" : "");
    const val = pat === "" ? v ?? "" : (v ?? "").replace(re, () => rep);
    return [q ? { s: val, q: true } : { split: val }];
  }
  /** off:len of \${x:off:len} (the first : outside parentheses). */
  function splitTop(s) {
    let d = 0;
    for (let i = 0; i < s.length; i++) { if (s[i] === "(") d++; else if (s[i] === ")") d--; else if (s[i] === ":" && d === 0) return [s.slice(0, i), s.slice(i + 1)]; }
    return [s, null];
  }

  /** Fields of chunks: field splitting on IFS, then pathname expansion. */
  function fieldsOf(sh, chunks, glob_) {
    const ifs = sh.ifs, ws = (c) => (c === " " || c === "\t" || c === "\n") && ifs.includes(c);
    const fields = [];
    let cur = null, wsBreak = false;
    const start = () => (cur ??= { s: "", p: "", g: false });
    const push = () => { if (cur) fields.push(cur); cur = null; };
    const addQ = (s) => { start(); cur.s += s; cur.p += s.replace(/[\\*?[\]]/g, "\\$&"); wsBreak = false; };
    const addL = (s) => { start(); cur.s += s; cur.p += s; if (/[*?[]/.test(s)) cur.g = true; wsBreak = false; };
    const addS = (s) => {
      for (const c of s) {
        if (ifs.includes(c)) {
          if (ws(c)) { if (cur) { push(); wsBreak = true; } continue; }
          if (!wsBreak) { start(); push(); }
          wsBreak = false;
          continue;
        }
        addL(c);
      }
    };
    for (const c of chunks) {
      if (c.at) {
        if (c.q) {
          c.at.forEach((v, k) => { if (k > 0) { push(); } addQ(v); });
          if (!c.at.length && !cur) cur = cur ?? null;
          continue;
        }
        c.at.forEach((v, k) => { if (k > 0 && cur) { push(); wsBreak = true; } addS(v); });
        continue;
      }
      if (c.split !== undefined) addS(c.split);
      else if (c.q) addQ(c.s);
      else addL(c.s);
    }
    push();
    const out = [];
    for (const f of fields) {
      if (glob_ && f.g && !sh.opts.f) { const m = glob(f.p, sh.cwd); if (m) { out.push(...m); continue; } }
      out.push(f.s);
    }
    return out;
  }
  async function expandWords(sh, words) {
    const out = [];
    for (const w of words) out.push(...fieldsOf(sh, await evalParts(sh, parseParts(w), false), true));
    return out;
  }
  /** One string: no splitting or globbing (an assignment's value, a redirection's file, a case's word). */
  async function expandOne(sh, w, opts = {}) {
    const cs = await evalParts(sh, parseParts(w, opts), false);
    return cs.map((c) => (c.at ? c.at.join(" ") : c.s ?? c.split)).join("");
  }
  async function expandPattern(sh, w) {
    const cs = await evalParts(sh, parseParts(w), false);
    return cs.map((c) => (c.at ? c.at.join(" ") : c.q ? (c.s ?? "").replace(/[\\*?[\]]/g, "\\$&") : c.s ?? c.split)).join("");
  }
  /** A here document's body: $, \` and \\ (no quotes) when its delimiter was not quoted. */
  async function expandHere(sh, body) {
    const parts = [];
    let i = 0;
    const lit = (s) => { const l = parts[parts.length - 1]; if (l && l.t === "lit") l.s += s; else parts.push({ t: "lit", s, q: true }); };
    while (i < body.length) {
      const c = body[i];
      if (c === "\\" && (body[i + 1] === "$" || body[i + 1] === "`" || body[i + 1] === "\\")) { lit(body[i + 1]); i += 2; continue; }
      if (c === "\\" && body[i + 1] === "\n") { i += 2; continue; }
      if (c === "$") { i = dollarPart(body, i, parts, true); continue; }
      if (c === "`") { i = backquotePart(body, i + 1, parts, true); continue; }
      lit(c); i++;
    }
    return (await evalParts(sh, parts, true)).map((c) => (c.at ? c.at.join(" ") : c.s ?? c.split)).join("");
  }

  // ---------------------------------------------------------------- redirections
  /** Applies redirections to sh.fds; returns an undo (the fds as they were, the files to close). */
  async function redirect(sh, redirs) {
    const saved = new Map(), opened = [];
    const keep = (n) => { if (!saved.has(n)) saved.set(n, sh.fds.get(n)); };
    try {
      for (const r of redirs) {
        const op = r.op;
        const fd = r.fd ?? (op[0] === "<" ? 0 : 1);
        if (op === "<<" || op === "<<-") {
          const body = r.here.quoted ? r.here.body ?? "" : await expandHere(sh, r.here.body ?? "");
          const p = new PassThrough();
          p.end(body);
          keep(fd); sh.fds.set(fd, { r: new Reader(p) });
          continue;
        }
        const target = await expandOne(sh, r.word);
        if (op === ">&" || op === "<&") {
          if (target === "-") { keep(fd); sh.fds.delete(fd); continue; }
          if (/^[0-9]+$/.test(target)) {
            const src = sh.fds.get(Number(target));
            if (!src) throw new ExpandErr(target + ": Bad file descriptor", 1);
            keep(fd); sh.fds.set(fd, src); continue;
          }
          if (op === "<&") throw new ExpandErr(target + ": Bad file descriptor", 1);
        }
        const path = sh.resolve(target);
        let flags;
        if (op === "<") flags = "r";
        else if (op === "<>") flags = fs.constants.O_RDWR | fs.constants.O_CREAT;
        else if (op === ">>") flags = "a";
        else flags = "w";
        if (op === ">" && sh.opts.C && exists(path) && !isDevice(path)) throw new ExpandErr("can't create " + target + ": File exists", 1);
        let f;
        try { f = await openPath(path, flags); }
        catch (e) { throw new ExpandErr("can't " + (op === "<" ? "open " : "create ") + target + ": " + errText(e), 1); }
        opened.push(f);
        keep(fd); sh.fds.set(fd, { os: f });
      }
    } catch (e) {
      undo(sh, saved, opened);
      throw e;
    }
    return () => undo(sh, saved, opened);
  }
  const isDevice = (p) => { try { const s = fs.statSync(p); return s.isCharacterDevice(); } catch { return false; } };
  function undo(sh, saved, opened) {
    for (const [n, f] of saved) { if (f) sh.fds.set(n, f); else sh.fds.delete(n); }
    for (const f of opened) try { fs.closeSync(f); } catch {}
  }

  // ---------------------------------------------------------------- running
  async function runList(sh, list) {
    for (const it of list.items) {
      if (it.bg) { background(sh, it.node); sh.status = 0; continue; }
      await runAndOr(sh, it.node);
    }
    return sh.status;
  }
  async function runAndOr(sh, n) {
    // (the commands of && and || but the last: set -e does not end the shell for them)
    let status;
    if (n.rest.length) { sh.noErrexit++; try { status = await runPipe(sh, n.first); } finally { sh.noErrexit--; } }
    else status = await runPipe(sh, n.first);
    for (let i = 0; i < n.rest.length; i++) {
      const [op, p] = n.rest[i];
      if ((op === "&&") !== (status === 0)) continue;
      const last = i === n.rest.length - 1;
      if (!last) { sh.noErrexit++; try { status = await runPipe(sh, p); } finally { sh.noErrexit--; } }
      else status = await runPipe(sh, p);
    }
    sh.status = status;
    if (status !== 0 && sh.opts.e && !sh.noErrexit && !n.rest.length) throw new ShellExit(status);
    if (status !== 0 && sh.opts.e && !sh.noErrexit && n.rest.length && n.rest[n.rest.length - 1][0] === "&&" ? false : false) throw new ShellExit(status);
    return status;
  }
  async function runPipe(sh, p) {
    let status;
    if (p.bang) sh.noErrexit++;
    try {
      const run = () => (p.cmds.length === 1 ? runCommand(sh, p.cmds[0]) : pipeline(sh, p.cmds));
      status = jobControl(sh) && !sh.job ? await foreground(sh, run) : await run();
    } finally { if (p.bang) sh.noErrexit--; }
    if (p.bang) status = status === 0 ? 1 : 0;
    sh.status = status;
    return status;
  }
  /** Stages at once, each its own state (a subshell's, as ash's forks), joined by streams. */
  async function pipeline(sh, cmds) {
    const links = cmds.slice(1).map(() => new PassThrough({ highWaterMark: 65536 }));
    const runs = cmds.map((c, k) => {
      const st = sh.clone();
      st.inPipeline = true;
      if (k > 0) st.fds.set(0, { r: new Reader(links[k - 1]), link: links[k - 1] });
      if (k < cmds.length - 1) st.fds.set(1, { w: links[k] });
      return (async () => {
        let s;
        try { s = await runCommand(st, c); }
        catch (e) { s = e instanceof ShellExit ? e.code : e instanceof ExpandErr ? (await msg(st, e.message), e.code) : (await msg(st, String(e?.message ?? e)), 2); }
        finally {
          // (its output ends: the next stage sees the end; its input goes: the stage before it is told, as by SIGPIPE)
          if (k < cmds.length - 1) links[k].end();
          if (k > 0) { links[k - 1].resume(); links[k - 1].destroy(); }
        }
        return s;
      })();
    });
    const all = await Promise.all(runs);
    return sh.opts.pipefail ? all.reduce((a, s) => (s !== 0 ? s : a), 0) : all[all.length - 1];
  }

  async function runCommand(sh, c) {
    switch (c.k) {
      case "simple": return simple(sh, c);
      case "func": sh.funcs.set(c.name, c.body); return 0;
      default: {
        const done = await redirect(sh, c.redirs ?? []).catch(async (e) => { if (e instanceof ExpandErr) { await msg(sh, e.message); return null; } throw e; });
        if (!done) return 1;
        try { return await compound(sh, c); } finally { done(); }
      }
    }
  }
  async function compound(sh, c) {
    switch (c.k) {
      case "brace": return runList(sh, c.body);
      case "sub": return subshell(sh, (st) => runList(st, c.body));
      case "if": {
        for (const [cond, body] of c.arms) {
          sh.noErrexit++;
          let s;
          try { s = await runList(sh, cond); } finally { sh.noErrexit--; }
          if (s === 0) return runList(sh, body);
        }
        if (c.else) return runList(sh, c.else);
        sh.status = 0;
        return 0;
      }
      case "while": case "until": {
        let status = 0;
        sh.loops++;
        try {
          for (;;) {
            sh.noErrexit++;
            let s;
            try { s = await runList(sh, c.cond); } finally { sh.noErrexit--; }
            if ((s === 0) !== (c.k === "while")) break;
            try { status = await runList(sh, c.body); }
            catch (e) { if (!(e instanceof LoopCtl)) throw e; if (e.n > 1) { e.n--; throw e; } if (e.kind === "break") break; }
          }
        } finally { sh.loops--; }
        sh.status = status;
        return status;
      }
      case "for": {
        const items = c.words === null ? [...sh.params] : await expandWords(sh, c.words);
        let status = 0;
        sh.loops++;
        try {
          for (const v of items) {
            sh.assign(c.name, v);
            try { status = await runList(sh, c.body); }
            catch (e) { if (!(e instanceof LoopCtl)) throw e; if (e.n > 1) { e.n--; throw e; } if (e.kind === "break") break; }
          }
        } finally { sh.loops--; }
        sh.status = status;
        return status;
      }
      case "case": {
        const w = await expandOne(sh, c.word);
        for (const arm of c.arms) {
          for (const p of arm.pats) {
            if (matchAll(await expandPattern(sh, p), w)) return runList(sh, arm.body);
          }
        }
        sh.status = 0;
        return 0;
      }
    }
    throw new Error("unknown command " + c.k);
  }
  /** A subshell: a copy of the state; its exit is its own. */
  async function subshell(sh, f) {
    const st = sh.clone();
    try { return await f(st); }
    catch (e) {
      if (e instanceof ShellExit) { await runExitTrap(st); return e.code; }
      if (e instanceof LoopCtl || e instanceof ReturnCtl) return st.status;
      if (e instanceof ExpandErr) { await msg(st, e.message); return e.code; }
      throw e;
    }
  }
  /** $( ): its output, without the newlines at the end. */
  async function capture(sh, src) {
    const ast = new Parser(src).program();
    const p = new PassThrough();
    const chunks = [];
    p.on("data", (d) => chunks.push(Buffer.from(d)));
    const status = await subshell(sh, async (st) => { st.fds.set(1, { w: p }); return runList(st, ast); });
    p.end();
    await new Promise((r) => (p.readableEnded ? r() : p.on("end", r)));
    sh.status = status;
    sh.lastCapture = status;
    return Buffer.concat(chunks).toString().replace(/\n+$/, "");
  }

  async function simple(sh, c) {
    sh.line = c.line || sh.line;
    sh.lastCapture = null;
    let argv;
    try { argv = await expandWords(sh, c.words); }
    catch (e) { if (e instanceof ExpandErr) { await msg(sh, e.message); if (!sh.interactive) throw new ShellExit(e.code); return e.code; } throw e; }
    // (an alias's words: the first word's, interactive shells)
    if (argv.length && sh.aliases.has(argv[0]) && c.words.length && c.words[0] === argv[0]) {
      const a = new Parser(sh.aliases.get(argv[0]) + " " + c.words.slice(1).join(" ") + "\n").program();
      return runList(sh, a);
    }
    const assigns = [];
    try { for (const [k, w] of c.assigns) assigns.push([k, await expandOne(sh, w, { assign: true })]); }
    catch (e) { if (e instanceof ExpandErr) { await msg(sh, e.message); if (!sh.interactive) throw new ShellExit(e.code); return e.code; } throw e; }
    if (sh.opts.x && (argv.length || assigns.length)) await complain(sh, (sh.vars.get("PS4") ?? "+ ") + [...assigns.map(([k, v]) => k + "=" + quoteX(v)), ...argv.map(quoteX)].join(" "));
    if (!argv.length) {
      const done = await redirect(sh, c.redirs).catch(async (e) => { if (e instanceof ExpandErr) { await msg(sh, e.message); return null; } throw e; });
      if (!done) return 1;
      done();
      try { for (const [k, v] of assigns) sh.assign(k, v); }
      catch (e) { if (e instanceof ExpandErr) { await msg(sh, e.message); if (!sh.interactive) throw new ShellExit(e.code); return e.code; } throw e; }
      return sh.lastCapture ?? 0;
    }
    const name = argv[0];
    const special = SPECIAL_BUILTINS.has(name);
    const fn = !special && sh.funcs.get(name);
    const builtin = special || (!fn && BUILTINS[name]);
    const done = await redirect(sh, c.redirs).catch(async (e) => { if (e instanceof ExpandErr) { await msg(sh, e.message); return null; } throw e; });
    if (!done) { if (special && !sh.interactive) throw new ShellExit(1); return 1; }
    try {
      if (special) {
        // (a special builtin's assignments stay)
        for (const [k, v] of assigns) sh.assign(k, v);
        return await BUILTINS[name](sh, argv);
      }
      if (fn) return await callFunction(sh, fn, argv, assigns);
      if (builtin) {
        const saved = assigns.map(([k]) => [k, sh.vars.get(k), sh.exported.has(k)]);
        for (const [k, v] of assigns) sh.assign(k, v, { export: true });
        try {
          const r = await builtin(sh, argv);
          return r === DEFER ? await external(sh, argv, []) : r;
        } finally {
          for (const [k, v, x] of saved) { if (v === undefined) sh.vars.delete(k); else sh.vars.set(k, v); if (!x) sh.exported.delete(k); }
        }
      }
      return await external(sh, argv, assigns);
    } catch (e) {
      if (e instanceof ExpandErr) { await msg(sh, e.message); if (special && !sh.interactive) throw new ShellExit(e.code); return e.code; }
      throw e;
    } finally {
      // (exec without a command: its redirections are the shell's from now on)
      if (sh.keepRedirs) sh.keepRedirs = false;
      else done();
    }
  }
  const quoteX = (v) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(v) ? v : "'" + v.replace(/'/g, "'\\''") + "'");

  async function callFunction(sh, body, argv, assigns) {
    const saved = { params: sh.params, locals: sh.locals };
    const env = assigns.map(([k]) => [k, sh.vars.get(k), sh.exported.has(k)]);
    for (const [k, v] of assigns) sh.assign(k, v, { export: true });
    sh.params = argv.slice(1);
    sh.locals = new Map();
    sh.funcDepth++;
    try { return await runCommand(sh, body); }
    catch (e) { if (e instanceof ReturnCtl) { sh.status = e.code; return e.code; } throw e; }
    finally {
      sh.funcDepth--;
      for (const [k, [v, x]] of sh.locals) { if (v === undefined) sh.vars.delete(k); else sh.vars.set(k, v); if (x) sh.exported.add(k); else sh.exported.delete(k); }
      sh.params = saved.params; sh.locals = saved.locals;
      for (const [k, v, x] of env) { if (v === undefined) sh.vars.delete(k); else sh.vars.set(k, v); if (!x) sh.exported.delete(k); }
    }
  }

  // ---------------------------------------------------------------- programs
  /** A program on PATH (or with a /): its path, or null. */
  function lookPath(sh, name) {
    if (name.includes("/")) return exists(sh.resolve(name)) ? sh.resolve(name) : null;
    if (sh.hash.has(name)) return sh.hash.get(name);
    for (const d of (sh.get("PATH") ?? "/usr/local/bin:/usr/bin:/bin").split(":")) {
      const p = pathm.resolve(sh.cwd, d || ".", name);
      try { const st = fs.statSync(p); if (st.isFile()) { sh.hash.set(name, p); return p; } } catch {}
    }
    return null;
  }
  /** Runs a program: stdio the shell's fds 0-2 (this process's own, a file, or a pipe this side feeds or drains). */
  function external(sh, argv, assigns, opts = {}) {
    return new Promise((resolve) => {
      const io = [0, 1, 2].map((n) => sh.fds.get(n));
      const stdio = io.map((f) => (f === undefined ? "ignore" : f.os !== undefined ? f.os : "pipe"));
      let child;
      const env = sh.env(assigns);
      const fail = (e) => {
        const nf = e && ["ENOENT", "ENOTDIR", "ELOOP", "ENAMETOOLONG"].includes(e.code);
        void msg(sh, argv[0] + ": " + (nf ? "not found" : errText(e))).then(() => resolve(nf ? 127 : 126));
      };
      if (!argv[0]) return fail(Object.assign(new Error(""), { code: "ENOENT" }));
      // (a job's: in its process group, the first of them its leader, the terminal's foreground while the job is)
      const job = sh.job;
      const spawn = () => cp.spawn(argv[0], argv.slice(1), { cwd: sh.cwd, env, stdio, argv0: argv[0], ...(opts.detached ? { detached: true } : {}), ...(job ? { [PGROUP]: job.pgid ?? 0 } : {}) });
      try { child = job && hostApi()?.inGroup ? hostApi().inGroup(job.pgid ?? 0, spawn) : spawn(); }
      catch (e) { return fail(e); }
      let failed = false;
      child.on("error", (e) => { if (child.pid === undefined && !failed) { failed = true; fail(e); } });
      if (child.pid === undefined) return;
      sh.lastChild = child;
      if (job) {
        if (job.pgid === null) { job.pgid = child.pid; if (job.fg) hostApi().tty.setForeground(job.pgid); }
        watch(job, child);
      }
      opts.started?.(child);
      if (io[0]?.r) {
        // (what this side has of its input: the reader's buffer, then the rest of the link)
        const r = io[0].r;
        child.stdin.on("error", () => {});
        void (async () => {
          for (let c; (c = await r.chunk()) !== null; ) {
            if (child.stdin.destroyed) break;
            if (!child.stdin.write(c)) await new Promise((res) => { child.stdin.once("drain", res); child.stdin.once("close", res); });
          }
          child.stdin.end();
        })();
      }
      for (const k of [1, 2]) {
        if (!io[k]?.w) continue;
        const w = io[k].w;
        child.stdio[k].on("data", (d) => { if (!w.destroyed && !w.writableEnded && !w.write(d)) { child.stdio[k].pause(); w.once("drain", () => child.stdio[k].resume()); } });
        w.on("close", () => { if (child.exitCode === null && child.signalCode === null) { child.stdio[k].destroy(); try { child.kill("SIGPIPE"); } catch {} } });
      }
      child.on("close", (code, sig) => {
        if (sig) {
          const n = SIGNALS[sig] ?? 0;
          // (^C of a job: the shell's own group did not get it)
          if (sig === "SIGINT" && job?.fg) interrupted = true;
          if (sig !== "SIGINT" && sig !== "SIGPIPE" && !opts.quiet) void complain(sh, SIGTEXT[sig] ?? sig);
          resolve(128 + n);
        } else resolve(code ?? 0);
      });
    });
  }
  const SIGTEXT = { SIGHUP: "Hangup", SIGQUIT: "Quit", SIGILL: "Illegal instruction", SIGABRT: "Aborted", SIGFPE: "Floating point exception", SIGKILL: "Killed", SIGSEGV: "Segmentation fault", SIGTERM: "Terminated", SIGUSR1: "User defined signal 1", SIGUSR2: "User defined signal 2", SIGALRM: "Alarm clock", SIGBUS: "Bus error" };

  // ---------------------------------------------------------------- jobs
  // Job control (an interactive shell on a host terminal: docs/design/host-terminal.md, 3.5): each foreground pipeline
  // a job, its programs in a process group of its own, the terminal's foreground while it runs; ^Z stops it (its
  // programs' SIGTSTP) and the shell goes on with 128 + the signal, the job Stopped in the table, for fg and bg.
  const PGROUP = Symbol.for("webpod.pgroup");
  const jobControl = (sh) => sh.interactive && !sh.sub && !!hostApi()?.tty && !!process.stdin.isTTY;
  const setForeground = (pgid) => { try { hostApi()?.tty?.setForeground(pgid); } catch {} };
  // A child of the job: its stop and continuation (the host's handle's, which node has not)
  function watch(job, child) {
    const h = child._handle;
    if (!h) return;
    h.onwebpodstop = (sig) => {
      job.stopped = true;
      if (!job.fg) return;
      job.fg = false;
      const jobs = (job.sh.jobs ??= { next: 1, list: new Map() });
      if (job.id === null) { job.id = jobs.next++; jobs.list.set(job.id, job); }
      process.stderr.write("\n[" + job.id + "]+  Stopped  " + job.text + "\n");
      job.wake?.(128 + (SIGNALS[sig] ?? 20));
    };
    h.onwebpodcont = () => { job.stopped = false; };
  }
  /** Runs a foreground pipeline as a job: its status, or 128 + the signal that stopped it. */
  async function foreground(sh, run) {
    const job = { id: null, sh, text: sh.lineText ?? "", pgid: null, fg: true, stopped: false, done: false, status: 0, pid: null, child: null, wake: null };
    sh.job = job;
    try {
      job.promise = run().then((s) => { job.done = true; job.status = s; return s; });
      // (a stopped job's error comes in fg's wait, if at all)
      job.promise.catch(() => {});
      return await waitJob(job);
    } finally { if (sh.job === job) sh.job = null; }
  }
  /** Until the job ends or stops; the shell has the terminal again then. */
  async function waitJob(job) {
    try { return await new Promise((resolve, reject) => { job.wake = resolve; job.promise.then(resolve, reject); }); }
    finally { job.wake = null; if (job.pgid !== null) setForeground(0); }
  }
  function background(sh, node) {
    const jobs = (sh.jobs ??= { next: 1, list: new Map() });
    const id = jobs.next++;
    const st = sh.clone();
    // (its input: none, as a non-interactive shell's background command; ash: /dev/null)
    if (!sh.interactive && st.fds.get(0)?.os === 0) st.fds.set(0, undefined);
    const job = { id, sh, text: sh.lineText ?? showNode(node), done: false, status: 0, pid: null, child: null, pgid: null, fg: false, stopped: false, wake: null };
    const single = node.rest.length === 0 && node.first.cmds.length === 1 && node.first.cmds[0].k === "simple" && !node.first.bang;
    job.promise = (async () => {
      try {
        if (single) {
          const c = node.first.cmds[0];
          const words = await expandWords(st, c.words);
          if (words.length && !SPECIAL_BUILTINS.has(words[0]) && !st.funcs.has(words[0]) && !BUILTINS[words[0]]) {
            const assigns = [];
            for (const [k, w] of c.assigns) assigns.push([k, await expandOne(st, w, { assign: true })]);
            const done = await redirect(st, c.redirs);
            try { return await external(st, words, assigns, { detached: true, started: (ch) => { job.pid = ch.pid; job.child = ch; if (jobControl(sh)) { job.pgid = ch.pid; watch(job, ch); } } }); } finally { done(); }
          }
        }
        return await runAndOr(st, node);
      } catch (e) { return e instanceof ShellExit ? e.code : 2; }
    })().then((s) => { job.done = true; job.status = s; return s; });
    if (job.pid === null) job.pid = sh.pid * 1000 + id;
    sh.lastBg = job.pid;
    jobs.list.set(id, job);
    if (sh.interactive) void complain(sh, "[" + id + "] " + job.pid);
    // (the pid, once the program started: $! of what came right after it waits a moment for it)
    setImmediate(() => { if (job.child) sh.lastBg = job.pid = job.child.pid; });
    return job;
  }
  function showNode(n) { return n.k === "andor" ? "job" : ""; }

  // ---------------------------------------------------------------- builtins
  // (a builtin may say DEFER: an option it has not got, which the program of that name, if there is one, may have)
  const DEFER = Symbol("defer");
  const SPECIAL_BUILTINS = new Set([":", ".", "break", "continue", "eval", "exec", "exit", "export", "readonly", "return", "set", "shift", "times", "trap", "unset", "source"]);
  const BUILTINS = Object.create(null);
  const B = (names, f) => { for (const n of names.split(" ")) BUILTINS[n] = f; };
  const usage = async (sh, name, text) => { await msg(sh, name + ": " + text); return 2; };

  B(": true", async () => 0);
  B("false", async () => 1);
  B("exit", async (sh, a) => {
    if (a[1] !== undefined && !/^-?[0-9]+$/.test(a[1])) { await msg(sh, "exit: Illegal number: " + a[1]); throw new ShellExit(2); }
    throw new ShellExit(a[1] === undefined ? sh.status : Number(BigInt(a[1]) & 255n));
  });
  B("return", async (sh, a) => {
    if (!sh.funcDepth && !sh.sourcing) { await msg(sh, "return: not in a function"); return 1; }
    throw new ReturnCtl(a[1] === undefined ? sh.status : Number(BigInt(a[1]) & 255n));
  });
  B("break continue", async (sh, a) => {
    const n = a[1] === undefined ? 1 : Number(a[1]);
    if (!Number.isInteger(n) || n < 1) { await msg(sh, a[0] + ": Illegal number: " + a[1]); return 1; }
    if (!sh.loops) return 0;
    throw new LoopCtl(a[0], Math.min(n, sh.loops));
  });
  B("cd chdir", async (sh, a) => {
    let args = a.slice(1);
    let physical = false;
    while (args[0] === "-P" || args[0] === "-L") { physical = args[0] === "-P"; args = args.slice(1); }
    if (args[0] === "--") args = args.slice(1);
    let dest = args[0], print = false;
    if (dest === undefined) { dest = sh.get("HOME"); if (!dest) { await msg(sh, "cd: HOME not set"); return 1; } }
    else if (dest === "-") { dest = sh.get("OLDPWD") ?? sh.cwd; print = true; }
    let to = null;
    if (!dest.startsWith("/") && !dest.startsWith(".") && sh.get("CDPATH")) {
      for (const d of sh.get("CDPATH").split(":")) { const p = pathm.resolve(sh.cwd, d || ".", dest); if (isDir(p)) { to = p; print = print || !!d; break; } }
    }
    to ??= pathm.resolve(sh.cwd, dest);
    if (physical) try { to = fs.realpathSync(to); } catch {}
    let st;
    try { st = fs.statSync(to); } catch (e) { await msg(sh, "cd: can't cd to " + dest + ": " + errText(e)); return 2; }
    if (!st.isDirectory()) { await msg(sh, "cd: can't cd to " + dest + ": Not a directory"); return 2; }
    sh.assign("OLDPWD", sh.cwd, { export: true });
    sh.cwd = to;
    sh.assign("PWD", to, { export: true });
    if (print) await say(sh, to + "\n");
    return 0;
  });
  B("pwd", async (sh, a) => { let p = sh.cwd; if (a.includes("-P")) try { p = fs.realpathSync(p); } catch {} await say(sh, p + "\n"); return 0; });
  B("echo", async (sh, a) => {
    // busybox ash's echo: -n, -e, -E; \ escapes with -e
    let i = 1, nl = true, esc = false;
    for (; i < a.length && /^-[neE]+$/.test(a[i]); i++) { for (const c of a[i].slice(1)) { if (c === "n") nl = false; else if (c === "e") esc = true; else esc = false; } }
    let s = a.slice(i).join(" ");
    if (esc) { const r = escapes(s, true); s = r.s; if (r.stop) nl = false; }
    await write(sh, 1, s + (nl ? "\n" : "")).catch(async (e) => { if (e.code !== "EPIPE") await msg(sh, "echo: write error: " + errText(e)); });
    return 0;
  });
  /** echo -e's and printf's escapes: \c stops. */
  function escapes(s, echo) {
    let out = "", stop = false;
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c !== "\\" || i + 1 >= s.length) { out += c; continue; }
      const d = s[++i];
      const map = { a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\" };
      if (map[d] !== undefined) out += map[d];
      else if (d === "c") { stop = true; break; }
      else if (/[0-7]/.test(d)) { let j = i + (d === "0" && echo ? 1 : 0), v = ""; while (v.length < 3 && /[0-7]/.test(s[j] ?? "")) v += s[j++]; out += String.fromCharCode(parseInt(v || "0", 8)); i = j - 1; }
      else if (d === "x") { let j = i + 1, v = ""; while (v.length < 2 && /[0-9a-fA-F]/.test(s[j] ?? "")) v += s[j++]; if (v) { out += String.fromCharCode(parseInt(v, 16)); i = j - 1; } else out += "\\x"; }
      else out += "\\" + d;
    }
    return { s: out, stop };
  }
  B("printf", async (sh, a) => {
    if (a.length < 2) return usage(sh, "printf", "usage: printf format [arg ...]");
    const fmt = a[1];
    let args = a.slice(2), out = "", status = 0, first = true;
    const num = (v, int) => {
      if (v === undefined || v === "") return 0;
      if (/^['"]/.test(v)) return v.codePointAt(1) ?? 0;
      const n = int ? Number(BigInt.asIntN(64, BigInt(/^[-+]?(0[xX][0-9a-fA-F]+|0[0-7]*|[0-9]+)$/.test(v) ? (v.replace(/^\+/, "").startsWith("0") && /^-?0[0-7]+$/.test(v) ? (v.startsWith("-") ? "-0o" + v.slice(2) : "0o" + v.slice(1)) : v.replace(/^\+/, "")) : (status = 1, void msg(sh, "printf: invalid number '" + v + "'"), "0")))) : Number(v);
      return Number.isNaN(n) ? (status = 1, 0) : n;
    };
    do {
      for (let i = 0; i < fmt.length; i++) {
        const c = fmt[i];
        if (c === "\\") { const r = escapes(fmt.slice(i, i + 5), false); const e = escapeAt(fmt, i); out += e.s; i = e.end - 1; if (e.stop) { await say(sh, out); return status; } continue; }
        if (c !== "%") { out += c; continue; }
        const m = /^%([-+ #0]*)(\*|[0-9]+)?(?:\.(\*|[0-9]*))?([diouxXcsbfeEgGaA%])/.exec(fmt.slice(i));
        if (!m) { out += c; continue; }
        i += m[0].length - 1;
        if (m[4] === "%") { out += "%"; continue; }
        let width = m[2] === "*" ? num(args.shift(), true) : m[2] ? Number(m[2]) : 0;
        let prec = m[3] === "*" ? num(args.shift(), true) : m[3] !== undefined ? Number(m[3] || 0) : null;
        const flags = m[1], arg = args.shift();
        let s;
        switch (m[4]) {
          case "s": s = arg ?? ""; if (prec !== null) s = s.slice(0, prec); break;
          case "b": { const r = escapes(arg ?? "", false); s = r.s; if (r.stop) { out += s; await say(sh, out); return status; } break; }
          case "c": s = (arg ?? "").slice(0, 1); break;
          case "d": case "i": { const n = num(arg, true); s = Math.abs(n).toString(); if (prec !== null) s = s.padStart(prec, "0"); s = (n < 0 ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "") + s; break; }
          case "u": s = String(num(arg, true) >>> 0); break;
          case "o": s = (num(arg, true) >>> 0).toString(8); if (flags.includes("#") && s[0] !== "0") s = "0" + s; break;
          case "x": case "X": s = (num(arg, true) >>> 0).toString(16); if (m[4] === "X") s = s.toUpperCase(); if (prec !== null) s = s.padStart(prec, "0"); if (flags.includes("#") && num(arg, true)) s = (m[4] === "X" ? "0X" : "0x") + s; break;
          case "f": case "F": s = num(arg, false).toFixed(prec ?? 6); if (flags.includes("+") && !s.startsWith("-")) s = "+" + s; break;
          case "e": case "E": s = num(arg, false).toExponential(prec ?? 6).replace(/e([+-])(\d)$/, "e$10$2"); if (m[4] === "E") s = s.toUpperCase(); break;
          case "g": case "G": { const n = num(arg, false); s = String(Number(n.toPrecision(prec || 6))); break; }
          default: s = arg ?? "";
        }
        if (width < 0) { width = -width; s = s.padEnd(width); }
        else if (flags.includes("-")) s = s.padEnd(width);
        else if (flags.includes("0") && /[dixXofeEgG]/.test(m[4]) && prec === null) { const sign = /^[-+ ]/.test(s) ? s[0] : ""; s = sign + s.slice(sign.length).padStart(width - sign.length, "0"); }
        else s = s.padStart(width);
        out += s;
      }
      first = false;
    } while (args.length && /%[^%]/.test(fmt));
    await write(sh, 1, out).catch(() => {});
    return status;
  });
  function escapeAt(fmt, i) {
    const d = fmt[i + 1];
    const map = { a: "\x07", b: "\b", e: "\x1b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", "\\": "\\", '"': '"', "'": "'" };
    if (d === undefined) return { s: "\\", end: i + 1 };
    if (map[d] !== undefined) return { s: map[d], end: i + 2 };
    if (d === "c") return { s: "", end: i + 2, stop: true };
    if (/[0-7]/.test(d)) { let j = i + 1, v = ""; while (v.length < 3 && /[0-7]/.test(fmt[j] ?? "")) v += fmt[j++]; return { s: String.fromCharCode(parseInt(v, 8)), end: j }; }
    if (d === "x") { let j = i + 2, v = ""; while (v.length < 2 && /[0-9a-fA-F]/.test(fmt[j] ?? "")) v += fmt[j++]; return v ? { s: String.fromCharCode(parseInt(v, 16)), end: j } : { s: "\\x", end: i + 2 }; }
    return { s: "\\" + d, end: i + 2 };
  }
  B("export readonly", async (sh, a) => {
    const ro = a[0] === "readonly";
    let args = a.slice(1);
    if (args[0] === "-p" || !args.length) {
      const names = [...(ro ? sh.readonly : sh.exported)].sort();
      let out = "";
      for (const k of names) { const v = sh.vars.get(k); out += (ro ? "readonly " : "export ") + k + (v === undefined ? "" : "=" + quoteX(v)) + "\n"; }
      await say(sh, out);
      return 0;
    }
    if (args[0] === "--") args = args.slice(1);
    for (const x of args) {
      const eq = x.indexOf("=");
      const k = eq < 0 ? x : x.slice(0, eq);
      if (!NAME.test(k)) { await msg(sh, a[0] + ": " + k + ": bad variable name"); return 1; }
      if (eq >= 0) sh.assign(k, x.slice(eq + 1));
      if (ro) sh.readonly.add(k); else sh.exported.add(k);
    }
    return 0;
  });
  B("unset", async (sh, a) => {
    let fn = false, args = a.slice(1);
    while (args[0] === "-f" || args[0] === "-v") { fn = args[0] === "-f"; args = args.slice(1); }
    for (const k of args) { if (fn) sh.funcs.delete(k); else { if (sh.readonly.has(k)) { await msg(sh, "unset: " + k + ": is read only"); return 1; } sh.unset(k); if (!sh.vars.has(k)) sh.funcs.delete(k) && false; } }
    return 0;
  });
  B("local", async (sh, a) => {
    if (!sh.locals) { await msg(sh, "local: not in a function"); return 1; }
    for (const x of a.slice(1)) {
      const eq = x.indexOf("="), k = eq < 0 ? x : x.slice(0, eq);
      if (!NAME.test(k)) { await msg(sh, "local: " + k + ": bad variable name"); return 1; }
      if (!sh.locals.has(k)) sh.locals.set(k, [sh.vars.get(k), sh.exported.has(k)]);
      if (eq >= 0) sh.assign(k, x.slice(eq + 1));
    }
    return 0;
  });
  B("shift", async (sh, a) => {
    const n = a[1] === undefined ? 1 : Number(a[1]);
    if (!Number.isInteger(n) || n < 0) { await msg(sh, "shift: Illegal number: " + a[1]); return 2; }
    if (n > sh.params.length) { await msg(sh, "shift: can't shift that many"); return 2; }
    sh.params = sh.params.slice(n);
    return 0;
  });
  const OPT_NAMES = { errexit: "e", nounset: "u", xtrace: "x", noglob: "f", noexec: "n", verbose: "v", noclobber: "C", allexport: "a", pipefail: "pipefail" };
  B("set", async (sh, a) => {
    if (a.length === 1) {
      let out = "";
      for (const k of [...sh.vars.keys()].sort()) out += k + "=" + quoteX(sh.vars.get(k)) + "\n";
      await say(sh, out);
      return 0;
    }
    let i = 1;
    for (; i < a.length; i++) {
      const x = a[i];
      if (x === "--") { i++; sh.params = a.slice(i); return 0; }
      if (x === "-" ) { sh.opts.x = sh.opts.v = false; i++; break; }
      if ((x === "-o" || x === "+o")) {
        const n = a[++i];
        if (n === undefined) { let out = ""; for (const [k, v] of Object.entries(OPT_NAMES)) out += k.padEnd(16) + (sh.opts[v] ? "on" : "off") + "\n"; await say(sh, out); return 0; }
        if (!OPT_NAMES[n]) { await msg(sh, "set: Illegal option -o " + n); return 2; }
        sh.opts[OPT_NAMES[n]] = x === "-o";
        continue;
      }
      if (/^[-+][a-zA-Z]+$/.test(x)) {
        for (const c of x.slice(1)) {
          if (!"euxfnvCa".includes(c)) { await msg(sh, "set: Illegal option " + x[0] + c); return 2; }
          sh.opts[c] = x[0] === "-";
        }
        continue;
      }
      break;
    }
    if (i < a.length) sh.params = a.slice(i);
    return 0;
  });
  B("eval", async (sh, a) => {
    const src = a.slice(1).join(" ");
    if (!src.trim()) return 0;
    let ast;
    try { ast = new Parser(src).program(); } catch (e) { if (e instanceof SyntaxErr) { await msg(sh, "eval: " + e.message); return 2; } throw e; }
    return runList(sh, ast);
  });
  B(". source", async (sh, a) => {
    if (!a[1]) return usage(sh, a[0], "filename argument required");
    const p = a[1].includes("/") ? sh.resolve(a[1]) : (lookPath(sh, a[1]) ?? (exists(sh.resolve(a[1])) ? sh.resolve(a[1]) : null));
    let src;
    try { src = fs.readFileSync(p ?? a[1], "utf8"); } catch (e) { await msg(sh, a[0] + ": can't open '" + a[1] + "': " + errText(e)); if (!sh.interactive) throw new ShellExit(2); return 2; }
    const saved = sh.params;
    if (a.length > 2) sh.params = a.slice(2);
    const was = sh.sourcing;
    sh.sourcing = true;
    try { return await runList(sh, new Parser(src).program()); }
    catch (e) { if (e instanceof ReturnCtl) return e.code; if (e instanceof SyntaxErr) { await msg(sh, a[1] + ": " + e.message); return 2; } throw e; }
    finally { sh.sourcing = was; if (a.length > 2) sh.params = saved; }
  });
  B("exec", async (sh, a) => {
    // (no command: its redirections stay, which simple() undoes for others: kept by not undoing)
    if (a.length === 1) { sh.keepRedirs = true; return 0; }
    const status = await external(sh, a.slice(1), []);
    throw new ShellExit(status);
  });
  B("command", async (sh, a) => {
    let args = a.slice(1), v = false, V = false;
    while (args[0] && /^-[pvV]+$/.test(args[0])) { if (args[0].includes("v")) v = true; if (args[0].includes("V")) V = true; args = args.slice(1); }
    if (!args.length) return 0;
    if (v || V) {
      let status = 0;
      for (const n of args) { const d = describe(sh, n, V); if (d === null) { status = 127; if (V) await msg(sh, n + ": not found"); } else await say(sh, d + "\n"); }
      return status;
    }
    const n = args[0];
    if (BUILTINS[n]) { const r = await BUILTINS[n](sh, args); return r === DEFER ? external(sh, args, []) : r; }
    return external(sh, args, []);
  });
  function describe(sh, n, verbose) {
    if (sh.aliases.has(n)) return verbose ? n + " is an alias for " + sh.aliases.get(n) : "alias " + n + "=" + quoteX(sh.aliases.get(n));
    if (RESERVED.has(n)) return verbose ? n + " is a shell keyword" : n;
    if (sh.funcs.has(n)) return verbose ? n + " is a function" : n;
    if (SPECIAL_BUILTINS.has(n)) return verbose ? n + " is a special shell builtin" : n;
    if (BUILTINS[n]) return verbose ? n + " is a shell builtin" : n;
    const p = lookPath(sh, n);
    if (p) return verbose ? n + " is " + p : p;
    return null;
  }
  B("type", async (sh, a) => {
    let status = 0;
    for (const n of a.slice(1)) { const d = describe(sh, n, true); if (d === null) { await say(sh, n + ": not found\n"); status = 127; } else await say(sh, d + "\n"); }
    return status;
  });
  B("which", async (sh, a) => {
    let status = 0;
    for (const n of a.slice(1).filter((x) => !x.startsWith("-"))) { const p = lookPath(sh, n) ?? (BUILTINS[n] ? null : null); if (p) await say(sh, p + "\n"); else status = 1; }
    return status;
  });
  B("hash", async (sh, a) => {
    if (a[1] === "-r") { sh.hash.clear(); return 0; }
    for (const n of a.slice(1)) if (!lookPath(sh, n)) { await msg(sh, "hash: " + n + ": not found"); return 1; }
    if (a.length === 1) await say(sh, [...sh.hash.values()].map((p) => p + "\n").join(""));
    return 0;
  });
  B("alias", async (sh, a) => {
    if (a.length === 1) { await say(sh, [...sh.aliases].map(([k, v]) => k + "=" + quoteX(v) + "\n").join("")); return 0; }
    let status = 0;
    for (const x of a.slice(1)) {
      const eq = x.indexOf("=");
      if (eq < 0) { if (sh.aliases.has(x)) await say(sh, x + "=" + quoteX(sh.aliases.get(x)) + "\n"); else { await msg(sh, "alias: " + x + " not found"); status = 1; } }
      else sh.aliases.set(x.slice(0, eq), x.slice(eq + 1));
    }
    return status;
  });
  B("unalias", async (sh, a) => { if (a[1] === "-a") sh.aliases.clear(); else for (const x of a.slice(1)) sh.aliases.delete(x); return 0; });
  B("read", async (sh, a) => {
    let args = a.slice(1), raw = false, prompt = null, delim = "\n", silent = false, n = null;
    for (; args.length && args[0].startsWith("-") && args[0] !== "-" ; args = args.slice(1)) {
      if (args[0] === "--") { args = args.slice(1); break; }
      for (let j = 1; j < args[0].length; j++) {
        const c = args[0][j];
        if (c === "r") raw = true;
        else if (c === "s") silent = true;
        else if (c === "p" || c === "d" || c === "n" || c === "t" || c === "u") {
          const v = args[0].slice(j + 1) || (args = args.slice(1), args[0]);
          if (c === "p") prompt = v; else if (c === "d") delim = v[0] ?? "\0"; else if (c === "n") n = Number(v);
          break;
        } else { await msg(sh, "read: Illegal option -" + c); return 2; }
      }
    }
    const names = args.length ? args : ["REPLY"];
    if (prompt !== null && isTerminal(sh, 0)) await write(sh, 2, prompt);
    let line = "";
    let got;
    for (;;) {
      got = await readLine(sh, 0, delim);
      if (got === null) break;
      let s = got.endsWith(delim) ? got.slice(0, -1) : got;
      if (!raw && s.endsWith("\\") && got.endsWith(delim)) { line += s.slice(0, -1); continue; }
      line += s;
      break;
    }
    if (got === null && line === "") { for (const k of names) sh.assign(k, ""); return 1; }
    if (!raw) line = line.replace(/\\(.)/g, "$1");
    const ifs = sh.ifs, wsSet = [...ifs].filter((c) => " \t\n".includes(c)).join("");
    const trim = (s) => { let i = 0, j = s.length; while (i < j && wsSet.includes(s[i])) i++; while (j > i && wsSet.includes(s[j - 1])) j--; return s.slice(i, j); };
    let rest = names.length === 1 && names[0] === "REPLY" && !args.length ? line : trim(line);
    for (let k = 0; k < names.length; k++) {
      if (k === names.length - 1) { sh.assign(names[k], names.length === 1 && !args.length ? rest : trimEnd(rest, ifs, wsSet)); break; }
      let i = 0;
      while (i < rest.length && !ifs.includes(rest[i])) i++;
      sh.assign(names[k], rest.slice(0, i));
      rest = rest.slice(i);
      let j = 0;
      while (j < rest.length && wsSet.includes(rest[j])) j++;
      if (j < rest.length && ifs.includes(rest[j]) && !wsSet.includes(rest[j])) { j++; while (j < rest.length && wsSet.includes(rest[j])) j++; }
      rest = rest.slice(j);
    }
    return got === null ? 1 : 0;
  });
  const trimEnd = (s, ifs, wsSet) => { let j = s.length; while (j > 0 && wsSet.includes(s[j - 1])) j--; return s.slice(0, j); };
  const isTerminal = (sh, n) => { const f = sh.fds.get(n); if (!f || f.os === undefined) return false; try { return require("tty").isatty(f.os); } catch { return false; } };
  B("test [", async (sh, a) => {
    let args = a.slice(1);
    if (a[0] === "[") { if (args[args.length - 1] !== "]") { await msg(sh, "[: missing ]"); return 2; } args = args.slice(0, -1); }
    try { return evalTest(sh, args) ? 0 : 1; }
    catch (e) { await msg(sh, a[0] + ": " + e.message); return 2; }
  });
  function evalTest(sh, args) {
    let i = 0;
    const peek = () => args[i];
    const UNARY = new Set(["-e", "-f", "-d", "-r", "-w", "-x", "-s", "-L", "-h", "-p", "-S", "-b", "-c", "-t", "-n", "-z", "-g", "-u", "-k", "-O", "-G"]);
    const BINARY = new Set(["=", "==", "!=", "-eq", "-ne", "-lt", "-le", "-gt", "-ge", "<", ">", "-nt", "-ot", "-ef"]);
    const int = (v) => { if (!/^\s*[-+]?[0-9]+\s*$/.test(v)) throw new Error(v + ": bad number"); return BigInt(v.trim()); };
    const stat = (p, l) => { try { return l ? fs.lstatSync(sh.resolve(p)) : fs.statSync(sh.resolve(p)); } catch { return null; } };
    const unary = (op, v) => {
      switch (op) {
        case "-n": return v !== "";
        case "-z": return v === "";
        case "-t": try { return require("tty").isatty(Number(v)); } catch { return false; }
        case "-L": case "-h": return !!stat(v, true)?.isSymbolicLink();
      }
      const s = stat(v, false);
      if (!s) return false;
      switch (op) {
        case "-e": return true; case "-f": return s.isFile(); case "-d": return s.isDirectory(); case "-s": return s.size > 0;
        case "-p": return s.isFIFO(); case "-S": return s.isSocket(); case "-b": return s.isBlockDevice(); case "-c": return s.isCharacterDevice();
        case "-r": return access(v, fs.constants.R_OK); case "-w": return access(v, fs.constants.W_OK); case "-x": return access(v, fs.constants.X_OK) && (s.isDirectory() || (s.mode & 0o111) !== 0 || true);
        case "-g": return (s.mode & 0o2000) !== 0; case "-u": return (s.mode & 0o4000) !== 0; case "-k": return (s.mode & 0o1000) !== 0;
        case "-O": case "-G": return true;
      }
      return false;
    };
    const access = (p, m) => { try { fs.accessSync(sh.resolve(p), m); return true; } catch { return false; } };
    const binary = (l, op, r) => {
      switch (op) {
        case "=": case "==": return l === r; case "!=": return l !== r; case "<": return l < r; case ">": return l > r;
        case "-eq": return int(l) === int(r); case "-ne": return int(l) !== int(r); case "-lt": return int(l) < int(r);
        case "-le": return int(l) <= int(r); case "-gt": return int(l) > int(r); case "-ge": return int(l) >= int(r);
        case "-nt": { const a = stat(l), b = stat(r); return !!a && (!b || a.mtimeMs > b.mtimeMs); }
        case "-ot": { const a = stat(l), b = stat(r); return !!b && (!a || a.mtimeMs < b.mtimeMs); }
        case "-ef": { const a = stat(l), b = stat(r); return !!a && !!b && a.ino === b.ino && a.dev === b.dev; }
      }
    };
    // POSIX's rules by the number of arguments, then a recursive descent for more (-a, -o, !, parentheses)
    const n = args.length;
    if (n === 0) return false;
    if (n === 1) return args[0] !== "";
    if (n === 2) { if (args[0] === "!") return args[1] === ""; if (UNARY.has(args[0])) return unary(args[0], args[1]); throw new Error(args[0] + ": unary operator expected"); }
    if (n === 3) {
      if (BINARY.has(args[1])) return binary(args[0], args[1], args[2]);
      if (args[0] === "!") return !evalTest(sh, args.slice(1));
      if (args[0] === "(" && args[2] === ")") return args[1] !== "";
    }
    if (n === 4 && args[0] === "!") return !evalTest(sh, args.slice(1));
    const orExpr = () => { let v = andExpr(); while (peek() === "-o") { i++; const r = andExpr(); v = v || r; } return v; };
    const andExpr = () => { let v = notExpr(); while (peek() === "-a") { i++; const r = notExpr(); v = v && r; } return v; };
    const notExpr = () => { if (peek() === "!") { i++; return !notExpr(); } return primary(); };
    const primary = () => {
      const t = args[i];
      if (t === undefined) throw new Error("argument expected");
      if (t === "(") { i++; const v = orExpr(); if (args[i] !== ")") throw new Error("closing paren expected"); i++; return v; }
      if (BINARY.has(args[i + 1]) && args[i + 2] !== undefined) { const v = binary(t, args[i + 1], args[i + 2]); i += 3; return v; }
      if (UNARY.has(t) && args[i + 1] !== undefined) { i += 2; return unary(t, args[i - 1]); }
      i++;
      return t !== "";
    };
    const v = orExpr();
    if (i < args.length) throw new Error(args[i] + ": unexpected operator");
    return v;
  }
  B("trap", async (sh, a) => {
    const args = a.slice(1);
    if (!args.length || args[0] === "-p") { await say(sh, [...sh.traps].map(([k, v]) => "trap -- " + quoteX(v) + " " + k + "\n").join("")); return 0; }
    let action = args[0], sigs = args.slice(1);
    if (/^[0-9]+$/.test(action) || action === "-") { if (action !== "-") sigs = args; action = "-"; }
    for (let s of sigs) {
      s = s.toUpperCase().replace(/^SIG/, "");
      if (s === "0") s = "EXIT";
      const name = s === "EXIT" || s === "ERR" ? s : /^[0-9]+$/.test(s) ? (SIGNAME[Number(s)] ?? "").replace(/^SIG/, "") : s;
      if (name !== "EXIT" && name !== "ERR" && SIGNALS["SIG" + name] === undefined) { await msg(sh, "trap: " + s + ": bad trap"); return 1; }
      if (action === "-") { sh.traps.delete(name); untrap(sh, name); }
      else { sh.traps.set(name, action); trapSignal(sh, name); }
    }
    return 0;
  });
  const handlers = new Map();
  function trapSignal(sh, name) {
    if (name === "EXIT" || name === "ERR" || name === "KILL" || name === "STOP") return;
    untrap(sh, name);
    const h = () => { const act = sh.traps.get(name); if (act === "") return; if (act) void BUILTINS.eval(sh, ["eval", act]).catch((e) => { if (e instanceof ShellExit) finish(sh, e.code); }); };
    handlers.set(name, h);
    try { process.on("SIG" + name, h); } catch {}
  }
  function untrap(sh, name) { const h = handlers.get(name); if (h) { process.off("SIG" + name, h); handlers.delete(name); } if (sh.interactive && (name === "INT" || name === "QUIT" || name === "TSTP")) ignoreInteractive(); }
  async function runExitTrap(sh) {
    const act = sh.traps.get("EXIT");
    if (!act) return;
    sh.traps.delete("EXIT");
    try { await BUILTINS.eval(sh, ["eval", act]); } catch (e) { if (!(e instanceof ShellExit)) throw e; }
  }
  B("wait", async (sh, a) => {
    const jobs = sh.jobs?.list ?? new Map();
    if (a.length === 1) { for (const j of jobs.values()) await j.promise; for (const [k, j] of jobs) if (j.done) jobs.delete(k); return 0; }
    let status = 0;
    for (const x of a.slice(1)) {
      const j = jobOf(sh, x);
      if (!j) { status = 127; continue; }
      status = await j.promise;
      jobs.delete(j.id);
    }
    return status;
  });
  function jobOf(sh, x) {
    const jobs = sh.jobs?.list ?? new Map();
    if (x === "%%" || x === "%+" || x === "%") return [...jobs.values()].pop();
    if (/^%[0-9]+$/.test(x)) return jobs.get(Number(x.slice(1)));
    for (const j of jobs.values()) if (String(j.pid) === x) return j;
    return null;
  }
  B("jobs", async (sh, a) => {
    const jobs = sh.jobs?.list ?? new Map();
    let out = "";
    for (const j of jobs.values()) out += "[" + j.id + "]  " + (j.done ? "Done" + (j.status ? "(" + j.status + ")" : "") : j.stopped ? "Stopped" : "Running") + "  " + (a.includes("-l") || a.includes("-p") ? j.pid + " " : "") + j.text + "\n";
    await say(sh, out);
    for (const [k, j] of jobs) if (j.done) jobs.delete(k);
    return 0;
  });
  B("fg", async (sh, a) => {
    const j = jobOf(sh, a[1] ?? "%%");
    if (!j) { await msg(sh, "fg: no such job"); return 1; }
    await say(sh, j.text + "\n");
    // (with job control: the terminal's foreground, continued if it was stopped; until it ends or stops again)
    if (jobControl(sh) && j.pgid !== null && !j.done) {
      j.fg = true;
      setForeground(j.pgid);
      if (j.stopped) { j.stopped = false; try { process.kill(-j.pgid, "SIGCONT"); } catch {} }
      const s = await waitJob(j);
      if (j.done) sh.jobs.list.delete(j.id);
      return s;
    }
    const s = await j.promise;
    sh.jobs.list.delete(j.id);
    return s;
  });
  B("bg", async (sh, a) => {
    const j = jobOf(sh, a[1] ?? "%%");
    if (!j) { await msg(sh, "bg: no such job"); return 1; }
    if (j.stopped && j.pgid !== null) { j.stopped = false; try { process.kill(-j.pgid, "SIGCONT"); } catch {} }
    await say(sh, "[" + j.id + "] " + j.text + " &\n");
    return 0;
  });
  B("kill", async (sh, a) => {
    let args = a.slice(1), sig = "SIGTERM";
    if (args[0] === "-l" || args[0] === "-L") {
      if (args[1]) { const n = Number(args[1]); await say(sh, (n > 128 ? SIGNAME[n - 128] : SIGNAME[n] ?? "").replace(/^SIG/, "") + "\n"); return 0; }
      await say(sh, Object.keys(SIGNALS).map((s) => s.slice(3)).join(" ") + "\n");
      return 0;
    }
    if (args[0] === "-s" || args[0] === "-n") { sig = args[1]; args = args.slice(2); }
    else if (args[0] && /^-/.test(args[0]) && args[0] !== "--") { sig = args[0].slice(1); args = args.slice(1); }
    if (args[0] === "--") args = args.slice(1);
    if (/^[0-9]+$/.test(sig)) sig = Number(sig) === 0 ? 0 : SIGNAME[Number(sig)];
    else if (sig) { sig = sig.toUpperCase(); if (!sig.startsWith("SIG")) sig = "SIG" + sig; if (SIGNALS[sig] === undefined) { await msg(sh, "kill: invalid signal " + sig); return 1; } }
    if (!args.length) return usage(sh, "kill", "usage: kill [-s sigspec | -signum | -sigspec] pid | job...");
    let status = 0;
    for (const x of args) {
      const j = x.startsWith("%") ? jobOf(sh, x) : null;
      try {
        if (j?.child) j.child.kill(sig);
        else if (j?.pgid) process.kill(-j.pgid, sig || 0);
        else if (x.startsWith("%")) { await msg(sh, "kill: " + x + ": no such job"); status = 1; }
        // (the shell itself, with a trap for it: the trap now, as the signal would run it before the next command)
        else if (Number(x) === sh.pid && sig && sh.traps.has(String(sig).replace(/^SIG/, ""))) { const act = sh.traps.get(String(sig).replace(/^SIG/, "")); if (act) await BUILTINS.eval(sh, ["eval", act]); }
        else process.kill(Number(x), sig);
      } catch (e) { await msg(sh, "kill: " + x + ": " + (e.code === "ESRCH" ? "No such process" : errText(e))); status = 1; }
    }
    return status;
  });
  B("umask", async (sh, a) => {
    if (a[1] === undefined) { await say(sh, (sh.umask ?? 0o22).toString(8).padStart(4, "0") + "\n"); return 0; }
    if (!/^[0-7]+$/.test(a[1])) { await msg(sh, "umask: Illegal mode: " + a[1]); return 1; }
    sh.umask = parseInt(a[1], 8);
    try { process.umask(sh.umask); } catch {}
    return 0;
  });
  B("times", async (sh) => { await say(sh, "0m0.00s 0m0.00s\n0m0.00s 0m0.00s\n"); return 0; });
  B("ulimit", async (sh, a) => { if (a.length === 1 || a.includes("-a") || a.includes("-n") || a.includes("-f")) { await say(sh, "unlimited\n"); return 0; } return 0; });
  B("getopts", async (sh, a) => {
    const spec = a[1], name = a[2];
    if (spec === undefined || name === undefined) return usage(sh, "getopts", "usage: getopts optstring var [arg...]");
    const args = a.length > 3 ? a.slice(3) : sh.params;
    let ind = Number(sh.get("OPTIND") ?? "1") || 1;
    let pos = sh.optpos ?? 1;
    if (sh.optindSeen !== ind) pos = 1;
    const silent = spec.startsWith(":");
    const arg = args[ind - 1];
    const end = () => { sh.assign(name, "?"); sh.assign("OPTIND", String(ind)); sh.optpos = 1; sh.optindSeen = ind; return 1; };
    if (arg === undefined || arg === "-" || !arg.startsWith("-")) return end();
    if (arg === "--") { ind++; return end(); }
    const c = arg[pos];
    pos++;
    let next = () => { if (pos >= arg.length) { ind++; pos = 1; } };
    const k = spec.indexOf(c);
    if (k < 0 || c === ":") {
      next();
      if (silent) { sh.assign("OPTARG", c); } else { sh.vars.delete("OPTARG"); await msg(sh, "Illegal option -" + c); }
      sh.assign(name, "?");
    } else if (spec[k + 1] === ":") {
      let v;
      if (pos < arg.length) { v = arg.slice(pos); ind++; pos = 1; }
      else { ind++; pos = 1; v = args[ind - 1]; if (v === undefined) { if (silent) { sh.assign("OPTARG", c); sh.assign(name, ":"); } else { await msg(sh, "No arg for -" + c + " option"); sh.assign(name, "?"); sh.vars.delete("OPTARG"); } sh.assign("OPTIND", String(ind)); sh.optpos = pos; sh.optindSeen = ind; return 0; } ind++; }
      sh.assign("OPTARG", v);
      sh.assign(name, c);
    } else { next(); sh.vars.delete("OPTARG"); sh.assign(name, c); }
    sh.assign("OPTIND", String(ind)); sh.optpos = pos; sh.optindSeen = ind;
    return 0;
  });

  // Commands a script calls in loops, cheaper here than as programs (docs/design/host-terminal.md, 5.3): the options
  // scripts use; another option runs the program of that name instead (DEFER), when there is one.
  const opts = (a, allowed, withValue = "") => {
    const o = {}, rest = [];
    let i = 1;
    for (; i < a.length; i++) {
      const x = a[i];
      if (x === "--") { i++; break; }
      if (!/^-[^-]/.test(x) || /^-[0-9]+$/.test(x) && withValue.includes("n")) break;
      for (let j = 1; j < x.length; j++) {
        const c = x[j];
        if (withValue.includes(c)) { o[c] = x.slice(j + 1) || a[++i]; break; }
        if (!allowed.includes(c)) return null;
        o[c] = true;
      }
    }
    rest.push(...a.slice(i));
    return { o, rest };
  };
  // (not a host-only pod's /usr/bin/<name>, which is this builtin again: the SDK's script "# webpod: the host shell's builtin")
  const defer = (sh, a) => { const p = lookPath(sh, a[0]); if (!p) return null; try { if (fs.readFileSync(p, "utf8").slice(0, 80).includes("# webpod: the host shell's builtin")) return null; } catch {} return DEFER; };
  async function fileErr(sh, a, what, e) { await complain(sh, a[0] + ": " + what + ": " + errText(e)); }
  B("cat", async (sh, a) => {
    const p = opts(a, "u");
    if (!p) return defer(sh, a) ?? usage(sh, "cat", "unsupported option");
    let status = 0;
    const files = p.rest.length ? p.rest : ["-"];
    for (const f of files) {
      if (f === "-") { for (let c; (c = await readSome(sh, 0)) !== null; ) await write(sh, 1, c).catch(() => {}); continue; }
      let fd;
      try { fd = await openPath(sh.resolve(f), "r"); } catch (e) { await fileErr(sh, a, f, e); status = 1; continue; }
      try {
        const b = Buffer.alloc(65536);
        for (let k; (await fifoBytes(fd), (k = fs.readSync(fd, b, 0, b.length, null))) > 0; ) await write(sh, 1, b.subarray(0, k));
      } catch (e) { if (e.code === "EPIPE") { fs.closeSync(fd); return 1; } await fileErr(sh, a, f, e); status = 1; }
      fs.closeSync(fd);
    }
    return status;
  });
  B("mkdir", async (sh, a) => {
    const p = opts(a, "pv", "m");
    if (!p) return defer(sh, a) ?? usage(sh, "mkdir", "unsupported option");
    let status = 0;
    for (const d of p.rest) {
      try { fs.mkdirSync(sh.resolve(d), { recursive: !!p.o.p, ...(p.o.m ? { mode: parseInt(p.o.m, 8) } : {}) }); if (p.o.v) await say(sh, "mkdir: created directory '" + d + "'\n"); }
      catch (e) { await complain(sh, "mkdir: can't create directory '" + d + "': " + errText(e)); status = 1; }
    }
    if (!p.rest.length) return usage(sh, "mkdir", "missing operand");
    return status;
  });
  B("mkfifo", async (sh, a) => {
    const p = opts(a, "", "m");
    const v = hostApi();
    if (!p || !v?.mkfifo) return defer(sh, a) ?? usage(sh, "mkfifo", p ? "not supported here" : "unsupported option");
    if (!p.rest.length) return usage(sh, "mkfifo", "usage: mkfifo [-m MODE] NAME...");
    const mode = p.o.m === undefined ? null : /^[0-7]+$/.test(p.o.m) ? parseInt(p.o.m, 8) : NaN;
    if (Number.isNaN(mode)) { await complain(sh, "mkfifo: invalid mode '" + p.o.m + "'"); return 1; }
    let status = 0;
    for (const n of p.rest) {
      const path = sh.resolve(n);
      try { v.mkfifo(path, mode ?? 0o666); if (mode !== null) fs.chmodSync(path, mode); }
      catch (e) { await complain(sh, "mkfifo: can't create fifo '" + n + "': " + errText(e)); status = 1; }
    }
    return status;
  });
  B("rmdir", async (sh, a) => {
    const p = opts(a, "p");
    if (!p) return defer(sh, a) ?? usage(sh, "rmdir", "unsupported option");
    let status = 0;
    for (const d of p.rest) { try { fs.rmdirSync(sh.resolve(d)); } catch (e) { await complain(sh, "rmdir: '" + d + "': " + errText(e)); status = 1; } }
    return status;
  });
  B("rm", async (sh, a) => {
    const p = opts(a, "rRfiv");
    if (!p) return defer(sh, a) ?? usage(sh, "rm", "unsupported option");
    if (p.o.i) return defer(sh, a) ?? usage(sh, "rm", "-i is not supported");
    let status = 0;
    const rec = p.o.r || p.o.R;
    for (const f of p.rest) {
      const path = sh.resolve(f);
      let st;
      try { st = fs.lstatSync(path); } catch (e) { if (!p.o.f) { await complain(sh, "rm: can't remove '" + f + "': " + errText(e)); status = 1; } continue; }
      if (st.isDirectory() && !rec) { await complain(sh, "rm: '" + f + "' is a directory"); status = 1; continue; }
      try { fs.rmSync(path, { recursive: !!rec, force: !!p.o.f }); if (p.o.v) await say(sh, "removed '" + f + "'\n"); }
      catch (e) { await complain(sh, "rm: can't remove '" + f + "': " + errText(e)); status = 1; }
    }
    if (!p.rest.length && !p.o.f) return usage(sh, "rm", "missing operand");
    return status;
  });
  B("touch", async (sh, a) => {
    const p = opts(a, "cam");
    if (!p) return defer(sh, a) ?? usage(sh, "touch", "unsupported option");
    let status = 0;
    const now = new Date();
    for (const f of p.rest) {
      const path = sh.resolve(f);
      try { fs.utimesSync(path, now, now); }
      catch (e) {
        if (e.code !== "ENOENT" || p.o.c) { if (e.code !== "ENOENT") { await complain(sh, "touch: " + f + ": " + errText(e)); status = 1; } continue; }
        try { fs.closeSync(fs.openSync(path, "a")); } catch (e2) { await complain(sh, "touch: " + f + ": " + errText(e2)); status = 1; }
      }
    }
    return status;
  });
  B("cp", async (sh, a) => {
    const p = opts(a, "rRpfaPdLnv");
    if (!p) return defer(sh, a) ?? usage(sh, "cp", "unsupported option");
    if (p.rest.length < 2) return usage(sh, "cp", "missing file operand");
    const srcs = p.rest.slice(0, -1), dest = sh.resolve(p.rest[p.rest.length - 1]);
    const intoDir = isDir(dest);
    if (srcs.length > 1 && !intoDir) { await complain(sh, "cp: '" + p.rest[p.rest.length - 1] + "' is not a directory"); return 1; }
    let status = 0;
    for (const s of srcs) {
      const from = sh.resolve(s), to = intoDir ? pathm.join(dest, pathm.basename(from)) : dest;
      try {
        const st = fs.lstatSync(from);
        if (st.isDirectory() && !(p.o.r || p.o.R || p.o.a)) { await complain(sh, "cp: omitting directory '" + s + "'"); status = 1; continue; }
        if (p.o.n && exists(to)) continue;
        fs.cpSync(from, to, { recursive: true, force: true, preserveTimestamps: !!(p.o.p || p.o.a), dereference: !!p.o.L, verbatimSymlinks: !p.o.L });
      } catch (e) { await complain(sh, "cp: can't copy '" + s + "': " + errText(e)); status = 1; }
    }
    return status;
  });
  B("mv", async (sh, a) => {
    const p = opts(a, "fnv");
    if (!p) return defer(sh, a) ?? usage(sh, "mv", "unsupported option");
    if (p.rest.length < 2) return usage(sh, "mv", "missing file operand");
    const srcs = p.rest.slice(0, -1), dest = sh.resolve(p.rest[p.rest.length - 1]);
    const intoDir = isDir(dest);
    if (srcs.length > 1 && !intoDir) { await complain(sh, "mv: '" + p.rest[p.rest.length - 1] + "' is not a directory"); return 1; }
    let status = 0;
    for (const s of srcs) {
      const from = sh.resolve(s), to = intoDir ? pathm.join(dest, pathm.basename(from)) : dest;
      if (p.o.n && exists(to)) continue;
      try { fs.renameSync(from, to); }
      catch (e) {
        if (e.code === "EXDEV") { try { fs.cpSync(from, to, { recursive: true, force: true, verbatimSymlinks: true }); fs.rmSync(from, { recursive: true, force: true }); continue; } catch (e2) { e = e2; } }
        await complain(sh, "mv: can't rename '" + s + "': " + errText(e)); status = 1;
      }
    }
    return status;
  });
  B("ln", async (sh, a) => {
    const p = opts(a, "sfnv");
    if (!p) return defer(sh, a) ?? usage(sh, "ln", "unsupported option");
    if (!p.rest.length) return usage(sh, "ln", "missing file operand");
    const target = p.rest[0];
    let link = p.rest[1] ?? pathm.basename(target);
    let lp = sh.resolve(link);
    if (isDir(lp) && !p.o.n) lp = pathm.join(lp, pathm.basename(target));
    try {
      if (p.o.f) try { fs.unlinkSync(lp); } catch {}
      if (p.o.s) fs.symlinkSync(target, lp); else fs.linkSync(sh.resolve(target), lp);
      return 0;
    } catch (e) { await complain(sh, "ln: " + link + ": " + errText(e)); return 1; }
  });
  B("chmod", async (sh, a) => {
    const p = opts(a, "Rfv");
    if (!p || p.rest.length < 2) return defer(sh, a) ?? usage(sh, "chmod", "usage: chmod [-R] MODE FILE...");
    const mode = p.rest[0];
    let status = 0;
    const one = (path) => {
      const st = fs.statSync(path);
      let m = st.mode & 0o7777;
      if (/^[0-7]+$/.test(mode)) m = parseInt(mode, 8);
      else for (const clause of mode.split(",")) {
        const c = /^([ugoa]*)([-+=])([rwxXst]*)$/.exec(clause);
        if (!c) throw Object.assign(new Error("invalid mode: " + mode), { code: "EINVAL" });
        const who = c[1] || "a", bits = { r: 4, w: 2, x: 1, X: st.isDirectory() || (m & 0o111) ? 1 : 0 };
        let v = 0;
        for (const b of c[3]) v |= bits[b] ?? 0;
        let mask = 0;
        for (const w of who === "a" ? "ugo" : who) mask |= w === "u" ? v << 6 : w === "g" ? v << 3 : v;
        if (c[3].includes("s")) mask |= (who.includes("u") || who === "a" ? 0o4000 : 0) | (who.includes("g") || who === "a" ? 0o2000 : 0);
        if (c[3].includes("t")) mask |= 0o1000;
        const all = who === "a" ? 0o777 : [...who].reduce((x, w) => x | (w === "u" ? 0o700 : w === "g" ? 0o70 : 0o7), 0);
        m = c[2] === "+" ? m | mask : c[2] === "-" ? m & ~mask : (m & ~all) | mask;
      }
      fs.chmodSync(path, m);
      if (p.o.R && st.isDirectory()) for (const n of fs.readdirSync(path)) one(pathm.join(path, n));
    };
    for (const f of p.rest.slice(1)) { try { one(sh.resolve(f)); } catch (e) { if (!p.o.f) await complain(sh, "chmod: " + f + ": " + errText(e)); status = 1; } }
    return status;
  });
  B("basename", async (sh, a) => {
    if (a.length < 2) return usage(sh, "basename", "missing operand");
    let b = a[1].replace(/\/+$/, "");
    b = b === "" ? (a[1].startsWith("/") ? "/" : "") : b.slice(b.lastIndexOf("/") + 1);
    if (a[2] && b !== a[2] && b.endsWith(a[2])) b = b.slice(0, -a[2].length);
    await say(sh, b + "\n");
    return 0;
  });
  B("dirname", async (sh, a) => {
    if (a.length < 2) return usage(sh, "dirname", "missing operand");
    let d = a[1].replace(/\/+$/, "");
    if (d === "") d = a[1].startsWith("/") ? "/" : ".";
    else { const i = d.lastIndexOf("/"); d = i < 0 ? "." : d.slice(0, i).replace(/\/+$/, "") || "/"; }
    await say(sh, d + "\n");
    return 0;
  });
  B("head tail", async (sh, a) => {
    const tail = a[0] === "tail";
    let n = 10, c = null, from = false;
    const files = [];
    for (let i = 1; i < a.length; i++) {
      const x = a[i];
      if (/^-[0-9]+$/.test(x)) { n = Number(x.slice(1)); continue; }
      if (x === "-n" || x === "-c") { const v = a[++i] ?? ""; if (tail && v.startsWith("+")) from = true; const k = Number(v.replace(/^[+-]/, "")); if (!Number.isInteger(k)) return usage(sh, a[0], "invalid number '" + v + "'"); if (x === "-n") n = k; else c = k; continue; }
      if (/^-[nc].+/.test(x)) { const v = x.slice(2); if (tail && v.startsWith("+")) from = true; const k = Number(v.replace(/^[+-]/, "")); if (x[1] === "n") n = k; else c = k; continue; }
      if (x === "-q" || x === "-v") continue;
      if (x.startsWith("-") && x !== "-") return defer(sh, a) ?? usage(sh, a[0], "unsupported option " + x);
      files.push(x);
    }
    const list = files.length ? files : ["-"];
    let status = 0;
    for (const [k, f] of list.entries()) {
      let data;
      if (f === "-") { const parts = []; for (let ch; (ch = await readSome(sh, 0)) !== null; ) { parts.push(ch); if (!tail && c === null && Buffer.concat(parts).toString().split("\n").length > n) break; } data = Buffer.concat(parts); }
      else { try { data = fs.readFileSync(sh.resolve(f)); } catch (e) { await complain(sh, a[0] + ": can't open '" + f + "': " + errText(e)); status = 1; continue; } }
      if (list.length > 1) await say(sh, (k ? "\n" : "") + "==> " + f + " <==\n");
      let out;
      if (c !== null) out = tail ? (from ? data.subarray(Math.max(0, c - 1)) : data.subarray(Math.max(0, data.length - c))) : data.subarray(0, c);
      else {
        const s = data.toString("latin1");
        const lines = s.split("\n");
        const ends = s.endsWith("\n");
        if (ends) lines.pop();
        const pick = tail ? (from ? lines.slice(Math.max(0, n - 1)) : lines.slice(Math.max(0, lines.length - n))) : lines.slice(0, n);
        const last = tail || pick.length < lines.length ? true : ends;
        out = Buffer.from(pick.join("\n") + (pick.length && (last || ends) ? "\n" : ""), "latin1");
        if (!tail && pick.length === lines.length && !ends && pick.length) out = Buffer.from(pick.join("\n"), "latin1");
        if (tail && !ends && pick.length) out = Buffer.from(pick.join("\n"), "latin1");
      }
      await write(sh, 1, out).catch(() => {});
    }
    return status;
  });
  B("wc", async (sh, a) => {
    const p = opts(a, "lwcm");
    if (!p) return defer(sh, a) ?? usage(sh, "wc", "unsupported option");
    const any = p.o.l || p.o.w || p.o.c || p.o.m;
    const show = { l: !any || p.o.l, w: !any || p.o.w, c: !any || p.o.c || p.o.m };
    const files = p.rest.length ? p.rest : ["-"];
    const total = { l: 0, w: 0, c: 0 };
    let status = 0;
    const rows = [];
    for (const f of files) {
      let data;
      if (f === "-") { const parts = []; for (let ch; (ch = await readSome(sh, 0)) !== null; ) parts.push(ch); data = Buffer.concat(parts); }
      else { try { data = fs.readFileSync(sh.resolve(f)); } catch (e) { await complain(sh, "wc: can't open '" + f + "': " + errText(e)); status = 1; continue; } }
      const s = data.toString();
      const r = { l: (s.match(/\n/g) ?? []).length, w: (s.match(/\S+/g) ?? []).length, c: p.o.m ? [...s].length : data.length };
      for (const k of "lwc") total[k] += r[k];
      rows.push([r, f === "-" && !p.rest.length ? "" : f]);
    }
    if (rows.length > 1) rows.push([total, "total"]);
    const one = rows.length === 1 && rows[0][1] === "" && Object.values(show).filter(Boolean).length === 1;
    const width = one ? 0 : 7;
    let out = "";
    for (const [r, f] of rows) out += [...["l", "w", "c"].filter((k) => show[k]).map((k) => String(r[k]).padStart(width)), ...(f ? [f] : [])].join(" ") + "\n";
    await say(sh, out);
    return status;
  });
  // (-0, --null: each variable ended by a NUL instead of a newline, as busybox's and coreutils')
  B("env printenv", async (sh, a) => {
    if (a[0] === "printenv") {
      const e = sh.env();
      const nul = a[1] === "-0" || a[1] === "--null";
      const names = a.slice(nul ? 2 : 1), end = nul ? "\0" : "\n";
      if (names.length) { let st = 0; for (const k of names) { if (e[k] === undefined) st = 1; else await say(sh, e[k] + end); } return st; }
      await say(sh, Object.entries(e).map(([k, v]) => k + "=" + v + end).join(""));
      return 0;
    }
    let i = 1, clear = false, nul = false;
    const unset = [], extra = [];
    for (; i < a.length; i++) {
      if (a[i] === "-0" || a[i] === "--null") { nul = true; continue; }
      if (a[i] === "-i" || a[i] === "-") { clear = true; continue; }
      if (a[i] === "-u") { unset.push(a[++i]); continue; }
      if (a[i] === "--") { i++; break; }
      const eq = a[i].indexOf("=");
      if (eq > 0) { extra.push([a[i].slice(0, eq), a[i].slice(eq + 1)]); continue; }
      break;
    }
    const st = sh.clone();
    if (clear) { st.exported.clear(); }
    for (const k of unset) st.exported.delete(k);
    for (const [k, v] of extra) { st.vars.set(k, v); st.exported.add(k); }
    if (i >= a.length) { await say(sh, Object.entries(st.env()).map(([k, v]) => k + "=" + v + (nul ? "\0" : "\n")).join("")); return 0; }
    if (nul) return usage(sh, "env", "cannot specify --null (-0) with command");
    return external(st, a.slice(i), []);
  });
  // xdg-user-dir NAME, as xdg-user-dirs' script (a program in a pod without a guest: an app's lookup of its Documents or
  // Downloads): XDG_<NAME>_DIR as $XDG_CONFIG_HOME/user-dirs.dirs (default ~/.config), which it sources, sets it; else
  // $HOME/Desktop for DESKTOP, $HOME for any other.
  B("xdg-user-dir", async (sh, a) => {
    const st = sh.clone(), home = st.get("HOME") ?? "";
    let src = null;
    try { src = fs.readFileSync((st.get("XDG_CONFIG_HOME") || home + "/.config") + "/user-dirs.dirs", "utf8"); } catch {}
    if (src !== null) {
      try { await runList(st, new Parser(src).program()); }
      catch (e) { if (e instanceof ShellExit) return e.code; if (!(e instanceof SyntaxErr || e instanceof ExpandErr)) throw e; }
    }
    const dir = a[1] === undefined ? undefined : st.get("XDG_" + a[1] + "_DIR");
    await say(sh, (dir || (a[1] === "DESKTOP" ? home + "/Desktop" : home)) + "\n");
    return 0;
  });
  B("sleep", async (sh, a) => {
    let ms = 0;
    for (const x of a.slice(1)) { const m = /^([0-9]*\.?[0-9]+)([smhd]?)$/.exec(x); if (!m) return usage(sh, "sleep", "invalid number '" + x + "'"); ms += Number(m[1]) * { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] * 1000; }
    await new Promise((r) => setTimeout(r, ms));
    return 0;
  });
  // sync (busybox's): the pod's stores (the host's sync, a host-only pod's FS Worker), -f a file's file system, a
  // file's data (-d: fdatasync). Outside a host process (plain node): only the files'.
  B("sync", async (sh, a) => {
    const p = opts(a, "df");
    if (!p) return usage(sh, "sync", "usage: sync [-df] [FILE]...");
    const host = globalThis[Symbol.for("webpod.host")];
    let status = 0;
    if (!p.rest.length) { try { if (typeof host?.sync === "function") host.sync(); } catch (e) { await complain(sh, "sync: " + errText(e)); return 1; } return 0; }
    for (const f of p.rest) {
      try {
        if (p.o.f && typeof host?.syncfs === "function") { host.syncfs(sh.resolve(f)); continue; }
        const fd = fs.openSync(sh.resolve(f), "r");
        try { if (p.o.d) fs.fdatasyncSync(fd); else fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      } catch (e) { await complain(sh, "sync: " + f + ": " + errText(e)); status = 1; }
    }
    return status;
  });
  B("clear", async (sh) => { await say(sh, "\x1b[H\x1b[2J\x1b[3J"); return 0; });
  B("reset", async (sh) => { await say(sh, "\x1bc"); try { process.stdin.setRawMode?.(false); } catch {} return 0; });
  B("tty", async (sh) => { if (isTerminal(sh, 0)) { await say(sh, "/dev/tty\n"); return 0; } await say(sh, "not a tty\n"); return 1; });
  B("stty", async (sh, a) => {
    const args = a.slice(1);
    if (args[0] === "size") { await say(sh, (process.stdout.rows ?? 24) + " " + (process.stdout.columns ?? 80) + "\n"); return 0; }
    if (!isTerminal(sh, 0)) { await msg(sh, "stty: standard input: Not a tty"); return 1; }
    for (const x of args) {
      if (x === "raw" || x === "-echo" || x === "-icanon") process.stdin.setRawMode?.(true);
      else if (x === "sane" || x === "-raw" || x === "cooked" || x === "echo" || x === "icanon") process.stdin.setRawMode?.(false);
    }
    return 0;
  });
  B("seq", async (sh, a) => {
    const n = a.slice(1).filter((x) => !/^-[a-z]/.test(x)).map(Number);
    if (n.some(Number.isNaN) || !n.length) return defer(sh, a) ?? usage(sh, "seq", "invalid argument");
    const [first, step, last] = n.length === 1 ? [1, 1, n[0]] : n.length === 2 ? [n[0], 1, n[1]] : n;
    let out = "";
    for (let v = first; step > 0 ? v <= last : v >= last; v += step) out += v + "\n";
    await say(sh, out);
    return 0;
  });
  B("yes", async (sh, a) => {
    const line = (a.length > 1 ? a.slice(1).join(" ") : "y") + "\n";
    const block = line.repeat(Math.max(1, Math.floor(8192 / line.length)));
    try { for (;;) await write(sh, 1, block); } catch { return 1; }
  });

  // ---------------------------------------------------------------- system information and file utilities
  // What a host-only pod has no program for, which only the host knows or which is cheaper here than as one (host-exec.md,
  // "Host-only pods"): uname, hostname, whoami, id, nproc, stat, timeout, ps, du, df, free, uptime, file, tree, rev,
  // column. Their common forms; another option runs the program of that name instead (DEFER), when there is one.
  const readTable = (p) => { try { return fs.readFileSync(p, "utf8").split("\n").filter((l) => l && !l.startsWith("#")).map((l) => l.split(":")); } catch { return []; } };
  const userName = (uid) => readTable("/etc/passwd").find((f) => Number(f[2]) === uid)?.[0] ?? (uid === 0 ? "root" : null);
  const groupName = (gid) => readTable("/etc/group").find((f) => Number(f[2]) === gid)?.[0] ?? (gid === 0 ? "root" : null);
  const ids = () => ({ uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, groups: process.getgroups?.() ?? [] });
  const machine = () => os.machine?.() ?? ({ x64: "x86_64", arm64: "aarch64" }[os.arch()] ?? os.arch());
  B("uname", async (sh, a) => {
    const long = { "--all": "a", "--kernel-name": "s", "--nodename": "n", "--kernel-release": "r", "--kernel-version": "v", "--machine": "m", "--processor": "p", "--hardware-platform": "i", "--operating-system": "o" };
    const p = opts(a.map((x) => (long[x] ? "-" + long[x] : x)), "asnrvmpio");
    if (!p || p.rest.length) return defer(sh, a) ?? usage(sh, "uname", "usage: uname [-asnrvmpio]");
    const f = { s: os.type(), n: os.hostname(), r: os.release(), v: os.version(), m: machine(), p: "unknown", i: "unknown", o: "Linux" };
    const want = p.o.a ? "snrvmo" : "snrvmpio".split("").filter((k) => p.o[k]).join("") || "s";
    await say(sh, [...want].map((k) => f[k]).join(" ") + "\n");
    return 0;
  });
  B("hostname", async (sh, a) => {
    const p = opts(a, "sfF");
    if (!p) return defer(sh, a) ?? usage(sh, "hostname", "usage: hostname [-s]");
    if (p.rest.length || p.o.F) { await complain(sh, "hostname: sethostname: Operation not permitted"); return 1; }
    const h = os.hostname();
    await say(sh, (p.o.s ? h.split(".")[0] : h) + "\n");
    return 0;
  });
  B("whoami", async (sh) => { const { uid } = ids(); await say(sh, (userName(uid) ?? os.userInfo().username ?? String(uid)) + "\n"); return 0; });
  B("id", async (sh, a) => {
    const p = opts(a, "ugGnr");
    if (!p || p.rest.length > 1) return defer(sh, a) ?? usage(sh, "id", "usage: id [-ugGnr] [USER]");
    let { uid, gid, groups } = ids();
    if (p.rest.length) {
      const u = readTable("/etc/passwd").find((f) => f[0] === p.rest[0] || f[2] === p.rest[0]);
      if (!u) { await complain(sh, "id: unknown user " + p.rest[0]); return 1; }
      uid = Number(u[2]); gid = Number(u[3]);
      groups = readTable("/etc/group").filter((g) => (g[3] ?? "").split(",").includes(u[0])).map((g) => Number(g[2]));
    }
    const all = [gid, ...groups.filter((g) => g !== gid)];
    const one = (n, name) => (p.o.n ? name ?? String(n) : String(n));
    if (p.o.u) await say(sh, one(uid, userName(uid)) + "\n");
    else if (p.o.g) await say(sh, one(gid, groupName(gid)) + "\n");
    else if (p.o.G) await say(sh, all.map((g) => one(g, groupName(g))).join(" ") + "\n");
    else {
      const named = (n, name) => n + (name ? "(" + name + ")" : "");
      await say(sh, "uid=" + named(uid, userName(uid)) + " gid=" + named(gid, groupName(gid)) + " groups=" + all.map((g) => named(g, groupName(g))).join(",") + "\n");
    }
    return 0;
  });
  B("nproc", async (sh, a) => {
    let ignore = 0;
    for (let i = 1; i < a.length; i++) {
      if (a[i] === "--all") continue;
      const m = /^--ignore(?:=(.*))?$/.exec(a[i]);
      if (m) { ignore = Number(m[1] ?? a[++i]); if (!Number.isInteger(ignore)) return usage(sh, "nproc", "invalid number"); continue; }
      return defer(sh, a) ?? usage(sh, "nproc", "usage: nproc [--all] [--ignore=N]");
    }
    await say(sh, Math.max(1, (os.availableParallelism?.() ?? os.cpus().length) - ignore) + "\n");
    return 0;
  });
  // (ls -l's mode string and stat's file type)
  const modeString = (m) => {
    const t = { 0o140000: "s", 0o120000: "l", 0o100000: "-", 0o60000: "b", 0o40000: "d", 0o20000: "c", 0o10000: "p" }[m & 0o170000] ?? "?";
    const rwx = (v, s, ch) => (v & 4 ? "r" : "-") + (v & 2 ? "w" : "-") + (s ? (v & 1 ? ch : ch.toUpperCase()) : v & 1 ? "x" : "-");
    return t + rwx((m >> 6) & 7, m & 0o4000, "s") + rwx((m >> 3) & 7, m & 0o2000, "s") + rwx(m & 7, m & 0o1000, "t");
  };
  const fileType = (st) => (st.isFile() ? (st.size ? "regular file" : "regular empty file") : st.isDirectory() ? "directory" : st.isSymbolicLink() ? "symbolic link" : st.isFIFO() ? "fifo" : st.isSocket() ? "socket" : st.isCharacterDevice() ? "character special file" : st.isBlockDevice() ? "block special file" : "weird file");
  // (stat's times: local, nanoseconds, the offset)
  const statTime = (ms) => {
    const d = new Date(ms), off = -d.getTimezoneOffset(), z = (n, w = 2) => String(n).padStart(w, "0");
    const ns = z(Math.round((ms % 1000) * 1e6) % 1e9, 9);
    return d.getFullYear() + "-" + z(d.getMonth() + 1) + "-" + z(d.getDate()) + " " + z(d.getHours()) + ":" + z(d.getMinutes()) + ":" + z(d.getSeconds()) + "." + ns + " " + (off < 0 ? "-" : "+") + z(Math.floor(Math.abs(off) / 60)) + z(Math.abs(off) % 60);
  };
  B("stat", async (sh, a) => {
    let fmt = null, follow = false, terse = false, printf = false;
    const files = [];
    for (let i = 1; i < a.length; i++) {
      const x = a[i];
      if (x === "-c" || x === "--format" || x === "--printf") { printf = x === "--printf"; fmt = a[++i]; continue; }
      const m = /^--(format|printf)=(.*)$/s.exec(x);
      if (m) { printf = m[1] === "printf"; fmt = m[2]; continue; }
      if (x === "-L" || x === "--dereference") { follow = true; continue; }
      if (x === "-t" || x === "--terse") { terse = true; continue; }
      if (x.startsWith("-") && x !== "-") return defer(sh, a) ?? usage(sh, "stat", "usage: stat [-L] [-c FORMAT] [-t] FILE...");
      files.push(x);
    }
    if (!files.length || fmt === undefined) return usage(sh, "stat", "missing operand");
    let status = 0;
    for (const f of files) {
      let st;
      try { st = follow ? fs.statSync(sh.resolve(f)) : fs.lstatSync(sh.resolve(f)); } catch (e) { await complain(sh, "stat: cannot stat '" + f + "': " + errText(e)); status = 1; continue; }
      const link = () => { try { return fs.readlinkSync(sh.resolve(f)); } catch { return ""; } };
      const blocks = st.blocks ?? Math.ceil(st.size / 512);
      const v = {
        n: () => f, N: () => "'" + f + "'" + (st.isSymbolicLink() ? " -> '" + link() + "'" : ""), s: () => st.size, b: () => blocks, B: () => 512, o: () => st.blksize ?? 4096,
        f: () => st.mode.toString(16), F: () => fileType(st), a: () => (st.mode & 0o7777).toString(8), A: () => modeString(st.mode),
        u: () => st.uid, U: () => userName(st.uid) ?? "UNKNOWN", g: () => st.gid, G: () => groupName(st.gid) ?? "UNKNOWN", i: () => st.ino, h: () => st.nlink,
        d: () => st.dev, D: () => st.dev.toString(16), t: () => (st.rdev >> 8).toString(16), T: () => (st.rdev & 0xff).toString(16),
        x: () => statTime(st.atimeMs), X: () => Math.floor(st.atimeMs / 1000), y: () => statTime(st.mtimeMs), Y: () => Math.floor(st.mtimeMs / 1000),
        z: () => statTime(st.ctimeMs), Z: () => Math.floor(st.ctimeMs / 1000), w: () => (st.birthtimeMs ? statTime(st.birthtimeMs) : "-"), W: () => (st.birthtimeMs ? Math.floor(st.birthtimeMs / 1000) : 0), m: () => "/",
      };
      let out;
      if (fmt !== null) {
        out = fmt.replace(/%([%a-zA-Z])/g, (_, c) => (c === "%" ? "%" : v[c] ? String(v[c]()) : "?" + c));
        if (printf) out = out.replace(/\\([\\nt"])/g, (_, c) => ({ n: "\n", t: "\t", "\\": "\\", '"': '"' })[c]); else out += "\n";
      } else if (terse) out = [f, st.size, blocks, v.f(), st.uid, st.gid, v.D(), st.ino, st.nlink, v.t(), v.T(), v.X(), v.Y(), v.Z(), v.W(), v.o()].join(" ") + "\n";
      else {
        const dev = Math.floor(st.dev / 256) + "," + (st.dev % 256);
        out = "  File: " + f + (st.isSymbolicLink() ? " -> " + link() : "") + "\n  Size: " + String(st.size).padEnd(10) + "\tBlocks: " + String(blocks).padEnd(10) + " IO Block: " + String(v.o()).padEnd(6) + " " + fileType(st) + "\n" +
          "Device: " + dev + "\tInode: " + String(st.ino).padEnd(11) + " Links: " + st.nlink + (st.isCharacterDevice() || st.isBlockDevice() ? "     Device type: " + (st.rdev >> 8) + "," + (st.rdev & 0xff) : "") + "\n" +
          "Access: (" + v.a().padStart(4, "0") + "/" + v.A() + ")  Uid: (" + String(st.uid).padStart(5) + "/" + v.U().padStart(8) + ")   Gid: (" + String(st.gid).padStart(5) + "/" + v.G().padStart(8) + ")\n" +
          "Access: " + v.x() + "\nModify: " + v.y() + "\nChange: " + v.z() + "\n Birth: " + v.w() + "\n";
      }
      await say(sh, out);
    }
    return status;
  });
  // (timeout's durations: s, m, h, d)
  const seconds = (x) => { const m = /^([0-9]*\.?[0-9]+)([smhd]?)$/.exec(x ?? ""); return m ? Number(m[1]) * { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] : NaN; };
  const signum = (s) => { const n = String(s).replace(/^SIG/, ""); return /^[0-9]+$/.test(n) ? Number(n) : os.constants.signals["SIG" + n.toUpperCase()]; };
  B("timeout", async (sh, a) => {
    let sig = "TERM", kill = null, preserve = false, verbose = false, i = 1;
    for (; i < a.length; i++) {
      const x = a[i];
      if (x === "-s" || x === "--signal") { sig = a[++i]; continue; }
      if (x.startsWith("--signal=")) { sig = x.slice(9); continue; }
      if (/^-s./.test(x)) { sig = x.slice(2); continue; }
      if (x === "-k" || x === "--kill-after") { kill = seconds(a[++i]); continue; }
      if (x.startsWith("--kill-after=")) { kill = seconds(x.slice(13)); continue; }
      if (x === "--preserve-status") { preserve = true; continue; }
      if (x === "-v" || x === "--verbose") { verbose = true; continue; }
      if (x === "--foreground") continue;
      if (x === "--") { i++; break; }
      if (x.startsWith("-") && Number.isNaN(seconds(x))) return defer(sh, a) ?? usage(sh, "timeout", "usage: timeout [-s SIG] [-k DURATION] [--preserve-status] DURATION COMMAND [ARG]...");
      break;
    }
    const secs = seconds(a[i]), cmd = a.slice(i + 1);
    const n = signum(sig);
    if (Number.isNaN(secs) || !cmd.length) { await complain(sh, "timeout: " + (Number.isNaN(secs) ? "invalid time interval '" + (a[i] ?? "") + "'" : "missing operand")); return 125; }
    if (!n || (kill !== null && Number.isNaN(kill))) { await complain(sh, "timeout: invalid " + (n ? "kill-after interval" : "signal '" + sig + "'")); return 125; }
    let child = null, timedOut = false;
    const timers = [];
    const fire = (s, name) => { if (!child) return; if (verbose) void complain(sh, "timeout: sending signal " + name + " to command '" + cmd[0] + "'"); try { child.kill(s); } catch {} };
    const started = (c) => {
      child = c;
      if (secs > 0) timers.push(setTimeout(() => { timedOut = true; fire(n, Object.keys(os.constants.signals).find((k) => os.constants.signals[k] === n) ?? String(n)); if (kill !== null) timers.push(setTimeout(() => fire(9, "KILL"), kill * 1000)); }, secs * 1000));
    };
    // (a command it ended: its status, no "Terminated" of the shell's; what the command started ends with it)
    const code = await external(sh, cmd, [], { started, get quiet() { return timedOut; } });
    for (const t of timers) clearTimeout(t);
    if (code === 127 || code === 126) return code;
    return timedOut && !preserve ? (code === 128 + 9 ? 137 : 124) : code;
  });
  // (/proc's processes: host-exec's, the host processes)
  const procs = () => {
    const out = [];
    let names = [];
    try { names = fs.readdirSync("/proc").filter((n) => /^[0-9]+$/.test(n)); } catch {}
    for (const n of names) {
      try {
        const st = fs.readFileSync("/proc/" + n + "/stat", "utf8"), r = st.slice(st.lastIndexOf(")") + 2).split(" ");
        const status = fs.readFileSync("/proc/" + n + "/status", "utf8"), field = (k) => (new RegExp("^" + k + ":\\s*(.*)$", "m").exec(status)?.[1] ?? "");
        const cmd = fs.readFileSync("/proc/" + n + "/cmdline", "utf8").split("\0").filter(Boolean);
        const comm = st.slice(st.indexOf("(") + 1, st.lastIndexOf(")"));
        out.push({ pid: Number(n), ppid: Number(r[1]), state: r[0], uid: Number(field("Uid").split(/\s+/)[0] || 0), comm, args: cmd.length ? cmd.join(" ") : "[" + comm + "]", rss: parseInt(field("VmRSS")) || 0, vsz: parseInt(field("VmSize")) || 0, ticks: Number(r[11]) + Number(r[12]), start: Number(r[19]) });
      } catch {}
    }
    return out.sort((x, y) => x.pid - y.pid);
  };
  const cpuTime = (t) => { const s = Math.floor(t / 100); return String(Math.floor(s / 60)).padStart(2, "0") + ":" + String(s % 60).padStart(2, "0"); };
  B("ps", async (sh, a) => {
    const args = a.slice(1).join(" ");
    let list = procs();
    const pick = /(?:^|\s)-p\s*([0-9,]+)/.exec(args) ?? /(?:^|\s)--pid[= ]([0-9,]+)/.exec(args);
    if (pick) { const want = pick[1].split(",").map(Number); list = list.filter((p) => want.includes(p.pid)); }
    const user = (uid) => userName(uid) ?? String(uid);
    // (-u USER, -U USER, --user USER: that user's processes, in the default format)
    const byUser = /(?:^|\s)(?:-[uU]|--user[= ])\s*([^\s-][^\s]*)/.exec(args);
    if (byUser) {
      const want = byUser[1].split(",");
      list = list.filter((p) => want.includes(user(p.uid)) || want.includes(String(p.uid)));
    }
    const o = /(?:^|\s)-o\s*(\S+)/.exec(args) ?? /(?:^|\s)--format[= ](\S+)/.exec(args);
    let out;
    if (o) {
      const cols = o[1].split(",").map((c) => c.replace(/=.*$/, "")), heads = o[1].split(",").map((c) => (c.includes("=") ? c.slice(c.indexOf("=") + 1) : c.toUpperCase()));
      const val = (p, c) => ({ pid: p.pid, ppid: p.ppid, user: user(p.uid), uid: p.uid, comm: p.comm, ucomm: p.comm, args: p.args, cmd: p.args, command: p.args, stat: p.state, s: p.state, rss: p.rss, vsz: p.vsz, time: cpuTime(p.ticks), etime: cpuTime(p.ticks), tty: "?", "%cpu": "0.0", "%mem": "0.0", pcpu: "0.0", pmem: "0.0" }[c.toLowerCase()] ?? "-");
      const rows = list.map((p) => cols.map((c) => String(val(p, c))));
      const width = cols.map((_, k) => Math.max(heads[k].length, ...rows.map((r) => r[k].length)));
      const line = (r) => r.map((x, k) => (k === r.length - 1 ? x : x.padEnd(width[k]))).join(" ").trimEnd();
      out = (heads.every((h) => h === "") ? "" : line(heads) + "\n") + rows.map((r) => line(r) + "\n").join("");
    } else if (!byUser && /(?:^|\s)-?[a-z]*u[a-z]*(?:\s|$)/.test(args) && !/(?:^|\s)-[a-zA-Z]*[ef]/.test(args)) {
      out = "USER         PID %CPU %MEM    VSZ   RSS TTY      STAT START   TIME COMMAND\n" + list.map((p) => user(p.uid).padEnd(10) + String(p.pid).padStart(5) + "  0.0  0.0 " + String(p.vsz).padStart(6) + " " + String(p.rss).padStart(5) + " ?        " + p.state.padEnd(4) + " 00:00 " + cpuTime(p.ticks).padStart(6) + " " + p.args + "\n").join("");
    } else if (/(?:^|\s)-[a-zA-Z]*[eAf]/.test(args)) {
      out = "UID          PID    PPID  C STIME TTY          TIME CMD\n" + list.map((p) => user(p.uid).padEnd(8) + String(p.pid).padStart(8) + String(p.ppid).padStart(8) + "  0 00:00 ?        " + ("00:" + cpuTime(p.ticks)).padStart(8) + " " + (/f/.test(args) ? p.args : p.comm) + "\n").join("");
    } else out = "PID   USER     TIME  COMMAND\n" + list.map((p) => String(p.pid).padEnd(5) + " " + user(p.uid).padEnd(8) + " " + cpuTime(p.ticks).padStart(5) + " " + p.args + "\n").join("");
    await say(sh, out);
    return 0;
  });
  // (sizes as du -h and df -h print them: one decimal under 10)
  const human = (b) => { const u = ["", "K", "M", "G", "T", "P"]; let i = 0; while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; } return i === 0 ? String(b) : (b < 10 ? (Math.ceil(b * 10) / 10).toFixed(1) : String(Math.ceil(b))) + u[i]; };
  B("du", async (sh, a) => {
    let p = opts(a, "sahckbmx", "d");
    if (!p) {
      const m = a.findIndex((x) => /^--max-depth(=|$)/.test(x));
      if (m < 0) return defer(sh, a) ?? usage(sh, "du", "usage: du [-sahckbm] [-d N] [FILE]...");
      const v = a[m].includes("=") ? a[m].split("=")[1] : a[m + 1];
      p = opts([...a.slice(0, m), "-d", v, ...a.slice(m + (a[m].includes("=") ? 1 : 2))], "sahckbmx", "d");
      if (!p) return usage(sh, "du", "usage: du [-sahckbm] [-d N] [FILE]...");
    }
    const depth = p.o.s ? 0 : p.o.d !== undefined ? Number(p.o.d) : Infinity;
    const unit = p.o.b ? 1 : p.o.m ? 1048576 : 1024;
    const show = (bytes, name) => say(sh, (p.o.h ? human(bytes) : String(p.o.b ? bytes : Math.ceil(bytes / unit))) + "\t" + name + "\n");
    const seen = new Set();
    let status = 0, total = 0;
    const walk = async (path, name, level) => {
      let st;
      try { st = fs.lstatSync(path); } catch (e) { await complain(sh, "du: cannot access '" + name + "': " + errText(e)); status = 1; return 0; }
      if (st.nlink > 1 && !st.isDirectory()) { const k = st.dev + ":" + st.ino; if (seen.has(k)) return 0; seen.add(k); }
      let size = p.o.b ? st.size : (st.blocks ?? Math.ceil(st.size / 512)) * 512;
      if (st.isDirectory()) {
        let names = [];
        try { names = fs.readdirSync(path); } catch (e) { await complain(sh, "du: cannot read directory '" + name + "': " + errText(e)); status = 1; }
        for (const n of names) size += await walk(pathm.join(path, n), name === "/" ? "/" + n : name + "/" + n, level + 1);
        if (level <= depth) await show(size, name);
      } else if ((p.o.a && level <= depth) || level === 0) await show(size, name);
      return size;
    };
    for (const f of p.rest.length ? p.rest : ["."]) total += await walk(sh.resolve(f), f, 0);
    if (p.o.c) await show(total, "total");
    return status;
  });
  B("df", async (sh, a) => {
    const p = opts(a, "hkPTa");
    if (!p) return defer(sh, a) ?? usage(sh, "df", "usage: df [-hkPT] [FILE]...");
    let mounts = [];
    try { mounts = fs.readFileSync("/proc/mounts", "utf8").split("\n").filter(Boolean).map((l) => l.split(" ")); } catch {}
    const under = (path) => mounts.filter((m) => path === m[1] || path.startsWith(m[1] === "/" ? "/" : m[1] + "/")).sort((x, y) => y[1].length - x[1].length)[0];
    const rows = p.rest.length ? p.rest.map((f) => under(sh.resolve(f))).filter(Boolean) : mounts.filter((m) => m[2] === "9p" || m[1] === "/");
    // (a mount's size and use: the FS Worker's store says none)
    const out = [(p.o.h ? "Filesystem      Size  Used Avail Use% Mounted on" : "Filesystem     1K-blocks  Used Available Use% Mounted on")];
    for (const m of [...new Set(rows)]) out.push((m[0] + (p.o.T ? " " + m[2] : "")).padEnd(p.o.h ? 15 : 14) + (p.o.h ? "     -     -     -    - " : "         -     -         -    - ") + m[1]);
    await say(sh, out.join("\n") + "\n");
    return 0;
  });
  B("free", async (sh, a) => {
    const p = opts(a, "bkmght");
    if (!p) return defer(sh, a) ?? usage(sh, "free", "usage: free [-bkmgh]");
    const total = os.totalmem(), free = os.freemem(), used = total - free;
    const f = (b) => (p.o.h ? human(b) : String(Math.floor(b / (p.o.b ? 1 : p.o.m ? 1048576 : p.o.g ? 1073741824 : 1024))));
    const row = (name, v) => name.padEnd(7) + v.map((x) => x.padStart(12)).join("");
    const lines = [" ".repeat(7) + ["total", "used", "free", "shared", "buff/cache", "available"].map((x) => x.padStart(12)).join(""), row("Mem:", [f(total), f(used), f(free), f(0), f(0), f(free)]), row("Swap:", [f(0), f(0), f(0)])];
    if (p.o.t) lines.push(row("Total:", [f(total), f(used), f(free)]));
    await say(sh, lines.join("\n") + "\n");
    return 0;
  });
  B("uptime", async (sh, a) => {
    const up = os.uptime(), la = os.loadavg().map((x) => x.toFixed(2)).join(", ");
    const d = Math.floor(up / 86400), h = Math.floor((up % 86400) / 3600), m = Math.floor((up % 3600) / 60);
    if (a.includes("-p") || a.includes("--pretty")) {
      const parts = [[d, "day"], [h, "hour"], [m, "minute"]].filter(([n]) => n).map(([n, w]) => n + " " + w + (n === 1 ? "" : "s"));
      await say(sh, "up " + (parts.join(", ") || "0 minutes") + "\n");
      return 0;
    }
    if (a.length > 1) return defer(sh, a) ?? usage(sh, "uptime", "usage: uptime [-p]");
    const now = new Date(), z = (n) => String(n).padStart(2, "0");
    const since = (d ? d + " day" + (d === 1 ? "" : "s") + ", " : "") + (h ? h + ":" + z(m) : m + " min");
    await say(sh, " " + z(now.getHours()) + ":" + z(now.getMinutes()) + ":" + z(now.getSeconds()) + " up " + since + ",  0 users,  load average: " + la + "\n");
    return 0;
  });
  // file(1) for the common kinds, by their bytes (a small table of magic numbers) and, for text, its encoding.
  const fileKind = (st, b) => {
    const s = (o, t) => b.length >= o + t.length && b.toString("latin1", o, o + t.length) === t;
    const u16 = (o, le) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o)), u32 = (o, le) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
    if (s(0, "\x7fELF") && b.length >= 20) {
      const le = b[5] === 1, bits = b[4] === 2 ? "64" : "32", type = { 1: "relocatable", 2: "executable", 3: "shared object", 4: "core file" }[u16(16, le)] ?? "unknown type";
      const arch = { 3: "Intel 80386", 62: "x86-64", 183: "ARM aarch64", 40: "ARM", 243: "RISC-V" }[u16(18, le)] ?? "unknown arch";
      return ["ELF " + bits + "-bit " + (le ? "LSB" : "MSB") + " " + type + ", " + arch, "application/x-" + (type === "shared object" ? "sharedlib" : type === "executable" ? "executable" : "object")];
    }
    if (s(0, "\x1f\x8b")) return ["gzip compressed data", "application/gzip"];
    if (s(0, "BZh")) return ["bzip2 compressed data", "application/x-bzip2"];
    if (s(0, "\xfd7zXZ\0")) return ["XZ compressed data", "application/x-xz"];
    if (s(0, "(\xb5/\xfd")) return ["Zstandard compressed data", "application/zstd"];
    if (s(0, "7z\xbc\xaf\x27\x1c")) return ["7-zip archive data", "application/x-7z-compressed"];
    if (s(0, "PK\x03\x04") || s(0, "PK\x05\x06")) return ["Zip archive data", "application/zip"];
    if (s(257, "ustar")) return ["POSIX tar archive", "application/x-tar"];
    if (s(0, "%PDF-")) return ["PDF document, version " + b.toString("latin1", 5, 8), "application/pdf"];
    if (s(0, "\x89PNG\r\n\x1a\n") && b.length >= 24) return ["PNG image data, " + u32(16) + " x " + u32(20), "image/png"];
    if (s(0, "GIF8") && b.length >= 10) return ["GIF image data, version " + b.toString("latin1", 3, 6) + ", " + u16(6, true) + " x " + u16(8, true), "image/gif"];
    if (s(0, "\xff\xd8\xff")) return ["JPEG image data", "image/jpeg"];
    if (s(0, "RIFF") && s(8, "WEBP")) return ["RIFF (little-endian) data, Web/P image", "image/webp"];
    if (s(0, "\0asm") && b.length >= 8) return ["WebAssembly (wasm) binary module version 0x" + u32(4, true).toString(16) + (u32(4, true) === 1 ? " (MVP)" : ""), "application/wasm"];
    if (s(0, "SQLite format 3\0")) return ["SQLite 3.x database", "application/vnd.sqlite3"];
    if (s(0, "\xca\xfe\xba\xbe")) return ["compiled Java class data", "application/x-java-applet"];
    // text: ASCII, UTF-8 (with a BOM), else data
    const bom = s(0, "\xef\xbb\xbf"), body = bom ? b.subarray(3) : b;
    let ascii = true, text = true;
    for (const c of body) { if (c >= 0x80) ascii = false; else if (c < 0x20 && c !== 9 && c !== 10 && c !== 13 && c !== 12 && c !== 27 && c !== 8) { text = false; break; } }
    let utf8 = false;
    // (a read that cut a character at its end: up to 3 bytes of it left out)
    if (text && !ascii) { for (let cut = 0; cut < 4 && !utf8; cut++) { if (cut && st.size <= b.length) break; try { new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, body.length - cut)); utf8 = true; } catch {} } }
    if (!text || (!ascii && !utf8)) return ["data", "application/octet-stream"];
    const str = body.toString("utf8");
    const enc = ascii ? "ASCII text" : "Unicode text, UTF-8" + (bom ? " (with BOM)" : "") + " text";
    const notes = [];
    const longest = Math.max(0, ...str.split("\n").map((l) => l.length));
    if (longest > 300) notes.push("with very long lines (" + longest + ")");
    if (/\r\n/.test(str)) notes.push("with CRLF line terminators");
    else if (/\r/.test(str)) notes.push("with CR line terminators");
    if (str.length && !/\n/.test(str)) notes.push("with no line terminators");
    const charset = ascii ? "us-ascii" : "utf-8";
    const she = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(str);
    if (she) {
      const interp = pathm.basename(she[1]) === "env" && she[2] ? she[2] : pathm.basename(she[1]);
      const name = { sh: "POSIX shell script", bash: "Bourne-Again shell script", node: "Node.js script", python3: "Python script", python: "Python script", perl: "Perl script", ruby: "Ruby script" }[interp] ?? "a " + she[1] + (she[2] ? " " + she[2] : "") + " script";
      return [[name + ", " + enc + " executable", ...notes].join(", "), (interp === "sh" || interp === "bash" ? "text/x-shellscript" : interp === "node" ? "application/javascript" : interp.startsWith("python") ? "text/x-script.python" : "text/plain") + "; charset=" + charset];
    }
    const trimmed = str.trim();
    if (/^[[{]/.test(trimmed) && st.size <= b.length) { try { JSON.parse(trimmed); return ["JSON text data", "application/json; charset=" + charset]; } catch {} }
    if (/^<\?xml\s/.test(trimmed)) return [["XML 1.0 document, " + enc, ...notes].join(", "), "text/xml; charset=" + charset];
    if (/^<!doctype html|^<html[\s>]/i.test(trimmed)) return [["HTML document, " + enc, ...notes].join(", "), "text/html; charset=" + charset];
    return [[enc, ...notes].join(", "), "text/plain; charset=" + charset];
  };
  B("file", async (sh, a) => {
    let brief = false, mime = null, follow = false, sep = ":";
    const files = [];
    for (let i = 1; i < a.length; i++) {
      const x = a[i];
      if (x === "-b" || x === "--brief") brief = true;
      else if (x === "-i" || x === "--mime") mime = "full";
      else if (x === "--mime-type") mime = "type";
      else if (x === "-L" || x === "--dereference") follow = true;
      else if (x === "-h" || x === "--no-dereference") follow = false;
      else if (x === "-F") sep = a[++i] ?? ":";
      else if (x === "--") { files.push(...a.slice(i + 1)); break; }
      else if (x.startsWith("-") && x !== "-") return defer(sh, a) ?? usage(sh, "file", "usage: file [-bLhi] [--mime-type] FILE...");
      else files.push(x);
    }
    if (!files.length) return usage(sh, "file", "usage: file [-bLhi] [--mime-type] FILE...");
    for (const f of files) {
      let d, m;
      const path = sh.resolve(f);
      try {
        const st = follow ? fs.statSync(path) : fs.lstatSync(path);
        if (st.isDirectory()) [d, m] = ["directory", "inode/directory"];
        else if (st.isSymbolicLink()) [d, m] = ["symbolic link to " + fs.readlinkSync(path), "inode/symlink"];
        else if (st.isFIFO()) [d, m] = ["fifo (named pipe)", "inode/fifo"];
        else if (st.isSocket()) [d, m] = ["socket", "inode/socket"];
        else if (st.isCharacterDevice()) [d, m] = ["character special (" + (st.rdev >> 8) + "/" + (st.rdev & 0xff) + ")", "inode/chardevice"];
        else if (st.isBlockDevice()) [d, m] = ["block special", "inode/blockdevice"];
        else if (!st.size) [d, m] = ["empty", "inode/x-empty"];
        else {
          const fd = fs.openSync(path, "r"), b = Buffer.alloc(Math.min(st.size, 65536));
          try { fs.readSync(fd, b, 0, b.length, 0); } finally { fs.closeSync(fd); }
          [d, m] = fileKind(st, b);
        }
      } catch (e) { [d, m] = ["cannot open '" + f + "' (" + errText(e) + ")", "cannot open"]; }
      const what = mime === "type" ? m.split(";")[0] : mime ? (m.includes(";") ? m : m + "; charset=binary") : d;
      await say(sh, (brief ? "" : f + sep + " ") + what + "\n");
    }
    return 0;
  });
  B("tree", async (sh, a) => {
    let all = false, dirsOnly = false, depth = Infinity, report = true, ignore = null;
    const roots = [];
    for (let i = 1; i < a.length; i++) {
      const x = a[i];
      if (x === "-a") all = true;
      else if (x === "-d") dirsOnly = true;
      else if (x === "-L") { depth = Number(a[++i]); if (!(depth >= 1)) { await complain(sh, "tree: Invalid level, must be greater than 0."); return 1; } }
      else if (x === "-I") { const g = (a[++i] ?? "").split("|").map((q) => new RegExp("^" + q.replace(/[.+^{}()$[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$")); ignore = (n) => g.some((r) => r.test(n)); }
      else if (x === "--noreport") report = false;
      else if (x.startsWith("-")) return defer(sh, a) ?? usage(sh, "tree", "usage: tree [-ad] [-L LEVEL] [-I PATTERN] [--noreport] [DIR]...");
      else roots.push(x);
    }
    let dirs = 0, files = 0;
    const lines = [];
    const walk = (path, prefix, level) => {
      let names;
      try { names = fs.readdirSync(path).filter((n) => (all || !n.startsWith(".")) && !(ignore && ignore(n))).sort((x, y) => (x.toLowerCase() < y.toLowerCase() ? -1 : x.toLowerCase() > y.toLowerCase() ? 1 : 0)); } catch { return; }
      const entries = names.map((n) => { const p = pathm.join(path, n); let st = null; try { st = fs.lstatSync(p); } catch {} return { n, p, st }; }).filter((e) => !dirsOnly || e.st?.isDirectory());
      entries.forEach((e, k) => {
        const last = k === entries.length - 1;
        const link = e.st?.isSymbolicLink() ? " -> " + (() => { try { return fs.readlinkSync(e.p); } catch { return "?"; } })() : "";
        lines.push(prefix + (last ? "└── " : "├── ") + e.n + link);
        if (e.st?.isDirectory()) { dirs++; if (level < depth) walk(e.p, prefix + (last ? "    " : "│   "), level + 1); }
        else files++;
      });
    };
    for (const r of roots.length ? roots : ["."]) {
      const path = sh.resolve(r);
      if (!isDir(path)) { lines.push(r + "  [error opening dir]"); continue; }
      lines.push(r);
      walk(path, "", 1);
    }
    if (report) lines.push("", dirs + " director" + (dirs === 1 ? "y" : "ies") + (dirsOnly ? "" : ", " + files + " file" + (files === 1 ? "" : "s")));
    await say(sh, lines.join("\n") + "\n");
    return 0;
  });
  // (a filter's input: its files, else stdin)
  const inputOf = async (sh, files) => {
    const stdin = async () => { const parts = []; for (let ch; (ch = await readSome(sh, 0)) !== null; ) parts.push(ch); return Buffer.concat(parts).toString(); };
    if (!files.length) return [await stdin()];
    const out = [];
    for (const f of files) out.push(f === "-" ? await stdin() : fs.readFileSync(sh.resolve(f), "utf8"));
    return out;
  };
  B("rev", async (sh, a) => {
    if (a.slice(1).some((x) => x.startsWith("-") && x !== "-")) return defer(sh, a) ?? usage(sh, "rev", "usage: rev [FILE]...");
    let texts;
    try { texts = await inputOf(sh, a.slice(1)); } catch (e) { await complain(sh, "rev: " + errText(e)); return 1; }
    for (const t of texts) {
      const lines = t.split("\n"), end = t.endsWith("\n");
      if (end) lines.pop();
      await say(sh, lines.map((l) => [...l].reverse().join("")).join("\n") + (end ? "\n" : ""));
    }
    return 0;
  });
  B("column", async (sh, a) => {
    let table = false, sepIn = null, sepOut = "  ";
    const files = [];
    for (let i = 1; i < a.length; i++) {
      const x = a[i];
      if (x === "-t" || x === "--table") table = true;
      else if (x === "-s" || x === "--separator") sepIn = a[++i];
      else if (x === "-o" || x === "--output-separator") sepOut = a[++i];
      else if (/^-s./.test(x)) sepIn = x.slice(2);
      else if (/^-t./.test(x) && /^-t(s.+)$/.test(x)) { table = true; sepIn = x.slice(3); }
      else if (x.startsWith("-") && x !== "-") return defer(sh, a) ?? usage(sh, "column", "usage: column [-t] [-s SEP] [-o SEP] [FILE]...");
      else files.push(x);
    }
    let texts;
    try { texts = await inputOf(sh, files); } catch (e) { await complain(sh, "column: " + errText(e)); return 1; }
    const lines = texts.join("").split("\n").filter((l) => l.trim() !== "");
    const len = (x) => [...x].length;
    if (table) {
      const split = (l) => (!sepIn ? l.trim().split(/\s+/) : l.split(new RegExp("[" + sepIn.replace(/[\]\\^-]/g, "\\$&") + "]+")));
      const rows = lines.map(split), width = [];
      for (const r of rows) r.forEach((c, k) => (width[k] = Math.max(width[k] ?? 0, len(c))));
      await say(sh, rows.map((r) => r.map((c, k) => (k === r.length - 1 ? c : c + " ".repeat(width[k] - len(c)))).join(sepOut)).join("\n") + (rows.length ? "\n" : ""));
      return 0;
    }
    // (entries in columns, down first, to the terminal's width: tab stops of 8)
    const cols = Number(sh.get("COLUMNS")) || process.stdout.columns || 80, longest = Math.max(0, ...lines.map(len)), w = longest + 8 - (longest % 8);
    const per = Math.max(1, Math.floor(cols / w)), rowsN = Math.ceil(lines.length / per);
    let out = "";
    for (let r = 0; r < rowsN; r++) {
      const cells = [];
      for (let c = 0; c < per; c++) { const k = c * rowsN + r; if (k < lines.length) cells.push(lines[k]); }
      out += cells.map((x, k) => (k === cells.length - 1 ? x : x + " ".repeat(w - len(x)))).join("") + "\n";
    }
    await say(sh, out);
    return 0;
  });

  // ---------------------------------------------------------------- the shell's start
  async function finish(sh, code) {
    sh.status = code;
    try { await runExitTrap(sh); } catch {}
    try { sh.history?.save(); } catch {}
    process.exitCode = code;
    // (what it wrote goes out first)
    process.exit(code);
  }
  /** Runs a script's text; a syntax error is said, and ends a non-interactive shell (2). */
  async function runSource(sh, src) {
    let ast;
    try { ast = new Parser(src).program(); }
    catch (e) { if (!(e instanceof SyntaxErr)) throw e; await msg(sh, e.message); return 2; }
    if (sh.opts.n) return 0;
    return runList(sh, ast);
  }
  let ignoring = false;
  function ignoreInteractive() {
    // An interactive shell is not ended by the terminal's ^C, ^\ or ^Z (they end its foreground job).
    if (ignoring) return;
    ignoring = true;
    for (const s of ["SIGINT", "SIGQUIT", "SIGTSTP", "SIGTTIN", "SIGTTOU"]) try { process.on(s, () => { if (s === "SIGINT") interrupted = true; }); } catch {}
  }
  let interrupted = false;

  /** PS1's escapes (ash's): \w \W \u \h \H \$ \n \\ \[ \] \e. */
  function prompt(sh, text) {
    const home = sh.get("HOME") ?? "";
    const cwd = sh.cwd, short = home && (cwd === home || cwd.startsWith(home + "/")) ? "~" + cwd.slice(home.length) : cwd;
    return text.replace(/\\([wWuhHn$\\\[\]e])/g, (_, c) => ({ w: short, W: cwd === "/" ? "/" : pathm.basename(short), u: sh.get("USER") ?? "root", h: (sh.get("HOSTNAME") ?? "webpod").split(".")[0], H: sh.get("HOSTNAME") ?? "webpod", $: process.getuid?.() === 0 || (sh.get("USER") ?? "root") === "root" ? "#" : "$", n: "\n", "\\": "\\", "[": "", "]": "", e: "\x1b" })[c]);
  }
  const OSC = (s) => (process.env.WEBPOD_SHELL_INTEGRATION === "1" || shIntegration ? "\x1b]633;" + s + "\x07" : "");
  let shIntegration = false;

  async function interactive(sh) {
    const readline = require("readline");
    sh.interactive = true;
    ignoreInteractive();
    const histFile = sh.get("HISTFILE") ?? pathm.join(sh.get("HOME") ?? "/root", ".ash_history");
    let history = [];
    try { history = fs.readFileSync(histFile, "utf8").split("\n").filter(Boolean).reverse().slice(0, 1000); } catch {}
    const completer = (line) => {
      const m = /(\S*)$/.exec(line), word = m[1];
      const before = line.slice(0, line.length - word.length);
      const first = !/\S/.test(before.replace(/.*[;&|(]\s*/, ""));
      let hits = [];
      if (first && !word.includes("/")) {
        const names = new Set([...Object.keys(BUILTINS), ...sh.funcs.keys(), ...sh.aliases.keys()]);
        for (const d of (sh.get("PATH") ?? "").split(":")) { try { for (const n of fs.readdirSync(pathm.resolve(sh.cwd, d || "."))) names.add(n); } catch {} }
        hits = [...names].filter((n) => n.startsWith(word)).sort();
      } else {
        const expanded = word.startsWith("~") ? (sh.get("HOME") ?? "") + word.slice(1) : word;
        const dir = expanded.includes("/") ? expanded.slice(0, expanded.lastIndexOf("/") + 1) : "";
        const base = expanded.slice(dir.length);
        try {
          for (const n of fs.readdirSync(pathm.resolve(sh.cwd, dir || ".")).sort()) {
            if (!n.startsWith(base) || (n.startsWith(".") && !base.startsWith("."))) continue;
            const shown = (word.startsWith("~") ? "~" + (dir.slice((sh.get("HOME") ?? "").length)) : dir) + n;
            hits.push(shown + (isDir(pathm.resolve(sh.cwd, dir || ".", n)) ? "/" : ""));
          }
        } catch {}
      }
      return [hits, word];
    };
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, history, historySize: 1000, removeHistoryDuplicates: true, completer, tabSize: 8 });
    sh.history = { save: () => fs.writeFileSync(histFile, [...rl.history].reverse().join("\n") + "\n") };
    let buffer = "";
    const ps1 = () => prompt(sh, sh.get("PS1") ?? "\\w \\$ ");
    const show = () => {
      process.stdout.write(OSC("P;Cwd=" + sh.cwd) + OSC("A"));
      rl.setPrompt(buffer ? sh.get("PS2") ?? "> " : ps1() + OSC("B"));
      rl.prompt();
    };
    // PROMPT_COMMAND (bash's): run before each primary prompt, $? as it was for it and after it.
    const promptCommand = async () => {
      const text = sh.get("PROMPT_COMMAND");
      if (!text) return;
      const status = sh.status;
      try { await runSource(sh, text); }
      catch (e) {
        if (e instanceof ShellExit) { rl.close(); return finish(sh, e.code); }
        await ended(sh, e);
      }
      sh.status = status;
    };
    rl.on("SIGINT", () => {
      buffer = "";
      rl.write(null, { ctrl: true, name: "u" });
      process.stdout.write("^C\n");
      sh.status = 130;
      void promptCommand().then(show);
    });
    rl.on("SIGTSTP", () => {});
    const lines = [];
    let waiting = null, closed = false;
    rl.on("line", (l) => { lines.push(l); waiting?.(); });
    rl.on("close", () => { closed = true; waiting?.(); });
    await promptCommand();
    show();
    for (;;) {
      while (!lines.length && !closed) await new Promise((r) => (waiting = r));
      waiting = null;
      if (!lines.length && closed) break;
      buffer += lines.shift() + "\n";
      let ast;
      try {
        const p = new Parser(buffer);
        p.lx.strictHeredoc = true;
        ast = p.program();
      } catch (e) {
        if (e instanceof SyntaxErr && e.incomplete) { show(); continue; }
        if (!(e instanceof SyntaxErr) && !(e instanceof ExpandErr)) throw e;
        await msg(sh, e.message);
        buffer = "";
        sh.status = 2;
        await promptCommand();
        show();
        continue;
      }
      const text = buffer.replace(/\n$/, "");
      buffer = "";
      if (ast.items.length) {
        // The job has the terminal: the line's cooked mode, its keys (this side reads none meanwhile).
        rl.pause();
        try { process.stdin.setRawMode?.(false); } catch {}
        process.stdout.write(OSC("E;" + text.replace(/[\x00-\x1f;\\]/g, (c) => "\\x" + c.charCodeAt(0).toString(16).padStart(2, "0"))) + OSC("C"));
        interrupted = false;
        sh.lineText = text;
        try { await runList(sh, ast); }
        catch (e) {
          if (e instanceof ShellExit) { rl.close(); return finish(sh, e.code); }
          if (e instanceof LoopCtl || e instanceof ReturnCtl) {}
          else if (e instanceof ExpandErr || e instanceof SyntaxErr) { await msg(sh, e.message); sh.status = 2; }
          else { await msg(sh, String(e?.message ?? e)); sh.status = 2; }
        }
        if (interrupted) process.stdout.write("\n");
        process.stdout.write(OSC("D;" + sh.status));
        for (const j of sh.jobs?.list.values() ?? []) if (j.done && !j.told) { j.told = true; process.stderr.write("[" + j.id + "]+  Done" + (j.status ? "(" + j.status + ")" : "") + "  " + j.text + "\n"); }
        await promptCommand();
        try { process.stdin.setRawMode?.(true); } catch {}
        rl.resume();
      } else await promptCommand();
      show();
    }
    process.stdout.write("\n");
    return finish(sh, sh.status);
  }

  async function main() {
    const sh = new Shell();
    sh.pid = process.pid;
    // The environment as it was: node's own variables were WEBPOD_SH_NODE_<x> for this process (the route's).
    for (const [k, v] of Object.entries(process.env)) {
      const name = k.startsWith("WEBPOD_SH_NODE_") ? k.slice(10) : k;
      if (!NAME.test(name)) continue;
      sh.vars.set(name, v);
      sh.exported.add(name);
    }
    if (process.env.WEBPOD_SHELL_INTEGRATION === "1") { shIntegration = true; sh.vars.delete("WEBPOD_SHELL_INTEGRATION"); sh.exported.delete("WEBPOD_SHELL_INTEGRATION"); }
    if (!sh.vars.has("PWD") || sh.resolve(sh.vars.get("PWD")) !== sh.cwd) { sh.vars.set("PWD", sh.cwd); sh.exported.add("PWD"); }
    if (!sh.vars.has("PS4")) sh.vars.set("PS4", "+ ");
    if (!sh.vars.has("OPTIND")) sh.vars.set("OPTIND", "1");
    sh.vars.set("PPID", String(process.ppid ?? 0));
    // sh's arguments: options, then -c's string (and $0, $1...), a script (and its arguments), or -s.
    const args = process.argv.slice(process.argv[1] === "--" ? 2 : 1);
    if (args[0] === "--") args.shift();
    let cmd = null, login = (process.argv0 ?? "").startsWith("-"), forceI = false, stdinScript = false, rcfile = null, i = 0;
    for (; i < args.length; i++) {
      const a = args[i];
      if (a === "--" || a === "-") { i++; break; }
      if (a === "-c") { cmd = args[++i]; continue; }
      if (a === "--login") { login = true; continue; }
      // bash's long options: its startup files (wsh reads none of bash's; --rcfile's is read where ENV's would be), its
      // line editing, its POSIX mode (wsh is ash's), --verbose (-v)
      if (a === "--noprofile" || a === "--norc" || a === "--noediting" || a === "--posix") continue;
      if (a === "--rcfile" || a === "--init-file") { rcfile = args[++i] ?? null; continue; }
      if (a === "--verbose") { sh.opts.v = true; continue; }
      if (a.startsWith("--")) { process.stderr.write("sh: " + a + ": invalid option\n"); process.exit(2); }
      if (a === "-o" || a === "+o") { const n = args[++i]; if (OPT_NAMES[n]) sh.opts[OPT_NAMES[n]] = a === "-o"; continue; }
      if (/^[-+][a-zA-Z]+$/.test(a)) {
        for (const c of a.slice(1)) {
          if (c === "c" && a[0] === "-") { cmd = args[++i]; continue; }
          if (c === "i") { forceI = a[0] === "-"; continue; }
          if (c === "l") { login = true; continue; }
          if (c === "s") { stdinScript = true; continue; }
          if ("euxfnvCa".includes(c)) sh.opts[c] = a[0] === "-";
          else { process.stderr.write("sh: Illegal option " + a[0] + c + "\n"); process.exit(2); }
        }
        continue;
      }
      break;
    }
    const rest = args.slice(i);
    if (cmd !== null) {
      if (rest.length) { sh.name = rest[0]; sh.params = rest.slice(1); }
      try { return finish(sh, await runSource(sh, cmd)); }
      catch (e) { return finish(sh, await ended(sh, e)); }
    }
    if (!stdinScript && rest.length) {
      sh.name = rest[0];
      sh.params = rest.slice(1);
      let src;
      try { src = fs.readFileSync(sh.resolve(rest[0]), "utf8"); }
      catch (e) { process.stderr.write("sh: can't open '" + rest[0] + "': " + errText(e) + "\n"); return finish(sh, 127); }
      if (src.startsWith("#!")) src = src.slice(src.indexOf("\n") + 1 || src.length);
      try { return finish(sh, await runSource(sh, src)); }
      catch (e) { return finish(sh, await ended(sh, e)); }
    }
    sh.params = rest;
    const tty = require("tty");
    const isI = forceI || (tty.isatty(0) && tty.isatty(2));
    if (isI) sh.interactive = true;
    if (login) {
      for (const f of ["/etc/profile", pathm.join(sh.get("HOME") ?? "/root", ".profile")]) {
        if (!exists(f)) continue;
        try { await BUILTINS["."](sh, [".", f]); } catch (e) { if (e instanceof ShellExit) return finish(sh, e.code); }
      }
    }
    if (isI && (rcfile !== null || sh.get("ENV"))) {
      try { const f = rcfile ?? await expandOne(sh, sh.get("ENV")); if (exists(sh.resolve(f))) await BUILTINS["."](sh, [".", f]); } catch (e) { if (e instanceof ShellExit) return finish(sh, e.code); }
    }
    if (isI && tty.isatty(0)) return interactive(sh);
    // The script from stdin, as it comes.
    const parts = [];
    for (let c; (c = await readSome(sh, 0)) !== null; ) parts.push(c);
    try { return finish(sh, await runSource(sh, Buffer.concat(parts).toString())); }
    catch (e) { return finish(sh, await ended(sh, e)); }
  }
  async function ended(sh, e) {
    if (e instanceof ShellExit) return e.code;
    if (e instanceof ReturnCtl) return e.code;
    if (e instanceof LoopCtl) return sh.status;
    if (e instanceof ExpandErr) { await msg(sh, e.message); return e.code; }
    if (e instanceof SyntaxErr) { await msg(sh, e.message); return 2; }
    await msg(sh, String(e?.stack ?? e));
    return 2;
  }
  // (EPIPE on this process's own stdout: as a shell killed by SIGPIPE, quietly)
  process.stdout.on?.("error", () => {});
  return main();
}

export const WSH_SOURCE = "(" + wshMain.toString() + ")()";
/** What a host process evaluates for sh (node -e WSH_EVAL -- <sh's arguments>): the shell its Worker has. */
export const WSH_EVAL = 'eval(globalThis[Symbol.for("webpod.host")].wsh)';
