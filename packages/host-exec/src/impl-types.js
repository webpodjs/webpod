// internalBinding('types'): brand checks in plain JS (no V8 API). isProxy and isExternal cannot be
// detected from JS: always false (util.inspect then shows a proxy's target).
import { impls } from "./impls.js";
const brand = (f) => (v) => { if (v === null || (typeof v !== "object" && typeof v !== "function")) return false; try { f(v); return true; } catch { return false; } };
const tag = (t) => (v) => v !== null && typeof v === "object" && Object.prototype.toString.call(v) === "[object " + t + "]";
const getter = (C, k) => Object.getOwnPropertyDescriptor(C.prototype, k).get;
const AsyncFunction = (async () => {}).constructor, GeneratorFunction = function* () {}.constructor, AsyncGeneratorFunction = async function* () {}.constructor;
Object.assign(impls, {
  types: () => {
    const isNumberObject = brand((v) => Number.prototype.valueOf.call(v)), isStringObject = brand((v) => String.prototype.valueOf.call(v)),
      isBooleanObject = brand((v) => Boolean.prototype.valueOf.call(v)), isBigIntObject = brand((v) => BigInt.prototype.valueOf.call(v)), isSymbolObject = brand((v) => Symbol.prototype.valueOf.call(v));
    const isArrayBuffer = brand((v) => getter(ArrayBuffer, "byteLength").call(v)), isSharedArrayBuffer = brand((v) => getter(SharedArrayBuffer, "byteLength").call(v));
    return {
      isExternal: () => false, isProxy: () => false,
      isDate: brand((v) => Date.prototype.getTime.call(v)),
      isArgumentsObject: tag("Arguments"),
      isBigIntObject, isBooleanObject, isNumberObject, isStringObject, isSymbolObject,
      isBoxedPrimitive: (v) => isNumberObject(v) || isStringObject(v) || isBooleanObject(v) || isBigIntObject(v) || isSymbolObject(v),
      isNativeError: (v) => (typeof Error.isError === "function" ? Error.isError(v) : v instanceof Error || tag("Error")(v)),
      isRegExp: brand((v) => getter(RegExp, "source").call(v)),
      isAsyncFunction: (v) => typeof v === "function" && (v instanceof AsyncFunction || v instanceof AsyncGeneratorFunction),
      isGeneratorFunction: (v) => typeof v === "function" && (v instanceof GeneratorFunction || v instanceof AsyncGeneratorFunction),
      isGeneratorObject: (v) => tag("Generator")(v) || tag("AsyncGenerator")(v),
      isPromise: tag("Promise"),
      isMap: brand((v) => Map.prototype.has.call(v)), isSet: brand((v) => Set.prototype.has.call(v)),
      isMapIterator: tag("Map Iterator"), isSetIterator: tag("Set Iterator"),
      isWeakMap: brand((v) => WeakMap.prototype.has.call(v, {})), isWeakSet: brand((v) => WeakSet.prototype.has.call(v, {})),
      isArrayBuffer, isSharedArrayBuffer, isAnyArrayBuffer: (v) => isArrayBuffer(v) || isSharedArrayBuffer(v),
      isDataView: brand((v) => getter(DataView, "byteLength").call(v)),
      isModuleNamespaceObject: tag("Module"),
    };
  },
});
