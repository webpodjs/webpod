// The host-exec cases: each runs `node <args>` in its own directory (/workspace/<name> in host mode) with the given
// files and stdin. Expected stdout and exit code are what node v22 prints (node test/run.mjs --native checks them
// against the local node); stderr is matched loosely. Nothing here needs the network.
const lines = (...l) => l.join("\n") + "\n";

export const cases = [
  // ---- node -e / -p ----
  { name: "eval", args: ["-e", "console.log(1 + 1, 'two')"], stdout: "2 two\n" },
  { name: "print", args: ["-p", "[typeof require, typeof module, __filename]"], stdout: "[ 'function', 'object', '[eval]' ]\n" },
  { name: "eval-argv", args: ["-e", "console.log(process.argv.slice(1))", "a", "b c"], stdout: "[ 'a', 'b c' ]\n" },
  { name: "eval-stdin", args: ["-e", "let s = ''; process.stdin.on('data', (d) => (s += d)).on('end', () => console.log(s.toUpperCase().trim()))"], stdin: "hello\nworld\n", stdout: "HELLO\nWORLD\n" },
  { name: "stdin-sync", args: ["-e", "console.log(require('fs').readFileSync(0, 'utf8').split('\\n').length)"], stdin: "a\nb\nc", stdout: "3\n" },
  { name: "script", files: { "main.js": "console.log('main', require.main === module, __filename.endsWith('/main.js'))" }, args: ["main.js"], stdout: "main true true\n" },
  { name: "stderr", args: ["-e", "console.error('to stderr'); process.stdout.write('to stdout\\n')"], stdout: "to stdout\n", stderr: /^to stderr\n$/ },
  // jest's createProcessObject calls every constructor on process's prototype chain (R2, quill): an ES class cannot be.
  { name: "process-ctor", args: ["-e", "const out = []; let p = process; while (p) { const c = Object.prototype.hasOwnProperty.call(p, 'constructor') ? p.constructor : null; if (typeof c === 'function') { try { c.call(Object.create(c.prototype)); out.push(c.name + ':call'); } catch (e) { out.push(c.name + ':' + e.constructor.name); } } p = Object.getPrototypeOf(p); } console.log(out.join(' '), process.constructor.name, Object.getPrototypeOf(process) === process.constructor.prototype, process instanceof require('events'));"], stdout: "process:call EventEmitter:call Object:call process true true\n" },

  // punycode's deprecation warning is only for code outside node_modules (util.isInsideNodeModules)
  { name: "inside-node-modules", files: { "main.js": "require('dep'); console.log('done')", "node_modules/dep/index.js": "require('punycode'); console.log('dep')" }, args: ["main.js"], stdout: "dep\ndone\n" },
  // ---- vm contexts (src/impl-vm.js): the sandbox behind a global Proxy, code inside with (I4, R2) ----
  { name: "vm-context", files: { "main.js": "const vm = require('vm');\nconst out = [];\nconst log = (...a) => out.push(a.map((x) => typeof x === 'string' ? x : JSON.stringify(x)).join(' '));\n// runInNewContext, sandbox values, this, globalThis\nlog(vm.runInNewContext('a + b', { a: 1, b: 2 }));\nconst sb = { n: 1 };\nconst c = vm.createContext(sb);\nlog(vm.isContext(sb), vm.isContext({}));\nlog(vm.runInContext('this === globalThis', c), vm.runInContext('typeof globalThis.n + typeof require + typeof process + typeof console + typeof Array', c));\n// top-level var and function declarations are the sandbox's; completion values\nlog(vm.runInContext('var v = n + 1; function f() { return v * 10 } f()', c), sb.v, typeof sb.f, sb.f(), vm.runInContext('var w = 1', c), Object.keys(sb));\nlog(vm.runInContext('7; var q = 8', c), vm.runInContext('if (true) { var inBlock = 1 } for (var i = 0; i < 3; i++); for (var k in { x: 1 }); inBlock + i + k', c), sb.i, sb.k);\nlog(vm.runInContext('var { d1, d2: [d3] } = { d1: 1, d2: [3] }; d1 + d3', c), sb.d1, sb.d3);\n// hoisting: a function used before its declaration; assignment to an undeclared name\nlog(vm.runInContext('g(); function g() { return \"hoisted\" }', c), vm.runInContext('undeclared = 5; undeclared', c), sb.undeclared);\n// closures see later changes of the sandbox\nconst read = vm.runInContext('(function () { return n })', c);\nsb.n = 42; log(read());\n// let, const, class: the context's, kept from one script to the next, not the sandbox's\nvm.runInContext('let l1 = 1; const k1 = 2; class C1 { m() { return l1 + k1 } }', c);\nlog(vm.runInContext('l1 = 10; new C1().m()', c), 'l1' in sb, 'C1' in sb);\ntry { vm.runInContext('k1 = 3', c); } catch (e) { log(e.constructor.name, e.message); }\ntry { vm.runInContext('let l1 = 2', c); } catch (e) { log(e.constructor.name, e.message); }\n// strict scripts: the directive still applies\nlog(vm.runInContext('\"use strict\"; var sv = 1; [typeof (function () { return this })(), sv]', c), vm.runInContext('function gf() { return this === globalThis } gf()', c));\n// names the context does not define: not this realm's globals; a sloppy assignment goes to the sandbox\nlog(vm.runInNewContext('[typeof self, typeof postMessage, typeof location, typeof fetch]'), vm.runInContext('implicit = 1; typeof implicit', c), sb.implicit);\n// eval: direct eval sees the context, the global's eval runs in it\nlog(vm.runInContext('eval(\"n + 1\")', c), vm.runInContext('globalThis.eval(\"var ev = 9\"); ev', c), sb.ev);\nconst g = vm.runInContext('this', c);\nlog(vm.runInContext('function de() { var local = 5; return eval(\"local + n\") } de()', c), vm.runInContext('(0, eval)(\"this\") === globalThis', c), vm.runInContext('eval', c) === g.eval, typeof g.eval);\ng.eval('var fromOutside = \"yes\"'); log(sb.fromOutside, g.n, g === vm.runInContext('globalThis', c));\n// a Script runs in many contexts, each its own\nconst s = new vm.Script('count = (typeof count === \"number\" ? count : 0) + 1');\nconst c1 = vm.createContext({}), c2 = vm.createContext({ count: 10 });\ns.runInContext(c1); s.runInContext(c1); s.runInContext(c2);\nlog(c1.count, c2.count, s.runInNewContext({ count: 100 }));\n// compileFunction with a parsing context\nconst cf = vm.compileFunction('return n + y', ['y'], { parsingContext: c });\nlog(cf(1));\nconst ext = vm.compileFunction('return a + b', [], { contextExtensions: [{ a: 1 }, { b: 2 }] });\nlog(ext());\n// errors thrown in a context; syntax errors at construction\ntry { vm.runInContext('throw new TypeError(\"inside\")', c); } catch (e) { log(e.name, e.message); }\ntry { new vm.Script('var = 1'); } catch (e) { log(e.constructor.name); }\n// vm.constants.DONT_CONTEXTIFY: the context's global itself\nconst dc = vm.createContext(vm.constants.DONT_CONTEXTIFY);\nvm.runInContext('var dv = 1', dc); log(vm.isContext(dc), dc.dv, typeof dc.Array);\n// property enumeration of the sandbox from inside\nlog(vm.runInNewContext('Object.keys(globalThis)', { x: 1, y: 2 }), vm.runInNewContext('\"x\" in globalThis && !(\"nope\" in globalThis)', { x: 1 }));\n// a sandbox property that is the sandbox reads as the global\nconst self1 = {}; self1.globalThis = self1; self1.me = self1; vm.createContext(self1);\nlog(vm.runInContext('[globalThis === this, me === this, typeof globalThis.Array]', self1));\n// non-configurable properties of the global\nconst nc = vm.createContext({});\nconst ncg = vm.runInContext('Object.defineProperty(globalThis, \"fixed\", { value: 1, enumerable: true }); globalThis', nc);\nObject.defineProperty(ncg, 'acc', { get: () => 2, configurable: false });\nlog(nc.fixed, Object.getOwnPropertyDescriptor(ncg, 'fixed'), ncg.acc, vm.runInContext('fixed + acc', nc), delete ncg.fixed, Object.keys(ncg));\nconsole.log(out.join('\\n'));\n" }, args: ["main.js"], stdout: "3\ntrue false\ntrue numberundefinedundefinedobjectfunction\n20 2 function 20  [\"n\",\"f\",\"v\",\"w\"]\n7 4x 3 x\n4 1 3\nhoisted 5 5\n42\n12 false false\nTypeError Assignment to constant variable.\nSyntaxError Identifier 'l1' has already been declared\n[\"undefined\",1] true\n[\"undefined\",\"undefined\",\"undefined\",\"undefined\"] number 1\n43 9 9\n47 true true function\nyes 42 true\n2 11 101\n43\n3\nTypeError inside\nSyntaxError\ntrue 1 function\n[\"x\",\"y\"] true\n[true,true,\"function\"]\n1 {\"value\":1,\"writable\":false,\"enumerable\":true,\"configurable\":false} 2 3 false [\"fixed\"]\n" },
  // the context's Function: code made at run time sees the context, and finds its global with Function("return this")
  { name: "vm-function", files: { "main.js": "const vm = require('vm');\nconst c = vm.createContext({ x: 1 });\nconst run = (code) => { try { return vm.runInContext(code, c); } catch (e) { return e.name; } };\nconsole.log(\n  run('new Function(\"return typeof x\")()'),\n  run('Function(\"return this\")() === globalThis'),\n  run('Function(\"\\'use strict\\'; return this\")()'),\n  run('Function(\"a\", \"b\", \"return a + b + x\")(1, 2)'),\n  run('new Function(\"return eval(\\'x + 1\\')\")()'),\n  run('Function(\"return 1\") instanceof Function && typeof Function.prototype.call'),\n  run('Function(\"return (\")'),\n  run('var o = { m: Function(\"return this === o\") }; o.m()'),\n);\n" }, args: ["main.js"], stdout: "number true undefined 4 2 function SyntaxError true\n" },
  // what vm cannot do on the host falls back: a timeout (nothing can stop the script)
  { name: "vm-timeout-fallback", hostOnly: true, args: ["-e", "require('vm').runInNewContext('1', {}, { timeout: 50 })"], fallback: { rerun: true }, stdout: "" },
  // node's getInternalGlobal (vm.runInNewContext('this', undefined, { contextName: 'internal' })): a web stream's reader
  // released (for await, Response(stream).text()), fs.realpathSync's JS path
  { name: "vm-internal-global", files: { "main.js": "const fs = require('fs');\n(async () => {\n  const rs = new ReadableStream({ start(c) { c.enqueue('a'); c.enqueue('b'); c.close(); } });\n  let s = '';\n  for await (const x of rs) s += x;\n  const t = await new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('hi')); c.close(); } })).text();\n  const r = new ReadableStream({ start(c) { c.enqueue(1); c.close(); } }).getReader();\n  await r.read(); r.releaseLock();\n  fs.mkdirSync('d', { recursive: true }); fs.writeFileSync('d/f.txt', 'x');\n  console.log(s, t, fs.realpathSync('d/../d/f.txt') === process.cwd() + '/d/f.txt', fs.realpathSync('/') , (await fs.promises.realpath('d')) === process.cwd() + '/d');\n})();\n" }, args: ["main.js"], stdout: "ab hi true / true\n" },

  // ---- AsyncLocalStorage across await (src/impl-acf.js, acf-rewrite.js; I3, R2's cases) ----
  { name: "als", files: { "main.js": "const { AsyncLocalStorage, AsyncResource } = require('async_hooks');\nconst fs = require('fs');\nconst events = require('events');\nconst dc = require('diagnostics_channel');\nconst als = new AsyncLocalStorage();\nconst out = [];\nconst log = (...a) => out.push(a.join(' '));\nconst sleep = (ms) => new Promise((r) => setTimeout(r, ms));\n(async () => {\n  // run + await, timer await\n  await als.run('A', async () => { await null; log('after await', als.getStore()); await sleep(2); log('after timer', als.getStore()); });\n  log('outside', als.getStore());\n  // 3 concurrent runs, interleaved awaits\n  const seen = [];\n  await Promise.all([1, 2, 3].map((i) => als.run('r' + i, async () => { for (let k = 0; k < 3; k++) { await sleep(3 - i + k); seen.push(als.getStore() === 'r' + i); } })));\n  log('concurrent', seen.filter(Boolean).length + '/' + seen.length);\n  // reject: catch and finally\n  await als.run('C', async () => { try { await Promise.reject(new Error('x')); } catch { log('catch', als.getStore()); } finally { log('finally', als.getStore()); } });\n  // .then callbacks\n  await als.run('T', () => Promise.resolve(1).then(() => log('then', als.getStore())));\n  // timers, immediates, nextTick, queueMicrotask, fs callbacks, fs.promises\n  await als.run('K', () => new Promise((done) => {\n    let n = 0; const one = (what) => { log(what, als.getStore()); if (++n === 6) done(); };\n    setTimeout(() => one('setTimeout'), 1); setImmediate(() => one('setImmediate')); process.nextTick(() => one('nextTick')); queueMicrotask(() => one('queueMicrotask'));\n    fs.readFile(__filename, () => one('fs callback'));\n    fs.promises.readFile(__filename).then(() => one('fs.promises'));\n  }));\n  out.push(...out.splice(out.length - 6).sort());\n  // nested run, exit, enterWith\n  als.run('outer', () => { als.run('inner', () => log('nested', als.getStore())); log('restored', als.getStore()); als.exit(() => log('exit', als.getStore())); });\n  await new Promise((r) => setTimeout(() => { als.enterWith('E'); setTimeout(() => { log('enterWith', als.getStore()); r(); }, 1); }, 1));\n  // expression-bodied async arrow\n  const f = async () => (await sleep(1), als.getStore());\n  log('arrow', await als.run('AR', f));\n  // for await + async generator\n  async function* gen() { for (let i = 0; i < 2; i++) { await sleep(1); yield als.getStore(); } }\n  await als.run('G', async () => { const got = []; for await (const v of gen()) got.push(v, als.getStore()); log('for await', got.join(',')); });\n  // events.once, thenable, async map in Promise.all\n  await als.run('O', async () => { const ee = new events.EventEmitter(); setTimeout(() => ee.emit('go'), 1); await events.once(ee, 'go'); log('events.once', als.getStore()); });\n  await als.run('TH', async () => { const v = await { then(r) { setTimeout(() => r(als.getStore()), 1); } }; log('thenable', v, als.getStore()); });\n  log('async map', (await als.run('M', () => Promise.all([1, 2].map(async (x) => { await sleep(x); return als.getStore(); })))).join(','));\n  // AsyncResource\n  const res = als.run('AS', () => new AsyncResource('X'));\n  res.runInAsyncScope(() => log('AsyncResource', als.getStore()));\n  // diagnostics_channel tracingChannel bindStore\n  const tc = dc.tracingChannel('t');\n  tc.start.bindStore(als, (data) => 'bound:' + data.n);\n  await tc.tracePromise(async () => { await sleep(1); log('bindStore', als.getStore()); }, { n: 1 });\n  // unhandled-rejection-free async chain inside run with nested async functions\n  const deep = async (d) => (d === 0 ? als.getStore() : (await sleep(0), deep(d - 1)));\n  log('deep', await als.run('D', () => deep(5)));\n  // await of a parenthesized sequence: its last value\n  log('sequence', await (sleep(0), als.run('S', async () => (await sleep(1), als.getStore()))));\n  // await right before its operand, as minifiers write it\n  log('minified', (await[sleep(0), 'arr'])[1], await'str', await{ k: 1 }.k);\n  log('end', als.getStore());\n  console.log(out.join('\\n'));\n})();\n" }, args: ["main.js"], stdout: "after await A\nafter timer A\noutside \nconcurrent 9/9\ncatch C\nfinally C\nthen T\nfs callback K\nfs.promises K\nnextTick K\nqueueMicrotask K\nsetImmediate K\nsetTimeout K\nnested inner\nrestored outer\nexit \nenterWith E\narrow AR\nfor await G,G,G,G\nevents.once O\nthenable TH TH\nasync map M,M\nAsyncResource AS\nbindStore bound:1\ndeep D\nsequence S\nminified arr str 1\nend \n" },
  // A module of a cycle (webpod_esm's synchronous graphs: its top-level awaits are yields) awaits in the frame it was imported in
  { name: "als-esm-cycle-tla", files: {"main.mjs":"import { AsyncLocalStorage } from 'node:async_hooks';\nglobalThis.als = new AsyncLocalStorage();\nglobalThis.out = [];\nawait globalThis.als.run('M', () => import('./a.mjs'));\nconsole.log(globalThis.out.join(' '), globalThis.als.getStore() ?? '-');\n","a.mjs":"import { b } from './b.mjs';\nexport const a = 'a';\nconst als = globalThis.als;\nglobalThis.out.push('start:' + als.getStore());\nawait new Promise((r) => setTimeout(r, 2));\nglobalThis.out.push('after-timer:' + als.getStore());\nconst inner = await als.run('X', async () => { await null; return als.getStore(); });\nglobalThis.out.push('run:' + inner, 'after-run:' + als.getStore(), 'b:' + b());\n","b.mjs":"import { a } from './a.mjs';\nexport const b = () => a;\n"}, args: ["main.mjs"], stdout: "start:M after-timer:M run:X after-run:M b:a -\n" },
  // The frame of an await is the one once its operand is evaluated (an enterWith there counts); catch and finally keep
  // the frame of the function's own code, an async generator resumes in the frame of the next() that resumes it, for
  // await in the frame of the end of its body
  { name: "als-edges", files: { "main.js": "const { AsyncLocalStorage } = require('async_hooks');\nconst als = new AsyncLocalStorage();\nconst log = (...a) => console.log(...a);\nasync function t1() {\n  // enterWith inside the awaited expression\n async function setup() { als.enterWith('inner'); }\n await als.run('outer', async => { await setup(); log('1 enterWith in the operand:', als.getStore()); });\n}\nasync function t2() {\n // finally after a synchronous enterWith (no await in the function)\n async function h() { try { als.enterWith('t'); } finally { log('2 finally:', als.getStore()); } log('2 after:', als.getStore()); }\n await als.run('o', h);\n}\nasync function t3() {\n // catch of a synchronous throw after an await and an enterWith\n async function g() { await 0; als.enterWith('x'); try { throw 1; } catch { log('3 catch:', als.getStore()); } }\n await als.run('o', g);\n}\nasync function t4() {\n // an async generator resumed by callers in other frames\n async function* gen() { log('4 start:', als.getStore()); yield 1; log('4 after yield:', als.getStore()); await 0; log('4 after await:', als.getStore()); }\n const it = als.run('gen', => gen());\n await als.run('c1', => it.next());\n await als.run('c2', => it.next());\n}\nasync function t5() {\n // for await: the body's enterWith, then the next iteration\n async function* src() { yield 1; yield 2; }\n await als.run('o', async => { for await (const x of src()) { log('5 iter', x, als.getStore()); als.enterWith('body' + x); } log('5 after loop:', als.getStore()); });\n}\nasync function t6() {\n // await of a thenable, then() called in the await's frame\n const th = { then(res) { log('6 then():', als.getStore()); res(1); } };\n await als.run('o', async => { await th; log('6 after:', als.getStore()); });\n}\nasync function t7() {\n // an awaited rejection, then catch\n await als.run('o', async => { try { await als.run('in', => Promise.reject(1)); } catch { log('7 catch:', als.getStore()); } });\n}\nasync function t8() {\n // enterWith in an async function called without await: the caller's frame afterwards\n async function f() { als.enterWith('f'); await 0; log('8 f after await:', als.getStore()); }\n await als.run('o', async => { const p = f(); log('8 caller after f():', als.getStore()); await p; log('8 caller after await p:', als.getStore()); });\n}\n(async => { for (const t of [t1, t2, t3, t4, t5, t6, t7, t8]) await t(); })();\n" }, args: ["main.js"], stdout: "1 enterWith in the operand: inner\n2 finally: t\n2 after: t\n3 catch: x\n4 start: c1\n4 after yield: c2\n4 after await: c2\n5 iter 1 o\n5 iter 2 body1\n5 after loop: body2\n6 then(): o\n6 after: o\n7 catch: o\n8 caller after f(): f\n8 f after await: f\n8 caller after await p: f\n" },
  // AsyncLocalStorage across await in code a vm context's Function makes, the realm's Function, a context's script
  { name: "vm-function-als", files: { "main.js": "const vm = require('vm');\nconst { AsyncLocalStorage } = require('async_hooks');\nconst als = new AsyncLocalStorage();\nconst body = 'return (async () => { await new Promise((r) => setTimeout(r, 1)); return als.getStore(); })()';\nconst c = vm.createContext({ als, setTimeout });\nconst f = vm.runInContext('new Function(' + JSON.stringify(body) + ')', c);\nconst g = new Function('als', 'setTimeout', body);\n(async () => {\n  console.log('context Function', await als.run('S', () => f()));\n  console.log('Function', await als.run('G', () => g(als, setTimeout)));\n  console.log('context script', await als.run('R', () => vm.runInContext('(async () => { await new Promise((r) => setTimeout(r, 1)); return als.getStore(); })()', c)));\n})();\n" }, args: ["main.js"], stdout: "context Function S\nFunction G\ncontext script R\n" },
  // Package managers and tsc run without the rewrite (ACF_SKIP, by the main script's real path); WEBPOD_ACF=1 has it on
  { name: "als-skip-tsc", hostOnly: true, files: { "node_modules/typescript/bin/tsc": "const { AsyncLocalStorage } = require('async_hooks');\nconst als = new AsyncLocalStorage();\nals.run('s', async () => { await null; console.log('tsc', als.getStore() ?? 'none'); });\n" }, args: ["node_modules/typescript/bin/tsc"], stdout: "tsc none\n" },
  { name: "als-skip-tsc-link", hostOnly: true, files: { "node_modules/typescript/bin/tsc": "const { AsyncLocalStorage } = require('async_hooks');\nconst als = new AsyncLocalStorage();\nals.run('s', async () => { await null; console.log('tsc', als.getStore() ?? 'none'); });\n", "main.js": "const fs = require('fs');\nfs.mkdirSync('node_modules/.bin', { recursive: true });\nfs.symlinkSync('../typescript/bin/tsc', 'node_modules/.bin/tsc');\nconst r = require('child_process').spawnSync(process.execPath, ['node_modules/.bin/tsc'], { encoding: 'utf8' });\nprocess.stdout.write(r.stdout + r.stderr);\n" }, args: ["main.js"], stdout: "tsc none\n" },
  { name: "als-skip-forced", files: { "node_modules/typescript/bin/tsc": "const { AsyncLocalStorage } = require('async_hooks');\nconst als = new AsyncLocalStorage();\nals.run('s', async () => { await null; console.log('tsc', als.getStore() ?? 'none'); });\n" }, args: ["node_modules/typescript/bin/tsc"], env: { WEBPOD_ACF: "1" }, stdout: "tsc s\n" },
  // The rewrite's cache: a directory per version; the first write removes the other versions' (only names of ours)
  { name: "acf-cache-versions", hostOnly: true, files: { "big.js": "// xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\n(async () => { await null; console.log('big'); })();\n", "main.js": "const fs = require('fs');\nconst dir = process.cwd() + '/acfc';\nfs.mkdirSync(dir + '/v4', { recursive: true });\nfs.writeFileSync(dir + '/v4/s-1-0123456789abcdef', 'old');\nfs.writeFileSync(dir + '/v4s-1-0123456789abcdef', 'older');\nfs.writeFileSync(dir + '/keep.txt', 'mine');\nconst r = require('child_process').spawnSync(process.execPath, ['big.js'], { encoding: 'utf8', env: { ...process.env, WEBPOD_ACF_CACHE: dir } });\nconsole.log(r.stdout.trim(), fs.readdirSync(dir).sort().join(' '), fs.readdirSync(dir + '/v6').length);\n" }, args: ["main.js"], stdout: "big keep.txt v6 1\n" },
  { name: "syntax-error-detect", files: { "main.js": "const a = 1;\nconst b = async () => ({ x y });\n" }, args: ["main.js"], code: 1, stderr: /SyntaxError/ },
  // Where the scan (src/acf-scan.js) gives up, acorn's parse: a labelled for await; a source that does not parse is
  // left as it is (its own SyntaxError, not one of the rewritten text)
  { name: "als-scan-fallback", files: { "main.js": "const { AsyncLocalStorage } = require('async_hooks');\nconst als = new AsyncLocalStorage();\nasync function* gen() { yield 1; await null; yield 2; }\nals.run('L', async () => {\n  const got = [];\n  outer: for await (const v of gen()) { got.push(v + ':' + als.getStore()); if (v === 2) break outer; }\n  await new Promise((r) => setTimeout(r, 1));\n  console.log(got.join(' '), als.getStore());\n});\n" }, args: ["main.js"], stdout: "1:L 2:L L\n" },
  { name: "als-syntax-error", files: { "main.js": "async function f() { await g(); }\nconst x = { a b };\n" }, args: ["main.js"], code: 1, stderr: /^(?![\s\S]*__wp_acf)[\s\S]*SyntaxError/ },
  // The Worker's global self is a getter on WorkerGlobalScope.prototype: assigning it fails in strict code (vitest's jsdom
  // environment copies the window's keys onto globalThis, self among them). In node it is no global at all.
  { name: "self-assign", args: ["-e", "'use strict'; globalThis.self = 1; globalThis.location = 2; globalThis.name = 3; const l = location; delete globalThis.location; console.log(self, l, name, typeof location); globalThis.location = l; console.log(location)"], stdout: "1 2 3 undefined\n2\n" },

  // ---- worker_threads (src/impl-worker.js): each thread is a host Worker of its own ----
  {
    name: "thread-data",
    files: { "main.js": "const { Worker, isMainThread, threadId } = require('worker_threads'); console.log('main', isMainThread, threadId); const w = new Worker(__dirname + '/w.js', { workerData: { n: 21 } }); w.on('online', () => console.log('online')); w.on('message', (m) => console.log('got', m)); w.on('exit', (c) => console.log('exit', c, w.threadId))", "w.js": "const { parentPort, workerData, isMainThread, threadId } = require('worker_threads'); parentPort.postMessage([workerData.n * 2, isMainThread, threadId, process.pid === Number(process.env.PARENT_PID || process.pid)].join(' '))" },
    args: ["main.js"],
    stdout: "main true 0\nonline\ngot 42 false 1 true\nexit 0 -1\n",
  },
  { name: "thread-eval", args: ["-e", "const { Worker } = require('worker_threads'); new Worker(\"require('worker_threads').parentPort.postMessage(typeof require + ' ' + __filename)\", { eval: true }).on('message', console.log)"], stdout: "function [worker eval]\n" },
  {
    name: "thread-sab",
    args: ["-e", "const { Worker } = require('worker_threads'); const a = new Int32Array(new SharedArrayBuffer(8)); const w = new Worker(\"const a = new Int32Array(require('worker_threads').workerData); Atomics.wait(a, 1, 0); for (let i = 0; i < 1000; i++) Atomics.add(a, 0, 1)\", { eval: true, workerData: a.buffer }); setTimeout(() => { Atomics.store(a, 1, 1); Atomics.notify(a, 1) }, 50); w.on('exit', (c) => console.log(Atomics.load(a, 0), c))"],
    stdout: "1000 0\n",
  },
  {
    name: "thread-transfer",
    args: ["-e", "const { Worker } = require('worker_threads'); const w = new Worker(\"const { parentPort } = require('worker_threads'); parentPort.once('message', (b) => { parentPort.postMessage(new Uint8Array(b).reduce((x, y) => x + y, 0)); })\", { eval: true }); const b = new Uint8Array([1, 2, 3, 4]).buffer; w.postMessage(b, [b]); console.log('sent', b.byteLength); w.on('message', (s) => { console.log('sum', s); w.terminate() })"],
    stdout: "sent 0\nsum 10\n",
  },
  { name: "thread-terminate", args: ["-e", "const { Worker } = require('worker_threads'); const w = new Worker('setInterval(() => {}, 1000)', { eval: true }); w.on('online', async () => console.log('terminated', await w.terminate()))"], stdout: "terminated 1\n" },
  { name: "thread-error", args: ["-e", "const { Worker } = require('worker_threads'); const w = new Worker(\"throw new RangeError('in thread')\", { eval: true }); w.on('error', (e) => console.log('error', e.name, e.message)); w.on('exit', (c) => console.log('exit', c))"], stdout: "error RangeError in thread\nexit 1\n" },
  { name: "thread-exit", args: ["-e", "const { Worker } = require('worker_threads'); new Worker('process.exit(7)', { eval: true }).on('exit', (c) => console.log('exit', c, 'main goes on'))"], stdout: "exit 7 main goes on\n" },
  {
    name: "thread-esm",
    files: { "main.mjs": "import { Worker } from 'node:worker_threads'; new Worker(new URL('./w.mjs', import.meta.url)).on('message', (m) => console.log(m))", "w.mjs": "import { parentPort, workerData } from 'node:worker_threads'; import { sep } from 'node:path'; parentPort.postMessage('esm ' + sep + ' ' + workerData)" },
    args: ["main.mjs"],
    stdout: "esm / undefined\n",
  },
  {
    name: "thread-fs-stdout",
    args: ["-e", "const { Worker } = require('worker_threads'); const fs = require('fs'); new Worker(\"const fs = require('fs'); fs.writeFileSync('from-thread.txt', 'written in a thread'); console.log('thread says', fs.readFileSync('from-main.txt', 'utf8'))\", { eval: true }).on('exit', () => console.log('main reads', fs.readFileSync('from-thread.txt', 'utf8'))); fs.writeFileSync('from-main.txt', 'hi')"],
    stdout: "thread says hi\nmain reads written in a thread\n",
  },
  {
    name: "thread-ports",
    args: ["-e", "const { Worker, MessageChannel } = require('worker_threads'); const { port1, port2 } = new MessageChannel(); const w = new Worker(\"const { parentPort } = require('worker_threads'); parentPort.once('message', ({ port }) => { port.postMessage('over the transferred port'); port.close() })\", { eval: true }); w.postMessage({ port: port2 }, [port2]); port1.on('message', (m) => console.log(m)); port1.on('close', () => console.log('closed'))"],
    stdout: "over the transferred port\nclosed\n",
  },
  {
    name: "thread-share-env",
    args: ["-e", "const { Worker, SHARE_ENV } = require('worker_threads'); process.env.FROM_MAIN = 'm'; new Worker(\"process.env.FROM_THREAD = process.env.FROM_MAIN + 't'\", { eval: true, env: SHARE_ENV }).on('exit', () => { console.log(process.env.FROM_THREAD); new Worker(\"process.env.COPY = '1'\", { eval: true }).on('exit', () => console.log(process.env.COPY)) })"],
    stdout: "mt\nundefined\n",
  },
  {
    name: "thread-broadcast",
    args: ["-e", "const { Worker, BroadcastChannel } = require('worker_threads'); const bc = new BroadcastChannel('ch'); bc.onmessage = (e) => { console.log('main got', e.data); bc.close() }; new Worker(\"const { BroadcastChannel } = require('worker_threads'); const bc = new BroadcastChannel('ch'); bc.postMessage('hello'); bc.close()\", { eval: true })"],
    stdout: "main got hello\n",
  },

  {
    // esbuild-wasm's transformSync, node's hooks thread: block on a SharedArrayBuffer, then take the answer at once.
    name: "thread-receive-sync",
    args: ["-e", "const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads'); const { port1, port2 } = new MessageChannel(); const lock = new Int32Array(new SharedArrayBuffer(4)); const w = new Worker(\"const { parentPort, workerData: { port, lock } } = require('worker_threads'); parentPort.on('message', (n) => { port.postMessage({ n: n * 2, big: 'x'.repeat(100000), bytes: new Uint8Array([n, 7]), at: new Date(n) }); Atomics.store(lock, 0, 1); Atomics.notify(lock, 0) })\", { eval: true, workerData: { port: port2, lock }, transferList: [port2] }); const got = []; for (let i = 1; i <= 3; i++) { Atomics.store(lock, 0, 0); w.postMessage(i); Atomics.wait(lock, 0, 0); const m = receiveMessageOnPort(port1).message; got.push([m.n, m.big.length, [...m.bytes].join('+'), m.bytes.constructor.name, m.at.getTime()].join(' ')) } console.log(got.join('\\n'), receiveMessageOnPort(port1)); w.terminate()"],
    stdout: "2 100000 1+7 Uint8Array 1\n4 100000 2+7 Uint8Array 2\n6 100000 3+7 Uint8Array 3 undefined\n",
  },
  {
    name: "thread-order",
    notIn: ["firefox"],
    why: "Firefox does not deliver a SharedArrayBuffer over a MessagePort between Workers (messageerror)",
    args: ["-e", "const { Worker } = require('worker_threads'); const w = new Worker(\"const { parentPort } = require('worker_threads'); parentPort.postMessage(1); parentPort.postMessage(new SharedArrayBuffer(2)); const b = new ArrayBuffer(3); parentPort.postMessage(b, [b]); parentPort.postMessage('four'); parentPort.close()\", { eval: true }); const got = []; w.on('message', (m) => got.push(m?.constructor?.name ?? typeof m)); w.on('exit', () => console.log(got.join(' ')))"],
    stdout: "Number SharedArrayBuffer ArrayBuffer String\n",
  },

  // ---- v8.serialize (src/impl-serdes.js): V8's wire format, byte for byte ----
  {
    name: "v8-serialize",
    args: ["-e", "const v8 = require('v8'); const e = new RangeError('r'); e.stack = 'S'; const o = { a: 1, b: 'x', 5: 'five', c: [1, , 3], dense: [true, null, undefined], d: new Date(0), e: /a/gi, f: new Map([[1, { y: 2 }]]), g: new Set(['s']), h: new Uint8Array([1, 2]), buf: Buffer.from('hi'), i: 2n ** 70n, neg: -5n, j: -0, k: 1.5, big: 2 ** 40, l: 'ü€', m: e, n: new Float64Array([0.5]), str: Object('w'), ab: new Uint8Array([9]).buffer }; o.self = o; const b = v8.serialize(o); console.log(b.toString('hex')); const r = v8.deserialize(b); console.log(r.self === r, r.c.length, 1 in r.c, r.d.getTime(), String(r.e), r.f.get(1).y, [...r.g], [...r.h], r.buf.toString(), r.i === 2n ** 70n, r.neg, Object.is(r.j, -0), r.l, r.m instanceof RangeError, r.m.message, r.m.stack, r.n[0], typeof r.str, new Uint8Array(r.ab)[0], r[5])"],
    stdout: "ff0f6f490a220466697665220161490222016222017822016361034900490249044906400203220564656e7365410354305f24000322016444000000000000000022016552220161032201663b49026f22017949047b013a02220167272201732c012201685c0102010222036275665c0a0268692201695a200000000000000000400000000000000022036e65675a11050000000000000022016a4e000000000000008022016b4e000000000000f83f22036269674e000000000000704222016c006304fc00ac2022016d72526d220172732201532e22016e5c0808000000000000e03f22037374727322017722026162420109220473656c665e007b16\ntrue 3 false 0 /a/gi 2 [ 's' ] [ 1, 2 ] hi true -5n true ü€ true r S 0.5 object 9 five\n",
  },

  // Objects whose prototype is Object.prototype (or null) but are not plain: arguments, an error's; DataCloneErrors keep their stack
  { name: "v8-serialize-unplain", args: ["-e", "const v8 = require('v8'); (function () { try { v8.serialize(arguments); console.log('cloned') } catch (e) { console.log(e.name, e.message) } })(1, 2); const e = new Error('x'); Object.setPrototypeOf(e, Object.prototype); const b = v8.deserialize(v8.serialize(e)); console.log(Object.prototype.toString.call(b), b.message); try { v8.serialize(new WeakMap()) } catch (x) { console.log(x.name, x.message, /\\n    at /.test(x.stack)) }"], stdout: "Error #<Object> could not be cloned.\n[object Error] x\nError #<WeakMap> could not be cloned. true\n" },
  // ---- exit codes ----
  { name: "exit-code", args: ["-e", "process.exit(3)"], code: 3 },
  { name: "exit-code-property", args: ["-e", "process.exitCode = 4; setTimeout(() => console.log('later'), 10)"], stdout: "later\n", code: 4 },
  { name: "exit-throw", args: ["-e", "throw new Error('boom')"], code: 1, stderr: /Error: boom/ },
  { name: "exit-rejection", args: ["-e", "Promise.reject(new TypeError('nope'))"], code: 1, stderr: /TypeError: nope/ },
  { name: "exit-handlers", args: ["-e", "process.on('beforeExit', (c) => console.log('beforeExit', c)); process.on('exit', (c) => console.log('exit', c))"], stdout: "beforeExit 0\nexit 0\n" },
  { name: "exit-uncaught-handler", args: ["-e", "process.on('uncaughtException', (e) => { console.log('caught', e.message); process.exitCode = 5 }); setTimeout(() => { throw new Error('late') }, 1)"], stdout: "caught late\n", code: 5 },
  { name: "exit-missing-module", args: ["-e", "require('./nope')"], code: 1, stderr: /Cannot find module '\.\/nope'/ },
  { name: "exit-syntax", files: { "bad.js": "let x = ;\n" }, args: ["bad.js"], code: 1, stderr: /SyntaxError/ },

  // ---- CommonJS ----
  {
    name: "cjs",
    files: {
      "index.js": "const lib = require('./lib'); const pkg = require('pkg'); const data = require('./data.json'); console.log(lib.add(2, 3), pkg.name(), data.n, require('pkg/package.json').version, require.resolve('pkg').endsWith('/node_modules/pkg/main.js'))",
      "lib.js": "exports.add = (a, b) => a + b;",
      "data.json": "{ \"n\": 7 }",
      "node_modules/pkg/package.json": "{ \"name\": \"pkg\", \"version\": \"1.2.3\", \"main\": \"main.js\" }",
      "node_modules/pkg/main.js": "module.exports = { name: () => 'pkg' };",
    },
    args: ["index.js"],
    stdout: "5 pkg 7 1.2.3 true\n",
  },
  {
    name: "cjs-cycle-cache",
    files: { "a.js": "exports.a = 1; const b = require('./b'); exports.done = true; console.log('a sees', b.b, b.sawA);", "b.js": "const a = require('./a'); exports.b = 2; exports.sawA = a.a; exports.partial = !Object.prototype.hasOwnProperty.call(a, 'done');", "main.js": "require('./a'); console.log(require('./b').partial, require('./a') === require('./a.js'))" },
    args: ["main.js"],
    stdout: "a sees 2 1\ntrue true\n",
  },
  { name: "cjs-builtins", args: ["-e", "const p = require('path'), u = require('node:util'); console.log(p.join('/a', '../b', 'c'), u.format('%s=%d', 'x', 5), require('os').EOL === '\\n', typeof require('events').once)"], stdout: "/b/c x=5 true function\n" },

  // ---- ES modules ----
  {
    name: "esm",
    files: {
      "main.mjs": "import { sum } from './math.mjs'; import cjs, { named } from './legacy.cjs'; import { basename } from 'node:path'; import def from 'esm-pkg'; console.log(sum(1, 2), cjs.value, named, basename(import.meta.url), def, typeof import.meta.resolve)",
      "math.mjs": "export const sum = (a, b) => a + b;",
      "legacy.cjs": "exports.value = 'cjs'; exports.named = 'named';",
      "node_modules/esm-pkg/package.json": "{ \"name\": \"esm-pkg\", \"type\": \"module\", \"exports\": { \".\": \"./index.js\" } }",
      "node_modules/esm-pkg/index.js": "export default 'esm-pkg';",
    },
    args: ["main.mjs"],
    stdout: "3 cjs named main.mjs esm-pkg function\n",
  },
  { name: "esm-tla", files: { "main.mjs": "const v = await new Promise((r) => setTimeout(() => r('awaited'), 5)); console.log(v)" }, args: ["main.mjs"], stdout: "awaited\n" },
  { name: "esm-dynamic-from-cjs", files: { "main.js": "import('./m.mjs').then((m) => console.log(m.default, m.x))", "m.mjs": "export default 'dyn'; export const x = 42;" }, args: ["main.js"], stdout: "dyn 42\n" },
  { name: "esm-type-module", files: { "package.json": "{ \"type\": \"module\" }", "main.js": "import { x } from './dep.js'; console.log(x, typeof require)", "dep.js": "export const x = 'type-module';" }, args: ["main.js"], stdout: "type-module undefined\n" },
  // import() in code that did not come from a module file: new Function (prettier's bin), -e, vm with the main loader.
  // ... relative to the script that made the function, not the cwd (prettier: bin/prettier.cjs imports ../internal/cli.mjs)
  { name: "esm-import-in-function-relative", files: { "bin/run.cjs": "const load = new Function('m', 'return import(m)'); load('../lib/x.mjs').then((m) => console.log(m.default)); setTimeout(() => load('../lib/x.mjs').then((m) => console.log('later', m.default)), 5)", "lib/x.mjs": "export default 'lib';" }, args: ["bin/run.cjs"], stdout: "lib\nlater lib\n" },
  // ... and a function made later, by a function of another module: relative to that module (the stack's first file)
  { name: "esm-import-in-function-made-later", files: { "bin/run.cjs": "const mk = require('../tools/deep/mk.cjs'); setTimeout(() => mk()('../../lib/x.mjs').then((m) => console.log(m.default), (e) => console.log('ERR', e.code)), 5)", "tools/deep/mk.cjs": "module.exports = function make() { return new Function('m', 'return import(m)') }", "lib/x.mjs": "export default 'lib';" }, args: ["bin/run.cjs"], stdout: "lib\n" },
  { name: "esm-import-in-function-of-esm", files: { "bin/run.mjs": "import { make } from '../tools/deep/mk.mjs'; setTimeout(() => make()('../../lib/x.mjs').then((m) => console.log(m.default), (e) => console.log('ERR', e.code)), 5)", "tools/deep/mk.mjs": "export const make = () => new Function('m', 'return import(m)')", "lib/x.mjs": "export default 'lib';" }, args: ["bin/run.mjs"], stdout: "lib\n" },
  { name: "esm-import-in-function", files: { "a.cjs": "new Function('m', 'return import(m)')('./x.mjs').then((m) => console.log(m.default))", "x.mjs": "console.log('x loaded'); export default 42;" }, args: ["a.cjs"], stdout: "x loaded\n42\n" },
  { name: "esm-import-in-eval", files: { "x.mjs": "export default 'from -e';" }, args: ["-e", "import('./x.mjs').then((m) => console.log(m.default))"], stdout: "from -e\n" },
  { name: "esm-import-in-vm", files: { "x.mjs": "export const v = 'vm';" }, args: ["-e", "const vm = require('vm'); vm.runInThisContext(\"import('./x.mjs')\", { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).then((m) => console.log(m.v))"], stdout: "vm\n", stderr: /^(|[\s\S]*ExperimentalWarning[\s\S]*)$/ },
  // vm.compileFunction with importModuleDynamically: node registers the callback under the function's host-defined
  // option (jest 30's ModuleExecutor.compile); without one, a WeakMap key error
  { name: "vm-compile-function-import", args: ["-e", "const vm = require('vm'); const f = vm.compileFunction('return a + 1', ['a'], { importModuleDynamically: async () => ({}) }); console.log(f(1))"], stdout: "2\n" },
  // ... in a parsing context (jest's environment context)
  { name: "vm-compile-function-import-context", args: ["-e", "const vm = require('vm'); const c = vm.createContext({ n: 1 }); const f = vm.compileFunction('return a + n', ['a'], { parsingContext: c, importModuleDynamically: async () => ({}) }); console.log(f(1))"], stdout: "2\n" },
  { name: "esm-throw", files: { "main.mjs": "throw new RangeError('esm boom')" }, args: ["main.mjs"], code: 1, stderr: /RangeError: esm boom/ },
  // ---- loader hooks (module.registerHooks, module.register): every module of an ESM graph goes through them ----
  // A minimal TypeScript loader (tsx's way since Node 22.22.3: module.registerHooks, in the thread): type annotations
  // and type-only import specifiers dropped. The entry, its static imports, a CommonJS one and an import() of it.
  {
    name: "esm-hooks-load",
    files: {
      "package.json": "{ \"type\": \"module\" }",
      "register.mjs": "import { registerHooks } from 'node:module'; import { readFileSync } from 'node:fs'; registerHooks({ load(url, context, nextLoad) { if (!url.endsWith('.ts')) return nextLoad(url, context); const source = readFileSync(new URL(url), 'utf8').replace(/, type \\w+/g, '').replace(/: string/g, ''); return { format: 'module', source, shortCircuit: true }; } });",
      "main.ts": "import { greet, type Greeting } from './greet.ts'; import cjs, { named } from './legacy.cjs'; const who: string = 'a,b'; console.log(greet(who), cjs.n, named, import.meta.filename.endsWith('/main.ts')); const later = await import('./later.ts'); console.log(later.v);",
      "greet.ts": "export const greet = (s: string) => 'hello ' + s;",
      "later.ts": "export const v: string = 'later';",
      "legacy.cjs": "exports.n = 7; exports.named = 'named';",
    },
    args: ["--import", "./register.mjs", "main.ts"],
    stdout: "hello a,b 7 named true\nlater\n",
  },
  // A resolve hook that maps a specifier to another file, for imports and import.meta.resolve.
  {
    name: "esm-hooks-resolve",
    files: {
      "register.mjs": "import { registerHooks } from 'node:module'; registerHooks({ resolve(specifier, context, nextResolve) { if (specifier === 'greeter') return { url: new URL('./impl/real.mjs', import.meta.url).href, shortCircuit: true }; return nextResolve(specifier, context); } });",
      "main.mjs": "import { greet } from 'greeter'; console.log(greet(), import.meta.resolve('greeter').split('/').slice(-2).join('/'));",
      "impl/real.mjs": "export const greet = () => 'resolved by the hook';",
    },
    args: ["--import", "./register.mjs", "main.mjs"],
    stdout: "resolved by the hook impl/real.mjs\n",
  },
  // module.register: asynchronous hooks on node's hooks thread (a worker_threads Worker), asked synchronously.
  {
    name: "esm-hooks-register",
    files: {
      "package.json": "{ \"type\": \"module\" }",
      "register.mjs": "import { register } from 'node:module'; register('./hooks.mjs', import.meta.url);",
      "hooks.mjs": "import { readFile } from 'node:fs/promises'; export async function resolve(specifier, context, nextResolve) { if (specifier === 'greeter') return { url: new URL('./greet.ts', import.meta.url).href, shortCircuit: true }; return nextResolve(specifier, context); } export async function load(url, context, nextLoad) { if (!url.endsWith('.ts')) return nextLoad(url, context); const source = (await readFile(new URL(url), 'utf8')).replace(/: string/g, ''); return { format: 'module', source, shortCircuit: true }; }",
      "main.ts": "import { greet } from 'greeter'; const who: string = 'thread'; console.log(greet(who));",
      "greet.ts": "export const greet = (s: string) => 'hello ' + s + ' hooks';",
    },
    args: ["--import", "./register.mjs", "main.ts"],
    stdout: "hello thread hooks\n",
  },
  // ---- ES module cycles: blob: URLs cannot express one, so such a graph is linked and run by the synchronous loader ----
  {
    name: "esm-cycle",
    files: {
      "main.mjs": "import { a } from './a.mjs'; console.log('main', a)",
      "a.mjs": "console.log('a start'); import { b, useA } from './b.mjs'; export function hoisted() { return 'h'; } export let a = 'a1'; console.log('a', b, useA()); a = 'a2'; console.log('a', useA());",
      "b.mjs": "import { hoisted, a } from './a.mjs'; import { join } from 'node:path'; import cjs from './c.cjs'; console.log('b', hoisted(), join('x', 'y'), cjs.n, import.meta.url.endsWith('/b.mjs')); let tdz; try { a; } catch (e) { tdz = e.constructor.name; } console.log('tdz', tdz); export const b = 'b'; export const useA = () => a; export default 'bd';",
      "c.cjs": "module.exports = { n: 7 };",
    },
    args: ["main.mjs"],
    stdout: "b h x/y 7 true\ntdz ReferenceError\na start\na b a1\na a2\nmain a2\n",
  },
  {
    name: "esm-cycle-dynamic",
    files: {
      "main.cjs": "import('./x.mjs').then(async (x) => { const p = await import('./p.mjs'); const q = await import('./q.mjs'); console.log(p.ping(3), p.fromPong, q.pong(0), p.x === x.x, (await import('./p.mjs')) === p, Object.keys(p).join()) })",
      "x.mjs": "console.log('x evaluated'); export const x = {};",
      "p.mjs": "import { pong } from './q.mjs'; export { x } from './x.mjs'; export function ping(n) { return n ? pong(n - 1) : 'ping'; } export const fromPong = pong(2);",
      "q.mjs": "import { ping } from './p.mjs'; export function pong(n) { return n ? ping(n - 1) : 'pong'; }",
    },
    args: ["main.cjs"],
    stdout: "x evaluated\npong pong pong true true fromPong,ping,x\n",
  },
  // A top-level await in such a graph: the modules that wait for it are evaluated after it, the others during the walk
  // (y before x ends, after x's first statements), as by the engine.
  {
    name: "esm-cycle-tla",
    files: {
      "main.mjs": "import './x.mjs'; import './y.mjs'; console.log('main'); await null; console.log('main end');",
      "x.mjs": "import './c1.mjs'; console.log('x start'); globalThis.fromX = 1; await new Promise((r) => setTimeout(r, 5)); console.log('x end');",
      "y.mjs": "import './c1.mjs'; console.log('y', globalThis.fromX);",
      "c1.mjs": "import { c2 } from './c2.mjs'; export const c1 = 'c1'; console.log('c1', c2);",
      "c2.mjs": "import { c1, } from './c1.mjs'; export const c2 = 'c2'; export const get = () => c1; console.log('c2');",
    },
    args: ["main.mjs"],
    stdout: "c2\nc1 c2\nx start\ny 1\nx end\nmain\nmain end\n",
  },
  // The await in a module of the cycle, its value exported, an await in a compound assignment.
  {
    name: "esm-cycle-tla-in-cycle",
    files: {
      "main.mjs": "import { a } from './a.mjs'; import { b, late } from './b.mjs'; console.log('main', a, b, late());",
      "a.mjs": "import { b } from './b.mjs'; export const a = 'a'; console.log('a', typeof b);",
      "b.mjs": "import { a } from './a.mjs'; console.log('b start'); export const b = await Promise.resolve('B'); let x = 1; x += await 2; export const late = () => a + x; console.log('b end', x);",
    },
    args: ["main.mjs"],
    stdout: "b start\nb end 3\na string\nmain a B a3\n",
  },
  // An error after the await: import() rejects with it, and so does the next import() of the module.
  {
    name: "esm-cycle-tla-error",
    files: {
      "main.cjs": "import('./m.mjs').then(() => console.log('no'), (e) => console.log('caught', e.message)).then(() => import('./m.mjs')).then(() => console.log('no'), (e) => console.log('again', e.message));",
      "m.mjs": "import './n.mjs'; console.log('m'); await null; throw new Error('boom');",
      "n.mjs": "import './m.mjs'; console.log('n');",
    },
    args: ["main.cjs"],
    stdout: "n\nm\ncaught boom\nagain boom\n",
  },
  // An await of an operand in parentheses (a comment, a line break before it) at the top level of a module of a cycle
  { name: "esm-cycle-tla-parens", files: {"main.mjs":"import { r } from './a.mjs'; console.log(r.join(' '));","a.mjs":"import { b } from './b.mjs'; export const a = 1; export const r = [await (Promise.resolve('p')), await (0, 'seq'), await /* c */\n(b()), await(b())];","b.mjs":"import { a } from './a.mjs'; export const b = () => 'b' + a;"}, args: ["main.mjs"], stdout: "p seq b1 b1\n" },
  { name: "esm-cycle-tla-parens-no-acf", files: {"main.mjs":"import { r } from './a.mjs'; console.log(r.join(' '));","a.mjs":"import { b } from './b.mjs'; export const a = 1; export const r = [await (Promise.resolve('p')), await (0, 'seq'), await /* c */\n(b()), await(b())];","b.mjs":"import { a } from './a.mjs'; export const b = () => 'b' + a;"}, args: ["main.mjs"], env: { WEBPOD_ACF: "0" }, stdout: "p seq b1 b1\n" },
  // ---- require(esm) (Node 22.12+): a synchronous ES module graph loaded by require() ----
  {
    name: "require-esm-mjs",
    files: {
      "main.cjs": "const m = require('./x.mjs'); console.log(m.x, typeof m.default, m.default.name, m.__esModule, Object.keys(m).join(), require('util').types.isModuleNamespaceObject(m), process.features.require_module)",
      "x.mjs": "export const x = 1; export default function f() {}",
    },
    args: ["main.cjs"],
    stdout: "1 function f true __esModule,default,x true true\n",
  },
  {
    name: "require-esm-type-module",
    files: {
      "main.js": "const m = require('esm-only'); console.log(m, m.add(2, 3), require('esm-only') === m)",
      "node_modules/esm-only/package.json": "{ \"name\": \"esm-only\", \"type\": \"module\", \"main\": \"index.js\" }",
      "node_modules/esm-only/index.js": "import { join } from 'node:path'; import fs from 'fs'; import data from './lib.cjs'; export const add = (a, b) => a + b; export const ok = typeof fs.readFileSync === 'function' && join('a', 'b') === 'a/b' && data.n === 7;",
      "node_modules/esm-only/lib.cjs": "module.exports = { n: 7 };",
    },
    args: ["main.js"],
    stdout: "[Module: null prototype] { add: [Function: add], ok: true } 5 true\n",
  },
  {
    name: "require-esm-exports-conditions",
    files: {
      "main.js": "console.log(require('a').which, require('b').which, require('c').which)",
      "node_modules/a/package.json": "{ \"name\": \"a\", \"exports\": { \"module-sync\": \"./sync.mjs\", \"require\": \"./req.cjs\" } }",
      "node_modules/a/sync.mjs": "export const which = 'a:module-sync';",
      "node_modules/a/req.cjs": "exports.which = 'a:require';",
      "node_modules/b/package.json": "{ \"name\": \"b\", \"exports\": { \"import\": \"./i.mjs\", \"default\": \"./d.mjs\" } }",
      "node_modules/b/i.mjs": "export const which = 'b:import';",
      "node_modules/b/d.mjs": "export const which = 'b:default';",
      "node_modules/c/package.json": "{ \"name\": \"c\", \"type\": \"module\", \"exports\": { \".\": { \"require\": \"./lib/index.js\" } } }",
      "node_modules/c/lib/index.js": "export const which = 'c:require';",
    },
    args: ["main.js"],
    stdout: "a:module-sync b:default c:require\n",
  },
  {
    name: "require-esm-module-exports-name",
    files: {
      "main.cjs": "const m = require('./x.mjs'); console.log(m === require('./x.mjs'), typeof m, m.hello, m.name)",
      "x.mjs": "function Greeter() {} Greeter.hello = 'world'; export { Greeter as 'module.exports' }; export const ignored = 1;",
    },
    args: ["main.cjs"],
    stdout: "true function world Greeter\n",
  },
  {
    name: "require-esm-tla",
    files: {
      "main.cjs": "for (const f of ['./t.mjs', './deep.mjs']) { try { require(f) } catch (e) { console.log(f, e.code) } } import('./t.mjs').then((m) => console.log('imported', m.v))",
      "t.mjs": "console.log('t ran'); export const v = await Promise.resolve('tla');",
      "deep.mjs": "console.log('deep ran'); import './dep.mjs';",
      "dep.mjs": "await null; console.log('dep ran');",
    },
    args: ["main.cjs"],
    stdout: "./t.mjs ERR_REQUIRE_ASYNC_MODULE\n./deep.mjs ERR_REQUIRE_ASYNC_MODULE\nt ran\nimported tla\n",
  },
  {
    name: "require-esm-cycle",
    files: {
      "main.cjs": "try { require('./a.mjs') } catch (e) { console.log('main', e.code) } const p = require('./p.mjs'); console.log(p.ping(3), p.fromPong)",
      "a.mjs": "import './c.cjs'; export const a = 1;",
      "c.cjs": "try { require('./a.mjs') } catch (e) { console.log('c', e.code) }",
      "p.mjs": "import { pong } from './q.mjs'; export function ping(n) { return n ? pong(n - 1) : 'ping'; } export const fromPong = pong(2);",
      "q.mjs": "import { ping } from './p.mjs'; export function pong(n) { return n ? ping(n - 1) : 'pong'; }",
    },
    args: ["main.cjs"],
    stdout: "c ERR_REQUIRE_CYCLE_MODULE\npong pong\n",
  },
  {
    name: "require-esm-same-instance",
    files: {
      "main.cjs": "const r = require('./x.mjs'); r.inc(); import('./x.mjs').then(async (m) => { const y = await import('./y.mjs'); console.log(m === r, m.obj === r.obj, m.count, y.same, y.count) })",
      "x.mjs": "console.log('x evaluated'); export const obj = {}; export let count = 0; export function inc() { count++; }",
      "y.mjs": "import { obj, count, inc } from './x.mjs'; inc(); export const same = obj === (await import('./x.mjs')).obj; export { count };",
    },
    args: ["main.cjs"],
    stdout: "x evaluated\ntrue true 2 true 2\n",
  },
  {
    name: "require-esm-after-import",
    files: {
      "main.mjs": "import { obj } from './x.mjs'; import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); const r = require('./x.mjs'); console.log(r.obj === obj, r === await import('./x.mjs'))",
      "x.mjs": "console.log('x evaluated'); export const obj = {};",
    },
    args: ["main.mjs"],
    stdout: "x evaluated\ntrue true\n",
  },
  {
    name: "require-esm-live-bindings",
    files: {
      "main.cjs": "const m = require('./a.mjs'); console.log(m.seen, m.count, m.meta, typeof m.later)",
      "a.mjs": "import { count, inc } from './counter.mjs'; export * from './counter.mjs'; inc(); export const seen = count; export const meta = [import.meta.url.endsWith('/a.mjs'), import.meta.filename.endsWith('/a.mjs'), typeof import.meta.dirname, typeof import.meta.resolve].join(); export const later = () => import('./counter.mjs');",
      "counter.mjs": "export let count = 0; export function inc() { count++; }",
    },
    args: ["main.cjs"],
    stdout: "1 1 true,true,string,function function\n",
  },
  {
    name: "require-esm-errors",
    files: {
      "main.cjs": "let e1, e2; try { require('./bad.mjs') } catch (e) { e1 = e } try { require('./bad.mjs') } catch (e) { e2 = e } console.log(e1.message, e1 === e2); try { require('./missing.mjs') } catch (e) { console.log(e.name, /does not provide an export named 'nope'/.test(e.message)) } try { require('./detect.js') } catch (e) { console.log('detect', e.message) }",
      "bad.mjs": "throw new Error('bad module');",
      "missing.mjs": "import { nope } from './x.mjs';",
      "x.mjs": "export const yes = 1;",
      "detect.js": "export const detected = 'esm syntax'; console.log(detected, typeof require);",
    },
    args: ["main.cjs"],
    stdout: "bad module true\nSyntaxError true\nesm syntax undefined\n",
  },
  {
    name: "require-esm-disabled",
    files: { "main.cjs": "console.log(process.features.require_module); try { require('./x.mjs') } catch (e) { console.log(e.code) }", "x.mjs": "export const x = 1;" },
    args: ["--no-experimental-require-module", "main.cjs"],
    stdout: "false\nERR_REQUIRE_ESM\n",
  },
  {
    name: "require-esm-default-forms",
    files: {
      "main.cjs": "const a = require('./a.mjs'), b = require('./b.mjs'), c = require('./c.mjs'), d = require('./d.mjs'), e = require('./e.mjs'); console.log(a.default.name, b.default.name, typeof c.default, c.default.name, d.default, e.default.name, Object.keys(e)); console.log(require('./f.mjs'), require('./g.mjs').__esModule)",
      "a.mjs": "export default function () { return 1 }",
      "b.mjs": "export default class { static x = 1 }",
      "c.mjs": "export default () => 2;",
      "d.mjs": "const v = 5; export { v as default };",
      "e.mjs": "export default function* gen() {} export const after = gen.name;",
      "f.mjs": "export default { a: 1 }; export const b = [1];",
      "g.mjs": "export const __esModule = 'mine'; export default 2;",
    },
    args: ["main.cjs"],
    stdout: "default default function default 5 gen [ '__esModule', 'after', 'default' ]\n[Module: null prototype] {\n  __esModule: true,\n  b: [ 1 ],\n  default: { a: 1 }\n} mine\n",
  },
  {
    name: "require-esm-graph",
    files: {
      "main.cjs": "const m = require('./a.mjs'); console.log(Object.keys(m).join(), m.shared, m.x, m.r, m['str name'], m.ns.k, m.f())",
      "a.mjs": "import './order.mjs'; export * from './b.mjs'; export * from './c.mjs'; export const { x, y: [, ...r] } = { x: 1, y: [2, 3, 4] }; const s = 's'; export { s as 'str name' }; export * as ns from './k.cjs'; import k, * as kns from './k.cjs'; export const f = () => k.k + kns.k;",
      "b.mjs": "export const dup = 1, shared = 's'; export const onlyB = 1;",
      "c.mjs": "export const dup = 2; export { shared } from './b.mjs';",
      "order.mjs": "import './o1.mjs'; import './o2.cjs'; console.log('order');",
      "o1.mjs": "console.log('o1');",
      "o2.cjs": "console.log('o2');",
      "k.cjs": "exports.k = 'K';",
    },
    args: ["main.cjs"],
    stdout: "o1\no2\norder\nf,ns,onlyB,r,shared,str name,x s 1 [ 3, 4 ] s K KK\n",
  },
  {
    name: "require-esm-live-facade",
    files: {
      "main.cjs": "const a = require('./a.mjs'); a.inc(); import('./b.mjs').then((b) => { console.log(b.c(), b.count); a.inc(); console.log(b.c(), b.count) })",
      "a.mjs": "export let count = 0; export function inc() { count += 1 }",
      "b.mjs": "import { count } from './a.mjs'; export const c = () => count; export { count } from './a.mjs';",
    },
    args: ["main.cjs"],
    stdout: "1 1\n2 2\n",
  },
  // An extensionless file in a "type": "module" package is an ES module (oxlint's bin/oxlint: import "../dist/cli.js").
  {
    name: "esm-extensionless-bin",
    files: { "node_modules/tool/package.json": "{ \"name\": \"tool\", \"type\": \"module\" }", "node_modules/tool/bin/tool": "#!/usr/bin/env node\nimport '../dist/cli.js';", "node_modules/tool/dist/cli.js": "console.log('cli', typeof require, import.meta.url.endsWith('/dist/cli.js'));" },
    args: ["node_modules/tool/bin/tool"],
    stdout: "cli undefined true\n",
  },
  { name: "esm-detect-hashbang-cjs", files: { "main.mjs": "import t from './bin/tool'; import u from './lib/u.js'; console.log(t, u)", "bin/tool": "#!/usr/bin/env node\nmodule.exports = 'cjs tool';", "lib/u.js": "#!/usr/bin/env node\nmodule.exports = 'cjs u';" }, args: ["main.mjs"], stdout: "cjs tool cjs u\n" },

  // ---- fs over 9P ----
  {
    name: "fs-sync",
    files: { "in.txt": "seed" },
    args: ["-e", [
      "const fs = require('fs');",
      "fs.mkdirSync('d/e/f', { recursive: true });",
      "fs.writeFileSync('d/e/f/x.txt', 'hello');",
      "fs.appendFileSync('d/e/f/x.txt', ' world');",
      "console.log(fs.readFileSync('d/e/f/x.txt', 'utf8'), fs.statSync('d/e/f/x.txt').size, fs.statSync('d').isDirectory());",
      "fs.renameSync('d/e/f/x.txt', 'd/y.txt');",
      "console.log(fs.existsSync('d/e/f/x.txt'), fs.readdirSync('d').sort().join(','));",
      "fs.symlinkSync('y.txt', 'd/link');",
      "console.log(fs.readlinkSync('d/link'), fs.realpathSync('d/link') === process.cwd() + '/d/y.txt', fs.lstatSync('d/link').isSymbolicLink());",
      "fs.unlinkSync('d/link'); fs.rmSync('d', { recursive: true });",
      "console.log(fs.existsSync('d'), fs.readFileSync('in.txt', 'utf8'));",
      "try { fs.readFileSync('missing') } catch (e) { console.log(e.code, e.syscall) }",
    ].join("\n")],
    stdout: lines("hello world 11 true", "false e,y.txt", "y.txt true true", "false seed", "ENOENT open"),
  },
  {
    name: "fs-async",
    args: ["-e", [
      "const fs = require('fs'), fsp = require('fs/promises');",
      "(async () => {",
      "  await fsp.writeFile('a.txt', 'A'.repeat(100000));",
      "  const st = await fsp.stat('a.txt');",
      "  const data = await fsp.readFile('a.txt', 'utf8');",
      "  const names = await fsp.readdir('.', { withFileTypes: true });",
      "  console.log(st.size, data.length, names.map((d) => d.name + (d.isFile() ? ':f' : '')).join());",
      "  fs.readFile('a.txt', (err, b) => {",
      "    console.log(err, b.length);",
      "    fs.createReadStream('a.txt').pipe(fs.createWriteStream('b.txt')).on('finish', () => console.log('copied', fs.statSync('b.txt').size));",
      "  });",
      "})();",
    ].join("\n")],
    stdout: lines("100000 100000 a.txt:f", "null 100000", "copied 100000"),
  },
  // Directories this process made: names it did not make there are known absent, until anyone else changes the
  // tree (a child's file is seen); renames, links, symlinks, removals keep the listing right.
  {
    name: "fs-made-dirs",
    args: ["-e", lines(
      "const fs = require('fs'), cp = require('child_process');",
      "fs.mkdirSync('m');",
      "console.log(fs.existsSync('m/a'));",
      "fs.writeFileSync('m/a', '1'); console.log(fs.existsSync('m/a'));",
      "fs.renameSync('m/a', 'm/b'); console.log(fs.existsSync('m/a'), fs.existsSync('m/b'));",
      "fs.symlinkSync('b', 'm/s'); console.log(fs.lstatSync('m/s').isSymbolicLink());",
      "fs.linkSync('m/b', 'm/h'); console.log(fs.statSync('m/h').nlink);",
      "fs.mkdirSync('m/d'); fs.writeFileSync('m/d/x', 'x'); fs.rmSync('m/d', { recursive: true }); console.log(fs.existsSync('m/d'), fs.existsSync('m/d/x'));",
      "fs.writeFileSync('other', '1'); fs.renameSync('other', 'm/o'); console.log(fs.readFileSync('m/o', 'utf8'));",
      "cp.execFileSync(process.execPath, ['-e', \"require('fs').writeFileSync('m/child', 'c')\"]);",
      "console.log(fs.existsSync('m/child'), fs.readdirSync('m').sort().join(','));",
      "fs.mkdir('n', () => fs.stat('n/q', (e) => { console.log(e.code); fs.open('n/q', 'wx', (e2, fd) => { fs.close(fd, () => fs.stat('n/q', (e3, st) => console.log(e3 ? e3.code : st.size))); }); }));",
    )],
    stdout: lines("false", "true", "false true", "true", "2", "false false", "1", "true b,child,h,o,s", "ENOENT", "0"),
  },
  // A stat in the same batch as a mkdir or a create of the name, in a directory made here: whatever it answers (as in
  // node, the calls race), the name exists afterwards. yarn's mkdirp (mkdir of a scope directory twice at once, stat on
  // EEXIST) failed with EEXIST when that stat had been answered "absent" before the mkdir and kept.
  {
    name: "fs-made-dirs-race",
    args: ["-e", lines(
      "const fs = require('fs');",
      "fs.mkdirSync('y');",
      "const out = [];",
      "const fin = () => { if (out.length === 5) console.log(out.sort().join(' ')); };",
      "for (let i = 0; i < 2; i++) fs.mkdir('y/@s', (e) => { out.push(e ? e.code : 'ok'); if (e) fs.stat('y/@s', (e2, st) => { out.push('dir ' + (e2 ? e2.code : st.isDirectory())); fin(); }); else fin(); });",
      "fs.stat('y/@s', () => {}); fs.lstat('y/@s', () => {});",
      "fs.open('y/f', 'w', (e, fd) => fs.close(fd, () => fs.stat('y/f', (e2, st) => { out.push('file ' + (e2 ? e2.code : st.size)); fin(); })));",
      "fs.stat('y/f', () => {});",
      // yarn's links: mkdirp of y/n/@j/a, y/n/@j/b and y/n/c at once. The second round is mkdir y/n/@j twice and mkdir
      // y/n in one batch: the first two fall back after the third was sent, so y/n/@j is made before y/n's call
      // finishes, and y/n's listing has it.
      "const mkdirp = (p, cb) => fs.mkdir(p, (e) => !e ? cb(null) : e.code === 'ENOENT' ? mkdirp(require('path').dirname(p), (e2) => e2 ? cb(e2) : mkdirp(p, cb)) : fs.stat(p, (e3, st) => cb(e3 || !st.isDirectory() ? e : null)));",
      "let k = 3; const res = [];",
      "const done = (e) => { res.push(e ? e.code : 'ok'); if (!--k) { out.push('mkdirp ' + res.join()); fin(); } };",
      "mkdirp('y/n/@j/a', done); mkdirp('y/n/@j/b', done); mkdirp('y/n/c', done);",
    )],
    stdout: "EEXIST dir true file 0 mkdirp ok,ok,ok ok\n",
  },
  // Asynchronous readdir and rename in a batch: listings, through a symlink, errors; a rename into a made directory.
  {
    name: "fs-readdir-rename",
    args: ["-e", lines(
      "const fs = require('fs');",
      "fs.mkdirSync('d/sub', { recursive: true }); for (let i = 0; i < 40; i++) fs.writeFileSync('d/f' + String(i).padStart(2, '0') + '-' + 'x'.repeat(200), '');",
      "fs.symlinkSync('d', 'l'); fs.writeFileSync('file', '');",
      "const p = fs.promises;",
      "(async () => {",
      "  const a = await p.readdir('d'); console.log(a.length, a.sort()[0].slice(0, 6), a.includes('sub'));",
      "  const t = await p.readdir('l', { withFileTypes: true }); console.log(t.filter((e) => e.isDirectory()).map((e) => e.name).join());",
      "  for (const x of ['file', 'nope']) await p.readdir(x).catch((e) => console.log(x, e.code));",
      "  await p.rename('d/sub', 'd/moved'); console.log(fs.existsSync('d/sub'), fs.statSync('d/moved').isDirectory());",
      "  await p.rename('nope', 'x').catch((e) => console.log('rename', e.code));",
      "  fs.mkdirSync('m'); fs.writeFileSync('tmp1', 'a');",
      "  fs.rename('tmp1', 'm/one', (e) => { console.log(e?.code ?? 'ok', fs.readFileSync('m/one', 'utf8'), fs.readdirSync('m').join()); });",
      "})();",
    )],
    stdout: lines("41 f00-xx true", "sub", "file ENOTDIR", "nope ENOENT", "false true", "rename ENOENT", "ok a one"),
  },
  // mkdir -p: what it returns and its errors, through a symlink too.
  {
    name: "fs-mkdir-recursive",
    args: ["-e", lines(
      "const fs = require('fs'), path = require('path');",
      "fs.writeFileSync('file', 'x'); fs.mkdirSync('real'); fs.symlinkSync('real', 'link');",
      "const r = (p) => p === undefined ? 'undefined' : path.relative(process.cwd(), p);",
      "const cases = ['a/b/c', 'a/b/c', 'a/b/d/e', 'file/x', 'file', 'link/y/z', 'link', 'a/./b/../b/f'];",
      "(async () => {",
      "  for (const p of cases) {",
      "    try { console.log(p, r(await fs.promises.mkdir(p, { recursive: true }))); } catch (e) { console.log(p, e.code); }",
      "  }",
      "  fs.mkdir('cb/1/2', { recursive: true }, (e, first) => {",
      "    console.log('cb', e?.code ?? r(first), fs.statSync('real/y/z').isDirectory(), fs.statSync('a/b/f').isDirectory());",
      "    console.log('sync', r(fs.mkdirSync('s/t', { recursive: true })), r(fs.mkdirSync('s/t', { recursive: true })));",
      "  });",
      "})();",
    )],
    stdout: lines("a/b/c a", "a/b/c undefined", "a/b/d/e a/b/d", "file/x ENOTDIR", "file EEXIST", "link/y/z link/y", "link undefined", "a/./b/../b/f a/b/f", "cb cb true true", "sync s undefined"),
  },
  // O_APPEND: writes at the end whatever their position, sync, async, streams; 'a+' reads at the end after them.
  {
    name: "fs-append",
    args: ["-e", lines(
      "const fs = require('fs');",
      "fs.writeFileSync('log', 'one\\n');",
      "fs.appendFileSync('log', 'two\\n');",
      "const fd = fs.openSync('log', 'a');",
      "fs.writeSync(fd, 'three\\n', 0);",
      "fs.closeSync(fd);",
      "fs.appendFile('log', 'four\\n', () => {",
      "  fs.promises.appendFile('log', 'five\\n').then(() => {",
      "    const s = fs.createWriteStream('log', { flags: 'a' });",
      "    s.end('six\\n');",
      "    s.on('close', () => {",
      "      const rw = fs.openSync('log', 'a+');",
      "      fs.writeSync(rw, 'seven\\n');",
      "      const b = Buffer.alloc(100);",
      "      const n = fs.readSync(rw, b, 0, 100, null);",
      "      fs.closeSync(rw);",
      "      console.log(JSON.stringify(fs.readFileSync('log', 'utf8')), n);",
      "    });",
      "  });",
      "});",
    )],
    stdout: '"one\\ntwo\\nthree\\nfour\\nfive\\nsix\\nseven\\n" 0\n',
  },
  { name: "fs-binary", args: ["-e", "const fs = require('fs'); const b = Buffer.alloc(300000); for (let i = 0; i < b.length; i++) b[i] = (i * 7) & 255; fs.writeFileSync('bin', b); console.log(fs.readFileSync('bin').equals(b))"], stdout: "true\n" },
  // A batched promise (stat, open, ...) settling as the last work: the process exits (prettier --check a.js b.js hung).
  { name: "fs-promises-last", files: { "a.txt": "a" }, args: ["-e", "const fsp = require('fs').promises; console.log('start'); setTimeout(() => fsp.stat('a.txt').then(() => fsp.stat('a.txt')).then((st) => { fsp.stat('.'); fsp.stat('a.txt'); process.stdout.write(st.size + '\\n') }), 5)"], stdout: "start\n1\n" },
  {
    name: "fs-opendir",
    files: { "a.txt": "a", "c": "c", "sub/b.txt": "b" },
    args: ["-e", [
      "const fs = require('fs'), fsp = fs.promises;",
      "(async () => {",
      "  const names = [];",
      "  for await (const e of await fsp.opendir('.')) names.push(e.name + (e.isDirectory() ? '/' : ''));",
      "  const d = await fsp.opendir('.', { bufferSize: 1 }), read = [];",
      "  for (let e; (e = await d.read()); ) read.push(e.name);",
      "  await d.close();",
      "  const s = fs.opendirSync('sub');",
      "  console.log(names.sort().join(), read.sort().join(), s.readSync().name, s.readSync(), s.path);",
      "  s.closeSync();",
      "  const all = [];",
      "  for await (const e of await fsp.opendir('.', { recursive: true })) all.push(e.name);",
      "  console.log(all.sort().join());",
      "  fs.opendir('nope', (err) => console.log(err.code, err.syscall));",
      "})();",
    ].join("\n")],
    stdout: lines("a.txt,c,sub/ a.txt,c,sub b.txt null sub", "a.txt,b.txt,c,sub", "ENOENT opendir"),
  },

  // ---- fs.watch, fs.watchFile ----
// fs.watch on the event stream of the mount (inotify's semantics): a directory and a file in it, this process's own changes
  {
    name: "fs-watch",
    args: ["-e", [
      "const fs = require('fs'), ev = [];",
      "const log = (who) => (t, f) => { const k = who + ' ' + t + ' ' + f; if (ev.at(-1) !== k) ev.push(k); };",
      "const step = (fns) => { if (fns.length) { fns[0](); setTimeout(() => step(fns.slice(1)), 50); } };",
      "fs.mkdirSync('w'); fs.writeFileSync('w/f.txt', '0');",
      "const wd = fs.watch('w', log('dir')), wf = fs.watch('w/f.txt', log('file'));",
      "step([",
      "  () => fs.writeFileSync('w/a.txt', '1'),",
      "  () => fs.appendFileSync('w/a.txt', '2'),",
      "  () => fs.appendFileSync('w/f.txt', '1'),",
      "  () => fs.renameSync('w/a.txt', 'w/b.txt'),",
      "  () => fs.mkdirSync('w/d'),",
      "  () => fs.writeFileSync('w/d/inner.txt', 'deep'),",
      "  () => fs.unlinkSync('w/b.txt'),",
      "  () => fs.rmSync('w/d', { recursive: true }),",
      "  () => fs.unlinkSync('w/f.txt'),",
      "  () => { wd.close(); fs.writeFileSync('w/after.txt', 'x'); },",
      "  () => { wf.close(); console.log(ev.join('\\n')); },",
      "]);",
    ].join("\n")],
    stdout: lines("dir rename a.txt", "dir change a.txt", "dir change f.txt", "file change f.txt", "dir rename a.txt", "dir rename b.txt", "dir rename d", "dir rename b.txt", "dir rename d", "file change f.txt", "file rename f.txt", "dir rename f.txt"),
  },
// fs.watchFile polls stat: (curr, prev); a missing file is zeros; unwatchFile, persistent: false and unref() let the process exit
  {
    name: "fs-watch-file",
    args: ["-e", [
      "const fs = require('fs'), seen = [];",
      "const step = (fns) => { if (fns.length) setTimeout(() => { fns[0](); step(fns.slice(1)); }, 50); };",
      "fs.writeFileSync('p.txt', 'a');",
      "fs.watchFile('p.txt', { interval: 10 }, (c, p) => seen.push(c.size + ' <- ' + p.size + ' ' + (c.mtimeMs >= p.mtimeMs)));",
      "fs.watchFile('missing.txt', { interval: 10 }, (c, p) => seen.push('missing ' + c.size + ' <- ' + p.size + ' ' + c.isFile() + ' ' + (p.mtimeMs === 0)));",
      "// not persistent, unref'd: neither keeps the process",
      "fs.watchFile('.', { interval: 10, persistent: false }, () => {});",
      "fs.watch('.', () => {}).unref();",
      "step([",
      "  () => fs.writeFileSync('p.txt', 'abc'),",
      "  () => fs.writeFileSync('p.txt', 'abcdef'),",
      "  () => { fs.unwatchFile('p.txt'); fs.writeFileSync('p.txt', 'x'); },",
      "  () => fs.writeFileSync('missing.txt', '12'),",
      "  () => { fs.unwatchFile('missing.txt'); console.log(seen.join('\\n')); },",
      "]);",
    ].join("\n")],
    stdout: lines("missing 0 <- 0 false true", "3 <- 1 true", "6 <- 3 true", "missing 2 <- 0 true true"),
  },
// another process's change, recursive (node's own on Linux), fs.promises.watch with an AbortSignal
  {
    name: "fs-watch-recursive",
    args: ["-e", [
      "const fs = require('fs'), cp = require('child_process'), ev = [], rev = new Set();",
      "const step = (fns) => { if (fns.length) setTimeout(() => { fns[0](); step(fns.slice(1)); }, 50); };",
      "fs.mkdirSync('r/s', { recursive: true });",
      "const w = fs.watch('.', (t, f) => { const k = t + ' ' + f; if (ev.at(-1) !== k) ev.push(k); });",
      "const rw = fs.watch('r', { recursive: true }, (t, f) => rev.add(t + ' ' + f));",
      "step([",
      "  // another process's change",
      "  () => cp.execFileSync(process.execPath, ['-e', \"require('fs').writeFileSync('child.txt', 'c')\"]),",
      "  () => fs.writeFileSync('r/s/deep.txt', 'd'),",
      "  () => fs.writeFileSync('r/top.txt', 't'),",
      "  async () => {",
      "    w.close(); rw.close();",
      "    console.log(ev.join('\\n')); console.log([...rev].sort().join('\\n'));",
      "    const ac = new AbortController();",
      "    setTimeout(() => fs.writeFileSync('iter.txt', 'i'), 20);",
      "    try { for await (const e of fs.promises.watch('.', { signal: ac.signal })) if (e.filename === 'iter.txt') { console.log('iter', e.eventType, e.filename); ac.abort(); } } catch (e) { console.log(e.name); }",
      "  },",
      "]);",
    ].join("\n")],
    stdout: lines("rename child.txt", "change child.txt", "rename s/deep.txt", "rename top.txt", "iter rename iter.txt", "AbortError"),
  },

  // ---- process ----
  { name: "process", args: ["-e", "console.log(process.platform, process.arch, process.version.startsWith('v22.'), typeof process.pid, process.cwd().endsWith('/process'), process.env.FOO, require('path').basename(process.execPath))"], env: { FOO: "bar" }, stdout: "linux x64 true number true bar node\n" },
  { name: "process-chdir", files: { "sub/.keep": "" }, args: ["-e", "process.chdir('sub'); console.log(process.cwd().endsWith('/process-chdir/sub')); try { process.chdir('nope') } catch (e) { console.log(e.code) }"], stdout: "true\nENOENT\n" },
  { name: "process-hrtime", args: ["-e", "const a = process.hrtime.bigint(); const t = Date.now(); while (Date.now() - t < 20); const d = Number(process.hrtime.bigint() - a) / 1e6; console.log(d >= 15 && d < 2000, typeof performance.now())"], stdout: "true number\n" },

  // ---- timers and ordering ----
  // (A timeout of 0 against an immediate from the main module is not deterministic in node either.)
  { name: "order", args: ["-e", "setImmediate(() => console.log('immediate')); Promise.resolve().then(() => console.log('promise')); process.nextTick(() => console.log('tick')); console.log('sync')"], stdout: "sync\ntick\npromise\nimmediate\n" },
  { name: "order-io", args: ["-e", "require('fs').stat('.', () => { setTimeout(() => console.log('timeout'), 0); setImmediate(() => console.log('immediate')); process.nextTick(() => console.log('tick')) })"], stdout: "tick\nimmediate\ntimeout\n" },
  { name: "timers", args: ["-e", "let n = 0; const iv = setInterval(() => { if (++n === 3) { clearInterval(iv); console.log('interval', n) } }, 5); const t = setTimeout(() => console.log('cleared'), 1); clearTimeout(t); setTimeout(() => console.log('b'), 80); setTimeout(() => console.log('a'), 50)"], stdout: "interval 3\na\nb\n" },
  { name: "timers-promises", args: ["-e", "const { setTimeout: sleep } = require('timers/promises'); (async () => { const t = Date.now(); const v = await sleep(30, 'v'); console.log(v, Date.now() - t >= 25) })()"], stdout: "v true\n" },
  { name: "timer-unref", args: ["-e", "setTimeout(() => console.log('never'), 100000).unref(); console.log('done')"], stdout: "done\n" },

  // ---- child processes (node children are host processes) ----
  { name: "child-sync", args: ["-e", "const cp = require('child_process'); console.log(cp.execFileSync(process.execPath, ['-e', 'console.log(6 * 7)'], { encoding: 'utf8' }).trim()); const r = cp.spawnSync(process.execPath, ['-e', 'process.stdin.pipe(process.stdout); process.exitCode = 9'], { input: 'piped', encoding: 'utf8' }); console.log(r.status, r.stdout)"], stdout: "42\n9 piped\n" },
  { name: "child-async", args: ["-e", "const c = require('child_process').spawn(process.execPath, ['-e', 'console.log(process.argv[1]); process.exit(2)', 'arg']); let s = ''; c.stdout.on('data', (d) => (s += d)); c.on('close', (code) => console.log(JSON.stringify(s), code))"], stdout: "\"arg\\n\" 2\n" },
  { name: "child-shares-fs", args: ["-e", "require('fs').writeFileSync('shared.txt', 'from parent'); console.log(require('child_process').execFileSync(process.execPath, ['-p', \"require('fs').readFileSync('shared.txt', 'utf8')\"], { encoding: 'utf8' }).trim())"], stdout: "from parent\n" },

  // ---- child_process.fork / stdio 'ipc' (the channel's bytes over the child's port, framed by node's lib) ----
  {
    name: "fork-json",
    files: {
      "parent.js": "const c = require('child_process').fork('child.js'); c.on('message', (m) => { console.log('parent got', JSON.stringify(m), process.connected === undefined, c.connected); if (m.done) c.disconnect(); else c.send({ n: m.n + 1 }); }); c.on('disconnect', () => console.log('disconnect', c.connected)); c.on('exit', (code, sig) => console.log('exit', code, sig)); c.send({ n: 0, s: 'caf\u00e9 \u4f60\u597d' });",
      "child.js": "process.on('message', (m) => process.send(m.n >= 2 ? { done: true, n: m.n, connected: process.connected } : { n: m.n, s: m.s }));",
    },
    args: ["parent.js"],
    stdout: lines('parent got {"n":0,"s":"caf\u00e9 \u4f60\u597d"} true true', 'parent got {"n":1} true true', 'parent got {"done":true,"n":2,"connected":true} true true', "disconnect false", "exit 0 null"),
  },
  {
    name: "fork-advanced",
    files: {
      "parent.js": [
        "const util = require('util'), c = require('child_process').fork('child.js', { serialization: 'advanced' });",
        "const cyc = { name: 'cyc' }; cyc.self = cyc;",
        "const v = { map: new Map([[1, { a: [1n, -(2n ** 70n)] }]]), set: new Set(['x', 2]), date: new Date(0), buf: Buffer.from('hi'), u16: new Uint16Array([1, 65535]), re: /x+/gi, err: new RangeError('r', { cause: 'c' }), cyc, sparse: [1, , 3], nested: [[{ deep: true }]] };",
        "c.on('message', (m) => { console.log(util.isDeepStrictEqual(m.v, v), m.v.cyc.self === m.v.cyc, Buffer.isBuffer(m.v.buf), m.v.u16 instanceof Uint16Array, m.v.err instanceof RangeError, m.v.err.message, m.v.err.cause, m.v.map.get(1).a[1], 1 in m.v.sparse, m.kinds); c.disconnect(); });",
        "c.send({ v });",
      ].join("\n"),
      "child.js": "process.once('message', (m) => process.send({ v: m.v, kinds: [m.v.map.constructor.name, m.v.set.constructor.name, m.v.date.constructor.name, m.v.re.flags] }));",
    },
    args: ["parent.js"],
    stdout: "true true true true true r c -1180591620717411303424n false [ 'Map', 'Set', 'Date', 'gi' ]\n",
  },
  {
    name: "fork-large",
    files: {
      "parent.js": [
        "const { fork } = require('child_process'), crypto = require('crypto'), h = (b) => crypto.createHash('sha1').update(b).digest('hex').slice(0, 12);",
        "const s = 'x'.repeat(3 * 1024 * 1024) + '\u00e9', b = crypto.createHash('sha512').update('seed').digest(), big = Buffer.alloc(5 * 1024 * 1024).map((_, i) => b[i % 64] ^ (i & 255));",
        "const json = fork('child.js'); json.send({ s }); json.on('message', (m) => { console.log('json', m.len, m.h === h(s)); json.disconnect();",
        "  const adv = fork('child.js', { serialization: 'advanced' }); adv.send({ big }); adv.on('message', (m) => { console.log('advanced', m.len, m.h === h(big)); adv.disconnect(); }); });",
      ].join("\n"),
      "child.js": "const crypto = require('crypto'); process.on('message', (m) => { const x = m.s ?? m.big; process.send({ len: x.length, h: crypto.createHash('sha1').update(x).digest('hex').slice(0, 12) }); });",
    },
    args: ["parent.js"],
    stdout: lines("json 3145729 true", "advanced 5242880 true"),
  },
  {
    name: "fork-child-disconnect",
    files: {
      "parent.js": "const c = require('child_process').fork('child.js'), ev = []; c.on('message', (m) => ev.push('message ' + m)); c.on('disconnect', () => ev.push('disconnect')); c.on('exit', (code) => ev.push('exit ' + code)); c.on('close', () => console.log(ev.join(', ')));",
      "child.js": "process.send('bye', () => { process.disconnect(); console.log('child connected', process.connected); setTimeout(() => console.log('child still runs'), 50); });",
    },
    args: ["parent.js"],
    stdout: lines("child connected false", "child still runs", "message bye, disconnect, exit 0"),
  },
  {
    name: "fork-child-exit",
    files: {
      "parent.js": "const c = require('child_process').fork('child.js'), ev = []; c.on('message', (m) => ev.push('message ' + m)); c.on('disconnect', () => ev.push('disconnect')); c.on('exit', (code) => ev.push('exit ' + code)); c.on('close', (code) => console.log(ev.sort().join(', '), 'close', code, c.connected));",
      "child.js": "process.send('last'); process.exit(3);",
    },
    args: ["parent.js"],
    stdout: "disconnect, exit 3, message last close 3 false\n",
  },
  {
    name: "fork-parent-disconnect",
    files: {
      "parent.js": "const c = require('child_process').fork('child.js', [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] }); c.once('message', () => c.disconnect()); c.on('exit', (code) => console.log('exit', code, c.connected));",
      "child.js": "process.on('disconnect', () => { process.exitCode = process.connected ? 5 : 4; }); process.on('message', () => {}); process.send('ready');",
    },
    args: ["parent.js"],
    stdout: "exit 4 false\n",
  },
  {
    name: "fork-esm-pipe",
    files: {
      "parent.mjs": "import { fork } from 'node:child_process'; const c = fork('child.mjs', [], { stdio: 'pipe', serialization: 'advanced', env: { ...process.env, X: '1' } }); let out = ''; c.stdout.on('data', (d) => (out += d)); c.on('message', (m) => { console.log('got', m.echo, m.x); c.kill(); }); c.on('exit', (code, sig) => console.log('exit', code, sig, JSON.stringify(out))); c.send({ hello: 'w' });",
      "child.mjs": "import 'node:vm'; import 'node:util'; import { setTimeout as wait } from 'node:timers/promises'; const send = process.send.bind(process); process.on('disconnect', () => process.exit(1)); console.log('child up'); process.on('message', async (m) => { await wait(20); send({ echo: m.hello, x: process.env.X }); });",
    },
    args: ["parent.mjs"],
    stdout: lines("got w 1", 'exit null SIGTERM "child up\\n"'),
  },
  {
    name: "fork-execargv",
    files: {
      "parent.js": "const c = require('child_process').fork('child.js', ['a'], { execArgv: ['--experimental-import-meta-resolve', '--require', './pre.cjs', '--conditions', 'node', '--conditions', 'development'] }); c.on('message', (m) => { console.log(JSON.stringify(m)); c.disconnect(); });",
      "pre.cjs": "globalThis.pre = 'loaded';",
      "child.js": "process.send({ pre: globalThis.pre, argv: process.argv.slice(2), execArgv: process.execArgv });",
    },
    args: ["parent.js"],
    stdout: '{"pre":"loaded","argv":["a"],"execArgv":["--experimental-import-meta-resolve","--require","./pre.cjs","--conditions","node","--conditions","development"]}\n',
  },
  {
    name: "spawn-ipc",
    files: {
      "parent.js": "const c = require('child_process').spawn(process.execPath, ['child.js', 'arg'], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] }); c.on('message', (m) => { console.log(JSON.stringify(m)); c.send('stop'); }); c.on('exit', (code) => console.log('exit', code));",
      "child.js": "process.send({ argv: process.argv.slice(2), fd: process.env.NODE_CHANNEL_FD ?? 'deleted', mode: process.env.NODE_CHANNEL_SERIALIZATION_MODE ?? 'deleted' }); process.on('message', (m) => { if (m === 'stop') process.exit(0); });",
    },
    args: ["parent.js"],
    stdout: lines('{"argv":["arg"],"fd":"deleted","mode":"deleted"}', "exit 0"),
  },
  {
    name: "serdes",
    args: ["-e", "const v8 = require('v8'), x = { a: [1, 2.5, 'two', null], m: new Map([['k', new Set([1n])]]), d: new Date(5), b: Buffer.from([1, 2]) }; const b = v8.serialize(x); console.log(b.toString('hex')); console.log(require('util').isDeepStrictEqual(v8.deserialize(b), x)); try { v8.serialize({ f() {} }) } catch (e) { console.log(e.message) }"],
    stdout: lines("ff0f6f220161410449024e0000000000000440220374776f3024000422016d3b22016b275a1001000000000000002c013a022201644400000000000014402201625c0a0201027b04", "true", "f() {} could not be cloned."),
  },
  { name: "ipc-guest-child", hostOnly: true, args: ["-e", "require('child_process').spawn('sh', ['-c', 'true'], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] })"], fallback: { rerun: true }, stdout: "" },
  { name: "ipc-send-handle", hostOnly: true, files: { "child.js": "process.on('message', () => {})" }, args: ["-e", "const c = require('child_process').fork('child.js'); const { Pipe, constants } = process.binding('pipe_wrap'); try { c.send('x', new Pipe(constants.SOCKET)) } catch (e) { console.log(e.code) } c.disconnect()"], stdout: "ERR_WEBPOD_HOST_UNSUPPORTED\n" },

  // ---- other modules on our bindings ----
  { name: "zlib-crypto", args: ["-e", "const z = require('zlib'), c = require('crypto'); const s = 'abc'.repeat(1000); console.log(z.gunzipSync(z.gzipSync(s)).toString() === s, c.createHash('sha256').update('abc').digest('hex'), c.randomBytes(8).length)"], stdout: "true ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad 8\n" },

  // An executable substitute asked only its --version answers without fetching or running anything (esbuild's
  // postinstall); sync and async. Host only: natively the fake binary is an exec format error.
  {
    name: "substitute-version", hostOnly: true,
    files: { "node_modules/@esbuild/linux-x64/package.json": '{ "name": "@esbuild/linux-x64", "version": "0.25.12" }' },
    args: ["-e", lines(
      "const fs = require('fs'), cp = require('child_process'), bin = 'node_modules/@esbuild/linux-x64/bin/esbuild';",
      "fs.mkdirSync('node_modules/@esbuild/linux-x64/bin'); fs.writeFileSync(bin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0])); fs.chmodSync(bin, 0o755);",
      "process.stdout.write(cp.execFileSync(bin, ['--version']));",
      "cp.execFile(bin, ['--version'], (e, out) => console.log(e?.code ?? 0, JSON.stringify(out)));",
    )],
    stdout: "0.25.12\n0 \"0.25.12\\n\"\n",
  },

  // ---- what host mode does not support says so (host only: native node loads the addon or fails otherwise) ----
  { name: "unsupported-addon", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "try { require('./x.node') } catch (e) { console.log(e.code) }"], stdout: "ERR_WEBPOD_HOST_UNSUPPORTED\n" },

  // ---- process.kill: the process's own signals (npm run re-raises its script's SIGINT that way), other pids ----
  { name: "kill-self", args: ["-e", "const c = require('child_process').spawn(process.execPath, ['-e', \"process.kill(process.pid, 'SIGTERM'); setTimeout(() => console.log('alive'), 300)\"], { stdio: ['ignore', 'pipe', 'inherit'] }); let o = ''; c.stdout.on('data', (d) => (o += d)); c.on('close', (code, sig) => console.log(code, sig, JSON.stringify(o)))"], stdout: "null SIGTERM \"\"\n" },
  { name: "kill-self-handled", args: ["-e", "process.on('SIGUSR2', (s) => { console.log('got', s); process.exit(0) }); process.kill(process.pid, 'SIGUSR2'); setTimeout(() => console.log('not delivered'), 1000)"], stdout: "got SIGUSR2\n" },
  { name: "kill-self-zero", args: ["-e", "console.log(process.kill(process.pid, 0))"], stdout: "true\n" },
  { name: "kill-child", args: ["-e", "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' }); setTimeout(() => process.kill(c.pid, 'SIGTERM'), 200); c.on('exit', (code, sig) => console.log(code, sig))"], stdout: "null SIGTERM\n" },
  // ---- the guest's libc (the image's musl): npm picks native optional dependencies the guest's node can load ----
  // ... and process.execPath is an ELF whose interpreter is musl's (sass-embedded reads it to pick its compiler package)
  { name: "execpath-elf", hostOnly: true, args: ["-e", "const b = require('fs').readFileSync(process.execPath); console.log(b.subarray(1, 4).toString(), b.includes('/lib/ld-musl-x86_64.so.1'))"], stdout: "ELF true\n" },
  { name: "report-libc", hostOnly: true, args: ["-p", "const r = process.report.getReport(); [r.header.glibcVersionRuntime, r.sharedObjects[0]].join(' ')"], stdout: " /lib/ld-musl-x86_64.so.1\n" },
  // ---- the fallback tables (start's guest: the image's and the learned one): a listed node child runs in the guest ----
  { name: "listed-child", hostOnly: true, shim: { guest: ["listed"] }, files: { "node_modules/listed/cli.js": "console.log('on the host')", "node_modules/other/cli.js": "console.log('on the host')" }, args: ["-e", "const { spawnSync } = require('child_process'); for (const p of ['listed', 'other']) { const r = spawnSync(process.execPath, ['node_modules/' + p + '/cli.js'], { encoding: 'utf8' }); console.log(p, r.status, r.stdout.trim(), /fallback table \\(listed\\)/.test(r.stderr)) }"], stdout: "listed 127  true\nother 0 on the host false\n" },
  // docs/host-exec.md's example table: a scoped package name is a name, not a glob (the shim's rule, c3b5c33).
  { name: "listed-scoped", hostOnly: true, shim: { guest: ["next", "@my-org/codegen", "**/scripts/legacy-*.js"] }, files: { "node_modules/@my-org/codegen/bin/cli.js": "console.log('on the host')", "scripts/legacy-build.js": "console.log('on the host')", "scripts/build.js": "console.log('on the host')" }, args: ["-e", "const { spawnSync } = require('child_process'); for (const p of ['node_modules/@my-org/codegen/bin/cli.js', 'scripts/legacy-build.js', 'scripts/build.js']) console.log(spawnSync(process.execPath, [p]).status)"], stdout: "127\n127\n0\n" },
  // ---- unix sockets between host processes (src/unix-socket.js): the socket file, half-close, errors, a peer killed ----
  { name: "unix-socket", args: ["-e", "const net = require('net'), fs = require('fs'); const srv = net.createServer((c) => { let s = ''; c.on('data', (d) => (s += d)).on('end', () => c.end('pong:' + s)); }); srv.listen('s.sock', () => { console.log('socket', fs.statSync('s.sock').isSocket(), srv.address()); const c = net.connect('s.sock', () => c.end('ping')); let got = ''; c.on('data', (d) => (got += d)).on('end', () => { console.log(got); srv.close(() => console.log('gone', !fs.existsSync('s.sock'))); }); })"], stdout: "socket true s.sock\npong:ping\ngone true\n" },
  { name: "unix-socket-errors", files: { taken: "" }, args: ["-e", "const net = require('net'); net.createServer().on('error', (e) => { console.log('listen', e.code); net.connect('missing.sock').on('error', (e) => { console.log('connect missing', e.code); net.connect('taken').on('error', (e) => console.log('connect file', e.code)); }); }).listen('taken')"], stdout: "listen EADDRINUSE\nconnect missing ENOENT\nconnect file ECONNREFUSED\n" },
  { name: "unix-socket-big", args: ["-e", "const net = require('net'), crypto = require('crypto'); const N = 10 << 20, buf = Buffer.alloc(N); for (let i = 0; i < N; i++) buf[i] = (i * 31) & 255; const want = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16); const srv = net.createServer((c) => { const h = crypto.createHash('sha256'); let n = 0; c.on('data', (d) => { n += d.length; h.update(d); }).on('end', () => c.end(n + ' ' + h.digest('hex').slice(0, 16))); }); srv.listen('big.sock', () => { const c = net.connect('big.sock', () => c.end(buf)); let got = ''; c.on('data', (d) => (got += d)).on('end', () => { console.log(got === N + ' ' + want ? 'ok' : got); srv.close(); }); })"], stdout: "ok\n" },
  { name: "unix-socket-abstract", args: ["-e", "const net = require('net'), name = '\\0webpod-' + process.pid; const srv = net.createServer((c) => c.end('abstract')).listen(name, () => net.connect(name).on('data', (d) => { console.log(String(d)); srv.close(); }))"], stdout: "abstract\n" },
  { name: "unix-socket-flow", args: ["-e", "const net = require('net'); const N = 10 << 20, CH = 64 << 10; let done = 0; const srv = net.createServer((c) => { c.pause(); setTimeout(() => { console.log('held back', done > 0 && done < N); let got = 0; c.on('data', (d) => (got += d.length)).on('end', () => { console.log('received', got); srv.close(); }); c.resume(); }, 500); }); srv.listen('flow.sock', () => { const c = net.connect('flow.sock', () => { const chunk = Buffer.alloc(CH, 7); for (let i = 0; i < N / CH; i++) c.write(chunk, () => { done += CH; if (done === N) { console.log('written', done); c.end(); } }); }); })"], stdout: "held back true\nwritten 10485760\nreceived 10485760\n" },
  { name: "unix-socket-killed-unread", args: ["-e", "const net = require('net'), cp = require('child_process'); const child = cp.spawn(process.execPath, ['-e', \"require('net').createServer({ pauseOnConnect: true }, () => console.log('accepted')).listen('r.sock', () => console.log('up'))\"], { stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; child.stdout.on('data', (d) => { out += d; if (out === 'up\\n') net.connect('r.sock', function () { this.write('never read'); }).on('error', (e) => console.log('error', e.code)).on('close', () => console.log('closed')); else if (out === 'up\\naccepted\\n') setTimeout(() => child.kill('SIGKILL'), 200); })"], stdout: "error ECONNRESET\nclosed\n" },
  { name: "unix-socket-processes", args: ["-e", "const net = require('net'), cp = require('child_process'); const child = cp.spawn(process.execPath, ['-e', \"require('net').createServer((c) => c.write('hi from ' + process.pid)).listen('k.sock', () => console.log('up'))\"], { stdio: ['ignore', 'pipe', 'inherit'] }); child.stdout.once('data', () => { const c = net.connect('k.sock'); c.once('data', (d) => { console.log(String(d) === 'hi from ' + child.pid); child.kill('SIGKILL'); }); c.on('end', () => console.log('end')).on('close', () => console.log('closed')); })"], stdout: "true\nend\nclosed\n" },
  // ---- the guest shim's processes (start's tty / size / stdinDemand, signal / resize / out-closed) ----
  { name: "shim-tty", hostOnly: true, shim: { tty: [true, true, true], size: { cols: 100, rows: 30 } }, args: ["-e", "console.log(process.stdout.isTTY, process.stdin.isTTY, require('tty').isatty(1), process.stdout.columns, process.stdout.rows); process.stdin.setRawMode(true); process.stdin.setRawMode(false)"], stdout: "true true true 100 30\n", events: [{ type: "tty", fd: 0, raw: true }, { type: "tty", fd: 0, raw: false }] },
  { name: "shim-no-tty", hostOnly: true, shim: { tty: [false, false, false] }, args: ["-e", "console.log(!!process.stdout.isTTY, !!process.stdin.isTTY, require('tty').isatty(0))"], stdout: "false false false\n", absent: ["tty"] },
  { name: "shim-tty-stdin", hostOnly: true, shim: { tty: [true, true, true], size: { cols: 80, rows: 24 }, stdinDemand: true }, stdin: "x", args: ["-e", "process.stdin.setRawMode(true); process.stdin.once('data', (d) => { console.log(JSON.stringify(String(d))); process.stdin.setRawMode(false); process.stdin.pause() })"], stdout: "\"x\"\n", events: [{ type: "tty", raw: true }, { type: "stdin-want" }, { type: "tty", raw: false }] },
  { name: "shim-stdin-demand", hostOnly: true, shim: { stdinDemand: true }, stdin: "abc", args: ["-e", "setTimeout(() => process.stdin.once('data', (d) => { console.log('read', String(d)); process.exit(0) }), 20)"], stdout: "read abc\n", events: [{ type: "stdin-want" }] },
  { name: "shim-stdin-sync", hostOnly: true, shim: { stdinDemand: true }, stdin: "a\nb", args: ["-e", "console.log(require('fs').readFileSync(0, 'utf8').split('\\n').length)"], stdout: "2\n", events: [{ type: "stdin-want" }] },
  { name: "shim-stdin-unread", hostOnly: true, shim: { stdinDemand: true }, stdin: "never read", args: ["-e", "console.log('no stdin')"], stdout: "no stdin\n", absent: ["stdin-want"] },
  { name: "shim-signal", hostOnly: true, shim: { control: [["ready", { type: "signal", signal: 2 }]] }, args: ["-e", "process.on('SIGINT', (s) => { console.log('got', s); process.exit(4) }); console.log('ready'); setInterval(() => {}, 1000)"], stdout: "ready\ngot SIGINT\n", code: 4, events: [{ type: "signals", signals: [2] }] },
  { name: "shim-resize", hostOnly: true, shim: { tty: [false, true, false], size: { cols: 80, rows: 24 }, control: [["ready", { type: "resize", cols: 120, rows: 40 }]] }, args: ["-e", "process.stdout.on('resize', () => { console.log(process.stdout.columns, process.stdout.rows); process.exit(0) }); console.log('ready', process.stdout.columns); setInterval(() => {}, 1000)"], stdout: "ready 80\n120 40\n" },
  { name: "shim-out-closed", hostOnly: true, shim: { control: [["first", { type: "out-closed", fd: 1 }]] }, args: ["-e", "process.stdout.on('error', (e) => { console.error(e.code); process.exit(5) }); console.log('first'); setTimeout(() => console.log('more'), 30)"], stdout: "first\n", stderr: /^EPIPE\n$/, code: 5 },
  // ---- runtime fallback: HostUnsupported uncaught; rerun when nothing visible happened ----
  { name: "fallback-rerun", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "require('fs').readFileSync('x.node'); require('./x.node')"], fallback: { rerun: true }, stdout: "" },
  { name: "fallback-after-output", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "console.log('hi'); require('./x.node')"], fallback: { rerun: false }, stdout: "hi\n" },
  { name: "fallback-after-write", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "require('fs').writeFileSync('f.txt', 'x'); require('./x.node')"], fallback: { rerun: false }, stdout: "" },
  // ... or what the uncaught error was caused by: a napi-rs loader's "Cannot find native binding", its cause chain copies of each failed attempt (oxlint)
  { name: "fallback-cause", hostOnly: true, files: { "x.node": "not an addon", "load.mjs": "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); let binding, errors = []; try { binding = require('./x.node') } catch (e) { errors.push(e) } try { binding ??= require('./x.wasi.cjs') } catch (e) { errors.push(e) } if (!binding) { const e = new Error('Cannot find native binding'); e.cause = errors.reduce((prev, cur) => { const x = new Error(cur.message); x.cause = prev; return x }, null); throw e }" }, args: ["load.mjs"], fallback: { rerun: true }, stdout: "" },
  // ---- a host child that falls back: rerun in the guest (here: exit 127, the harness has no guest), or 70 ----
  { name: "child-fallback", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "const cp = require('child_process'); const run = (code, opts, cb) => { const c = cp.spawn(process.execPath, ['-e', code], { stdio: 'pipe', ...opts }); let e = ''; c.stderr.on('data', (d) => (e += d)); c.on('exit', (status) => cb(status, e)); return c; }; run(\"require('./x.node')\", {}, (s1) => { const c = run(\"console.log('out'); require('./x.node')\", {}, (s2, e2) => { console.log(s1, s2, /needs regular node/.test(e2)); run(\"process.stdin.resume(); require('./x.node')\", {}, (s3) => console.log(s3)).stdin.end(); }); })"], stdout: "127 70 true\n127\n" },
  { name: "child-fallback-sync", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "const cp = require('child_process'); const a = cp.spawnSync(process.execPath, ['-e', \"require('./x.node')\"], { encoding: 'utf8' }); const b = cp.spawnSync(process.execPath, ['-e', \"console.log('out'); require('./x.node')\"], { encoding: 'utf8' }); console.log(a.status, b.status, b.stdout.trim(), /needs regular node/.test(b.stderr))"], stdout: "127 70 out true\n" },
  // ---- V8's stack trace API (src/stack-trace.js: JavaScriptCore and SpiderMonkey have not got it) ----
  // V8's CallSite: the methods of its prototype
  { name: "stack-api", files: { "main.js": "Error.prepareStackTrace = (e, s) => s;\nconst s = new Error().stack;\nError.prepareStackTrace = undefined;\nconst proto = Object.getPrototypeOf(s[0]);\nconst names = Object.getOwnPropertyNames(proto).filter((n) => n !== \"constructor\").sort();\nconsole.log(Array.isArray(s), s.length > 0, names.join(\",\"));\nconsole.log(names.filter((n) => typeof proto[n] !== \"function\").length, String(s[0]) === s[0].toString(), typeof s[0].getFileName());\n" }, args: ["main.js"], stdout: "true true getColumnNumber,getEnclosingColumnNumber,getEnclosingLineNumber,getEvalOrigin,getFileName,getFunction,getFunctionName,getLineNumber,getMethodName,getPosition,getPromiseIndex,getScriptHash,getScriptNameOrSourceURL,getThis,getTypeName,isAsync,isConstructor,isEval,isNative,isPromiseAll,isToplevel,toString\n0 true string\n" },
  // the callsites package: Error.prepareStackTrace read when new Error().stack is; subclasses and the other constructors too
  { name: "stack-callsites", files: { "main.js": "// callsites 4.x (MIT)\nfunction callsites() {\n  const _prepareStackTrace = Error.prepareStackTrace;\n  try {\n    let result = [];\n    Error.prepareStackTrace = (_, callSites) => {\n      const callSitesWithoutCurrent = callSites.slice(1);\n      result = callSitesWithoutCurrent;\n      return callSitesWithoutCurrent;\n    };\n    new Error().stack;\n    return result;\n  } finally {\n    Error.prepareStackTrace = _prepareStackTrace;\n  }\n}\nfunction where() { return callsites()[0]; }\nconst cs = where();\nconsole.log(cs.getFileName() === __filename, cs.getFunctionName(), cs.getLineNumber(), typeof cs.getColumnNumber(), cs.isNative(), cs.isEval(), cs.isConstructor(), typeof cs.isToplevel(), cs.isAsync());\nclass Thing extends Error { constructor(m) { super(m); this.name = 'Thing'; } }\nError.prepareStackTrace = (e, s) => e.name + ':' + e.message + ':' + s.length;\nconsole.log(new Thing('t').stack.split(':').slice(0, 2).join(':'), new TypeError('u').stack.split(':')[0], (() => { try { null.x } catch (e) { return typeof e.stack } })());\nError.prepareStackTrace = undefined;\n" }, args: ["main.js"], stdout: "true where 17 number false false false boolean false\nThing:t TypeError string\n" },
  // Error.captureStackTrace(obj, fn) leaves out fn's frame and those above it; Error.stackTraceLimit; V8's format
  { name: "stack-capture", files: { "main.js": "function a() { return b(); }\nfunction b() { return c(); }\nfunction c() { const o = {}; Error.captureStackTrace(o, b); return o.stack; }\nconst s = a().split('\\n');\nconsole.log(s[0], s[1].trim().startsWith('at a (' + __filename + ':'), s.some((l) => /at [bc] /.test(l)));\nconst e = new Error('m');\nconsole.log(e.stack.split('\\n')[0], /^    at /.test(e.stack.split('\\n')[1]), Object.prototype.hasOwnProperty.call(e, 'stack'));\nError.stackTraceLimit = 2;\nfunction r(n) { return n ? r(n - 1) : new Error('x').stack; }\nconsole.log(r(5).split('\\n').length);\nError.stackTraceLimit = 0;\nconsole.log(JSON.stringify(new Error('y').stack));\nError.stackTraceLimit = 10;\nconst t = {}; Error.captureStackTrace(t); console.log(t.stack.split('\\n')[0]);\ne.stack = 'set'; console.log(e.stack);\n" }, args: ["main.js"], stdout: "Error true false\nError: m true true\n3\n\"Error: y\"\nError\nset\n" },
  // depd (pnpm's agentkeepalive loads it): Error.captureStackTrace's stack through Error.prepareStackTrace
  { name: "stack-depd", files: { "main.js": "// depd 2.0.0's getStack and callSiteLocation (MIT)\nfunction getStack () {\n  var limit = Error.stackTraceLimit\n  var obj = {}\n  var prep = Error.prepareStackTrace\n  Error.prepareStackTrace = prepareObjectStackTrace\n  Error.stackTraceLimit = Math.max(10, limit)\n  Error.captureStackTrace(obj)\n  var stack = obj.stack.slice(1)\n  Error.prepareStackTrace = prep\n  Error.stackTraceLimit = limit\n  return stack\n}\nfunction prepareObjectStackTrace (obj, stack) { return stack }\nfunction callSiteLocation (callSite) {\n  var file = callSite.getFileName() || '<anonymous>'\n  var line = callSite.getLineNumber()\n  var colm = callSite.getColumnNumber()\n  if (callSite.isEval()) file = callSite.getEvalOrigin() + ', ' + file\n  var site = [file, line, colm]\n  site.callSite = callSite\n  site.name = callSite.getFunctionName()\n  return site\n}\nfunction deprecate () { return callSiteLocation(getStack()[1]) }\nfunction caller () { return deprecate() }\nvar site = caller()\nconsole.log(site[0] === __filename, site[1], typeof site[2], site.name, String(site.callSite).startsWith('caller (' + __filename + ':'))\n" }, args: ["main.js"], stdout: "true 26 number caller true\n" },
  // an ES module's frames: its URL
  { name: "stack-esm", files: { "main.mjs": "function where() { Error.prepareStackTrace = (e, s) => s; const s = new Error().stack; Error.prepareStackTrace = undefined; return s[0]; }\nconst cs = where();\nconsole.log(cs.getFileName() === import.meta.url, cs.getFunctionName(), cs.getLineNumber());\n" }, args: ["main.mjs"], stdout: "true where 1\n" },
  // only errors have a stack: reading Error.prototype's (SpiderMonkey's getter says "") breaks no other error's
  { name: "stack-prototype", files: { "main.js": "const a = Error.prototype.stack, b = TypeError.prototype.stack, c = Object.create(Error.prototype).stack;\nconst s = new Error('x').stack.split('\\n');\nconsole.log(typeof a, typeof b, typeof c, s[0], /^    at /.test(s[1]), new TypeError('y').stack.split('\\n')[0]);\n" }, args: ["main.js"], stdout: "undefined undefined undefined Error: x true TypeError: y\n" },
  // source-map-support: CallSites cloned from their prototype's methods, rewritten
  { name: "stack-source-map", files: { "main.js": "// source-map-support 0.5.21's CallSite handling (MIT), with a fixed mapping in place of source-map's\nfunction mapPosition(p) { return p.source === __filename && p.line === lineOfThrow ? { source: '/src/original.ts', line: 7, column: 3 } : p; }\nfunction CallSiteToString() {\n  var fileName, fileLocation = '';\n  if (this.isNative()) fileLocation = 'native';\n  else {\n    fileName = this.getScriptNameOrSourceURL();\n    if (!fileName && this.isEval()) { fileLocation = this.getEvalOrigin(); fileLocation += ', '; }\n    if (fileName) fileLocation += fileName; else fileLocation += '<anonymous>';\n    var lineNumber = this.getLineNumber();\n    if (lineNumber != null) { fileLocation += ':' + lineNumber; var columnNumber = this.getColumnNumber(); if (columnNumber) fileLocation += ':' + columnNumber; }\n  }\n  var line = '';\n  var functionName = this.getFunctionName();\n  var addSuffix = true;\n  var isConstructor = this.isConstructor();\n  var isMethodCall = !(this.isToplevel() || isConstructor);\n  if (isMethodCall) {\n    var typeName = this.getTypeName();\n    if (typeName === '[object Object]') typeName = 'null';\n    var methodName = this.getMethodName();\n    if (functionName) {\n      if (typeName && functionName.indexOf(typeName) != 0) line += typeName + '.';\n      line += functionName;\n      if (methodName && functionName.indexOf('.' + methodName) != functionName.length - methodName.length - 1) line += ' [as ' + methodName + ']';\n    } else line += typeName + '.' + (methodName || '<anonymous>');\n  } else if (isConstructor) line += 'new ' + (functionName || '<anonymous>');\n  else if (functionName) line += functionName;\n  else { line += fileLocation; addSuffix = false; }\n  if (addSuffix) line += ' (' + fileLocation + ')';\n  return line;\n}\nfunction cloneCallSite(frame) {\n  var object = {};\n  Object.getOwnPropertyNames(Object.getPrototypeOf(frame)).forEach(function(name) {\n    object[name] = /^(?:is|get)/.test(name) ? function() { return frame[name].call(frame); } : frame[name];\n  });\n  object.toString = CallSiteToString;\n  return object;\n}\nfunction wrapCallSite(frame) {\n  if (frame.isNative()) return frame;\n  var source = frame.getFileName() || frame.getScriptNameOrSourceURL();\n  if (source) {\n    var position = mapPosition({ source: source, line: frame.getLineNumber(), column: frame.getColumnNumber() - 1 });\n    frame = cloneCallSite(frame);\n    frame.getFileName = function() { return position.source; };\n    frame.getLineNumber = function() { return position.line; };\n    frame.getColumnNumber = function() { return position.column + 1; };\n    frame.getScriptNameOrSourceURL = function() { return position.source; };\n    return frame;\n  }\n  return frame;\n}\nfunction prepareStackTrace(error, stack) {\n  var name = error.name || 'Error';\n  var message = error.message || '';\n  var errorString = name + \": \" + message;\n  var processedStack = [];\n  for (var i = stack.length - 1; i >= 0; i--) processedStack.push('\\n    at ' + wrapCallSite(stack[i]));\n  return errorString + processedStack.reverse().join('');\n}\nError.prepareStackTrace = prepareStackTrace;\nvar lineOfThrow = 0;\nfunction original() { lineOfThrow = Number(new Error().stack.split('\\n')[1].match(/:(\\d+):\\d+\\)$/)?.[1]); return new Error('mapped'); }\nconst lines = original().stack.split('\\n');\nconsole.log(lines[0], lines[1].trim());\n" }, args: ["main.js"], stdout: "Error: mapped at original (/src/original.ts:7:4)\n" },
  // ---- binding stubs: an unimplemented binding function throws HostUnsupported, so the process falls back
  // instead of crashing on undefined or going on with a wrong result ----
  { name: "stub-fallback", hostOnly: true, args: ["-e", "process.setegid(0)"], fallback: { rerun: true }, stdout: "" },
  // ... at once when it made no side effect yet, whatever catches the error; after one, or in a thread, the error is thrown
  { name: "stub-caught", hostOnly: true, args: ["-e", "try { process.setegid(0) } catch (e) { console.log(e.code) }"], fallback: { rerun: true }, stdout: "" },
  { name: "stub-caught-after-output", hostOnly: true, args: ["-e", "console.log('first'); try { process.setegid(0) } catch (e) { console.log(e.code) }"], stdout: "first\nERR_WEBPOD_HOST_UNSUPPORTED\n" },
  { name: "stub-in-thread", hostOnly: true, args: ["-e", "const { Worker } = require('worker_threads'); new Worker(\"try { require('crypto').generateKeyPairSync('dsa', { modulusLength: 2048 }) } catch (e) { require('worker_threads').parentPort.postMessage(e.code) }\", { eval: true }).on('message', (m) => console.log('thread', m))"], stdout: "thread ERR_WEBPOD_HOST_UNSUPPORTED\n" },
  { name: "inspector-url", args: ["-e", "console.log(require('inspector').url())"], stdout: "undefined\n" },
  { name: "stub-trace", hostOnly: true, env: { WEBPOD_NODE_TRACE: "1" }, args: ["-e", "process.setegid(0)"], fallback: { rerun: true }, stdout: "", stderr: /^webpod: node runs in the guest: node's internalBinding\('credentials'\)\.setegid is not supported in host mode\n$/ },
  { name: "dom-exception", args: ["-e", "const r = AbortSignal.abort().reason; console.log(r instanceof DOMException, r.name, r.code, r.message); const t = AbortSignal.timeout(1); setTimeout(() => console.log(t.reason instanceof DOMException, t.reason.name), 50)"], stdout: "true AbortError 20 This operation was aborted\ntrue TimeoutError\n" },
  // ---- fs.cpSync: node_file.cc's CpSync* in impl-fs.js ----
  { name: "fs-cp-sync", files: { "src/a.txt": "A", "src/d/b.txt": "B" }, args: ["-e", "const fs0 = require('fs'); fs0.symlinkSync('a.txt', 'src/l'); const fs = require('fs'); const r = (f) => { try { f(); return 'ok' } catch (e) { return e.code } }; fs.cpSync('src', 'dest', { recursive: true }); console.log(fs.readFileSync('dest/d/b.txt', 'utf8'), fs.readdirSync('dest').sort().join(), require('path').relative(process.cwd(), fs.readlinkSync('dest/l'))); fs.cpSync('src/a.txt', 'deep/er/a.txt'); console.log(fs.readFileSync('deep/er/a.txt', 'utf8')); fs.writeFileSync('dest/a.txt', 'old'); fs.cpSync('src', 'dest', { recursive: true, force: false }); console.log(fs.readFileSync('dest/a.txt', 'utf8')); fs.cpSync('src', 'dest', { recursive: true }); console.log(fs.readFileSync('dest/a.txt', 'utf8')); console.log(r(() => fs.cpSync('src', 'dest', { recursive: true, force: false, errorOnExist: true })), r(() => fs.cpSync('src', 'x')), r(() => fs.cpSync('nope', 'x')), r(() => fs.cpSync('src', 'src/sub', { recursive: true })), r(() => fs.cpSync('src/a.txt', 'src/a.txt')), r(() => fs.cpSync('src/a.txt', 'dest'))); fs.cpSync('src', 'filtered', { recursive: true, filter: (s) => !s.endsWith('b.txt') }); console.log(fs.readdirSync('filtered/d').length)"], stdout: "B a.txt,d,l src/a.txt\nA\nold\nA\nERR_FS_CP_EEXIST ERR_FS_EISDIR ENOENT ERR_FS_CP_EINVAL ERR_FS_CP_EINVAL ERR_FS_CP_NON_DIR_TO_DIR\n0\n" },
  { name: "fs-mkdtemp-relative", args: ["-e", "const fs = require('fs'); const d = fs.mkdtempSync('tmp-'); console.log(/^tmp-[A-Za-z0-9]{6}$/.test(d), fs.statSync(d).isDirectory(), fs.mkdtempSync('b-', 'buffer') instanceof Buffer); fs.mkdtemp('cb-', (e, p) => console.log(e, p.startsWith('cb-'), fs.existsSync(p)))"], stdout: "true true true\nnull true true\n" },
  // ----.env files: util.parseEnv, process.loadEnvFile, --env-file / --env-file-if-exists (node_dotenv.cc) ----
  { name: "parse-env", args: ["-e", "console.log(JSON.stringify(require('util').parseEnv('# c\\nexport A = 1 # x\\nB=\"two\\\\nlines\"\\nC=\\'s q\\'\\nD=\\nE=\"open\\nF=`b`\\r\\n=bad\\nnoeq\\nZ=last')))"], stdout: '{"A":"1","B":"two\\nlines","C":"s q","D":"","E":"\\"open","F":"b","Z":"last"}\n' },
  { name: "load-env-file", files: { ".env": "FROM_FILE=yes\nKEEP=file\n", "other.env": "OTHER=1\n" }, env: { KEEP: "env" }, args: ["-e", "process.loadEnvFile(); process.loadEnvFile('other.env'); console.log(process.env.FROM_FILE, process.env.KEEP, process.env.OTHER); try { process.loadEnvFile('missing.env') } catch (e) { console.log(e.code, e.syscall) }"], stdout: "yes env 1\nENOENT open\n" },
  { name: "env-file-flag", files: { "a.env": "A=a\nB=a\nKEEP=file\n", "b.env": "B=b\n", "main.js": "console.log(process.env.A, process.env.B, process.env.KEEP, process.execArgv.length)" }, env: { KEEP: "env" }, args: ["--env-file=a.env", "--env-file", "b.env", "--env-file-if-exists=none.env", "main.js"], stdout: "a b env 4\n", stderr: /^none\.env not found\. Continuing without it\.\n$/ },
  { name: "env-file-missing", args: ["--env-file=none.env", "-e", "console.log('ran')"], code: 9, stdout: "", stderr: /^\S*node: none\.env: not found\n$/ },
  { name: "process-memory", args: ["-e", "const r = process.resourceUsage(); console.log(typeof process.availableMemory(), typeof process.constrainedMemory(), process.availableMemory() > 0, Object.keys(r).length, Object.values(r).every((v) => typeof v === 'number'), r.maxRSS > 0, typeof process.threadCpuUsage().user)"], stdout: "number number true 16 true true number\n" },
  // ---- Blob: internalBinding('blob'), Response.blob(), File, object URLs, fs.openAsBlob, byte streams ----
  { name: "blob", args: ["-e", "(async () => { const b = new Blob(['héllo ', new Uint8Array([119, 111]), new Blob(['rld'])], { type: 'Text/Plain' }); console.log(b.size, b.type, await b.text(), await b.slice(-5, -1).text(), new Uint8Array(await b.slice(1, 3).arrayBuffer()).join()); console.log(await new Blob([]).text() === '', (await new Blob(['x']).bytes?.())?.length ?? 1) })()"], stdout: "12 text/plain héllo world worl 195,169\ntrue 1\n" },
  { name: "blob-web", args: ["-e", "(async () => { console.log(await (await new Response('resp').blob()).text()); const f = new File(['file body'], 'a.txt', { type: 'text/plain', lastModified: 1 }); console.log(f.name, f.size, f.lastModified, f instanceof Blob, await f.text()); const u = URL.createObjectURL(new Blob(['by url'])); const { resolveObjectURL } = require('buffer'); console.log(u.startsWith('blob:nodedata:'), await resolveObjectURL(u).text()); URL.revokeObjectURL(u); console.log(resolveObjectURL(u)); const fd = new FormData(); fd.append('f', new Blob(['part']), 'p.bin'); console.log(await fd.get('f').text(), fd.get('f').name) })()"], stdout: "resp\na.txt 9 1 true file body\ntrue by url\nundefined\npart p.bin\n" },
  { name: "fs-open-as-blob", files: { "data.txt": "from a file" }, args: ["-e", "(async () => { const fs = require('fs'); const b = await fs.openAsBlob('data.txt', { type: 'text/plain' }); console.log(b.size, b.type, await b.text(), await b.slice(5).text()); fs.writeFileSync('data.txt', 'changed!'); try { await b.text() } catch (e) { console.log(e.name) } })()"], stdout: "11 text/plain from a file a file\nNotReadableError\n" },
  { name: "byte-stream-byob", args: ["-e", "(async () => { const rs = new ReadableStream({ type: 'bytes', start(c) { c.enqueue(new Uint8Array([1, 2, 3, 4, 5])); c.close() } }); const r = rs.getReader({ mode: 'byob' }); const a = await r.read(new Uint8Array(3)); const b = await r.read(new Uint8Array(8)); console.log(a.value.join(), b.value.join(), (await r.read(new Uint8Array(1))).done) })()"], stdout: "1,2,3 4,5 true\n" },
  // ---- crypto: SHA-3 / SHAKE / SHA-512/t, OpenSSL's errors, PBKDF2 / HKDF / scrypt jobs, WebCrypto digest and HMAC ----
  { name: "crypto-kdf", files: { "t.js": "const c = require('crypto'); const h = (b) => Buffer.from(b).toString('hex').slice(0, 24); const out = [];\nfor (const a of ['sha3-224', 'sha3-256', 'sha3-384', 'sha3-512', 'sha512-224', 'sha512-256', 'RSA-SHA3-256']) out.push(a + ' ' + c.createHash(a).update('abc'.repeat(100)).digest('hex').slice(0, 24) + ' ' + c.createHash(a).update('').digest('hex').slice(0, 16));\nout.push('shake ' + c.createHash('shake128').update('x').digest('hex') + ' ' + c.createHash('shake256', { outputLength: 300 }).update('y').digest('hex').slice(-24) + ' ' + c.hash('shake256', 'z'));\nout.push('hmac-sha3 ' + c.createHmac('sha3-256', 'k'.repeat(200)).update('m').digest('hex').slice(0, 24));\nfor (const a of ['md4', 'foo', 'whirlpool']) try { c.createHash(a) } catch (e) { out.push(a + ' ' + e.code + ' ' + e.message) }\nout.push('pbkdf2 ' + h(c.pbkdf2Sync('pw', 'salt', 1000, 40, 'sha256')) + ' ' + h(c.pbkdf2Sync('pw', 'salt', 3, 70, 'sha512')) + ' ' + h(c.pbkdf2Sync('pw', 'salt', 2, 20, 'sha1')));\nout.push('hkdf ' + h(c.hkdfSync('sha256', 'key', 'salt', 'info', 64)) + ' ' + h(c.hkdfSync('sha512', 'key', '', '', 10)));\nout.push('scrypt ' + h(c.scryptSync('pw', 'salt', 32)) + ' ' + h(c.scryptSync('pw', 'salt', 64, { N: 1024, r: 4, p: 3 })));\nfor (const f of [() => c.scryptSync('a', 'b', 16, { N: 3 }), () => c.scryptSync('a', 'b', 16, { N: 2 ** 20 }), () => c.hkdfSync('sha256', 'k', '', '', 255 * 32 + 1), () => c.pbkdf2Sync('a', 'b', 1, 1, 'foo')]) try { f() } catch (e) { out.push(e.code + ' ' + e.name + ' ' + e.message) }\nconsole.log(out.join('\\n'));\nc.pbkdf2('pw', 'salt', 10, 16, 'sha256', (e, k) => { console.log('pbkdf2 async', e, h(k));\nc.scrypt('pw', 'salt', 16, { N: 256 }, (e, k) => { console.log('scrypt async', e, h(k));\nc.hkdf('sha256', 'k', 's', 'i', 16, (e, k) => { console.log('hkdf async', e, h(k)); subtle(); }); }); });\nconst subtle = async () => { const s = c.webcrypto.subtle; console.log('subtle digest', h(await s.digest('SHA-256', new TextEncoder().encode('abc'))), h(await s.digest('SHA-512', new Uint8Array(0))));\nconst k = await s.importKey('raw', new TextEncoder().encode('secret'), { name: 'HMAC', hash: 'SHA-256' }, true, ['sign', 'verify']); const sig = await s.sign('HMAC', k, new TextEncoder().encode('msg')); console.log('subtle hmac', h(sig), await s.verify('HMAC', k, sig, new TextEncoder().encode('msg')), await s.verify('HMAC', k, sig, new TextEncoder().encode('msh')), k.algorithm.length);\nconst g = await s.generateKey({ name: 'HMAC', hash: 'SHA-384' }, true, ['sign']); console.log('subtle gen', (await s.exportKey('raw', g)).byteLength, (await s.exportKey('jwk', g)).kty);\nconst jk = await s.importKey('jwk', { kty: 'oct', k: 'c2VjcmV0', alg: 'HS256' }, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']); console.log('subtle jwk', h(await s.sign('HMAC', jk, new TextEncoder().encode('msg'))));\nconst pk = await s.importKey('raw', new TextEncoder().encode('pw'), 'PBKDF2', false, ['deriveBits']); console.log('subtle pbkdf2', h(await s.deriveBits({ name: 'PBKDF2', salt: new TextEncoder().encode('salt'), iterations: 100, hash: 'SHA-256' }, pk, 128)));\nconst hk = await s.importKey('raw', new TextEncoder().encode('ikm'), 'HKDF', false, ['deriveBits']); console.log('subtle hkdf', h(await s.deriveBits({ name: 'HKDF', salt: new Uint8Array(4), info: new Uint8Array(2), hash: 'SHA-256' }, hk, 256)));\n}" }, args: ["t.js"], stdout: "sha3-224 16dd8c9291ec431611307f94 6b4e03423667dbb7\nsha3-256 26fb4fd7881f77c4c6769402 a7ffc6f8bf1ed766\nsha3-384 76bbbd712a052ac12302f49e 0c63a75b845e4f7d\nsha3-512 c309069188c72d4d6a5af743 a69f73cca23a9ac5\nsha512-224 a9c0d690e7c724758c6ae902 6ed0dd02806fa89e\nsha512-256 4c927819a43d1727e3f85ab0 c672b8d1ef56ed28\nRSA-SHA3-256 26fb4fd7881f77c4c6769402 a7ffc6f8bf1ed766\nshake e472c5e394f30ff8d5d33803f9593e63 e1aa8e5d151b8e0c3aff1e5a b9bb5914c3385c795584905092480f74cf633b662308cc1744c39136625b44c1\nhmac-sha3 a41e46de1079a2cbab7f7e5b\nmd4 ERR_OSSL_EVP_UNSUPPORTED error:0308010C:digital envelope routines::unsupported\nfoo undefined Digest method not supported\nwhirlpool ERR_OSSL_EVP_UNSUPPORTED error:0308010C:digital envelope routines::unsupported\npbkdf2 0a38253555ce37f5c72a6b70 6a7be24f5b46c5c3769d73a6 133a0b823b029801576d5a38\nhkdf 9ca0d662557439e3b83365f2 60ed0b819793aba3c33a\nscrypt c0b515908e61334cae6d6003 ee0d2a1dee56994b1855df74\nERR_CRYPTO_INVALID_SCRYPT_PARAMS RangeError Invalid scrypt params\nERR_CRYPTO_INVALID_SCRYPT_PARAMS RangeError Invalid scrypt params: error:030000AC:digital envelope routines::memory limit exceeded\nERR_CRYPTO_INVALID_KEYLEN RangeError Invalid key length\nERR_CRYPTO_INVALID_DIGEST TypeError Invalid digest: foo\npbkdf2 async null 72aecd14244887c316e24019\nscrypt async null 4c367f271c389fd3613349fe\nhkdf async null 02b0929a9d46e9236e23320e\nsubtle digest ba7816bf8f01cfea414140de cf83e1357eefb8bdf1542850\nsubtle hmac fe4f9c418f683f034f6af90d true false 48\nsubtle gen 128 oct\nsubtle jwk fe4f9c418f683f034f6af90d\nsubtle pbkdf2 2abfac6a729e5abcc10c4285\nsubtle hkdf e7772c45f52d754add3491ac\n" },
  { name: "crypto-cipher", files: { "t.js": "const c = require('crypto'); const out = []; const h = (b) => b.toString('hex');\nconst t = (f) => { try { return f() } catch (e) { return e.name + ' ' + e.code + ' ' + e.message } };\nconst key = (n) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255)), iv = Buffer.from(Array.from({ length: 16 }, (_, i) => (i * 13 + 1) & 255));\nconst msg = Buffer.from('The quick brown fox jumps over the lazy dog, again and again: ' + 'x'.repeat(100));\nfor (const bits of [128, 192, 256]) for (const mode of ['ecb', 'cbc', 'ctr']) {\n  const name = 'aes-' + bits + '-' + mode, v = mode === 'ecb' ? null : iv;\n  const e = c.createCipheriv(name, key(bits / 8), v); const ct = Buffer.concat([e.update(msg.subarray(0, 33)), e.update(msg.subarray(33)), e.final()]);\n  const d = c.createDecipheriv(name, key(bits / 8), v); const pt = Buffer.concat([d.update(ct.subarray(0, 20)), d.update(ct.subarray(20)), d.final()]);\n  out.push(name + ' ' + ct.length + ' ' + h(ct).slice(0, 16) + h(ct).slice(-16) + ' ' + pt.equals(msg));\n}\nfor (const bits of [128, 256]) for (const ivLen of [12, 16, 7]) {\n  const name = 'aes-' + bits + '-gcm', v = iv.subarray(0, ivLen);\n  const e = c.createCipheriv(name, key(bits / 8), v); e.setAAD(Buffer.from('header')); const ct = Buffer.concat([e.update(msg.subarray(0, 5)), e.update(msg.subarray(5)), e.final()]); const tag = e.getAuthTag();\n  const d = c.createDecipheriv(name, key(bits / 8), v); d.setAAD(Buffer.from('header')); d.setAuthTag(tag); const pt = Buffer.concat([d.update(ct), d.final()]);\n  const bad = c.createDecipheriv(name, key(bits / 8), v); bad.setAuthTag(tag); bad.update(ct);\n  out.push(name + '/' + ivLen + ' ' + h(ct).slice(0, 16) + ' ' + h(tag) + ' ' + pt.equals(msg) + ' ' + t(() => bad.final()));\n}\nconst e8 = c.createCipheriv('aes-128-gcm', key(16), iv.subarray(0, 12), { authTagLength: 8 }); e8.update('x'); e8.final(); out.push('tag8 ' + h(e8.getAuthTag()));\nconst np = c.createCipheriv('aes-128-cbc', key(16), iv).setAutoPadding(false); out.push('nopad ' + h(Buffer.concat([np.update(Buffer.alloc(32, 1)), np.final()])).slice(0, 20));\nout.push(c.createCipheriv('aes256', key(32), iv).update('abc', 'utf8', 'base64') + ' ' + c.createCipheriv('aes-128-ctr', key(16), iv).update('68656c6c6f', 'hex', 'hex'));\nout.push(t(() => c.createCipheriv('aes-128-foo', key(16), iv)), t(() => c.createCipheriv('aes-128-cbc', key(15), iv)), t(() => c.createCipheriv('aes-128-cbc', key(16), iv.subarray(0, 15))), t(() => c.createCipheriv('aes-128-gcm', key(16), Buffer.alloc(0))));\nout.push(t(() => { const d = c.createDecipheriv('aes-128-cbc', key(16), iv); d.update(Buffer.alloc(16)); return d.final() }), t(() => { const d = c.createCipheriv('aes-128-cbc', key(16), iv).setAutoPadding(false); d.update(Buffer.alloc(5)); return d.final() }), t(() => c.createCipheriv('aes-128-gcm', key(16), iv).getAuthTag()));\nout.push(JSON.stringify(c.getCipherInfo('aes-256-gcm')) + JSON.stringify(c.getCipherInfo('aes128')) + JSON.stringify(c.getCipherInfo('aes-192-ecb')) + JSON.stringify(c.getCipherInfo(904)) + c.getCipherInfo('aes-128-cbc', { ivLength: 12 }));\nconsole.log(out.join('\\n'));" }, args: ["t.js"], stdout: "aes-128-ecb 176 21f87404b654975fa7449bae7b3ddd36 true\naes-128-cbc 176 270887f81cb291e743b56e35641f7312 true\naes-128-ctr 162 e68e6310355b263d9a7cc36df0a456cb true\naes-192-ecb 176 021bb35df5715194580cfe481aa5c2fb true\naes-192-cbc 176 0fa121d2c7bdaa14a978e74100fd2881 true\naes-192-ctr 162 9ec9bfb231d56c1bdcb3e537c11f4457 true\naes-256-ecb 176 2afd6ed1f2841d2f4612360d62fa0bbd true\naes-256-cbc 176 924d34b391a35d514925f4e05e622566 true\naes-256-ctr 162 00071b61e438de5d2a28dc7af50d63b2 true\naes-128-gcm/12 bd222c7349553bef 0ccdb449808161335bbd1bf84457a67a true Error undefined Unsupported state or unable to authenticate data\naes-128-gcm/16 506b888171da9fe7 861b28a044a1827b4b683ec34d943a11 true Error undefined Unsupported state or unable to authenticate data\naes-128-gcm/7 f6a8e201b8c60c09 1d1fe42c5f98f412aaea28d2bf54c65c true Error undefined Unsupported state or unable to authenticate data\naes-256-gcm/12 731e53cfd77f0920 28828cfec3a19fa881707c588157ff15 true Error undefined Unsupported state or unable to authenticate data\naes-256-gcm/16 09bbfdb570020221 5c592d6dbd6fe627d6dad5d7c57698fe true Error undefined Unsupported state or unable to authenticate data\naes-256-gcm/7 c552e532426fe193 1da14ba2052665d0033fae61781a0c66 true Error undefined Unsupported state or unable to authenticate data\ntag8 99c7c32d0e0cef8c\nnopad f585b7e4497249656021\n da836a5c2b\nError ERR_CRYPTO_UNKNOWN_CIPHER Unknown cipher\nRangeError ERR_CRYPTO_INVALID_KEYLEN Invalid key length\nTypeError ERR_CRYPTO_INVALID_IV Invalid initialization vector\nTypeError ERR_CRYPTO_INVALID_IV Invalid initialization vector\nError ERR_OSSL_BAD_DECRYPT error:1C800064:Provider routines::bad decrypt\nError ERR_OSSL_WRONG_FINAL_BLOCK_LENGTH error:1C80006B:Provider routines::wrong final block length\nError ERR_CRYPTO_INVALID_STATE Invalid state for operation getAuthTag\n{\"mode\":\"gcm\",\"name\":\"id-aes256-gcm\",\"nid\":901,\"blockSize\":1,\"ivLength\":12,\"keyLength\":32}{\"mode\":\"cbc\",\"name\":\"aes-128-cbc\",\"nid\":419,\"blockSize\":16,\"ivLength\":16,\"keyLength\":16}{\"mode\":\"ecb\",\"name\":\"aes-192-ecb\",\"nid\":422,\"blockSize\":16,\"keyLength\":24}{\"mode\":\"ctr\",\"name\":\"aes-128-ctr\",\"nid\":904,\"blockSize\":1,\"ivLength\":16,\"keyLength\":16}undefined\n" },
  // ---- import.meta.resolve: a missing file still resolves (its URL from ERR_MODULE_NOT_FOUND) ----
  { name: "import-meta-resolve", files: { "main.mjs": "const r = (s) => { try { return import.meta.resolve(s).replace(/^file:.*\\/import-meta-resolve\\//, './') } catch (e) { return e.code } }; console.log(r('./x.js'), r('./main.mjs'), r('./dir/'), r('node:fs'), r('fs'), r('nopkg'), r('./a.js?q#h'))", "dir/index.js": "" }, args: ["main.mjs"], stdout: "./x.js ./main.mjs ./dir/ node:fs node:fs ERR_MODULE_NOT_FOUND ./a.js?q#h\n" },
  // ---- perf_hooks histograms: HdrHistogram as node_histogram.cc, monitorEventLoopDelay ----
  { name: "perf-histogram", files: { "t.js": "const { createHistogram, monitorEventLoopDelay } = require('perf_hooks');\nconst h = createHistogram(); console.log(h.count, h.min, h.max, h.mean, h.stddev, h.exceeds, h.percentile(50), h.percentiles.size, h.minBigInt);\nfor (const v of [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 144, 233, 377, 610, 987, 1597, 2584, 4181, 6765, 10946, 123456789]) h.record(v);\nh.record(7n); h.record(7);\nconsole.log(h.count, h.min, h.max, h.mean.toFixed(3), h.stddev.toFixed(3), h.exceeds, h.percentile(50), h.percentile(99), h.percentile(100), h.percentileBigInt(90), h.countBigInt);\nconsole.log(JSON.stringify([...h.percentiles]));\nconst g = createHistogram({ lowest: 1, highest: 1000, figures: 2 }); for (let i = 1; i <= 2000; i += 3) g.record(i); console.log(g.count, g.min, g.max, g.exceeds, g.percentile(25), g.mean.toFixed(2));\nh.add(g); console.log(h.count, h.max);\nconst d = createHistogram(); d.recordDelta(); d.recordDelta(); console.log(d.count);\nh.reset(); console.log(h.count, h.min, h.max);\ntry { h.record(0) } catch (e) { console.log(e.code) }\nconst e = monitorEventLoopDelay({ resolution: 10 }); e.enable(); setTimeout(() => { e.disable(); console.log(e.count > 3, e.min >= 9e6, e.max < 1e9, e.percentile(50) > 0, typeof e.stddev) }, 120);" }, args: ["t.js"], stdout: "0 9223372036854776000 0 NaN NaN 0 0 1 9223372036854775807n\n23 1 123469823 5368075.217 25172391.417 0 89 123469823 123469823 6767n 23n\n[[0,1],[50,89],[75,1597],[87.5,6764],[93.75,10944],[96.875,123404288],[100,123404288]]\n334 1 1003 333 250 500.88\n357 123469823\n1\n0 9223372036854776000 0\nERR_OUT_OF_RANGE\ntrue true true true number\n" },
  // ---- ES module eval: --input-type=module -e and -e with module syntax (the loader's eval) ----
  { name: "eval-module", files: { "dep.mjs": "export const v = 'dep'" }, args: ["--input-type=module", "-e", "import { v } from './dep.mjs'; import { sep } from 'node:path'; const { default: os } = await import('node:os'); console.log(v, sep, typeof os.cpus, import.meta.url.endsWith('/[eval1]'), typeof require)"], stdout: "dep / function true undefined\n" },
  { name: "eval-module-detect", files: { "dep.mjs": "export default 42" }, args: ["-e", "import d from './dep.mjs'; console.log(d, await Promise.resolve('tla'))"], stdout: "42 tla\n" },
  { name: "eval-module-types", files: { "dep.mjs": "export default 'typed'" }, args: ["-e", "import d from './dep.mjs'; const n: number = 1; console.log(d, n)"], stdout: "typed 1\n", stderr: /ExperimentalWarning|^$/ },
  { name: "eval-module-hooks", files: { "target.mjs": "export default 'not hooked'" }, args: ["--input-type=module", "-e", "import { registerHooks } from 'node:module'; registerHooks({ load(url, ctx, next) { if (url.endsWith('/target.mjs')) return { format: 'module', source: 'export default \"hooked\"', shortCircuit: true }; return next(url, ctx) } }); console.log((await import('./target.mjs')).default)"], stdout: "hooked\n" },
  { name: "eval-module-error", args: ["--input-type=module", "-e", "throw new RangeError('from eval')"], code: 1, stdout: "", stderr: /RangeError: from eval/ },
  // ---- dns.resolve4 / resolve6: getaddrinfo's addresses, asynchronously; other record types fall back ----
  { name: "dns-resolve", args: ["-e", "const dns = require('dns'); let sync = true; dns.resolve4('invalid.invalid', (err, a) => console.log('callback', sync ? 'sync' : 'async', err && err.code, err && err.syscall, err && err.hostname)); sync = false"], stdout: "callback async ENOTFOUND queryA invalid.invalid\n" },
  { name: "dns-resolve-other", hostOnly: true, args: ["-e", "try { require('dns').resolveMx('example.com', () => {}) } catch (e) { console.log(e.code) }"], stdout: "ERR_WEBPOD_HOST_UNSUPPORTED\n" },
  { name: "missing-binding", hostOnly: true, args: ["-e", "require('node:sqlite')"], fallback: { rerun: true }, stdout: "" },
  // ---- net.BlockList and net.SocketAddress: internalBinding('block_list') ----
  { name: "block-list", files: { "t.js": "const net = require('net'); const b = new net.BlockList(); b.addAddress('1.2.3.4'); b.addRange('10.0.0.1', '10.0.0.9'); b.addSubnet('8592:757c:efae:4e45::', 64, 'ipv6'); b.addSubnet('192.168.0.0', 16);\nconsole.log(b.rules, b.check('10.0.0.5'), b.check('10.0.0.10'), b.check('192.168.5.5'), b.check('8592:757c:efae:4e45:1::', 'ipv6'), b.check('8592:757c:efae:4e46::', 'ipv6'), b.check('::ffff:1.2.3.4', 'ipv6'), b.check('1.2.3.4'), net.BlockList.isBlockList(b));\ntry { b.addRange('10.0.0.9', '10.0.0.1') } catch (e) { console.log(e.code) }\nconst c = new net.BlockList(); c.addSubnet('::ffff:10.0.0.0', 104, 'ipv6'); c.addAddress('5.6.7.8'); console.log(c.check('10.1.2.3'), c.check('11.0.0.1'), c.check('::ffff:506:708', 'ipv6'), c.rules);\nfor (const [address, family] of [['::1', 'ipv6'], ['2001:DB8:0:0:0:0:0:1', 'ipv6'], ['::ffff:1.2.3.4', 'ipv6'], ['fe80::1:0:0:1', 'ipv6'], ['::', 'ipv6'], ['1:0:0:2::', 'ipv6'], ['127.0.0.1', 'ipv4'], ['01.2.3.4', 'ipv4'], ['1::2::3', 'ipv6'], ['fe80::1', 'ipv4']]) { try { const s = new net.SocketAddress({ address, family, port: 8080, flowlabel: 3 }); console.log(s.address, s.port, s.family, s.flowlabel) } catch (e) { console.log(address, e.code) } }\nconsole.log(JSON.stringify(net.SocketAddress.parse('[::1]:443')), net.isIP('::1'), net.isIPv4('1.2.3.4'));" }, args: ["t.js"], stdout: "[\n  'Subnet: IPv4 192.168.0.0/16',\n  'Subnet: IPv6 8592:757c:efae:4e45::/64',\n  'Range: IPv4 10.0.0.1-10.0.0.9',\n  'Address: IPv4 1.2.3.4'\n] true false true true false true true true\nERR_INVALID_ARG_VALUE\ntrue false true [ 'Address: IPv4 5.6.7.8', 'Subnet: IPv6 ::ffff:10.0.0.0/104' ]\n::1 8080 ipv6 3\n2001:db8::1 8080 ipv6 3\n::ffff:1.2.3.4 8080 ipv6 3\nfe80::1:0:0:1 8080 ipv6 3\n:: 8080 ipv6 3\n1:0:0:2:: 8080 ipv6 3\n127.0.0.1 8080 ipv4 0\n01.2.3.4 ERR_INVALID_ADDRESS\n1::2::3 ERR_INVALID_ADDRESS\nfe80::1 ERR_INVALID_ADDRESS\n{\"address\":\"::1\",\"port\":443,\"family\":\"ipv6\",\"flowlabel\":0} 6 true\n" },
  // ---- zlib params(): zlib's deflateParams on pako's deflate state ----
  { name: "zlib-params", files: { "t.js": "const z = require('zlib');\nconst text = Buffer.from(Array.from({ length: 3000 }, (_, i) => 'row ' + i + ' ' + 'xyz'.repeat(i % 5) + (i % 7 ? '' : ' ' + 'q'.repeat(i % 50))).join('\\n'));\nconst n = Math.ceil(text.length / 6), parts = [0, 1, 2, 3, 4, 5].map((i) => text.subarray(i * n, (i + 1) * n));\n// Each part, then params (or only the flush params makes, steps null): node 22's zlib (Chromium's) and pako\n// compress differently, so the bytes are compared within each.\nconst run = (make, steps, cb) => {\n  const d = make(), out = [];\n  d.on('data', (c) => out.push(c));\n  d.on('end', () => cb(Buffer.concat(out)));\n  let i = 0;\n  const next = () => {\n    if (i === parts.length) return d.end();\n    const p = parts[i], s = steps?.[i]; i++;\n    d.write(p, () => (s ? d.params(s[0], s[1], next) : d.flush(z.constants.Z_SYNC_FLUSH, next)));\n  };\n  next();\n};\nconst runs = [\n  ['deflate', () => z.createDeflate({ level: 9 }), [[0, 0], [9, 0], [1, 2], [6, 3], [2, 4], [4, 1]], z.inflateSync],\n  ['raw', () => z.createDeflateRaw(), [[1, 0], [1, 0], [3, 0], [9, 1], [0, 0], [6, 0]], z.inflateRawSync],\n  ['gzip', () => z.createGzip({ level: 1 }), [[9, 0], [0, 0], [5, 3], [1, 0], [8, 2], [7, 4]], z.gunzipSync],\n];\n(function go(r) {\n  if (r === runs.length) {\n    // Stored, Huffman-only and RLE blocks are the same in both: these bytes are node's.\n    run(() => z.createDeflate({ level: 0 }), [[6, 2], [1, 3], [0, 0], [9, 3], [0, 2], [3, 2]], (b) => console.log('exact', b.length, require('crypto').createHash('sha1').update(b).digest('hex').slice(0, 16), z.inflateSync(b).equals(text)));\n    try { z.createDeflate().params(10, 0); } catch (e) { console.log('range', e.code); }\n    return z.createDeflate().params(-1, 0, () => console.log('same params ok'));\n  }\n  const [name, make, steps, inflate] = runs[r];\n  run(make, steps, (b) => run(make, null, (flushed) => {\n    // level 0 stores a part as it is; gzip's params change nothing (node_zlib.cc: deflate and deflate-raw only).\n    console.log(name, inflate(b).equals(text), b.equals(flushed), b.length > n);\n    go(r + 1);\n  }));\n})(0);\n" }, args: ["t.js"], stdout: "deflate true false true\nraw true false true\ngzip true true true\nrange ERR_OUT_OF_RANGE\nsame params ok\nexact 41423 d0f47d42d5d349bf true\n" },
  // ---- CPUs: the controller's boot cpus (the SDK's: the device's cores within its limits; the harness sends 3) ----
  { name: "os-cpus", hostOnly: true, files: { "t.js": "const os = require('os'); const { Worker } = require('worker_threads'); const { execFileSync } = require('child_process');\nconsole.log(os.cpus().length, os.availableParallelism(), navigator.hardwareConcurrency);\nconsole.log('child', execFileSync(process.execPath, ['-p', 'require(\"os\").availableParallelism()'], { encoding: 'utf8' }).trim());\nnew Worker(\"const os = require('os'); require('worker_threads').parentPort.postMessage([os.cpus().length, navigator.hardwareConcurrency])\", { eval: true }).on('message', (m) => console.log('thread', m.join(' ')));\n" }, args: ["t.js"], stdout: "3 3 3\nchild 3\nthread 3 3\n" },
  // ---- vm.SourceTextModule / SyntheticModule: ModuleWrap is not host mode's, a fallback (vitest --pool vmThreads) ----
  { name: "vm-source-text-module", hostOnly: true, args: ["--experimental-vm-modules", "-e", "const vm = require('vm'); new vm.SourceTextModule('export default 1')"], fallback: { rerun: true }, stdout: "" },
  { name: "vm-synthetic-module", hostOnly: true, args: ["--experimental-vm-modules", "-e", "const vm = require('vm'); new vm.SyntheticModule(['x'], function () { this.setExport('x', 1) })"], fallback: { rerun: true }, stdout: "" },
  // ---- node options of a child: the shim's allowlist; another option is the guest's (here: exit 127) ----
  { name: "child-node-options", hostOnly: true, files: { "a.js": "console.log('host', process.env.FROM_ENV_FILE)", ".env": "FROM_ENV_FILE=1\n" }, args: ["-e", "const { spawnSync } = require('child_process'); const run = (args, env) => spawnSync(process.execPath, args, { encoding: 'utf8', env: { ...process.env, ...env } }); for (const a of [['a.js'], ['--env-file=.env', 'a.js'], ['--no-warnings', '-r', './a.js', '-e', '0'], ['--watch', 'a.js'], ['--test'], ['--loader', 'x', 'a.js'], ['--experimental-vm-modules', 'a.js']]) { const r = run(a); console.log(a[0], r.status, r.stdout.trim()) } console.log('NODE_OPTIONS', run(['a.js'], { NODE_OPTIONS: '--inspect' }).status, run(['a.js'], { NODE_OPTIONS: '--max-old-space-size=4096' }).status)"], stdout: "a.js 0 host undefined\n--env-file=.env 0 host 1\n--no-warnings 0 host undefined\n--watch 127 \n--test 127 \n--loader 127 \n--experimental-vm-modules 127 \nNODE_OPTIONS 127 0\n" },
  // ---- asymmetric crypto: keys in JS (DER, PEM, JWK), signatures and key pairs by the browser's WebCrypto ----
  { name: "crypto-asymmetric", files: { "t.js": "const c = require('crypto'); const K = {\"rsa\":{\"publicKey\":\"-----BEGIN PUBLIC KEY-----\\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAsECk785LYPHTQvyUSLEG\\nHjGt6QK+ox/pSI7F1mn2R5qr016w00jy+PuRmiaAir09C7lXUDlNNlTwZU2HCDi/\\nANJRWJUhS4MZ3/m7mUZEcNTjoxb2z44f6dRLZOtmwd5w+W5ZqWXqj1RRNmQDmZO9\\nKdJj7bhpnLQhhCq2Tf0OXYqUAB6Ap6NgF7iAnh04mc392j7MBVUsHfxJ2uCocy9T\\n+z0ncAHQHGjT74xVWl9RqDr5Efv0EEHOPbjsM7LqbN8DhVOWmgAlpwOKRBwTx7kV\\n4lZr+Vv0YczOz0iPrRTPI1KziGZ/J+PUe+WdvnPZ0t1pIlMDPsbRaiXwSYBtSjJm\\ntwIDAQAB\\n-----END PUBLIC KEY-----\\n\",\"privateKey\":\"-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCwQKTvzktg8dNC\\n/JRIsQYeMa3pAr6jH+lIjsXWafZHmqvTXrDTSPL4+5GaJoCKvT0LuVdQOU02VPBl\\nTYcIOL8A0lFYlSFLgxnf+buZRkRw1OOjFvbPjh/p1Etk62bB3nD5blmpZeqPVFE2\\nZAOZk70p0mPtuGmctCGEKrZN/Q5dipQAHoCno2AXuICeHTiZzf3aPswFVSwd/Ena\\n4KhzL1P7PSdwAdAcaNPvjFVaX1GoOvkR+/QQQc49uOwzsups3wOFU5aaACWnA4pE\\nHBPHuRXiVmv5W/RhzM7PSI+tFM8jUrOIZn8n49R75Z2+c9nS3WkiUwM+xtFqJfBJ\\ngG1KMma3AgMBAAECggEAPc3dSG35hrwlzbaONNNGhu36wtuAh+kXv6a4/w/XGZLG\\nL+9jaCOLd/2XOAvKRVxIfMT4Nhxx09yDE7LU5/AmIh6eAccBjt4hA6Ypv3yhYUN1\\ns2nJEE0RKciUy4W0WcUrrnugm0MutiXl+IGntYHV8kVhXymsdxO/MP5dQQm8sNXj\\nSEt7J6BLkOYw5liqpQSpHVVZ1S1lezFkPajXQbBcsm5vsRqPYNSuBY/kj+z8UiNL\\nF3EesU3gpWVpQMdNyzi8S/kPTt8plnJy/IIs0r9aP79knciWd8Gqfz1+2jI7iDLW\\nz+ChAn3FMMHabWxEWKRRDONqfw8sW2DmjeUf1E3K6QKBgQDVvyLNeBJQYuDflwt6\\n2nLQryNQwDB05ywKHmar2DN3e2epQ8UBEfrv+mTOqa7xJBb+pbHL3fLcjcFdlJhC\\ne/6eOJwXM7sxdAdbp/KKC6Qoj9VM8fpGJwWdOfEkeaUgkVWyE9uVptzvyWzyMku3\\nK2+UzFOdxWdKjXafPrFNFEqINQKBgQDTGBTCVaMMut8d+ZWDFvRx+l3CsQoVqRiv\\naRhtPlb31pw4/VkWQIipIGNmefQuZcc3RUmWX7q+L49OHvKRuP6FzBg1d2tNdEve\\nxc/CjxCECltgRY+NAeLwj/YL0M4SMsjqp9MZJZs7eBOv7vUm3aY+dgH81Y6tHtzP\\nxN3sHepIuwKBgALwRsU2YmISie7o/7JnsG5oCf9BNSlWSEe3VUgFh+ebnbg5A0tZ\\neO61rY8dzBbqnRpRItmfqogXttHXiiRX2g9IzfSPtIIgiz1aWL5HHLGmEJOnO/6c\\n6LnZoxQSTA/fj6MMHNe43I67YTEPOfVBtp4AFSI1JY9j1H6p+PwLTF8FAoGBAJzk\\nKAGr7mx2s3+u0Y3F0Naps2gRdyJUNJGitdHz5GV9r0y4F69vNWMmPFqcx3x4jtEo\\ngSHvcncKGCOC4tyltx4wa8nJQQonJoCjWuAKvsa0f+eUq7WsskQDa2aqwY5LCoNF\\nSqNFDRPtEgzPuIszb+y6fo2xF8LZzlnpwttL/KYjAoGAMVu+jnh5uzs28rmEq5gp\\nFAgyumWFzG3GgYqQPYZuxKLrCev7R0A9Wh1sBLLWBmQSiA0J/Rxgj1zrI367pelb\\nONUqpYkamAq4SzRocvbzguMiyQ4843xIX9DLHHJaSE2Hq6VULQImArckZLWrivdd\\nBAT3X7cVQpOEU+l5VeS0zS4=\\n-----END PRIVATE KEY-----\\n\"},\"rsa1\":\"-----BEGIN RSA PRIVATE KEY-----\\nMIIEowIBAAKCAQEAsECk785LYPHTQvyUSLEGHjGt6QK+ox/pSI7F1mn2R5qr016w\\n00jy+PuRmiaAir09C7lXUDlNNlTwZU2HCDi/ANJRWJUhS4MZ3/m7mUZEcNTjoxb2\\nz44f6dRLZOtmwd5w+W5ZqWXqj1RRNmQDmZO9KdJj7bhpnLQhhCq2Tf0OXYqUAB6A\\np6NgF7iAnh04mc392j7MBVUsHfxJ2uCocy9T+z0ncAHQHGjT74xVWl9RqDr5Efv0\\nEEHOPbjsM7LqbN8DhVOWmgAlpwOKRBwTx7kV4lZr+Vv0YczOz0iPrRTPI1KziGZ/\\nJ+PUe+WdvnPZ0t1pIlMDPsbRaiXwSYBtSjJmtwIDAQABAoIBAD3N3Uht+Ya8Jc22\\njjTTRobt+sLbgIfpF7+muP8P1xmSxi/vY2gji3f9lzgLykVcSHzE+DYccdPcgxOy\\n1OfwJiIengHHAY7eIQOmKb98oWFDdbNpyRBNESnIlMuFtFnFK657oJtDLrYl5fiB\\np7WB1fJFYV8prHcTvzD+XUEJvLDV40hLeyegS5DmMOZYqqUEqR1VWdUtZXsxZD2o\\n10GwXLJub7Eaj2DUrgWP5I/s/FIjSxdxHrFN4KVlaUDHTcs4vEv5D07fKZZycvyC\\nLNK/Wj+/ZJ3IlnfBqn89ftoyO4gy1s/goQJ9xTDB2m1sRFikUQzjan8PLFtg5o3l\\nH9RNyukCgYEA1b8izXgSUGLg35cLetpy0K8jUMAwdOcsCh5mq9gzd3tnqUPFARH6\\n7/pkzqmu8SQW/qWxy93y3I3BXZSYQnv+njicFzO7MXQHW6fyigukKI/VTPH6RicF\\nnTnxJHmlIJFVshPblabc78ls8jJLtytvlMxTncVnSo12nz6xTRRKiDUCgYEA0xgU\\nwlWjDLrfHfmVgxb0cfpdwrEKFakYr2kYbT5W99acOP1ZFkCIqSBjZnn0LmXHN0VJ\\nll+6vi+PTh7ykbj+hcwYNXdrTXRL3sXPwo8QhApbYEWPjQHi8I/2C9DOEjLI6qfT\\nGSWbO3gTr+71Jt2mPnYB/NWOrR7cz8Td7B3qSLsCgYAC8EbFNmJiEonu6P+yZ7Bu\\naAn/QTUpVkhHt1VIBYfnm524OQNLWXjuta2PHcwW6p0aUSLZn6qIF7bR14okV9oP\\nSM30j7SCIIs9Wli+RxyxphCTpzv+nOi52aMUEkwP34+jDBzXuNyOu2ExDzn1Qbae\\nABUiNSWPY9R+qfj8C0xfBQKBgQCc5CgBq+5sdrN/rtGNxdDWqbNoEXciVDSRorXR\\n8+Rlfa9MuBevbzVjJjxanMd8eI7RKIEh73J3ChgjguLcpbceMGvJyUEKJyaAo1rg\\nCr7GtH/nlKu1rLJEA2tmqsGOSwqDRUqjRQ0T7RIMz7iLM2/sun6NsRfC2c5Z6cLb\\nS/ymIwKBgDFbvo54ebs7NvK5hKuYKRQIMrplhcxtxoGKkD2GbsSi6wnr+0dAPVod\\nbASy1gZkEogNCf0cYI9c6yN+u6XpWzjVKqWJGpgKuEs0aHL284LjIskOPON8SF/Q\\nyxxyWkhNh6ulVC0CJgK3JGS1q4r3XQQE91+3FUKThFPpeVXktM0u\\n-----END RSA PRIVATE KEY-----\\n\",\"ec\":{\"publicKey\":\"-----BEGIN PUBLIC KEY-----\\nMFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAErMVJPkIASze2DKJilsQH68bTsFX1\\n5/uKXmLf3ky8/mFGWKGf4Vm11kxaK1FtEmqhnIJjm3b7mhZ1rAMBaPWkww==\\n-----END PUBLIC KEY-----\\n\",\"privateKey\":\"-----BEGIN EC PRIVATE KEY-----\\nMHcCAQEEIF1hjRmqDn9fonzm+93wUFMlo9/o/S7du120bDw8ImX0oAoGCCqGSM49\\nAwEHoUQDQgAErMVJPkIASze2DKJilsQH68bTsFX15/uKXmLf3ky8/mFGWKGf4Vm1\\n1kxaK1FtEmqhnIJjm3b7mhZ1rAMBaPWkww==\\n-----END EC PRIVATE KEY-----\\n\"},\"ed\":{\"publicKey\":\"-----BEGIN PUBLIC KEY-----\\nMCowBQYDK2VwAyEARqR0C4KitO3HvOHQyIXC72WGfN0HpbsR0CqM0E6iGNA=\\n-----END PUBLIC KEY-----\\n\",\"privateKey\":\"-----BEGIN PRIVATE KEY-----\\nMC4CAQAwBQYDK2VwBCIEIIncbkhPo2a1f8U3NX82JUFaDm7sz7QGg/wciwUgIGUr\\n-----END PRIVATE KEY-----\\n\"}}; const out = []; const h = (b) => Buffer.from(b).toString('hex');\nconst msg = Buffer.from('header.payload');\n// RS256 (jsonwebtoken / jwa): createSign with a PEM, deterministic\nconst rs = c.createSign('RSA-SHA256').update(msg).sign(K.rsa.privateKey, 'base64'); out.push('RS256 ' + rs.slice(0, 32) + ' ' + c.createVerify('RSA-SHA256').update(msg).verify(K.rsa.publicKey, rs, 'base64') + ' ' + c.createVerify('RSA-SHA256').update('x').verify(K.rsa.publicKey, rs, 'base64'));\nout.push('RS512 pkcs1 ' + c.createSign('sha512').update(msg).sign(K.rsa1, 'hex').slice(0, 32));\n// PS256: random salt, so verify\nconst ps = c.createSign('RSA-SHA256').update(msg).sign({ key: K.rsa.privateKey, padding: c.constants.RSA_PKCS1_PSS_PADDING, saltLength: c.constants.RSA_PSS_SALTLEN_DIGEST });\nout.push('PS256 ' + ps.length + ' ' + c.createVerify('RSA-SHA256').update(msg).verify({ key: K.rsa.publicKey, padding: c.constants.RSA_PKCS1_PSS_PADDING, saltLength: c.constants.RSA_PSS_SALTLEN_DIGEST }, ps) + ' ' + c.verify('sha256', msg, { key: K.rsa.publicKey, padding: c.constants.RSA_PKCS1_PSS_PADDING }, ps));\n// ES256 DER and P1363\nconst es = c.createSign('SHA256').update(msg).sign(K.ec.privateKey); const es2 = c.sign('sha256', msg, { key: K.ec.privateKey, dsaEncoding: 'ieee-p1363' });\nout.push('ES256 ' + (es[0] === 0x30) + ' ' + es2.length + ' ' + c.createVerify('SHA256').update(msg).verify(K.ec.publicKey, es) + ' ' + c.verify('sha256', msg, { key: K.ec.publicKey, dsaEncoding: 'ieee-p1363' }, es2) + ' ' + c.verify('sha256', Buffer.from('y'), K.ec.publicKey, es));\n// EdDSA: deterministic\nconst ed = c.sign(null, msg, K.ed.privateKey); out.push('Ed25519 ' + h(ed).slice(0, 32) + ' ' + c.verify(null, msg, K.ed.publicKey, ed));\n// KeyObjects\nconst rk = c.createPrivateKey(K.rsa.privateKey), rp = c.createPublicKey(K.rsa.privateKey), ek = c.createPrivateKey(K.ec.privateKey), edk = c.createPrivateKey(K.ed.privateKey);\nout.push([rk.type, rk.asymmetricKeyType, rk.asymmetricKeyDetails.modulusLength, rk.asymmetricKeyDetails.publicExponent, rp.type, rp.export({ type: 'spki', format: 'pem' }) === K.rsa.publicKey, ek.asymmetricKeyType, JSON.stringify(ek.asymmetricKeyDetails), edk.asymmetricKeyType, c.createPublicKey(edk).export({ type: 'spki', format: 'pem' }) === K.ed.publicKey].join(' '));\nout.push('ec pub ' + (c.createPublicKey(K.ec.privateKey).export({ type: 'spki', format: 'pem' }) === K.ec.publicKey) + ' pkcs8 ' + ek.export({ type: 'pkcs8', format: 'der' }).length + ' sec1 ' + (ek.export({ type: 'sec1', format: 'pem' }) === K.ec.privateKey) + ' pkcs1 ' + (rk.export({ type: 'pkcs1', format: 'pem' }) === K.rsa1));\nconst jr = rk.export({ format: 'jwk' }), je = ek.export({ format: 'jwk' }), jd = edk.export({ format: 'jwk' });\nout.push('jwk ' + Object.keys(jr).join() + ' ' + je.crv + ' ' + je.x.length + ' ' + jd.crv + ' ' + jd.x.length + ' ' + c.createPrivateKey({ key: jr, format: 'jwk' }).equals(rk) + ' ' + c.createPrivateKey({ key: je, format: 'jwk' }).equals(ek) + ' ' + c.createPublicKey({ key: jd, format: 'jwk' }).equals(c.createPublicKey(edk)));\nout.push('rp.equals ' + rp.equals(c.createPublicKey(K.rsa.publicKey)) + ' ' + rp.equals(c.createPublicKey(K.ec.publicKey)));\n// generateKeyPairSync\nconst g1 = c.generateKeyPairSync('rsa', { modulusLength: 2048 }); const g2 = c.generateKeyPairSync('ec', { namedCurve: 'prime256v1', publicKeyEncoding: { type: 'spki', format: 'der' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }); const g3 = c.generateKeyPairSync('ed25519');\nout.push('gen ' + g1.privateKey.asymmetricKeyDetails.modulusLength + ' ' + g1.publicKey.type + ' ' + Buffer.isBuffer(g2.publicKey) + ' ' + g2.privateKey.startsWith('-----BEGIN PRIVATE KEY-----') + ' ' + g3.privateKey.asymmetricKeyType + ' ' + c.verify(null, msg, g3.publicKey, c.sign(null, msg, g3.privateKey)));\n// OAEP\nconst ct = c.publicEncrypt(K.rsa.publicKey, Buffer.from('secret')); out.push('oaep ' + ct.length + ' ' + c.privateDecrypt(K.rsa.privateKey, ct) + ' ' + c.privateDecrypt({ key: K.rsa.privateKey, oaepHash: 'sha256' }, c.publicEncrypt({ key: rp, oaepHash: 'sha256' }, Buffer.from('s256'))));\n// X25519 / ECDH\nconst a = c.generateKeyPairSync('x25519'), bb = c.generateKeyPairSync('x25519'); out.push('x25519 ' + c.diffieHellman({ privateKey: a.privateKey, publicKey: bb.publicKey }).equals(c.diffieHellman({ privateKey: bb.privateKey, publicKey: a.publicKey })));\nconst e1 = c.generateKeyPairSync('ec', { namedCurve: 'P-384' }), e2 = c.generateKeyPairSync('ec', { namedCurve: 'P-384' }); out.push('ecdh ' + c.diffieHellman({ privateKey: e1.privateKey, publicKey: e2.publicKey }).length);\nc.generateKeyPair('ec', { namedCurve: 'P-256' }, (err, pub, priv) => { out.push('async gen ' + err + ' ' + priv.asymmetricKeyType); c.sign('sha256', msg, priv, (err2, sig) => { out.push('async sign ' + err2 + ' ' + c.verify('sha256', msg, pub, sig)); subtle(); }); });\nconst subtle = async () => {\n  const s = c.webcrypto.subtle, data = new TextEncoder().encode('data');\n  for (const [alg, usages] of [[{ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, ['sign', 'verify']], [{ name: 'RSA-PSS', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-384' }, ['sign', 'verify']], [{ name: 'ECDSA', namedCurve: 'P-256' }, ['sign', 'verify']], [{ name: 'Ed25519' }, ['sign', 'verify']]]) {\n    const kp = await s.generateKey(alg, true, usages); const sa = alg.name === 'ECDSA' ? { name: 'ECDSA', hash: 'SHA-256' } : alg.name === 'RSA-PSS' ? { name: 'RSA-PSS', saltLength: 32 } : alg;\n    const sig = await s.sign(sa, kp.privateKey, data); const jwk = await s.exportKey('jwk', kp.publicKey); const spki = await s.exportKey('spki', kp.publicKey); const pk8 = await s.exportKey('pkcs8', kp.privateKey);\n    const back = await s.importKey('jwk', jwk, alg.name === 'ECDSA' ? { name: 'ECDSA', namedCurve: 'P-256' } : alg.name === 'Ed25519' ? alg : { name: alg.name, hash: alg.hash }, true, ['verify']);\n    out.push('subtle ' + alg.name + ' ' + sig.byteLength + ' ' + await s.verify(sa, back, sig, data) + ' ' + jwk.kty + ' ' + (spki.byteLength > 0) + ' ' + (pk8.byteLength > 0));\n  }\n  const ok = await s.generateKey({ name: 'RSA-OAEP', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['encrypt', 'decrypt']);\n  out.push('subtle oaep ' + new TextDecoder().decode(await s.decrypt({ name: 'RSA-OAEP', label: new Uint8Array([1]) }, ok.privateKey, await s.encrypt({ name: 'RSA-OAEP', label: new Uint8Array([1]) }, ok.publicKey, data))));\n  const da = await s.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']), db = await s.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);\n  out.push('subtle ecdh ' + (await s.deriveBits({ name: 'ECDH', public: db.publicKey }, da.privateKey, 256)).byteLength);\n  const ak = await s.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']); const iv = new Uint8Array(12);\n  const enc = await s.encrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array([9]) }, ak, data); out.push('subtle gcm ' + enc.byteLength + ' ' + new TextDecoder().decode(await s.decrypt({ name: 'AES-GCM', iv, additionalData: new Uint8Array([9]) }, ak, enc)));\n  const raw = new Uint8Array(16).fill(7), kek = await s.importKey('raw', raw, 'AES-KW', false, ['wrapKey', 'unwrapKey']); const wrapped = await s.wrapKey('raw', ak, kek, 'AES-KW');\n  const un = await s.unwrapKey('raw', wrapped, kek, 'AES-KW', 'AES-GCM', true, ['encrypt']); out.push('subtle kw ' + wrapped.byteLength + ' ' + h(await s.exportKey('raw', un)) === h(await s.exportKey('raw', ak)));\n  const fixed = await s.importKey('raw', new Uint8Array(16).fill(1), 'AES-KW', false, ['wrapKey']); out.push('kw vector ' + h(await s.wrapKey('raw', await s.importKey('raw', new Uint8Array(16).fill(2), 'AES-GCM', true, ['encrypt']), fixed, 'AES-KW')));\n  console.log(out.join('\\n'));\n};" }, args: ["t.js"], stdout: "RS256 TrCyGi86XgkhxWSbZyQaR+x+HgQ4qgF/ true false\nRS512 pkcs1 159ad10ff284554c2eea3fd7acc923ef\nPS256 256 true true\nES256 true 64 true true false\nEd25519 ec69dfb1949d473df8e5b2f8628aa8af true\nprivate rsa 2048 65537 public true ec {\"namedCurve\":\"prime256v1\"} ed25519 true\nec pub true pkcs8 138 sec1 true pkcs1 true\njwk kty,n,e,d,p,q,dp,dq,qi P-256 43 Ed25519 43 true true true\nrp.equals true false\ngen 2048 public true true ed25519 true\noaep 256 secret s256\nx25519 true\necdh 48\nasync gen null ec\nasync sign null true\nsubtle RSASSA-PKCS1-v1_5 256 true RSA true true\nsubtle RSA-PSS 256 true RSA true true\nsubtle ECDSA 64 true EC true true\nsubtle Ed25519 64 true OKP true true\nsubtle oaep data\nsubtle ecdh 32\nsubtle gcm 20 data\nfalse\nkw vector 2152937994459ab9fb05db73e66f546291eb5389bc8aa7cc\n" },
  // ---- an O_EXCL open of a file that is there is EEXIST, and leaves it as it was ----
  { name: "fs-open-excl", files: {"t.js":"const fs = require('fs'), { O_CREAT, O_EXCL, O_TRUNC, O_RDWR, O_WRONLY } = fs.constants;\nconst show = (f) => JSON.stringify(fs.readFileSync(f, 'utf8'));\nfs.writeFileSync('keep', 'data');\ntry { fs.openSync('keep', 'wx'); } catch (e) { console.log('wx', e.code, show('keep')); }\ntry { fs.openSync('keep', O_CREAT | O_EXCL | O_TRUNC | O_RDWR); } catch (e) { console.log('flags', e.code, show('keep')); }\ntry { fs.writeFileSync('keep', 'x', { flag: 'wx' }); } catch (e) { console.log('writeFileSync wx', e.code, show('keep')); }\nfs.closeSync(fs.openSync('fresh', 'wx')); console.log('fresh', fs.statSync('fresh').size);\nfs.open('keep', 'wx', (e) => {\n  console.log('open wx', e.code, show('keep'));\n  fs.promises.open('keep', O_CREAT | O_EXCL | O_TRUNC | O_WRONLY).catch((e) => console.log('promises', e.code, show('keep')))\n    .then(() => { fs.closeSync(fs.openSync('keep', 'w')); console.log('w', show('keep')); });\n});\n"}, args: ["t.js"], stdout: "wx EEXIST \"data\"\nflags EEXIST \"data\"\nwriteFileSync wx EEXIST \"data\"\nfresh 0\nopen wx EEXIST \"data\"\npromises EEXIST \"data\"\nw \"\"\n" },
  // ---- web streams that end ----
  { name: "webstream-end", files: {"t.js":"const { Readable } = require('stream');\n(async () => {\n  // A ReadableStream that ends: the reader is released at the end (web streams' lazyReadableReleasedError).\n  let k = 0;\n  const rs = new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 2)); if (++k > 3) return c.close(); c.enqueue(new Uint8Array(k)); } }, { highWaterMark: 0 });\n  let n = 0;\n  for await (const c of rs) n += c.length;\n  console.log('for await', n);\n  const r2 = new ReadableStream({ start(c) { c.enqueue('a'); c.close(); } }), rd = r2.getReader();\n  console.log(JSON.stringify(await rd.read()));\n  rd.releaseLock();\n  try { await rd.read(); } catch (e) { console.log(e.name, e.code, e.message); }\n  // undici's way (fetch's body): a node Readable as a web stream, read to its end.\n  let s = '';\n  for await (const c of Readable.toWeb(Readable.from([Buffer.from('xy'), Buffer.from('z')]))) s += Buffer.from(c).toString();\n  console.log('toWeb', s);\n  const res = new Response(new ReadableStream({ async pull(c) { await null; c.enqueue(new TextEncoder().encode('body')); c.close(); } }));\n  let b = '';\n  for await (const c of res.body) b += new TextDecoder().decode(c);\n  console.log('response', b);\n  // The other ways to read a body.\n  const stream = (s) => new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 1)); c.enqueue(new TextEncoder().encode(s)); c.close(); } });\n  console.log('text', await new Response(stream('a stream')).text(), await new Response('a string').text());\n  console.log('json', JSON.stringify(await new Response(stream('{\"ok\":true}')).json()));\n  console.log('arrayBuffer', (await new Response(stream('12345')).arrayBuffer()).byteLength);\n})();\n"}, args: ["t.js"], stdout: "for await 6\n{\"value\":\"a\",\"done\":false}\nTypeError ERR_INVALID_STATE Invalid state: The reader is not attached to a stream\ntoWeb xyz\nresponse body\ntext a stream a string\njson {\"ok\":true}\narrayBuffer 5\n" },
  // ---- a stack read while one is formatted: V8's format, not Error.prepareStackTrace again ----
  { name: "stack-nested", files: {"t.js":"function named() { return new Error('x'); }\nError.prepareStackTrace = (err) => 'outer, inner: ' + new Error('inner').stack.split('\\n')[0] + ' ' + /^    at /.test(new Error('inner').stack.split('\\n')[1]);\nconsole.log(named().stack);\nError.prepareStackTrace = (err, sites) => { const o = {}; Error.captureStackTrace(o); return 'captured: ' + typeof o.stack + ' ' + sites.length; };\nconsole.log(named().stack.replace(/\\d+$/, 'n'));\nError.prepareStackTrace = undefined;\nconsole.log(named().stack.split('\\n')[0]);\n"}, args: ["t.js"], stdout: "outer, inner: Error: inner true\ncaptured: string n\nError: x\n" },
  { name: "coverage-cjs", files: {"main.js":"const { Session } = require(\"inspector\");\nconst s = new Session();\ns.connect();\nconst post = (m, p) => new Promise((res, rej) => s.post(m, p, (e, r) => (e ? rej(e) : res(r))));\n(async () => {\n  console.log(await post(\"Profiler.enable\"), (await post(\"Profiler.startPreciseCoverage\", { callCount: true, detailed: true })).timestamp > 0);\n  const lib = require(\"./lib.js\");\n  console.log(JSON.stringify(lib.run()));\n  const take = async () => (await post(\"Profiler.takePreciseCoverage\")).result.filter((x) => x.url.endsWith(\"/lib.js\"));\n  const [r] = await take();\n  console.log(r.url === require(\"url\").pathToFileURL(__dirname + \"/lib.js\").href, typeof r.scriptId);\n  for (const f of r.functions) console.log(f.functionName, f.isBlockCoverage, f.ranges.map((x) => x.startOffset + \"-\" + x.endOffset + \":\" + x.count).join(\" \"));\n  lib.run();\n  const [r2] = await take();\n  console.log(r2.functions.map((f) => f.ranges[0].count).join(\",\"));\n  console.log(JSON.stringify(await take()));\n  await post(\"Profiler.stopPreciseCoverage\");\n  try { await post(\"Profiler.takePreciseCoverage\"); } catch (e) { console.log(e.code, e.message); }\n  await post(\"Profiler.disable\");\n  s.disconnect();\n})();\n","lib.js":"class Box {\n  size = 0;\n  static made = 0;\n  constructor(v) { this.v = v ?? 1; Box.made++; }\n  grow(n) {\n    for (let i = 0; i < n; i++) {\n      if (i % 2) continue;\n      this.size += this.v || 1;\n    }\n    return this.size > 3 ? \"big\" : \"small\";\n  }\n  never() { return 0; }\n}\nfunction parse(s) {\n  try {\n    return JSON.parse(s);\n  } catch {\n    return null;\n  } finally {\n    parse.calls = (parse.calls || 0) + 1;\n  }\n}\nfunction pick(o, k) {\n  if (!o) return undefined;\n  switch (typeof o[k]) {\n    case \"number\": return o[k] * 2;\n    case \"string\": return o[k].toUpperCase();\n    default: return o?.[k]?.x;\n  }\n}\nexports.run = () => {\n  const b = new Box();\n  const r = [b.grow(3), b.grow(5), new Box(2).grow(0)];\n  r.push(parse(\"[1]\"), parse(\"{\"), pick(null, \"a\"), pick({ a: 1 }, \"a\"), pick({ a: \"s\" }, \"a\"), pick({ a: {} }, \"a\"));\n  return r;\n};\n"}, args: ["main.js"], stdout: "{} true\n[\"small\",\"big\",\"small\",[1],null,null,2,\"S\",null]\ntrue string\n true 0-852:1\n<instance_members_initializer> true 10-277:2\n<static_initializer> true 10-277:1\nBox true 45-92:2 73-77:1\ngrow true 95-251:3 137-203:8 156-165:3 165-192:5 192-196:0 229-236:1 237-246:2\nnever false 254-275:0\nparse true 278-422:2 336-364:1 364-365:0 406-410:1\npick true 423-616:4 455-472:1 472-502:3 502-533:1 538-579:1 584-610:1\nexports.run true 631-850:1\n2,0,2,3,2,4,1\n[]\nERR_INSPECTOR_COMMAND Inspector error -32000: Precise coverage has not been started.\n" },
  { name: "coverage-esm", files: {"main.mjs":"import { Session } from \"node:inspector/promises\";\nconst plain = await import(\"./lib.mjs?plain\");\nconst s = new Session();\ns.connect();\nawait s.post(\"Profiler.enable\");\nawait s.post(\"Profiler.startPreciseCoverage\", { callCount: true, detailed: true });\nconst m = await import(\"./lib.mjs?cov\");\nnew m.Store().set(\"a\", 1).get(\"b\");\nconst { result } = await s.post(\"Profiler.takePreciseCoverage\");\nconst r = result.find((x) => x.url.endsWith(\"/lib.mjs?cov\"));\nfor (const f of r.functions) console.log(f.functionName, f.isBlockCoverage, f.ranges.map((x) => x.startOffset + \"-\" + x.endOffset + \":\" + x.count).join(\" \"));\nconsole.log(result.some((x) => x.url.includes(\"?plain\")), m.default() === plain.default(), m.Store.toString() === plain.Store.toString());\n// the instrumented module's stack positions are the file's, as the plain one's\nconst at = (f) => { try { f(); } catch (e) { return /lib\\.mjs\\?\\w+:(\\d+:\\d+)/.exec(e.stack)[1]; } };\nconst sites = (f) => { const p = Error.prepareStackTrace; Error.prepareStackTrace = (e, s) => s; try { f(); } catch (e) { const c = e.stack[0]; return c.getLineNumber() + \":\" + c.getColumnNumber(); } finally { Error.prepareStackTrace = p; } };\nconsole.log(at(m.fail) === at(plain.fail), sites(m.fail) === sites(plain.fail), at(() => m.bad({})) === at(() => plain.bad({})));\nawait s.post(\"Profiler.stopPreciseCoverage\");\ns.disconnect();\n","lib.mjs":"import { sep } from \"node:path\";\nexport const items = [];\nexport function add(x, y = x > 1 ? 2 : 3) {\n  items.push(x ?? y);\n  return items.length > 2 ? sep : x && y;\n}\nexport class Store {\n  #map = new Map();\n  set(k, v) { this.#map.set(k, v); return this; }\n  get(k) { return this.#map.get(k) ?? null; }\n}\nexport const fail = () => { throw new Error(\"boom\"); };\nexport function bad(o) { if (o) throw o.deep ?? new RangeError(\"deep\"); }\nadd(1);\nconst n = await Promise.resolve(add(2));\nif (n) {\n  add(3);\n} else {\n  add(4);\n}\nfor await (const v of [1, 2]) items.push(v);\nexport default function named() { return add.toString(); }\n"}, args: ["main.mjs"], stdout: " true 0-630:1 506-525:0 556-570:2\nadd true 65-167:3 91-94:2 95-98:1 117-121:0 150-155:1 156-164:2\n<instance_members_initializer> true 187-306:1\nset true 211-258:1\nget true 261-304:1\nfail false 327-361:0\nbad false 370-436:0\nnamed false 586-629:0\nfalse true true\ntrue true true\n" },
  { name: "coverage-vm", files: {"main.js":"const vm = require(\"vm\"), path = require(\"path\");\nconst { Session } = require(\"inspector\");\nconst s = new Session();\ns.connect();\nconst post = (m, p) => new Promise((res, rej) => s.post(m, p, (e, r) => (e ? rej(e) : res(r))));\nconst head = \"'use strict';async (__vite_ssr_exports__,__vite_ssr_import_meta__,__vite_ssr_import__,__vite_ssr_dynamic_import__,__vite_ssr_exportAll__,__vite_ssr_exportName__,__filename,__dirname,module,exports,require)=>{{\";\nconst code = [\n  \"const __vite_ssr_import_0__ = await __vite_ssr_import__(\\\"/src/util.ts\\\", {importedNames:[\\\"clamp\\\"]});\",\n  \"function sum(a, b = 0) {\",\n  \"  if (typeof a !== \\\"number\\\") throw new TypeError(\\\"a\\\");\",\n  \"  return __vite_ssr_import_0__.clamp(a + b);\",\n  \"}\",\n  \"Object.defineProperty(__vite_ssr_exports__, \\\"sum\\\", { enumerable: true, configurable: true, get(){ return sum }});\",\n  \"const avg = (xs) => xs.length ? xs.reduce((a, b) => sum(a, b), 0) / xs.length : NaN;\",\n  \"Object.defineProperty(__vite_ssr_exports__, \\\"avg\\\", { enumerable: true, configurable: true, get(){ return avg }});\",\n].join(\"\\n\");\nconst run = async (file) => {\n  const fn = vm.runInThisContext(head + code + \"\\n}}\", { filename: file, lineOffset: 0, columnOffset: -head.length });\n  const exp = {};\n  await fn(exp, {}, async () => ({ clamp: (x) => Math.min(x, 10) }), null, null, null, file, path.dirname(file), { exports: exp }, exp, require);\n  return exp;\n};\n// JavaScriptCore has no locations for eval code: none for both there\nconst at = (f) => { try { f(); } catch (e) { return (/sum\\.ts:(\\d+:\\d+)/.exec(e.stack) ?? [])[1] ?? \"none\"; } };\n(async () => {\n  const plain = await run(path.join(__dirname, \"node_modules/x/sum.ts\"));\n  await post(\"Profiler.enable\");\n  await post(\"Profiler.startPreciseCoverage\", { callCount: true, detailed: true });\n  const m = await run(path.join(__dirname, \"src/sum.ts\"));\n  console.log(m.sum(3), m.sum(4, 9), m.avg([]), m.avg([1, 2, 3]));\n  const f = vm.compileFunction(\"if (x > 1) return x * 2;\\nreturn x || -1;\", [\"x\"], { filename: path.join(__dirname, \"src/fn.js\") });\n  console.log(f(0), f(5), f(5));\n  new vm.Script(\"globalThis.v = [1, 2].map((x) => x > 1 ? 'b' : 'a').join();\", { filename: path.join(__dirname, \"src/script.js\") }).runInThisContext();\n  const { result } = await post(\"Profiler.takePreciseCoverage\");\n  for (const r of result.filter((x) => x.url.includes(\"/src/\")).sort((a, b) => (a.url < b.url ? -1 : 1))) {\n    console.log(path.basename(r.url));\n    for (const fn of r.functions) console.log(\" \", fn.functionName, fn.isBlockCoverage, fn.ranges.map((x) => x.startOffset + \"-\" + x.endOffset + \":\" + x.count).join(\" \"));\n  }\n  console.log(result.some((x) => x.url.includes(\"node_modules\")), globalThis.v, m.sum.toString() === plain.sum.toString(), at(() => m.sum(\"x\")) === at(() => plain.sum(\"x\")));\n  await post(\"Profiler.stopPreciseCoverage\");\n  s.disconnect();\n})();\n"}, args: ["main.js"], stdout: "3 10 NaN 2\n-1 10 10\nfn.js\n   true 0-40:3 11-24:2 24-39:1\nscript.js\n   true 0-59:1\n   true 26-50:2 39-44:1 45-50:1\nsum.ts\n   true 0-751:1\n   true 13-751:1\n  sum true 309-435:5 363-388:0\n  get true 527-546:2\n  avg true 562-633:2 580-627:1 628-633:1\n   true 592-611:3\n  get true 726-745:2\nfalse a,b true true\n" },
  { name: "coverage-thread", files: {"main.js":"// Scripts compiled before coverage starts are not reported (V8 reports their functions compiled after).\nconst { Worker } = require(\"worker_threads\");\nconst { Session } = require(\"inspector\");\nconst s = new Session();\ns.connect();\ns.post(\"Profiler.enable\");\ns.post(\"Profiler.startPreciseCoverage\", { callCount: true, detailed: true });\nconst f = require(\"./lib.js\");\nf(5);\nnew Worker(__dirname + \"/w.js\").on(\"message\", (m) => {\n  console.log(\"thread:\", m.join(\"\\n\"));\n  s.post(\"Profiler.takePreciseCoverage\", (e, { result }) => {\n    console.log(\"main:\", result.filter((r) => r.url.endsWith(\"/lib.js\")).map((r) => r.url.slice(r.url.lastIndexOf(\"/\") + 1) + \" \" + r.functions.map((fn) => fn.functionName + \":\" + fn.ranges.map((x) => x.startOffset + \"-\" + x.endOffset + \":\" + x.count).join(\" \")).join(\" | \")).join(\"\\n\"));\n  });\n});\n","w.js":"const { Session } = require(\"inspector\");\nconst { parentPort } = require(\"worker_threads\");\nconst s = new Session();\ns.connect();\ns.post(\"Profiler.enable\");\ns.post(\"Profiler.startPreciseCoverage\", { callCount: true, detailed: true }, () => {\n  const f = require(\"./lib.js\");\n  f(0); f(1); f(2);\n  s.post(\"Profiler.takePreciseCoverage\", (e, { result }) => {\n    parentPort.postMessage(result.filter((r) => r.url.endsWith(\"/lib.js\")).map((r) => r.url.slice(r.url.lastIndexOf(\"/\") + 1) + \" \" + r.functions.map((fn) => fn.functionName + \":\" + fn.ranges.map((x) => x.startOffset + \"-\" + x.endOffset + \":\" + x.count).join(\" \")).join(\" | \")));\n  });\n});\n","lib.js":"function f(x) {\n  if (x) return x * 2;\n  return [1, 2].map((y) => y || x);\n}\nmodule.exports = f;\n"}, args: ["main.js"], stdout: "thread: lib.js :0-97:1 | f:0-76:3 25-38:2 38-75:1 | :59-72:2 68-72:0\nmain: lib.js :0-97:1 | f:0-76:1 38-75:0 | :59-72:0\n" },
  { name: "coverage-names", files: {"main.js":"const { Session } = require(\"inspector\");\nconst s = new Session();\ns.connect();\ns.post(\"Profiler.enable\");\ns.post(\"Profiler.startPreciseCoverage\", { callCount: true, detailed: true }, () => {\n  require(\"./names.js\");\n  s.post(\"Profiler.takePreciseCoverage\", (e, { result }) => {\n    const r = result.find((x) => x.url.endsWith(\"/names.js\"));\n    console.log(r.functions.map((f) => (f.functionName || \"-\") + (f.isBlockCoverage ? \"\" : \"*\") + \" \" + f.ranges[0].startOffset).join(\"\\n\"));\n  });\n});\n","names.js":"var a = { b: {}, c: {} }, d = {};\na.b.f1 = a.c.f2 = function () {};\na[d.k] = function () {};\na[\"str\"] = function () {};\na[0] = function () {};\na[`tpl`] = () => {};\nvar x = { p: { q: function () {} }, r: [function () {}], [\"c\" + 1]: function () {}, s() {}, get g() { return 1; }, set g(v) {}, [Symbol.iterator]: () => {} };\nfunction ret() { return function () {}; }\nfunction retObj() { return { m() {}, n: function () {} }; }\nfunction call(f) { if (typeof f === \"function\") f(); return f; }\ncall(function () {});\na.b.call = call;\na.b.call(function () {});\nfunction Foo(f) { this.handler = function () {}; this.f = f; }\nnew Foo(function () {});\nvar foo = new Foo(() => {});\nfoo.handler();\nFoo.prototype = { m: function () {}, n() {} };\nFoo.prototype.k = function () {};\nclass K { [d.x + \"y\"]() {} static [Symbol.for(\"s\")]() {} get [d.z]() { return 1; } }\nvar afterClass = function () {};\nfunction defaults(cb = function () {}, { e = () => {} } = {}, [g = function () {}] = []) { cb(); e(); g(); }\ndefaults();\nvar { h = function () {} } = {};\nvar [i = () => {}] = [];\nvar j; j ||= function () {};\nd.p ??= () => {};\nvar asy = async () => {};\na.m = async function () {};\na.gen = function* () {};\nvar cond = d.z ? function () {} : function () {};\nvar seq = (1, function () {});\nvar vv = ww = function () {};\nvar ww;\nif (a) a.cb = function () {};\n[1].forEach(function (e) { d.each = function () {}; });\nfunction outer() { var inner = { k: function () {} }; return inner; }\nvar od = Object.defineProperty({}, \"x\", { get: function () { return 1; }, configurable: true });\nfunction Ähm() { this.x = function () {}; }\nnew Ähm().x();\nvar tpl = `${(function () { return 1; })()}`;\nmodule.exports = function () {};\nexports.y = () => {};\nvar objCls = { C: class { constructor() {} m() {} } };\nvar arrCls = [class { constructor() {} }];\nnew objCls.C().m(); new arrCls[0]();\nfunction returnsArrow() { return () => () => {}; }\nreturnsArrow()()();\nvar lazyOuter = function () { return { deep: { fn: function () {} } }; };\nlazyOuter().deep.fn();\nfor (const f of [a.b.f1, a[undefined], a.str, a[0], a.tpl, x.p.q, x.r[0], x.c1, x.s, x[Symbol.iterator], ret(), retObj().m, retObj().n, Foo.prototype.m, Foo.prototype.n, Foo.prototype.k, afterClass, h, i, j, d.p, asy, a.m, cond, seq, vv, a.cb, d.each, outer().k, module.exports, exports.y]) { try { f(); } catch {} }\nx.g; x.g = 1; od.x; a.gen().next();\nnew K()[d.x + \"y\"](); K[Symbol.for(\"s\")](); new K()[d.z];\n"}, args: ["main.js"], stdout: "- 0\na.b.f1.a.c.f2 52\na.<computed> 77\na.str 104\na.<computed> 127\na.tpl 154\nq 182\nx.r 204\nx 232\ns 248\nget g 256\nset g 279\nx 311\nret 323\n- 347\nretObj 365\nm 394\nn 405\ncall 425\n- 495\n- 538\nFoo 555\nFoo.handler 588\n-* 626\n-* 661\nm 708\nn 724\nFoo.k 752\n- 778\n- 802\n- 825\nafterClass 870\ndefaults 886\ncb 909\ne 931\ng 953\nh 1017\ni 1049\nj 1078\nd.p 1102\nasy 1122\na.m 1144\na.gen 1174\ncond* 1208\ncond 1225\nseq 1255\nww 1286\na.cb 1324\n- 1352\nd.each 1376\nouter 1396\nk 1432\nget 1513\nÄhm 1563\nÄhm.x 1589\n- 1636\nmodule.exports 1685\nexports.y 1713\nC 1749\nm 1766\narrCls 1800\nreturnsArrow 1858\n- 1891\n- 1897\nlazyOuter 1945\nfn 1980\n" },
  { name: "coverage-env", files: {"a.js":"function f(x) { return x > 1 ? \"big\" : \"small\"; }\nf(2);\nconst mode = process.argv[2];\nif (mode === \"throw\") throw new Error(\"boom\");\nif (mode === \"take\") { require(\"v8\").takeCoverage(); f(0); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); }\nif (mode === \"stop\") require(\"v8\").stopCoverage();\nif (mode === \"exit\") { process.on(\"exit\", () => f(3)); process.exit(3); }\n","w.js":"const { Worker, isMainThread } = require(\"worker_threads\");\nfunction g(n) { return n ? g(n - 1) + 1 : 0; }\nif (isMainThread) { new Worker(__filename).on(\"exit\", () => g(1)); } else g(2);\n","check.js":"// NODE_V8_COVERAGE: each node process (and thread) writes coverage-<pid>-<ms>-<threadId>.json at its end\nconst { spawnSync } = require(\"child_process\");\nconst fs = require(\"fs\");\nconst show = (dir) => {\n  const id = (n) => n.split(/[-.]/).slice(2, 4).reverse().map(Number);\n  const names = (fs.existsSync(dir) ? fs.readdirSync(dir) : []).sort((a, b) => id(a)[0] - id(b)[0] || id(a)[1] - id(b)[1]);\n  const out = [names.length + \" file(s)\"];\n  for (const n of names) {\n    const m = /^coverage-(\\d+)-(\\d+)-(\\d+)\\.json$/.exec(n);\n    const j = JSON.parse(fs.readFileSync(dir + \"/\" + n, \"utf8\"));\n    out.push(\"  thread \" + (m ? m[3] : \"?\") + \" keys \" + Object.keys(j).join(\",\") + \" mode \" + (fs.statSync(dir + \"/\" + n).mode & 0o777).toString(8));\n    for (const s of j.result.filter((s) => s.url.startsWith(\"file:\")).sort((a, b) => (a.url < b.url ? -1 : 1))) {\n      out.push(\"    \" + s.url.slice(s.url.lastIndexOf(\"/\") + 1) + \" \" + s.functions.map((fn) => fn.functionName + \":\" + fn.ranges.map((x) => x.startOffset + \"-\" + x.endOffset + \":\" + x.count).join(\" \") + (fn.isBlockCoverage ? \"\" : \" (fn)\")).join(\" | \"));\n    }\n  }\n  return out.join(\"\\n\");\n};\nfor (const mode of [\"plain\", \"throw\", \"take\", \"stop\", \"exit\"]) {\n  const dir = __dirname + \"/cov/\" + mode;\n  const r = spawnSync(process.execPath, [\"a.js\", mode], { cwd: __dirname, env: { ...process.env, NODE_V8_COVERAGE: \"cov/\" + mode }, encoding: \"utf8\" });\n  console.log(mode + \": exit \" + r.status + (mode === \"throw\" ? \"\" : r.stderr ? \" stderr \" + JSON.stringify(r.stderr) : \"\") + \"\\n\" + show(dir));\n}\nconst w = spawnSync(process.execPath, [\"w.js\"], { cwd: __dirname, env: { ...process.env, NODE_V8_COVERAGE: __dirname + \"/cov/thread\" }, encoding: \"utf8\" });\nconsole.log(\"thread: exit \" + w.status + \"\\n\" + show(__dirname + \"/cov/thread\"));\nconsole.log(\"dir mode \" + (fs.statSync(__dirname + \"/cov/plain\").mode & 0o777).toString(8));\nconst n = spawnSync(process.execPath, [\"-e\", \"require('v8').takeCoverage(); require('v8').stopCoverage(); console.log('no NODE_V8_COVERAGE: nothing')\"], { cwd: __dirname, encoding: \"utf8\" });\nconsole.log(n.stdout.trim(), n.stderr);\n"}, args: ["check.js"], stdout: "plain: exit 0\n1 file(s)\n  thread 0 keys result,timestamp mode 600\n    a.js :0-384:1 108-132:0 154-258:0 280-309:0 331-383:0 | f:0-49:1 37-46:0 | :352-362:0 (fn)\nthrow: exit 1\n1 file(s)\n  thread 0 keys result,timestamp mode 600\n    a.js :0-384:1 132-383:0 | f:0-49:1 37-46:0 | :352-362:0 (fn)\ntake: exit 0\n2 file(s)\n  thread 0 keys result,timestamp mode 600\n    a.js :0-384:1 108-132:0 258-383:0 | f:0-49:1 37-46:0 | :352-362:0 (fn)\n  thread 0 keys result,timestamp mode 600\n    a.js :0-384:0 258-280:1 309-331:1 | f:0-49:1 29-36:0\nstop: exit 0 stderr \"Failed to get 'result' from coverage profile response:\\n{\\\"id\\\":4,\\\"error\\\":{\\\"code\\\":-32000,\\\"message\\\":\\\"Precise coverage has not been started.\\\"}}\\n\"\n0 file(s)\nexit: exit 3\n1 file(s)\n  thread 0 keys result,timestamp mode 600\n    a.js :0-384:1 108-132:0 154-258:0 280-309:0 | f:0-49:2 37-46:0 | :352-362:1\nthread: exit 0\n2 file(s)\n  thread 0 keys result,timestamp mode 600\n    w.js :0-187:1 175-186:0 | g:60-106:2 85-99:1 100-103:1 | :161-171:1\n  thread 1 keys result,timestamp mode 600\n    w.js :0-187:1 125-175:0 | g:60-106:3 85-99:2 100-103:1 | :161-171:0 (fn)\ndir mode 755\nno NODE_V8_COVERAGE: nothing \n" },
  { name: "coverage-env-sourcemap", files: {"lib.js":"exports.f = (x) => x * 2;\nexports.h = () => 1;\n//# sourceMappingURL=lib.js.map\n","lib.js.map":"{\"version\":3,\"file\":\"lib.js\",\"sources\":[\"lib.ts\"],\"names\":[],\"mappings\":\"AAAA;AACA;AAEA\"}","inline.js":"exports.g = () => 2;\nexports.k = \"//# sourceMappingURL=not-this.map\";\n//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozLCJmaWxlIjoiaW5saW5lLmpzIiwic291cmNlcyI6WyJpbmxpbmUudHMiXSwic291cmNlc0NvbnRlbnQiOlsiLy8gaW5saW5lLnRzXG5leHBvcnQgY29uc3QgZyA9ICgpID0+IDI7XG4iXSwibmFtZXMiOltdLCJtYXBwaW5ncyI6IkFBQUE7QUFDQSJ9\n","plain.js":"exports.p = 1;\n","mod.mjs":"export const m = 3;\n//# sourceMappingURL=mod.mjs.map\n","mod.mjs.map":"{\"version\":3,\"file\":\"mod.mjs\",\"sources\":[\"mod.ts\"],\"names\":[],\"mappings\":\"AAAA\"}","main.js":"require(\"./lib.js\").f(1); require(\"./inline.js\").g(); require(\"./plain.js\");\nimport(\"./mod.mjs\").then((m) => m.m);\n","check.js":"// NODE_V8_COVERAGE's source-map-cache: node's source map cache (modules with a sourceMappingURL), with the profile\nconst { spawnSync } = require(\"child_process\");\nconst fs = require(\"fs\");\nconst { pathToFileURL } = require(\"url\");\nconst base = pathToFileURL(__dirname).href;\nconst r = spawnSync(process.execPath, [\"main.js\"], { cwd: __dirname, env: { ...process.env, NODE_V8_COVERAGE: \"cov\" }, encoding: \"utf8\" });\nconsole.log(\"exit\", r.status, r.stderr);\nfor (const n of fs.readdirSync(__dirname + \"/cov\")) {\n  const j = JSON.parse(fs.readFileSync(__dirname + \"/cov/\" + n, \"utf8\"));\n  console.log(\"keys\", Object.keys(j).join(\",\"));\n  const smc = j[\"source-map-cache\"];\n  for (const k of Object.keys(smc).sort()) console.log(k.replace(base, \"<dir>\"), JSON.stringify(smc[k]).split(base).join(\"<dir>\"));\n}\n// vm.Script's sourceURL and sourceMapURL: V8's, from the magic comments\nconst vm = require(\"vm\");\nfor (const code of [\"1\", \"1\\n//# sourceMappingURL=a.map\", \"1\\n//# sourceURL=x.js\\n//@ sourceMappingURL=b.map  \", \"'//# sourceMappingURL=c.map'\", \"1\\n/*\\n//# sourceMappingURL=d.map\\n*/\", \"1\\n//# sourceMappingURL=e.map trailing\"]) {\n  const s = new vm.Script(code);\n  console.log(JSON.stringify(code), Object.keys(s).filter((k) => k === \"sourceURL\" || k === \"sourceMapURL\").join(\",\"), s.sourceURL, s.sourceMapURL);\n}\n// --enable-source-maps: a stack's frames in the original source\nconst e = spawnSync(process.execPath, [\"--enable-source-maps\", \"-e\", \"try { require('./thrower.js') } catch (e) { console.log(e.message, /[(\\\\s]([^\\\\s()]+:\\\\d+:\\\\d+)\\\\)?$/.exec(e.stack.split('\\\\n')[1])[1]) }\"], { cwd: __dirname, encoding: \"utf8\" });\nconsole.log(e.stdout.split(base).join(\"<dir>\").split(__dirname).join(\"<dir>\").trim(), e.stderr);\n","thrower.js":"// generated\nthrow new Error(\"from thrower\");\n//# sourceMappingURL=thrower.js.map\n","thrower.js.map":"{\"version\":3,\"file\":\"thrower.js\",\"sources\":[\"thrower.ts\"],\"names\":[],\"mappings\":\"AAAA;AAKA\"}"}, args: ["check.js"], stdout: "exit 0 \nkeys result,timestamp,source-map-cache\n<dir>/inline.js {\"lineLengths\":[20,48,254,0],\"data\":{\"version\":3,\"file\":\"inline.js\",\"sources\":[\"<dir>/inline.ts\"],\"sourcesContent\":[\"// inline.ts\\nexport const g = () => 2;\\n\"],\"names\":[],\"mappings\":\"AAAA;AACA\",\"sourceRoot\":\"\"},\"url\":null}\n<dir>/lib.js {\"lineLengths\":[25,20,31,0],\"data\":{\"version\":3,\"file\":\"lib.js\",\"sources\":[\"<dir>/lib.ts\"],\"names\":[],\"mappings\":\"AAAA;AACA;AAEA\",\"sourceRoot\":\"\"},\"url\":null}\n<dir>/mod.mjs {\"lineLengths\":[19,32,0],\"data\":{\"version\":3,\"file\":\"mod.mjs\",\"sources\":[\"<dir>/mod.ts\"],\"names\":[],\"mappings\":\"AAAA\",\"sourceRoot\":\"\"},\"url\":null}\n\"1\" sourceURL,sourceMapURL undefined undefined\n\"1\\n//# sourceMappingURL=a.map\" sourceURL,sourceMapURL undefined a.map\n\"1\\n//# sourceURL=x.js\\n//@ sourceMappingURL=b.map  \" sourceURL,sourceMapURL x.js b.map\n\"'//# sourceMappingURL=c.map'\" sourceURL,sourceMapURL undefined undefined\n\"1\\n/*\\n//# sourceMappingURL=d.map\\n*/\" sourceURL,sourceMapURL undefined undefined\n\"1\\n//# sourceMappingURL=e.map trailing\" sourceURL,sourceMapURL undefined undefined\nfrom thrower <dir>/thrower.ts:6:1 \n" },
  { name: "coverage-require-esm", files: {"main.js":"// require(esm) and import() of a cycle: webpod_esm's synchronous graphs, instrumented as the realm's modules are\nconst { Session } = require(\"inspector\");\nconst s = new Session();\ns.connect();\ns.post(\"Profiler.enable\");\ns.post(\"Profiler.startPreciseCoverage\", { callCount: true, detailed: true });\nconst m = require(\"./m.mjs\");\nm.f(1); m.f(0); m.bump(); new m.default().m();\n// (the line: engines differ in the column of a new Error)\ntry { m.boom(); } catch (e) { console.log(e.message, \"line\", /m\\.mjs:(\\d+):\\d+/.exec(e.stack)[1]); }\nconsole.log(String(m.f).replace(/\\s+/g, \" \"));\nimport(\"./c1.mjs\").then((c) => {\n  console.log(\"cycle\", c.one(), c.after);\n  s.post(\"Profiler.takePreciseCoverage\", (e, { result }) => {\n    for (const r of result.filter((r) => /\\/(?:[mn]|c\\d)\\.mjs$/.test(r.url)).sort((a, b) => (a.url < b.url ? -1 : 1))) {\n      console.log(r.url.slice(r.url.lastIndexOf(\"/\") + 1) + \" \" + r.functions.map((fn) => fn.functionName + \":\" + fn.ranges.map((x) => x.startOffset + \"-\" + x.endOffset + \":\" + x.count).join(\" \")).join(\" | \"));\n    }\n  });\n});\n","m.mjs":"import { g } from \"./n.mjs\";\nexport function f(x) {\n  if (x) return g(x);\n  return 0;\n}\nexport default class K { m() { return 1; } }\nexport let counter = 0;\nexport const bump = () => { counter++; };\nexport function boom() { const o = { v: 1 }; throw new Error(\"boom \" + o.v); }\n","n.mjs":"export const g = (x) => x * 2;\nexport function unused() { return 1; }\n","c1.mjs":"import { two } from \"./c2.mjs\";\nexport const one = () => 1 + two();\nawait Promise.resolve();\nexport const after = one() + (await 1);\n","c2.mjs":"import { one } from \"./c1.mjs\";\nexport const two = () => 2;\nexport const calls = () => one();\n"}, args: ["main.js"], stdout: "boom 1 line 9\nfunction f(x) { if (x) return g(x); return 0; }\ncycle 3 4\nc1.mjs :0-133:1 | one:51-66:2\nc2.mjs :0-94:1 | two:51-58:2 | calls:81-92:0\nm.mjs :0-278:1 | f:36-87:2 61-86:1 | m:113-130:1 | bump:177-197:1 | boom:206-277:1\nn.mjs :0-70:1 | g:17-29:1 | unused:38-69:0\n" },
];
