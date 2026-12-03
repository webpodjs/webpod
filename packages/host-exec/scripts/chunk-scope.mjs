// Scope analysis for scripts/build.mjs's lazy chunks: the names a piece of code uses without declaring them
// (its free names, which a script finds in the global scope) and the names a function's scope declares. ES2024's
// scopes on acorn's ESTree, strict code (host-node.js is): var in the function's scope; let, const, class and
// function declarations in the block's; parameters, a function expression's own name and `arguments` in the
// function's; catch's parameter in its clause. Not handled (none in host-node.js): with, sloppy-mode block functions,
// direct eval's names.

const SKIP = new Set(["type", "start", "end", "loc", "range", "raw"]);
function* children(node) {
  for (const k in node) {
    if (SKIP.has(k)) continue;
    const v = node[k];
    if (Array.isArray(v)) { for (const x of v) if (x && typeof x.type === "string") yield x; }
    else if (v && typeof v.type === "string") yield v;
  }
}

class Scope {
  constructor(parent, fn) { this.parent = parent; this.fn = fn; this.names = new Set(); }
  get fnScope() { let s = this; while (!s.fn) s = s.parent; return s; }
  has(name) { for (let s = this; s; s = s.parent) if (s.names.has(name)) return true; return false; }
}

/** The names a pattern (a declaration's or a parameter's) binds. */
function patternNames(p, out = []) {
  if (!p) return out;
  if (p.type === "Identifier") out.push(p.name);
  else if (p.type === "ObjectPattern") for (const q of p.properties) patternNames(q.type === "RestElement" ? q.argument : q.value, out);
  else if (p.type === "ArrayPattern") for (const q of p.elements) patternNames(q, out);
  else if (p.type === "RestElement") patternNames(p.argument, out);
  else if (p.type === "AssignmentPattern") patternNames(p.left, out);
  return out;
}

const isFunction = (n) => n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression";

/** Pass 1: the scope each scope-making node opens, with what it declares. */
function scopesOf(root) {
  const scopes = new Map();
  const visit = (node, scope) => {
    if (isFunction(node)) {
      if (node.type === "FunctionDeclaration" && node.id) scope.names.add(node.id.name);
      const s = new Scope(scope, true);
      scopes.set(node, s);
      if (node.type === "FunctionExpression" && node.id) s.names.add(node.id.name);
      if (node.type !== "ArrowFunctionExpression") s.names.add("arguments");
      for (const p of node.params) { for (const n of patternNames(p)) s.names.add(n); visit(p, s); }
      // the body block is the function's scope
      if (node.body.type === "BlockStatement") for (const c of node.body.body) visit(c, s);
      else visit(node.body, s);
      return;
    }
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      if (node.type === "ClassDeclaration" && node.id) scope.names.add(node.id.name);
      const s = new Scope(scope, false);
      scopes.set(node, s);
      if (node.id) s.names.add(node.id.name);
      for (const c of children(node)) if (c !== node.id) visit(c, s);
      return;
    }
    if (node.type === "VariableDeclaration") {
      const target = node.kind === "var" ? scope.fnScope : scope;
      for (const d of node.declarations) for (const n of patternNames(d.id)) target.names.add(n);
    } else if (node.type === "CatchClause") {
      const s = new Scope(scope, false);
      scopes.set(node, s);
      for (const n of patternNames(node.param)) s.names.add(n);
      for (const c of children(node)) visit(c, s);
      return;
    } else if (node.type === "BlockStatement" || node.type === "StaticBlock" || node.type === "SwitchStatement" || node.type === "ForStatement" || node.type === "ForInStatement" || node.type === "ForOfStatement") {
      const s = new Scope(scope, node.type === "StaticBlock");
      scopes.set(node, s);
      for (const c of children(node)) visit(c, s);
      return;
    }
    for (const c of children(node)) visit(c, scope);
  };
  const top = new Scope(null, true);
  scopes.set(root, top);
  if (root.type === "Program") for (const c of root.body) visit(c, top);
  else visit(root, top);
  return scopes;
}

/** Pass 2: the identifiers in reference positions that no enclosing scope declares. */
export function freeNames(root) {
  const scopes = scopesOf(root), free = new Set();
  // binding: an Identifier here declares (a pattern's), else it refers
  const visit = (node, scope, binding = false) => {
    if (node !== root && scopes.has(node)) scope = scopes.get(node);
    switch (node.type) {
      case "Identifier":
        if (!binding && !scope.has(node.name)) free.add(node.name);
        return;
      case "MemberExpression":
        visit(node.object, scope);
        if (node.computed) visit(node.property, scope);
        return;
      case "Property":
        if (node.computed) visit(node.key, scope);
        visit(node.value, scope, binding);
        return;
      case "MethodDefinition": case "PropertyDefinition":
        if (node.computed) visit(node.key, scope);
        if (node.value) visit(node.value, scope);
        return;
      case "LabeledStatement": visit(node.body, scope); return;
      case "BreakStatement": case "ContinueStatement": case "MetaProperty": case "PrivateIdentifier": return;
      case "AssignmentPattern":
        visit(node.left, scope, binding);
        visit(node.right, scope);
        return;
      case "ObjectPattern": case "ArrayPattern": case "RestElement":
        for (const c of children(node)) visit(c, scope, binding);
        return;
      case "VariableDeclarator":
        visit(node.id, scope, true);
        if (node.init) visit(node.init, scope);
        return;
      case "FunctionDeclaration": case "FunctionExpression": case "ArrowFunctionExpression":
        for (const p of node.params) visit(p, scope, true);
        visit(node.body, scope);
        return;
      case "ClassDeclaration": case "ClassExpression":
        if (node.superClass) visit(node.superClass, scope);
        visit(node.body, scope);
        return;
      case "CatchClause":
        if (node.param) visit(node.param, scope, true);
        visit(node.body, scope);
        return;
    }
    for (const c of children(node)) visit(c, scope);
  };
  visit(root, scopes.get(root));
  return free;
}

/** The names fn's own scope declares (its parameters, its var, its body's let, const, class and functions). */
export function functionScopeNames(fn) {
  return scopesOf(fn).get(fn).names;
}
