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
  { name: "esm-throw", files: { "main.mjs": "throw new RangeError('esm boom')" }, args: ["main.mjs"], code: 1, stderr: /RangeError: esm boom/ },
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

  // ---- what host mode does not support says so (host only: native node loads the addon or fails otherwise) ----
  { name: "unsupported-addon", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "try { require('./x.node') } catch (e) { console.log(e.code) }"], stdout: "ERR_WEBPOD_HOST_UNSUPPORTED\n" },

  // ---- process.kill: the process's own signals (npm run re-raises its script's SIGINT that way), other pids ----
  { name: "kill-self", args: ["-e", "const c = require('child_process').spawn(process.execPath, ['-e', \"process.kill(process.pid, 'SIGTERM'); setTimeout(() => console.log('alive'), 300)\"], { stdio: ['ignore', 'pipe', 'inherit'] }); let o = ''; c.stdout.on('data', (d) => (o += d)); c.on('close', (code, sig) => console.log(code, sig, JSON.stringify(o)))"], stdout: "null SIGTERM \"\"\n" },
  { name: "kill-self-handled", args: ["-e", "process.on('SIGUSR2', (s) => { console.log('got', s); process.exit(0) }); process.kill(process.pid, 'SIGUSR2'); setTimeout(() => console.log('not delivered'), 1000)"], stdout: "got SIGUSR2\n" },
  { name: "kill-self-zero", args: ["-e", "console.log(process.kill(process.pid, 0))"], stdout: "true\n" },
  { name: "kill-child", args: ["-e", "const c = require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' }); setTimeout(() => process.kill(c.pid, 'SIGTERM'), 200); c.on('exit', (code, sig) => console.log(code, sig))"], stdout: "null SIGTERM\n" },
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
];
