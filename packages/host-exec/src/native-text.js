// V8's source text of a built-in function, where the realm's differs. Function.prototype.toString of a native
// function is "function Object() { [native code] }" in V8, which npm packages compare against (a realm-agnostic "is
// this the intrinsic Object/Array" test: DeepSeek Harness's JSON schema checks, lodash's isNative, core-js's);
// JavaScriptCore and SpiderMonkey put "[native code]" on a line of its own, indented, and differ in a few names (a
// bound function's: JavaScriptCore's has its target's, V8's none; a getter's: SpiderMonkey's has no "get "). On those
// engines the text of a native function is V8's; any other function's is the engine's.

/** Makes Function.prototype.toString give V8's text of native functions unless the engine does; returns whether it did. */
export function installNativeFunctionText() {
  const original = Function.prototype.toString;
  if (original.call(Object) === "function Object() { [native code] }") return false;
  const NATIVE = /^function ?([^(]*)\(\) \{\s*\[native code\]\s*\}$/;
  const toString = {
    toString() {
      // (its own text: a native function's, as the one it replaces)
      if (this === toString) return "function toString() { [native code] }";
      const text = Reflect.apply(original, this, []);
      const m = NATIVE.exec(text);
      if (!m) return text;
      const name = typeof this === "function" ? this.name : undefined;
      if (typeof name === "string" && name.startsWith("bound ")) return "function () { [native code] }";
      // (a getter's or setter's: its name, "get size", as V8's text has it)
      return "function " + (typeof name === "string" && /^[gs]et /.test(name) && name.slice(4) === m[1] ? name : m[1]) + "() { [native code] }";
    },
  }.toString;
  Object.defineProperty(Function.prototype, "toString", { value: toString, writable: true, enumerable: false, configurable: true });
  return true;
}
