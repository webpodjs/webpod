// V8's code coverage (inspector Profiler.startPreciseCoverage / takePreciseCoverage) for the code host mode compiles
//: the realm's engine has no coverage of its own a program can read, so code compiled while precise
// coverage is on is instrumented to count what V8's IncBlockCounter bytecodes count, at the same source ranges, and
// takePreciseCoverage post-processes those counts as V8 does (src/debug/debug-coverage.cc). What
// @vitest/coverage-v8 reads of it (the count at each offset) is then V8's.
//  - The source ranges are V8's parser's (src/ast/ast-source-ranges.h, src/parsing/parser-base.h); the continuations
//    it drops are SourceRangeAstVisitor's; the counters that exist are those of the code the BytecodeGenerator
//    visits (not dead code after a jump nor constant branches), with its quirks (for (let ...) loops with a closure
//    are desugared: their continuation counts iterations; class member initializers and PIFEs compile eagerly).
//  - The instrumented code only adds text, no line break: positions map back (positionMap: stack traces) and the
//    added text is recognisable (strip: Function.prototype.toString shows the original).
//  - Only code under no node_modules with a file: URL (what coverage tools keep) is instrumented, and only once
//    precise coverage is on: code compiled before is not reported (V8 reports it without block counts).
export const coverage = (() => {
  /**
   * instrument(source, { parse, id, kind }) -> { code, fns, slots, slotFn, inserts }
   *  - kind: "script" (vm.Script), "module" (an ES module), "function" (a CommonJS module, a vm.compileFunction body)
   *  - fns: [{ start, end, name, parent, slot, eager }] the functions V8 makes SharedFunctionInfos for; parent: the
   *    function whose compilation makes them (-1: the top level); slot: their own counter
   *  - slots: [start, end] per counter (end -1: a continuation, rewritten to a range after; -2/-2: a function's own)
   *  - slotFn: the function each counter is of; inserts: [position, text] added, in order
   * The code counts into the global __wp_c$<id> (counters()): a name of ours (__wp_), which a vm context's scopes leave
   * to this realm's global.
   */
  function instrument(source, { parse, id, kind = "script" }) {
    const tokens = [];
    const ast = parse(source, { ecmaVersion: "latest", sourceType: kind === "function" ? "commonjs" : kind, allowHashBang: true, onToken: tokens });
    const V = "__wp_c$" + id;
    const ins = []; // [pos, level, before, text]
    const fns = [];
    const slots = [];
    const slotFn = [];

    // --- tokens
    const tokIdx = (pos) => { let lo = 0, hi = tokens.length; while (lo < hi) { const m = (lo + hi) >> 1; if (tokens[m].start < pos) lo = m + 1; else hi = m; } return lo; };
    const label = (t) => t?.type.label;
    const findTok = (pos, l) => { for (let i = tokIdx(pos); i < tokens.length; i++) if (label(tokens[i]) === l) return tokens[i]; return null; };
    const prevTokEnd = (pos) => { let i = tokIdx(pos) - 1; while (i >= 0 && tokens[i].end > pos) i--; return i >= 0 ? tokens[i].end : 0; };
    const parenthesized = (n) => label(tokens[tokIdx(n.start) - 1]) === "(" && label(tokens[tokIdx(n.end)]) === ")";
    // V8's PositionAfterSemicolon: after a ';' that follows, else the end of the last token.
    const afterSemicolon = (end) => { const t = tokens[tokIdx(end)]; return label(t) === ";" ? t.end : end; };

    const noGroup = (x) => { if (x) x.$noGroup = true; };
    // The "(" that do not group (arguments, parameters, statements' heads): V8 parses only a grouping one as a primary
    // expression.
    const syntaxParens = new Set();
    {
      const at = (pos) => { const t = findTok(pos, "("); if (t) syntaxParens.add(t.start); };
      const walk = (n) => {
        if (!n || typeof n !== "object") return;
        if (Array.isArray(n)) { for (const x of n) walk(x); return; }
        if (typeof n.type !== "string") return;
        switch (n.type) {
          case "CallExpression": at(n.callee.end); break;
          case "NewExpression": { const t = tokens[tokIdx(n.callee.end)]; let i = tokIdx(n.callee.end); while (label(tokens[i]) === ")") i++; if (n.arguments.length || label(tokens[i]) === "(") syntaxParens.add(tokens[i].start); break; }
          case "ImportExpression": at(n.start); break;
          case "FunctionDeclaration": case "FunctionExpression": at(n.id ? n.id.end : n.start); break;
          case "ArrowFunctionExpression": { const i = tokIdx(n.start) + (n.async ? 1 : 0); if (label(tokens[i]) === "(") syntaxParens.add(tokens[i].start); break; }
          case "IfStatement": case "WhileStatement": case "SwitchStatement": case "WithStatement": case "ForStatement": case "ForInStatement": case "ForOfStatement": at(n.start); break;
          case "DoWhileStatement": at(n.body.end); break;
          case "CatchClause": if (n.param) at(n.start); break;
        }
        for (const k of Object.keys(n)) if (k !== "type" && k[0] !== "$" && typeof n[k] === "object") walk(n[k]);
      };
      walk(ast);
    }
    const groupParen = (t) => label(t) === "(" && !syntaxParens.has(t.start);
    // V8's PIFE heuristic: "(function" (a grouping parenthesis) is parsed and compiled with the code around it.
    const pife = (n) => n.type === "FunctionExpression" && groupParen(tokens[tokIdx(n.start) - 1]) && (tokens[tokIdx(n.start)].value === "function" || (n.async && tokens[tokIdx(n.start) + 1]?.value === "function"));
    const STMT = (k) => V + "[" + k + "]++;";
    const AFTER = (k) => ";++" + V + "[" + k + "];";
    const OPEN = "{/*__wpc$*/", CLOSE = "/*__wpc$*/}", ECLOSE = "/*__wpc$*/)";
    const slot = (f, start, end) => { slots.push(start, end); slotFn.push(f.fn); return slotFn.length - 1; };
    const put = (pos, level, before, text) => ins.push([pos, level, before ? 1 : 0, text]);
    const wrapExpr = (n, d, open) => { put(n.start, d + 0.2, true, open); put(n.end, d + 0.2, false, ECLOSE); };

    // --- V8's constant folding of conditions (Expression::ToBooleanIsTrue/False on literals; the parser folds !, unary
    // -/+/~ and arithmetic on number literals)
    const lit = (n) => {
      switch (n.type) {
        case "Literal":
          if (n.regex) return undefined;
          return { v: n.bigint !== undefined ? BigInt(n.bigint) : n.value };
        case "TemplateLiteral":
          return n.expressions.length === 0 ? { v: n.quasis[0].value.cooked } : undefined;
        case "UnaryExpression": {
          const a = lit(n.argument);
          if (!a) return undefined;
          if (n.operator === "!") return { v: !a.v };
          if (typeof a.v !== "number") return undefined;
          if (n.operator === "-") return { v: -a.v };
          if (n.operator === "+") return a;
          if (n.operator === "~") return { v: ~a.v };
          return undefined;
        }
        case "BinaryExpression": {
          const a = lit(n.left), b = lit(n.right);
          if (!a || !b || typeof a.v !== "number" || typeof b.v !== "number") return undefined;
          const x = a.v, y = b.v;
          switch (n.operator) {
            case "+": return { v: x + y }; case "-": return { v: x - y }; case "*": return { v: x * y }; case "/": return { v: x / y };
            case "%": return { v: x % y }; case "**": return { v: x ** y }; case "|": return { v: x | y }; case "&": return { v: x & y };
            case "^": return { v: x ^ y }; case "<<": return { v: x << y }; case ">>": return { v: x >> y }; case ">>>": return { v: x >>> y };
          }
          return undefined;
        }
      }
      return undefined;
    };
    const litBool = (n) => { const l = lit(n); return l ? !!l.v : undefined; };
    const isNullish = (n) => (n.type === "Literal" && n.value === null && !n.regex) || (n.type === "Identifier" && n.name === "undefined");
    const literalNotNullish = (n) => { const l = lit(n); return !!l && l.v !== null && l.v !== undefined; };

    // --- pass 1: continuation ranges (parser + SourceRangeAstVisitor)
    // node.$c: the continuation's start, or -1 (none / removed). TryStatement with catch and finally: $cc, the inner
    // try-catch's.
    const isFn = (n) => n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression";
    // V8's FunctionState::contains_function_or_eval within a statement: a function literal (classes have one) or a
    // possible direct eval call.
    const hasFnOrEval = (n) => {
      if (!n || typeof n !== "object") return false;
      if (Array.isArray(n)) return n.some(hasFnOrEval);
      if (typeof n.type !== "string") return false;
      if (isFn(n) || n.type === "ClassDeclaration" || n.type === "ClassExpression") return true;
      if (n.type === "CallExpression" && !n.optional && n.callee.type === "Identifier" && n.callee.name === "eval") return true;
      for (const k of Object.keys(n)) if (k[0] !== "$" && k !== "type" && typeof n[k] === "object" && hasFnOrEval(n[k])) return true;
      return false;
    };
    const contOf = (n) => {
      switch (n.type) {
        case "BlockStatement": case "StaticBlock": case "ReturnStatement": case "BreakStatement": case "ContinueStatement": case "ThrowStatement": case "SwitchStatement":
          return n.end;
        case "IfStatement": return (n.alternate ?? n.consequent).end;
        case "ForStatement": case "ForInStatement": case "ForOfStatement": case "WhileStatement": case "DoWhileStatement": return n.body.end;
        case "TryStatement": return n.finalizer ? n.finalizer.end : n.handler.body.end;
        case "AwaitExpression": case "YieldExpression": return afterSemicolon(n.end);
      }
      return undefined;
    };
    // The statements V8 keeps in a list: function declarations are hoisted (except sloppy block functions), empty
    // statements and imports dropped.
    const v8Last = (list, sloppyBlock) => {
      for (let i = list.length - 1; i >= 0; i--) {
        const s = list[i];
        if (s.type === "EmptyStatement" || s.type === "ImportDeclaration" || s.type === "ExportAllDeclaration") continue;
        if (s.type === "ExportNamedDeclaration" && !s.declaration) continue;
        if (s.type === "FunctionDeclaration" && !(sloppyBlock && !s.async && !s.generator)) continue;
        if ((s.type === "ExportNamedDeclaration" || s.type === "ExportDefaultDeclaration") && s.declaration?.type === "FunctionDeclaration") continue;
        return s;
      }
      return null;
    };
    // V8 puts some statements in a block of their own (no source range): for loops declaring let/const
    // (DesugarLexicalBindingsInForStatement, CreateForEachStatementTDZ), a switch declaring in its cases
    // (RewriteSwitchStatement). Then they are not the list's last statement.
    const lexical = (d) => d?.type === "VariableDeclaration" && d.kind !== "var";
    const blocked = (s) => {
      if (s.type === "ForStatement") return lexical(s.init);
      if (s.type === "ForInStatement" || s.type === "ForOfStatement") return lexical(s.left);
      if (s.type === "SwitchStatement") return s.cases.some((c) => c.consequent.some((x) => lexical(x) || x.type === "ClassDeclaration" || x.type === "FunctionDeclaration"));
      return false;
    };
    const removeCont = (s) => {
      while (s && s.type === "LabeledStatement") s = s.body;
      if (s && s.$c !== undefined && !blocked(s)) s.$c = -1;
    };
    const removeLast = (list, sloppyBlock) => removeCont(v8Last(list, sloppyBlock));
    const useStrict = (body) => { for (const s of body) { if (!s.directive) break; if (s.directive === "use strict") return true; } return false; };

    // Walks a function's code (not the functions in it) in V8's AST order. seen: SourceRangeAstVisitor's positions.
    const p1fns = [];
    const p1 = (n, seen, strict) => {
      if (!n || typeof n !== "object") return;
      if (Array.isArray(n)) { for (const x of n) p1(x, seen, strict); return; }
      if (typeof n.type !== "string") return;
      if (isFn(n)) { p1fns.push([n, strict]); return; }
      if (n.type === "ClassDeclaration" || n.type === "ClassExpression") {
        p1(n.superClass, seen, true);
        for (const e of n.body.body) {
          if (e.computed) p1(e.key, seen, true);
          if (e.type === "MethodDefinition") p1fns.push([e.value, true]);
        }
        // the initializers: functions of their own
        const inst = n.body.body.filter((e) => e.type === "PropertyDefinition" && !e.static);
        const stat = n.body.body.filter((e) => (e.type === "PropertyDefinition" && e.static) || e.type === "StaticBlock");
        if (inst.length) { const s2 = new Set(); for (const e of inst) p1(e.value, s2, true); }
        if (stat.length) { const s2 = new Set(); for (const e of stat) p1(e.type === "StaticBlock" ? e : e.value, s2, true); }
        return;
      }
      const c = contOf(n);
      if (c !== undefined) {
        if (seen.has(c)) n.$c = -1; else { seen.add(c); n.$c = c; }
        if (n.type === "TryStatement" && n.handler && n.finalizer) {
          // the inner try-catch (no position of its own) comes after the outer try-finally
          const c2 = n.handler.body.end;
          if (seen.has(c2)) n.$cc = -1; else { seen.add(c2); n.$cc = c2; }
        }
      }
      for (const k of Object.keys(n)) {
        if (k === "type" || k === "start" || k === "end" || k[0] === "$") continue;
        const v = n[k];
        if (v && typeof v === "object") p1(v, seen, strict);
      }
      switch (n.type) {
        case "BlockStatement": removeLast(n.body, !strict); break;
        case "StaticBlock": removeLast(n.body, false); break;
        case "SwitchStatement": for (const cl of n.cases) removeLast(cl.consequent, !strict); break;
        case "TryStatement": removeCont(n.block); break;
      }
    };
    const p1fn = (fnNode, strict) => {
      const s = strict || (fnNode.body.type === "BlockStatement" && useStrict(fnNode.body.body));
      const seen = new Set();
      p1(fnNode.params, seen, s);
      if (fnNode.body.type === "BlockStatement") {
        p1(fnNode.body.body, seen, s);
        removeLast(fnNode.body.body, false);
      } else p1(fnNode.body, seen, s);
    };
    {
      const strict = kind === "module" || useStrict(ast.body);
      const seen = new Set();
      p1(ast.body, seen, strict);
      removeLast(ast.body, false);
      while (p1fns.length) p1fn(...p1fns.pop());
    }

    // --- pass 2: what the BytecodeGenerator visits; counters and their increments
    const newFn = (start, end, name, parent) => {
      const idx = fns.length;
      const fn = { start, end, name, parent, slot: -1 };
      fns.push(fn);
      fn.slot = slot({ fn: idx }, -2, -2);
      return idx;
    };
    const after = (n) => (n.$after ??= []);
    const contSlot = (n, f) => { if (n.$c >= 0) slot(f, n.$c, -1); };
    const contCounter = (n, f) => { if (n.$c >= 0) after(n).push(AFTER(slot(f, n.$c, -1))); };
    const placeAfter = (n, d) => { if (n.$after) { for (const t of n.$after) put(n.end, d + 0.5, false, t); n.$after = null; } };

    const target = (f, n, kind, d) => {
      const name = n.label?.name;
      for (let i = f.targets.length - 1; i >= 0; i--) {
        const t = f.targets[i];
        if (name ? t.labels.includes(name) : kind === "break" ? t.loop || t.sw : t.loop) {
          t[kind] = true;
          // leaving a desugared loop's iteration: its continuation
          if (t.k >= 0) { put(n.start, d + 0.3, true, OPEN + STMT(t.k)); put(n.end, d + 0.3, false, CLOSE); }
          return;
        }
      }
    };
    const pushT = (f, labels, loop, sw) => { const t = { labels: labels ?? [], loop, sw, break: false, continue: false }; f.targets.push(t); return t; };

    // function declarations of a scope's statement list (hoisted: visited with the scope, live or not)
    const hoist = (list, f, d) => {
      for (const s of list) {
        const decl = s.type === "ExportNamedDeclaration" || s.type === "ExportDefaultDeclaration" ? s.declaration : s;
        if (decl?.type === "FunctionDeclaration") F(decl, f, d, decl.start);
      }
    };
    const L = (list, f, d) => {
      hoist(list, f, d);
      for (const s of list) {
        const dead = S(s, f, d);
        placeAfter(s, d);
        if (dead) return true;
      }
      return false;
    };
    // A statement in a single-statement position (if/else branch, loop body): counter k (or -1) when it starts; what
    // follows it (continuation counters) inside a block around it.
    // tail: what is counted when it completes, inside the loop (a desugared loop's continuation)
    const branch = (s, f, d, k, tail) => {
      let dead;
      if (s.type === "FunctionDeclaration") { F(s, f, d, s.start); dead = false; } else dead = S(s, f, d);
      const afters = s.$after;
      s.$after = null;
      if (s.type === "BlockStatement" && !afters?.length) {
        if (k >= 0) put(s.start + 1, d + 0.6, true, STMT(k));
        for (const t of tail ?? []) put(s.end - 1, d + 0.6, true, t);
      } else if (k >= 0 || afters?.length || tail?.length) {
        put(s.start, d + 0.2, true, OPEN + (k >= 0 ? STMT(k) : ""));
        for (const t of afters ?? []) put(s.end, d + 0.5, false, t);
        for (const t of tail ?? []) put(s.end, d + 0.3, false, t);
        put(s.end, d + 0.2, false, CLOSE);
      }
      return dead;
    };
    const B = (n, f, d, labels, k = -1) => {
      const t = labels ? pushT(f, labels, false, false) : null;
      if (k >= 0) put(n.start + 1, d + 0.6, true, STMT(k));
      const dead = L(n.body, f, d + 1);
      if (t) f.targets.pop();
      contCounter(n, f);
      return dead && !t?.break;
    };
    const loopLabels = (n) => n.$labels ?? null;

    const S = (n, f, d) => {
      switch (n.type) {
        case "ExpressionStatement": E(n.expression, f, d + 1); return false;
        case "VariableDeclaration": D(n, f, d); return false;
        case "FunctionDeclaration": return false;
        case "ClassDeclaration": C(n, f, d + 1); return false;
        case "EmptyStatement": case "DebuggerStatement": case "ImportDeclaration": case "ExportAllDeclaration": return false;
        case "ExportNamedDeclaration": if (n.declaration) return S(n.declaration, f, d); return false;
        case "ExportDefaultDeclaration": {
          const x = n.declaration;
          if (x.type === "FunctionDeclaration") return false;
          if (x.type === "ClassDeclaration") C(x, f, d + 1); else E(x, f, d + 1);
          return false;
        }
        case "ReturnStatement": contSlot(n, f); if (n.argument) E(n.argument, f, d + 1); return true;
        case "ThrowStatement": contSlot(n, f); E(n.argument, f, d + 1); return true;
        case "BreakStatement": contSlot(n, f); target(f, n, "break", d); return true;
        case "ContinueStatement": contSlot(n, f); target(f, n, "continue", d); return true;
        case "BlockStatement": return B(n, f, d, null);
        case "LabeledStatement": {
          const labels = [];
          let b = n;
          while (b.type === "LabeledStatement") { labels.push(b.label.name); b = b.body; }
          let dead;
          if (/^(For|ForIn|ForOf|While|DoWhile|Switch)Statement$/.test(b.type)) { b.$labels = labels; dead = S(b, f, d + 1); }
          else if (b.type === "BlockStatement") dead = B(b, f, d + 1, labels);
          else if (b.type === "FunctionDeclaration") { F(b, f, d + 1, b.start); dead = false; }
          else { const t = pushT(f, labels, false, false); dead = S(b, f, d + 1); f.targets.pop(); if (t.break) dead = false; }
          if (b.$after) { after(n).push(...b.$after); b.$after = null; }
          return dead;
        }
        case "IfStatement": {
          noGroup(n.test);
          const t = litBool(n.test);
          const thenK = slot(f, n.consequent.start, n.consequent.end);
          const elseK = n.alternate ? slot(f, n.consequent.end, n.alternate.end) : -1;
          let dead;
          if (t === true) dead = branch(n.consequent, f, d + 1, thenK);
          else if (t === false) dead = n.alternate ? branch(n.alternate, f, d + 1, elseK) : false;
          else {
            E(n.test, f, d + 1);
            const a = branch(n.consequent, f, d + 1, thenK);
            dead = n.alternate ? branch(n.alternate, f, d + 1, elseK) && a : false;
          }
          contCounter(n, f);
          return dead;
        }
        case "WhileStatement": {
          noGroup(n.test);
          const t = litBool(n.test);
          const bodyK = slot(f, n.body.start, n.body.end);
          let dead = false;
          if (t !== false) {
            if (t !== true) E(n.test, f, d + 1);
            const tg = pushT(f, loopLabels(n), true, false);
            branch(n.body, f, d + 1, bodyK);
            f.targets.pop();
            dead = t === true && !tg.break;
          }
          contCounter(n, f);
          return dead;
        }
        case "DoWhileStatement": {
          noGroup(n.test);
          const t = litBool(n.test);
          const bodyK = slot(f, n.body.start, n.body.end);
          const tg = pushT(f, loopLabels(n), true, false);
          const bodyDead = branch(n.body, f, d + 1, bodyK);
          f.targets.pop();
          let dead;
          if (t === false) dead = bodyDead && !tg.continue && !tg.break;
          else if (t === true) dead = !tg.break;
          else { E(n.test, f, d + 1); dead = bodyDead && !tg.continue && !tg.break; }
          contCounter(n, f);
          return dead;
        }
        case "ForStatement": {
          noGroup(n.init);
          if (n.init) { if (n.init.type === "VariableDeclaration") D(n.init, f, d); else E(n.init, f, d + 1); }
          // for (let ...) with a closure: V8 runs the loop as one-iteration loops in a loop
          // (DesugarLexicalBindingsInForStatement); this loop's continuation counts its iterations.
          const desugared = lexical(n.init) && hasFnOrEval([n.init, n.test, n.update, n.body]);
          const t = n.test ? litBool(n.test) : true;
          // desugared with a false condition: the loop is dead code after "if (!cond) break"
          if (desugared && t === false) return false;
          const bodyK = slot(f, n.body.start, n.body.end);
          let dead = false;
          if (t !== false) {
            if (n.test && t !== true) E(n.test, f, d + 1);
            const tg = pushT(f, loopLabels(n), true, false);
            tg.k = desugared && n.$c >= 0 ? slot(f, n.$c, -1) : -1;
            branch(n.body, f, d + 1, bodyK, tg.k >= 0 ? [AFTER(tg.k)] : null);
            f.targets.pop();
            if (n.update) E(n.update, f, d + 1);
            dead = !desugared && t === true && !tg.break;
          }
          if (!desugared) contCounter(n, f);
          return dead;
        }
        case "ForInStatement": case "ForOfStatement": {
          if (n.type === "ForInStatement" && isNullish(n.right)) return false;
          E(n.right, f, d + 1);
          const bodyK = slot(f, n.body.start, n.body.end);
          if (n.left.type === "VariableDeclaration") D(n.left, f, d); else P(n.left, f, d + 1);
          const tg = pushT(f, loopLabels(n), true, false);
          branch(n.body, f, d + 1, bodyK);
          f.targets.pop();
          contCounter(n, f);
          return false;
        }
        case "SwitchStatement": {
          noGroup(n.discriminant);
          E(n.discriminant, f, d + 1);
          const tg = pushT(f, loopLabels(n), false, true);
          for (const c of n.cases) hoist(c.consequent, f, d + 2);
          for (const c of n.cases) if (c.test) E(c.test, f, d + 2);
          let dead = false;
          for (const c of n.cases) {
            const k = slot(f, c.start, c.end);
            const colon = c.test ? findTok(c.test.end, ":") : findTok(c.start, ":");
            put(colon.end, d + 1.6, true, STMT(k));
            dead = false;
            for (const s of c.consequent) {
              const x = S(s, f, d + 2);
              placeAfter(s, d + 2);
              if (x) { dead = true; break; }
            }
          }
          f.targets.pop();
          dead = n.cases.some((c) => !c.test) && dead && !tg.break;
          contCounter(n, f);
          return dead;
        }
        case "TryStatement": {
          const tryDead = B(n.block, f, d + 1, null);
          let dead = tryDead;
          if (n.handler) {
            const h = n.handler;
            const k = slot(f, h.start, h.body.end);
            if (h.param) P(h.param, f, d + 2);
            const catchDead = B(h.body, f, d + 2, null, k);
            dead = tryDead && catchDead;
            if (n.finalizer && n.$cc >= 0) {
              const k2 = slot(f, n.$cc, -1);
              put(n.block.start, d + 0.7, true, "{/*__wpc$t*/try ");
              put(h.end, d + 0.7, false, AFTER(k2) + CLOSE);
            }
          }
          if (n.finalizer) {
            const fin = findTok(n.handler ? n.handler.end : n.block.end, "finally");
            const k = slot(f, fin.start, n.finalizer.end);
            dead = B(n.finalizer, f, d + 1, null, k);
          }
          contCounter(n, f);
          return dead;
        }
        case "WithStatement": noGroup(n.object); E(n.object, f, d + 1); return branch(n.body, f, d + 1, -1);
      }
      throw new Error("coverage: statement " + n.type);
    };
    const D = (n, f, d) => { for (const x of n.declarations) { P(x.id, f, d + 1); if (x.init) E(x.init, f, d + 1); } };
    // binding and assignment patterns: their defaults and computed keys
    const P = (n, f, d) => {
      if (!n) return;
      switch (n.type) {
        case "Identifier": return;
        case "MemberExpression": E(n, f, d); return;
        case "ObjectPattern": for (const p of n.properties) { if (p.type === "RestElement") P(p.argument, f, d + 1); else { if (p.computed) E(p.key, f, d + 1); P(p.value, f, d + 1); } } return;
        case "ArrayPattern": for (const e of n.elements) P(e, f, d + 1); return;
        case "RestElement": P(n.argument, f, d + 1); return;
        case "AssignmentPattern": P(n.left, f, d + 1); E(n.right, f, d + 1); return;
      }
      E(n, f, d);
    };
    const E = (n, f, d) => {
      if (!n) return;
      switch (n.type) {
        case "Literal": case "Identifier": case "ThisExpression": case "Super": case "MetaProperty": case "PrivateIdentifier": return;
        case "ArrayExpression": for (const e of n.elements) E(e, f, d + 1); return;
        case "ObjectExpression":
          for (const p of n.properties) {
            if (p.type === "SpreadElement") { E(p.argument, f, d + 1); continue; }
            if (p.computed) E(p.key, f, d + 1);
            if (p.method || p.kind !== "init") F(p.value, f, d + 1, p.start);
            else E(p.value, f, d + 1);
          }
          return;
        case "FunctionExpression": case "ArrowFunctionExpression": F(n, f, d, n.start); return;
        case "ClassExpression": C(n, f, d); return;
        case "UnaryExpression": case "UpdateExpression": case "SpreadElement": E(n.argument, f, d + 1); return;
        case "BinaryExpression": E(n.left, f, d + 1); E(n.right, f, d + 1); return;
        case "LogicalExpression": {
          // a chain of one operator (not parenthesized) is V8's NaryOperation: all its counters, then visited up to
          // a constant that ends it
          const op = n.operator;
          const chain = [];
          let x = n;
          while (x.type === "LogicalExpression" && x.operator === op && (x === n || !parenthesized(x))) { chain.push(x); x = x.left; }
          chain.reverse();
          const ks = chain.map((c) => slot(f, findTok(c.left.end, op).start, c.end));
          const stops = (e) => (op === "||" ? litBool(e) === true : op === "&&" ? litBool(e) === false : literalNotNullish(e));
          E(x, f, d + 1);
          if (stops(x)) return;
          for (let i = 0; i < chain.length; i++) {
            const r = chain[i].right;
            wrapExpr(r, d + chain.length - i, "(" + V + "[" + ks[i] + "]++,");
            E(r, f, d + chain.length - i + 1);
            if (i < chain.length - 1 && stops(r)) return;
          }
          return;
        }
        case "ConditionalExpression": {
          const t = litBool(n.test);
          const q = findTok(n.test.end, "?"), colon = findTok(n.consequent.end, ":");
          const thenK = slot(f, q.start, prevTokEnd(colon.start)), elseK = slot(f, colon.start, n.end);
          if (t !== true && t !== false) E(n.test, f, d + 1);
          if (t !== false) { wrapExpr(n.consequent, d + 1, "(" + V + "[" + thenK + "]++,"); E(n.consequent, f, d + 2); }
          if (t !== true) { wrapExpr(n.alternate, d + 1, "(" + V + "[" + elseK + "]++,"); E(n.alternate, f, d + 2); }
          return;
        }
        case "AssignmentExpression": P(n.left, f, d + 1); E(n.right, f, d + 1); return;
        case "SequenceExpression": for (const e of n.expressions) E(e, f, d + 1); return;
        case "TemplateLiteral": for (const e of n.expressions) E(e, f, d + 1); return;
        case "TaggedTemplateExpression": E(n.tag, f, d + 1); E(n.quasi, f, d + 1); return;
        case "ChainExpression": E(n.expression, f, d + 1); return;
        case "CallExpression": case "NewExpression": {
          // a function literal called at once: compiled with the function that makes it
          if (n.type === "CallExpression" && (n.callee.type === "FunctionExpression" || n.callee.type === "ArrowFunctionExpression")) n.callee.$eager = true;
          E(n.callee, f, d + 1);
          noGroup(n.arguments[0]);
          if (n.optional) {
            const qd = findTok(n.callee.end, "?.");
            const k = slot(f, qd.start, n.end);
            const lp = findTok(qd.end, "(");
            put(lp.end, d + 0.6, true, "..." + V + ".a(" + k + ")" + (n.arguments.length ? "," : ""));
          }
          for (const a of n.arguments) E(a, f, d + 1);
          return;
        }
        case "MemberExpression": {
          E(n.object, f, d + 2);
          if (n.optional) {
            const qd = findTok(n.object.end, "?.");
            const k = slot(f, qd.start, n.end);
            wrapExpr(n.object, d + 1, V + ".p(" + k + ",");
          }
          if (n.computed) E(n.property, f, d + 1);
          return;
        }
        case "AwaitExpression": case "YieldExpression": {
          E(n.argument, f, d + 1);
          if (n.$c >= 0) wrapExpr(n, d, V + ".i(" + slot(f, n.$c, -1) + ",");
          return;
        }
        case "ImportExpression": noGroup(n.source); E(n.source, f, d + 1); E(n.options, f, d + 1); return;
        case "ParenthesizedExpression": E(n.expression, f, d + 1); return;
      }
      throw new Error("coverage: expression " + n.type);
    };

    // a function literal the code of f makes; start: its V8 start position
    const F = (n, f, d, start) => {
      const idx = newFn(start, n.end, undefined, f.fn);
      fns[idx].node = n;
      // compiled with the function that makes it: a PIFE, a function literal called at once
      if (n.$eager || pife(n)) fns[idx].eager = true;
      const k = fns[idx].slot;
      const fc = { fn: idx, targets: [] };
      for (const p of n.params) P(p, fc, d + 1);
      if (n.body.type !== "BlockStatement") {
        wrapExpr(n.body, d + 1, "(" + V + "[" + k + "]++,");
        E(n.body, fc, d + 2);
        return idx;
      }
      const body = n.body.body;
      let dirs = 0;
      while (dirs < body.length && body[dirs].directive !== undefined) dirs++;
      if (n.generator && genParam(n, body)) {
        const rp = tokens[tokIdx(n.body.start) - 1];
        const comma = n.params.length && label(tokens[tokIdx(rp.start) - 1]) !== ",";
        put(rp.start, d + 0.6, true, (comma ? "," : "") + "__wpc$_=" + V + "[" + k + "]++");
      } else if (dirs) put(body[dirs - 1].end, d + 0.6, false, AFTER(k));
      else put(n.body.start + 1, d + 0.6, true, STMT(k));
      L(body, fc, d + 1);
      return idx;
    };
    // A generator counts its calls (not its first next()) with a parameter default, when that does not change it.
    const genParam = (n, body) => {
      if (n.params.some((p) => p.type === "RestElement")) return false;
      if (useStrict(body)) return false;
      const names = new Set();
      for (const p of n.params) { if (p.type === "Identifier") { if (names.has(p.name)) return false; names.add(p.name); } }
      for (let i = tokIdx(n.start); i < tokens.length && tokens[i].start < n.end; i++) if (tokens[i].value === "arguments") return false;
      return true;
    };
    const C = (n, f, d) => {
      E(n.superClass, f, d + 1);
      const els = n.body.body;
      const inst = els.some((e) => e.type === "PropertyDefinition" && !e.static);
      const stat = els.some((e) => (e.type === "PropertyDefinition" && e.static) || e.type === "StaticBlock");
      let ic = null, sc = null;
      // V8's initializer functions: their counters in a field of their own, first
      if (inst) { const i = newFn(n.body.start, n.body.end, "<instance_members_initializer>", f.fn); fns[i].eager = true; ic = { fn: i, targets: [] }; put(n.body.start + 1, d + 0.6, true, "#__wpc$i=" + V + "[" + fns[i].slot + "]++;"); }
      if (stat) { const i = newFn(n.body.start, n.body.end, "<static_initializer>", f.fn); fns[i].eager = true; sc = { fn: i, targets: [] }; put(n.body.start + 1, d + 0.65, true, "static #__wpc$s=" + V + "[" + fns[i].slot + "]++;"); }
      for (const e of els) {
        if (e.computed) E(e.key, f, d + 1);
        if (e.type === "MethodDefinition") {
          const start = e.static ? tokens[tokIdx(e.start) + 1].start : e.start;
          F(e.value, f, d + 1, start);
        } else if (e.type === "PropertyDefinition") {
          if (e.value) E(e.value, e.static ? sc : ic, d + 1);
        } else if (e.type === "StaticBlock") {
          const dead = L(e.body, sc, d + 2);
          if (e.$c >= 0) put(e.end - 1, d + 0.5, true, AFTER(slot(sc, e.$c, -1)));
        }
      }
    };

    // --- the top level
    {
      const top = newFn(0, source.length, "", -1);
      fns[top].toplevel = true;
      const f = { fn: top, targets: [] };
      const body = ast.body;
      let dirs = 0;
      while (dirs < body.length && body[dirs].directive !== undefined) dirs++;
      const k = fns[top].slot;
      if (dirs) put(body[dirs - 1].end, 0.6, false, AFTER(k));
      else put(body.length ? body[0].start : source.length, 0.6, true, STMT(k));
      L(body, f, 1);
    }

    // --- function names, as V8 reports them (SharedFunctionInfo::DebugName): a function's own name (its id, or what
    // SetFunctionName gives it: x = function () {}, { k: () => {} }, methods, "default"), else the one V8's
    // FuncNameInferrer (src/parsing/func-name-inferrer.cc) inferred while parsing: names collected in parse order
    // (identifiers, property names), given to the anonymous functions pending at an assignment, a declaration or an
    // object literal property. V8 parses a function lazily on its own when it is first compiled (a fresh inferrer,
    // its name as the enclosing one when capitalized), the eager ones (IIFEs, PIFEs, class members' initializers)
    // with the code around them. Dead code is parsed too.
    const UPPER = /^\p{Lu}/u;
    const later = [];
    let I = null; // the inferrer of the parse being emulated: { stack: [[name, type]], depth, pending }
    const open = (body) => { const top = I.stack.length; I.depth++; body(); I.stack.length = top; I.depth--; };
    const pushVar = (name) => { if (I.depth > 0 && name !== ".result") I.stack.push([name, 2]); };
    const pushLit = (name) => { if (I.depth > 0 && name !== "prototype") I.stack.push([name, 1]); };
    const addFn = (node) => { if (I.depth > 0) I.pending.push(node); };
    const dropLast = () => { if (I.depth > 0 && I.pending.length) I.pending.pop(); };
    const inferNow = () => {
      if (!I.pending.length) return;
      const st = I.stack;
      let s = "";
      for (let i = 0; i < st.length; i++) { if (i + 1 < st.length && st[i][1] === 2 && st[i + 1][1] === 2) continue; s += (s ? "." : "") + st[i][0]; }
      for (const f of I.pending) f.$inferred = s;
      I.pending.length = 0;
    };
    const arrayIndex = (s) => /^(0|[1-9]\d*)$/.test(s) && Number(s) < 4294967295;
    const literalKey = (k) => (k.type === "Identifier" ? k.name : k.type === "PrivateIdentifier" ? "#" + k.name : typeof k.value === "number" ? String(k.value) : k.bigint !== undefined ? k.bigint : String(k.value));
    const ctorOf = (cls) => cls.body.body.find((e) => e.type === "MethodDefinition" && e.kind === "constructor")?.value ?? (cls.$ctor ??= {});
    const isAnon = (v) => !!v && ((v.type === "FunctionExpression" && !v.id) || v.type === "ArrowFunctionExpression" || (v.type === "ClassExpression" && !v.id));
    // SetFunctionName(value, name) of an anonymous function or class (a class: its constructor's); methods and
    // accessors get theirs where they are parsed
    const setName = (v, name) => {
      if (isAnon(v)) (v.type === "ClassExpression" ? ctorOf(v) : v).$name = name;
    };
    const isCall = (v) => v.type === "CallExpression" || v.type === "NewExpression";
    const grouped = (n) => groupParen(tokens[tokIdx(n.start) - 1]) && label(tokens[tokIdx(n.end)]) === ")";
    // A function literal: its parameters and body now (a PIFE: parsed eagerly; one called at once is only compiled
    // eagerly, after its preparse) or in a parse of its own; then, anonymous, pending.
    const fnLit = (n, infer) => {
      if (pife(n)) fnBody(n); else later.push(n);
      if (infer) addFn(n);
    };
    const fnBody = (n) => {
      for (const p of n.params) param(p);
      if (n.body.type === "BlockStatement") SL(n.body.body); else AE(n.body);
    };
    const param = (p) => open(() => {
      if (p.type === "AssignmentPattern") { BP(p.left); AE(p.right); if (p.left.type === "Identifier") setName(p.right, p.left.name); }
      else BP(p);
    });
    // binding patterns (declarations, parameters): parsed as object / array literals
    const BP = (p) => {
      switch (p.type) {
        case "Identifier": pushVar(p.name); return;
        case "ObjectPattern":
          for (const q of p.properties) open(() => {
            if (q.type === "RestElement") BP(q.argument);
            else {
              if (q.computed) AE(q.key); else pushLit(literalKey(q.key));
              if (q.shorthand) {
                const v = q.value;
                if (v.type === "AssignmentPattern") { pushVar(v.left.name); AE(v.right); setName(v.right, v.left.name); } else pushVar(v.name);
              } else open(() => { if (q.value.type === "AssignmentPattern") assignPattern(q.value); else BP(q.value); });
            }
            inferNow();
          });
          return;
        case "ArrayPattern": for (const e of p.elements) if (e) open(() => (e.type === "AssignmentPattern" ? assignPattern(e) : BP(e))); return;
        case "RestElement": BP(p.argument); return;
        case "AssignmentPattern": assignPattern(p); return;
        case "MemberExpression": X(p); return;
      }
    };
    // a default in a pattern: an assignment (x = value)
    const assignPattern = (p) => {
      BP(p.left);
      AE(p.right);
      if (isCall(p.right)) dropLast(); else inferNow();
      if (p.left.type === "Identifier") setName(p.right, p.left.name);
    };
    // ParseExpression: each of a comma list as an assignment expression
    const EX = (n) => { if (n.type === "SequenceExpression") for (const e of n.expressions) AE(e); else AE(n); };
    // ParseAssignmentExpression (a yield comes before its inferrer state)
    const AE = (n) => { if (n.type === "YieldExpression") { if (n.argument) AE(n.argument); } else open(() => assign(n)); };
    const assign = (n) => {
      switch (n.type) {
        case "AssignmentExpression": {
          X(n.left);
          AE(n.right);
          if (n.operator === "=" || n.operator === "||=" || n.operator === "&&=" || n.operator === "??=") {
            if (isCall(n.right)) dropLast(); else inferNow();
            if (n.left.type === "Identifier" && !grouped(n.left)) setName(n.right, n.left.name);
          } else dropLast();
          return;
        }
        case "ArrowFunctionExpression": {
          // its head first, as a parenthesized expression (a lone identifier is not collected)
          const lone = n.params.length === 1 && n.params[0].type === "Identifier" && !grouped(n.params[0]);
          if (!lone) open(() => { for (const p of n.params) open(() => (p.type === "AssignmentPattern" ? assignPattern(p) : X(p))); });
          fnLit(n, true);
          return;
        }
        case "ConditionalExpression": X(n.test); AE(n.consequent); AE(n.alternate); return;
      }
      X(n);
    };
    const X = (n) => {
      if (!n) return;
      if (grouped(n) && !n.$paren) { n.$paren = true; open(() => EX(n)); n.$paren = false; return; }
      switch (n.type) {
        case "Identifier": pushVar(n.name); return;
        case "Literal": case "ThisExpression": case "Super": case "MetaProperty": case "PrivateIdentifier": return;
        case "TemplateLiteral": for (const e of n.expressions) EX(e); return;
        case "TaggedTemplateExpression": X(n.tag); X(n.quasi); return;
        case "MemberExpression":
          X(n.object);
          if (n.computed) {
            EX(n.property);
            const p = n.property;
            pushLit((p.type === "Literal" && typeof p.value === "string" && !p.regex && !arrayIndex(p.value)) || (p.type === "TemplateLiteral" && !p.expressions.length && !arrayIndex(p.quasis[0].value.cooked)) ? (p.type === "Literal" ? p.value : p.quasis[0].value.cooked) : "<computed>");
          } else pushLit(literalKey(n.property));
          return;
        case "ChainExpression": X(n.expression); return;
        case "CallExpression": {
          X(n.callee);
          if (n.arguments[0]) n.arguments[0].$noGroup = true;
          for (const a of n.arguments) AE(a.type === "SpreadElement" ? a.argument : a);
          // async (...) => : the arguments were the head of an arrow (assign handles those)
          dropLast();
          return;
        }
        case "NewExpression":
          X(n.callee);
          if (n.arguments[0]) n.arguments[0].$noGroup = true;
          for (const a of n.arguments) AE(a.type === "SpreadElement" ? a.argument : a);
          return;
        case "ArrayExpression": case "ArrayPattern":
          for (const e of n.elements) if (e) { if (e.type === "SpreadElement" || e.type === "RestElement") AE(e.argument); else if (e.type === "AssignmentPattern") open(() => assignPattern(e)); else AE(e); }
          return;
        case "ObjectExpression": case "ObjectPattern":
          for (const p of n.properties) open(() => { prop(p); inferNow(); });
          return;
        case "FunctionExpression":
          if (n.id) n.$name = n.id.name;
          fnLit(n, !n.id);
          return;
        case "ClassExpression": cls(n); return;
        case "UnaryExpression": case "UpdateExpression": case "AwaitExpression": case "SpreadElement": case "RestElement": X(n.argument); return;
        case "BinaryExpression": case "LogicalExpression": X(n.left); X(n.right); return;
        case "ImportExpression": n.source.$noGroup = true; AE(n.source); if (n.options) AE(n.options); return;
        case "AssignmentPattern": open(() => assignPattern(n)); return;
        case "AssignmentExpression": case "ConditionalExpression": case "ArrowFunctionExpression": case "YieldExpression": case "SequenceExpression": EX(n); return;
      }
    };
    // an object literal's property (or an object pattern's, in an assignment)
    const prop = (p) => {
      if (p.type === "SpreadElement" || p.type === "RestElement") { AE(p.argument); return; }
      const key = p.computed ? null : literalKey(p.key);
      if (p.computed) AE(p.key); else pushLit(key);
      const proto = !p.computed && key === "__proto__" && p.kind === "init" && !p.method && !p.shorthand;
      if (p.method || p.kind !== "init") {
        const v = p.value;
        fnLit(v, p.computed);
        if (!p.computed) v.$name = (p.kind === "get" ? "get " : p.kind === "set" ? "set " : "") + key;
        return;
      }
      if (p.shorthand) {
        const v = p.value;
        if (v.type === "AssignmentPattern") { pushVar(v.left.name); AE(v.right); setName(v.right, v.left.name); } else pushVar(v.name);
        return;
      }
      AE(p.value);
      if (!proto) setName(p.value, p.computed ? undefined : key);
    };
    const cls = (n, name = n.id?.name) => {
      if (n.superClass) open(() => X(n.superClass));
      const ctor = ctorOf(n);
      for (const e of n.body.body) {
        if (e.type === "StaticBlock") { SL(e.body); continue; }
        open(() => {
          if (e.computed) AE(e.key); else pushLit(literalKey(e.key));
          const key = e.computed ? undefined : literalKey(e.key);
          if (e.type === "MethodDefinition") {
            fnLit(e.value, e.computed);
            if (e.kind !== "constructor" && !e.computed) e.value.$name = (e.kind === "get" ? "get " : e.kind === "set" ? "set " : "") + key;
          } else if (e.value) {
            AE(e.value);
            setName(e.value, key);
          }
          inferNow();
        });
      }
      ctor.$name = name;
      addFn(ctor);
    };
    // statements (V8 parses dead code too)
    const SL = (list) => { for (const s of list) ST(s); };
    const ST = (n) => {
      switch (n.type) {
        case "ExpressionStatement": EX(n.expression); return;
        case "VariableDeclaration": decl(n); return;
        case "FunctionDeclaration": open(() => { const name = n.id?.name ?? "default"; if (UPPER.test(name)) I.stack.push([name, 0]); n.$name = name; fnLit(n, false); }); return;
        case "ClassDeclaration": cls(n, n.id?.name ?? "default"); return;
        case "ReturnStatement": case "ThrowStatement": if (n.argument) EX(n.argument); return;
        case "BlockStatement": SL(n.body); return;
        case "StaticBlock": SL(n.body); return;
        case "IfStatement": EX(n.test); ST(n.consequent); if (n.alternate) ST(n.alternate); return;
        case "WhileStatement": EX(n.test); ST(n.body); return;
        case "DoWhileStatement": ST(n.body); EX(n.test); return;
        case "ForStatement":
          if (n.init) { if (n.init.type === "VariableDeclaration") decl(n.init, true); else EX(n.init); }
          if (n.test) EX(n.test);
          if (n.update) EX(n.update);
          ST(n.body);
          return;
        case "ForInStatement": case "ForOfStatement":
          if (n.left.type === "VariableDeclaration") decl(n.left, true); else open(() => X(n.left));
          if (n.type === "ForOfStatement") AE(n.right); else EX(n.right);
          ST(n.body);
          return;
        case "SwitchStatement": EX(n.discriminant); for (const c of n.cases) { if (c.test) EX(c.test); SL(c.consequent); } return;
        case "TryStatement": ST(n.block); if (n.handler) { if (n.handler.param) open(() => BP(n.handler.param)); ST(n.handler.body); } if (n.finalizer) ST(n.finalizer); return;
        case "LabeledStatement": ST(n.body); return;
        case "WithStatement": EX(n.object); ST(n.body); return;
        case "ExportNamedDeclaration": if (n.declaration) ST(n.declaration); return;
        case "ExportDefaultDeclaration": {
          const d = n.declaration;
          if (d.type === "FunctionDeclaration") { if (!d.id) open(() => { d.$name = "default"; fnLit(d, false); }); else ST(d); }
          else if (d.type === "ClassDeclaration") cls(d, d.id?.name ?? "default");
          else { AE(d); setName(d, "default"); }
          return;
        }
      }
    };
    const decl = (n, inFor) => {
      for (const x of n.declarations) open(() => {
        const id = x.id;
        if (id.type === "Identifier") { if (x.init || inFor || n.kind === "let") pushVar(id.name); }
        else BP(id);
        if (x.init) {
          AE(x.init);
          if (id.type === "Identifier") { if (isCall(x.init)) dropLast(); else inferNow(); setName(x.init, id.name); }
        }
      });
    };
    const session = (name, body) => {
      I = { stack: name && UPPER.test(name) ? [[name, 0]] : [], depth: 0, pending: [] };
      body();
    };
    session("", () => SL(ast.body));
    while (later.length) {
      const n = later.shift();
      session(n.$name ?? "", () => fnBody(n));
    }
    // (an eagerly compiled function keeps no inferred name: V8 records it in the UncompiledData of a lazy one)
    for (const fn of fns) if (fn.node) { if (fn.name === undefined) fn.name = fn.node.$name || (fn.eager ? "" : fn.node.$inferred) || ""; delete fn.node; }

    // --- the code
    ins.sort((a, b) => a[0] - b[0] || a[2] - b[2] || (a[2] ? a[1] - b[1] : b[1] - a[1]));
    let out = "", at = 0;
    const inserts = [];
    for (const [pos, , , text] of ins) { out += source.slice(at, pos) + text; at = pos; inserts.push([pos, text]); }
    out += source.slice(at);
    return { code: out, fns, slots: Int32Array.from(slots), slotFn: Int32Array.from(slotFn), inserts };
  }

  const EMPTY = Object.freeze([]);
  /** The counters of a script, as the global its code increments (__wp_c$<id>). */
  function counters(n) {
    const c = new Uint32Array(n);
    c.i = (k, v) => (c[k]++, v);
    c.p = (k, o) => (o != null && c[k]++, o);
    c.a = (k) => (c[k]++, EMPTY);
    return c;
  }

  // debug-coverage.cc's CoverageBlockIterator: the blocks (sorted) as a tree, edited in place.
  class Iter {
    constructor(f) { this.f = f; this.stack = []; this.ended = false; this.del = false; this.r = -1; this.w = -1; }
    hasNext() { return this.r + 1 < this.f.blocks.length; }
    next() {
      if (!this.hasNext()) { if (!this.ended) this.write(); this.ended = true; return false; }
      this.write();
      if (this.r === -1) this.stack.push({ start: this.f.start, end: this.f.end, count: this.f.count });
      else if (!this.del) this.stack.push({ ...this.block() });
      this.del = false;
      this.r++;
      const b = this.block();
      while (this.stack.length > 1 && this.stack[this.stack.length - 1].end <= b.start) this.stack.pop();
      return true;
    }
    block() { return this.f.blocks[this.r]; }
    nextBlock() { return this.f.blocks[this.r + 1]; }
    prevBlock() { return this.f.blocks[this.r - 1]; }
    parent() { return this.stack[this.stack.length - 1]; }
    hasSiblingOrChild() { return this.hasNext() && this.nextBlock().start < this.parent().end; }
    isTopLevel() { return this.stack.length === 1; }
    remove() { this.del = true; }
    write() { if (this.del) return; if (this.r >= 0 && this.w !== this.r) this.f.blocks[this.w] = this.f.blocks[this.r]; this.w++; }
    done() { while (this.next()); this.f.blocks.length = this.w; }
  }
  const pass = (f, body) => { const it = new Iter(f); body(it); it.done(); };
  const sortBlocks = (v) => v.sort((a, b) => (a.start === b.start ? b.end - a.end : a.start - b.start));

  function collectBlocks(f, raw) {
    if (!(f.start < f.end && f.start >= 0)) return;
    f.block = true;
    f.blocks = sortBlocks(raw);
    // RewriteFunctionScopeCounter
    pass(f, (it) => { if (it.next()) { const b = it.block(); if (b.start === -2 && b.end === -2) { f.count = b.count; it.remove(); } } });
    if (!f.blocks.length) return;
    // FilterAliasedSingletons
    pass(f, (it) => { it.next(); while (it.next()) { const p = it.prevBlock(), b = it.block(); if (b.end === -1 && b.start === p.start) it.remove(); } });
    // RewritePositionSingletonsToRanges
    pass(f, (it) => {
      while (it.next()) {
        const b = it.block(), p = it.parent();
        if (b.start >= f.end) it.remove();
        else if (b.end === -1) b.end = it.hasSiblingOrChild() ? it.nextBlock().start : it.isTopLevel() ? p.end - 1 : p.end;
      }
    });
    const consecutive = (it) => { while (it.next()) { const b = it.block(); if (it.hasSiblingOrChild()) { const s = it.nextBlock(); if (s.start === b.end && s.count === b.count) { s.start = b.start; it.remove(); } } } };
    pass(f, consecutive);
    sortBlocks(f.blocks);
    // MergeDuplicateRanges
    pass(f, (it) => { while (it.next() && it.hasNext()) { const b = it.block(), n = it.nextBlock(); if (b.start !== n.start || b.end !== n.end) continue; n.count = Math.max(b.count, n.count); it.remove(); } });
    // MergeNestedRanges
    pass(f, (it) => { while (it.next()) { if (it.parent().count === it.block().count) it.remove(); } });
    pass(f, consecutive);
    // FilterUncoveredRanges
    pass(f, (it) => { while (it.next()) { if (it.block().count === 0 && it.parent().count === 0) it.remove(); } });
    // FilterEmptyRanges
    pass(f, (it) => { while (it.next()) { const b = it.block(); if (b.start === b.end) it.remove(); } });
  }

  /**
   * The functions of a script for Profiler.takePreciseCoverage ({ functionName, ranges, isBlockCoverage }), then its
   * counters reset. s: { fns, slots, slotFn, c (counters), compiled (Uint8Array, fns' "has been called") }.
   */
  function collect(s, blocks = true) {
    const { fns, slots, slotFn, c } = s;
    const compiled = (s.compiled ??= new Uint8Array(fns.length));
    // eager functions (class member initializers, PIFEs) are compiled with the function that makes them
    for (let i = 0; i < fns.length; i++) if (c[fns[i].slot] > 0 || fns[i].parent < 0 || (fns[i].eager && compiled[fns[i].parent])) compiled[i] = 1;
    const raw = fns.map(() => []);
    for (let k = 0; k < slotFn.length; k++) raw[slotFn[k]].push({ start: slots[2 * k], end: slots[2 * k + 1], count: c[k] });
    const list = [];
    for (let i = 0; i < fns.length; i++) {
      const fn = fns[i];
      if (fn.parent >= 0 && !compiled[fn.parent]) continue;
      list.push({ i, start: fn.start, end: fn.end, top: fn.parent < 0, info: !!compiled[i], count: compiled[i] ? c[fn.slot] : 0 });
    }
    list.sort((a, b) => a.start - b.start || b.end - a.end || (a.top !== b.top ? (a.top ? -1 : 1) : b.count - a.count));
    const out = [], nesting = [];
    for (const v of list) {
      while (nesting.length && out[nesting[nesting.length - 1]].end <= v.start) nesting.pop();
      const f = { start: v.start, end: v.end, count: v.count, name: fns[v.i].name, blocks: [], block: false };
      if (v.info && blocks) collectBlocks(f, raw[v.i]);
      const relevant = f.count !== 0 || (nesting.length > 0 && out[nesting[nesting.length - 1]].count !== 0) || f.blocks.length > 0;
      if (f.start < f.end && f.start >= 0 && relevant) { nesting.push(out.length); out.push(f); }
    }
    c.fill(0);
    return out.map((f) => ({
      functionName: f.name,
      ranges: [{ startOffset: f.start, endOffset: f.end, count: f.count }, ...f.blocks.map((b) => ({ startOffset: b.start, endOffset: b.end, count: b.count }))],
      isBlockCoverage: f.block,
    }));
  }

  // Positions in the code an edit list makes from source (edits: [start, end, text] of source, in order, adding or
  // removing no line break) -> source's, both (line, column) 1-based as in stack traces.
  const positionMap = (source, edits) => {
    let lines, at, delta;
    const build = () => {
      lines = [0];
      for (let i = source.indexOf("\n"); i >= 0; i = source.indexOf("\n", i + 1)) lines.push(i + 1);
      at = new Float64Array(edits.length);
      delta = new Float64Array(edits.length + 1);
      let d = 0;
      for (let i = 0; i < edits.length; i++) { at[i] = edits[i][0] + d; d += edits[i][2].length - (edits[i][1] - edits[i][0]); delta[i + 1] = d; }
    };
    // the last edit whose start (in the made code / in source) is at or before x
    const last = (arr, x, made) => { let lo = 0, hi = edits.length; while (lo < hi) { const m = (lo + hi) >> 1; if ((made ? arr[m] : edits[m][0]) <= x) lo = m + 1; else hi = m; } return lo - 1; };
    return (line, column) => {
      if (!lines) build();
      const ls = lines[line - 1];
      if (ls === undefined || typeof column !== "number") return [line, column];
      const before = last(null, ls - 1, false);
      const x = ls + (before >= 0 ? delta[before + 1] : 0) + column - 1;
      const j = last(at, x, true);
      let o;
      if (j < 0) o = x;
      else if (x < at[j] + edits[j][2].length) o = edits[j][0];
      else o = x - delta[j + 1];
      return [line, o - ls + 1];
    };
  };
  // What instrument() adds, removed again (the whole code, or a function's source text).
  const STRIP = /static #__wpc\$s=__wp_c\$\d+\[\d+\]\+\+;|#__wpc\$i=__wp_c\$\d+\[\d+\]\+\+;|,?__wpc\$_=__wp_c\$\d+\[\d+\]\+\+|\{\/\*__wpc\$t\*\/try |\{\/\*__wpc\$\*\/|\/\*__wpc\$\*\/[})]|;\+\+__wp_c\$\d+\[\d+\];|__wp_c\$\d+\[\d+\]\+\+;|\(__wp_c\$\d+\[\d+\]\+\+,|__wp_c\$\d+\.[ip]\(\d+,|\.\.\.__wp_c\$\d+\.a\(\d+\),?/g;
  const strip = (s) => (typeof s === "string" && (s.includes("__wpc$") || s.includes("__wp_c$")) ? s.replace(STRIP, "") : s);
  // Function.prototype.toString of an instrumented function: its original text (code that sends functions elsewhere
  // as text, a Worker's or a page's, must not get counters it cannot reach).
  let toStringPatched = false;
  const patchToString = () => {
    if (toStringPatched) return;
    toStringPatched = true;
    const native = Function.prototype.toString;
    const toString = { toString() { return this === toString ? native.call(native) : strip(native.call(this)); } }.toString;
    Object.defineProperty(Function.prototype, "toString", { value: toString, writable: true, enumerable: false, configurable: true });
  };

  // The realm's coverage: the scripts instrumented since precise coverage started, their counters as globals
  // (__wp_c$<id>, for the code of any scope to reach).
  const state = { precise: null, scripts: [], nextId: 1, instrumented: false };
  const now = () => (globalThis.performance?.now() ?? 0) / 1000;
  return {
    get active() { return !!state.precise; },
    /** Whether code was instrumented (it runs on once coverage stops: its stack positions need positionMap). */
    get instrumented() { return state.instrumented; },
    /**
     * code, instrumented if precise coverage is on and url is one to cover: { code, edits, id } (edits: what was
     * added, [position, position, text]), else null. kind: "script", "module" or "function" (a CommonJS module, a
     * vm.compileFunction body). A source the parser refuses is left alone (the engine says why).
     */
    instrument(code, kind, url, parse) {
      if (!state.precise || typeof url !== "string" || !url.startsWith("file:") || url.includes("/node_modules/")) return null;
      const id = state.nextId++;
      let r;
      try { r = instrument(code, { parse, id, kind }); } catch { return null; }
      const c = counters(r.slotFn.length);
      Object.defineProperty(globalThis, "__wp_c$" + id, { value: c, writable: false, enumerable: false, configurable: true });
      state.scripts.push({ id, url, fns: r.fns, slots: r.slots, slotFn: r.slotFn, c, compiled: null });
      patchToString();
      state.instrumented = true;
      return { code: r.code, edits: r.inserts.map(([p, t]) => [p, p, t]), id };
    },
    positionMap,
    strip,
    // Profiler.startPreciseCoverage({ callCount, detailed }): V8's block count mode (detailed), else the function
    // counts only; without callCount, counts are 0 or 1.
    start({ callCount = false, detailed = false } = {}) {
      if (!state.precise) state.scripts = [];
      state.precise = { callCount: !!callCount, detailed: !!detailed };
      return { timestamp: now() };
    },
    stop() { state.precise = null; state.scripts = []; },
    /** Profiler.takePreciseCoverage: { result: [{ scriptId, url, functions }], timestamp }; the counts restart from 0. */
    take() {
      const p = state.precise, result = [];
      for (const s of state.scripts) {
        let functions = collect(s, p.detailed);
        if (!p.callCount) for (const f of functions) for (const r of f.ranges) if (r.count > 0) r.count = 1;
        if (functions.length) result.push({ scriptId: String(s.id), url: s.url, functions });
      }
      return { result, timestamp: now() };
    },
  };
})();
