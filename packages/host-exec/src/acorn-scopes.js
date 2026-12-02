// acorn's scopes keep the names declared in them in arrays, searched for each declaration (declareName's indexOf): a
// module of tens of thousands of top-level declarations (a bundled CLI: pnpm 11's dist/pnpm.mjs, 16 MB) parsed in
// quadratic time. The same lists with a Set beside them, for the indexOf of a name that is not there (the usual case).
class NameList extends Array {
  #names = new Set();
  push(...names) { for (const n of names) this.#names.add(n); return super.push(...names); }
  indexOf(name, from) { return this.#names.has(name) ? super.indexOf(name, from) : -1; }
}
const parsers = new WeakMap();
/** acorn's Parser with those lists: its parse(src, options) is acorn.parse's. */
export function fastParser(acorn) {
  let P = parsers.get(acorn);
  if (!P) {
    P = acorn.Parser.extend((Base) => class extends Base {
      enterScope(flags) {
        super.enterScope(flags);
        const s = this.scopeStack[this.scopeStack.length - 1];
        s.var = new NameList();
        s.lexical = new NameList();
        s.functions = new NameList();
      }
    });
    parsers.set(acorn, P);
  }
  return P;
}
