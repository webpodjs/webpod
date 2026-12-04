// The host-exec cases: each runs `node <args>` in its own directory (/workspace/<name> in host mode) with the given
// files and stdin. Expected stdout and exit code are what node v22 prints (node test/run.mjs --native checks them
// against the local node); stderr is matched loosely. Nothing here needs the network.
const lines = (...l) => l.join("\n") + "\n";

// Large modules for esm-rewrite-large: webpod_esm rewrites an ES module, one that require() loads and a CommonJS module
// with import()s; edits are applied in one pass.
const largeModules = (() => {
  let esm = "export let counter = 0;\n", sync = "export let total = 0;\n", cjs = "";
  for (let i = 0; i < 1500; i++) {
    esm += "export const f" + i + " = async (x = " + i + ") => { counter++; const m = await import('./dep.mjs'); return [m.v + x, import.meta.url.endsWith('/big.mjs')]; };\n";
    sync += "export function g" + i + "(n) { total += n; total = total + " + i + "; return import.meta.url.length > 0 && total; }\n";
    cjs += "exports.h" + i + " = (p) => import(p).then((m) => m.v + " + i + ");\n";
  }
  return { esm, sync, cjs };
})();

// processes on one directory (fs-procs-*).
const PROCS_FS_FILES = {"procs.js":"// three processes at once on one directory, as concurrent npm installs on one cache (cacache: a file written in\n// tmp/, then renamed into place; an index bucket rewritten and renamed over; appends to index buckets).\n//   node procs.js rename|over|open|append\nconst fs = require(\"fs\"), fsp = fs.promises, path = require(\"path\"), { spawn } = require(\"child_process\");\nconst [mode, role, id] = process.argv.slice(2);\nconst N = 40, CONC = 8, PROCS = 3;\nconst pool = async (n, f) => { let next = 0; await Promise.all(Array.from({ length: CONC }, async () => { while (next < n) await f(next++); })); };\nconst body = (i, k) => \"p\" + i + \" k\" + k + \" \" + \"x\".repeat(100 + ((k * 37) % 400));\nasync function child(i) {\n  const errs = [];\n  const fail = (what, e) => errs.push(what + \" \" + (e.code || e.message));\n  if (mode === \"rename\" || mode === \"over\") {\n    await pool(N, async (k) => {\n      const tmp = path.join(\"tmp\", i + \"-\" + k);\n      // rename: each its own destination, in directories the processes share; over: the same 8 destinations for all\n      const dest = mode === \"rename\" ? path.join(\"out\", String(k % 8), i + \"-\" + k) : path.join(\"out\", \"f\" + (k % 8));\n      try {\n        await fsp.mkdir(\"tmp\", { recursive: true });\n        await fsp.writeFile(tmp, body(i, k), { flag: \"wx\" });\n        await fsp.mkdir(path.dirname(dest), { recursive: true });\n        await fsp.rename(tmp, dest);\n      } catch (e) { fail(\"rename\", e); }\n    });\n  } else if (mode === \"open\") {\n    // Renamed over while open: the reader's fd keeps the file it opened, whole.\n    if (i === \"0\") {\n      for (let k = 0; k < N / 4; k++) {\n        let fd;\n        try { fd = fs.openSync(\"out/f\", \"r\"); } catch (e) { fail(\"open\", e); continue; }\n        const first = fs.readFileSync(fd, \"utf8\");\n        await new Promise((r) => setTimeout(r, 5));\n        const again = Buffer.alloc(first.length + 10);\n        const n = fs.readSync(fd, again, 0, again.length, 0);\n        fs.closeSync(fd);\n        if (again.toString(\"utf8\", 0, n) !== first || !/^p\\d k\\d+ x+$/.test(first)) fail(\"reread\", { message: \"changed\" });\n      }\n    } else {\n      await pool(N, async (k) => {\n        const tmp = path.join(\"tmp\", i + \"-\" + k);\n        try { await fsp.writeFile(tmp, body(i, k), { flag: \"wx\" }); await fsp.rename(tmp, \"out/f\"); } catch (e) { fail(\"rename\", e); }\n      });\n    }\n  } else if (mode === \"append\") {\n    // O_APPEND | O_CREAT on files that are not there yet, from every process at once: never EEXIST.\n    await pool(N, async (k) => { try { await fsp.appendFile(path.join(\"log\", \"b\" + (k % 8)), body(i, k) + \"\\n\"); } catch (e) { fail(\"append\", e); } });\n  }\n  console.log(errs.length ? errs.slice(0, 3).join(\", \") + (errs.length > 3 ? \" +\" + (errs.length - 3) : \"\") : \"ok\");\n}\nasync function parent() {\n  fs.rmSync(mode, { recursive: true, force: true });\n  fs.mkdirSync(mode + \"/tmp\", { recursive: true });\n  fs.mkdirSync(mode + \"/out\", { recursive: true });\n  fs.mkdirSync(mode + \"/log\", { recursive: true });\n  process.chdir(mode);\n  if (mode === \"open\") fs.writeFileSync(\"out/f\", body(9, 0));\n  const outs = await Promise.all(Array.from({ length: PROCS }, (_, i) => new Promise((res) => {\n    const c = spawn(process.execPath, [__filename, mode, \"child\", String(i)], { stdio: [\"ignore\", \"pipe\", \"inherit\"] });\n    let s = \"\"; c.stdout.on(\"data\", (d) => (s += d)); c.on(\"close\", (code) => res(s.trim() + (code ? \" exit \" + code : \"\")));\n  })));\n  const left = fs.readdirSync(\"tmp\").length;\n  let check = \"\";\n  if (mode === \"rename\") {\n    let n = 0, bad = 0;\n    for (const d of fs.readdirSync(\"out\")) for (const f of fs.readdirSync(path.join(\"out\", d))) { n++; const [i, k] = f.split(\"-\"); if (fs.readFileSync(path.join(\"out\", d, f), \"utf8\") !== body(i, k)) bad++; }\n    check = n + \" files, \" + bad + \" bad\";\n  } else if (mode === \"over\" || mode === \"open\") {\n    const names = fs.readdirSync(\"out\").sort();\n    check = names.length + \" files, \" + names.filter((f) => !/^p\\d k\\d+ x+$/.test(fs.readFileSync(path.join(\"out\", f), \"utf8\"))).length + \" bad\";\n  } else if (mode === \"append\") {\n    const lines = fs.readdirSync(\"log\").flatMap((f) => fs.readFileSync(path.join(\"log\", f), \"utf8\").split(\"\\n\").filter(Boolean));\n    check = lines.length + \" lines, \" + lines.filter((l) => !/^p\\d k\\d+ x+$/.test(l)).length + \" bad\";\n  }\n  console.log(outs.join(\" | \") + \"; tmp \" + left + \"; \" + check);\n}\n(role === \"child\" ? child(id) : parent()).catch((e) => { console.log(\"error\", e.code || e.message); process.exitCode = 1; });\n"};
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

  // The Worker's global self is a getter on WorkerGlobalScope.prototype: assigning it fails in strict code (vitest's jsdom
  // environment copies the window's keys onto globalThis, self among them). In node it is no global at all.
  { name: "self-assign", args: ["-e", "'use strict'; globalThis.self = 1; globalThis.location = 2; globalThis.name = 3; const l = location; delete globalThis.location; console.log(self, l, name, typeof location); globalThis.location = l; console.log(location)"], stdout: "1 2 3 undefined\n2\n" },

  // The rewritten sources (Function.prototype.toString) of large modules, as the copy-per-edit rewrite made them
  { name: "esm-rewrite-large", hostOnly: true, files: { "main.mjs": "import { createHash } from 'node:crypto';\nimport { createRequire } from 'node:module';\nimport * as big from './big.mjs';\nconst require = createRequire(import.meta.url);\nconst sync = require('./sync.mjs'), cjs = require('./big.cjs');\nconst sha = (o, p) => createHash('sha1').update(Object.keys(o).filter((k) => k.startsWith(p)).sort().map((k) => String(o[k])).join('\\n')).digest('hex').slice(0, 12);\nconsole.log(sha(big, 'f'), sha(sync, 'g'), sha(cjs, 'h'));\nconsole.log(JSON.stringify(await big.f7()), big.counter, sync.g3(2), await cjs.h5('./dep.mjs'));\n", "big.mjs": largeModules.esm, "sync.mjs": largeModules.sync, "big.cjs": largeModules.cjs, "dep.mjs": "export const v = 10;\n" }, args: ["main.mjs"], stdout: "4a7cb7d206ca e9ce79aa54c2 b555846e9daf\n[17,true] 1 5 15\n" },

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
    // sass-embedded's synchronous API (sync-child-process, sync-message-port): a thread runs the child and posts its
    // output chunks, transferred, to its parent blocked in Atomics.wait on a counter; both counters were posted on the
    // port before it went to the thread, which takes them at once.
    name: "thread-sync-child",
    files: { "scp.js": "const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');\nconst ch = new MessageChannel();\nconst b1 = new SharedArrayBuffer(16), b2 = new SharedArrayBuffer(16);\nch.port1.postMessage(b1); ch.port1.postMessage(b2); ch.port2.postMessage(b2); ch.port2.postMessage(b1);\nreceiveMessageOnPort(ch.port1);\nconst recv = new BigInt64Array(receiveMessageOnPort(ch.port1).message);\nconst [cmd, ...args] = process.argv[2] === 'node' ? [process.execPath, '-e', 'console.log(\"hi\")'] : ['sh', '-c', 'echo hi'];\nconst w = new Worker(require('path').join(__dirname, 'scp-thread.js'), { workerData: { port: ch.port2, cmd, args }, transferList: [ch.port2] });\nw.on('error', (e) => console.log('thread error', e.message));\nconst out = [];\nfor (;;) {\n  let n = 0;\n  while (Atomics.load(recv, 0) === 0n) if (Atomics.wait(recv, 0, 0n, 3000) === 'timed-out') { console.log('timed out', out.join(', ')); setTimeout(() => process.exit(1), 500); return; }\n  const m = receiveMessageOnPort(ch.port1);\n  Atomics.sub(recv, 0, 1n);\n  if (!m) { console.log('no message'); break; }\n  const x = m.message;\n  out.push(x.type + (x.data ? ' ' + Buffer.from(x.data.buffer, x.data.byteOffset, x.data.length).toString().trim() : '') + (x.code !== undefined ? ' ' + x.code : ''));\n  if (x.type === 'exit') break;\n}\nconsole.log(out.join('\\n'));\nw.terminate();\n", "scp-thread.js": "const { workerData: { port, cmd, args }, receiveMessageOnPort } = require('worker_threads');\nconst a = receiveMessageOnPort(port), b = receiveMessageOnPort(port);\nif (!a || !b) throw new Error('no buffers: ' + !!a + ' ' + !!b);\nconst post = new BigInt64Array(a.message);\nconst emit = (m, t) => { port.postMessage(m, t); if (Atomics.add(post, 0, 1n) === 0n) Atomics.notify(post, 0, 1); };\nconst p = require('child_process').spawn(cmd, args);\np.stdout.on('data', (d) => emit({ type: 'stdout', data: d }, [d.buffer]));\np.stderr.on('data', (d) => emit({ type: 'stderr', data: d }, [d.buffer]));\np.on('error', (e) => emit({ type: 'error', error: String(e) }));\np.on('exit', (code) => emit({ type: 'exit', code }));\n" },
    args: ["scp.js", "node"],
    stdout: "stdout hi\nexit 0\n",
  },
  { name: "thread-sab-views", notIn: ["firefox"], why: "on Firefox a view of a SharedArrayBuffer in a later message is a copy (it does not deliver a SharedArrayBuffer over a MessagePort between Workers)", files: {"t.js":"// A typed array (or DataView) over a SharedArrayBuffer in a worker_threads message shares the memory, as the buffer\n// itself does: what the other thread stores is seen here. Alone, in an object, both ways.\nconst { Worker } = require('worker_threads');\nconst w = new Worker(\"const { parentPort } = require('worker_threads'); parentPort.on('message', (m) => { if (m.view) Atomics.store(m.view, 0, 42); if (m.o) Atomics.store(m.o.u16, 1, 7); if (m.dv) m.dv.setInt8(3, -5); if (m.sab) new Uint8Array(m.sab)[0] = 9; const back = new Int32Array(new SharedArrayBuffer(4)); parentPort.postMessage(back); setTimeout(() => { parentPort.postMessage(Atomics.load(back, 0)); }, 50); });\", { eval: true });\nconst sab = new SharedArrayBuffer(16);\nconst view = new Int32Array(sab), u16 = new Uint16Array(sab, 4, 2), dv = new DataView(sab, 8), raw = new SharedArrayBuffer(4);\nlet back = null;\nw.on('message', (m) => {\n  if (typeof m === 'object') { back = m; Atomics.store(back, 0, 99); return; }\n  console.log('view', view[0], 'u16', u16[1], 'dv', dv.getInt8(3), 'sab', new Uint8Array(raw)[0], 'back', m, back instanceof Int32Array, back.buffer instanceof SharedArrayBuffer);\n  w.terminate();\n});\nw.postMessage({ view, o: { u16 }, dv, sab: raw });\n"}, args: ["t.js"], stdout: "view 42 u16 7 dv -5 sab 9 back 99 true true\n" },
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

  { name: "serdes-strings", files: {"main.js":"// Strings through v8.serialize / deserialize, a worker_threads message and child_process's advanced serialization:\n// V8's bytes (impl-serdes.js), and the same strings back: one-byte ones with 0x80 to 0x9F (ISO-8859-1, not\n// windows-1252), lone surrogates, lengths around the decoders' 8192-char chunks.\nconst v8 = require('v8'), { createHash } = require('crypto'), { Worker } = require('worker_threads'), { fork } = require('child_process');\nconst strings = ['', 'abc', '\\x80\\x85\\x9f\\xa0\\xff', '\\x81\\x8d\\x8f\\x90\\x9d', '\\xe9'.repeat(3), '\\xfc\\u20ac', '\\u65e5\\u672c', '\\ud83d\\ude00x', '\\ud800', 'a\\udfffb', 'x'.repeat(8191) + '\\x85', 'x'.repeat(8193) + '\\x9f', '\\xe9'.repeat(8200), '\\ud83d'.repeat(5000), 'k'.repeat(16385)];\nconst h = (b) => createHash('sha1').update(b).digest('hex').slice(0, 8);\nconst same = (a) => Array.isArray(a) && a.length === strings.length && a.every((x, i) => x === strings[i]);\nconsole.log('v8', strings.map((x) => h(v8.serialize(x))).join(' '), same(strings.map((x) => v8.deserialize(v8.serialize(x)))));\nconst w = new Worker(\"const { parentPort } = require('worker_threads'); parentPort.on('message', (m) => parentPort.postMessage(m));\", { eval: true });\nw.once('message', (back) => {\n  console.log('worker_threads', same(back));\n  w.terminate();\n  const c = fork('child.js', [], { serialization: 'advanced' });\n  c.once('message', (m) => { console.log('child_process', same(m)); c.disconnect(); });\n  c.send(strings);\n});\nw.postMessage(strings);\n","child.js":"process.on('message', (m) => process.send(m));\n"}, args: ["main.js"], stdout: "v8 b827ee7e 53a11fbc 058be2b6 22161bba 1a52dce0 2a77167e cb0d2644 c55543bf 81e3134f 2344d064 05327fb8 2b0ab669 ec98cebc f631a5d4 6839c47b true\nworker_threads true\nchild_process true\n" },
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
  { name: "esm-import-in-function-relative", files: { "bin/run.cjs": "const load = new Function('m', 'return import(m)'); load('../lib/x.mjs').then((m) => { console.log(m.default); setTimeout(() => load('../lib/x.mjs').then((m) => console.log('later', m.default)), 5) })", "lib/x.mjs": "export default 'lib';" }, args: ["bin/run.cjs"], stdout: "lib\nlater lib\n" },
  // ... and a function made later, by a function of another module: relative to that module (the stack's first file)
  { name: "esm-import-in-function-made-later", files: { "bin/run.cjs": "const mk = require('../tools/deep/mk.cjs'); setTimeout(() => mk()('../../lib/x.mjs').then((m) => console.log(m.default), (e) => console.log('ERR', e.code)), 5)", "tools/deep/mk.cjs": "module.exports = function make() { return new Function('m', 'return import(m)') }", "lib/x.mjs": "export default 'lib';" }, args: ["bin/run.cjs"], stdout: "lib\n" },
  { name: "esm-import-in-function-of-esm", files: { "bin/run.mjs": "import { make } from '../tools/deep/mk.mjs'; setTimeout(() => make()('../../lib/x.mjs').then((m) => console.log(m.default), (e) => console.log('ERR', e.code)), 5)", "tools/deep/mk.mjs": "export const make = () => new Function('m', 'return import(m)')", "lib/x.mjs": "export default 'lib';" }, args: ["bin/run.mjs"], stdout: "lib\n" },
  { name: "esm-import-in-function", files: { "a.cjs": "new Function('m', 'return import(m)')('./x.mjs').then((m) => console.log(m.default))", "x.mjs": "console.log('x loaded'); export default 42;" }, args: ["a.cjs"], stdout: "x loaded\n42\n" },
  { name: "esm-import-in-eval", files: { "x.mjs": "export default 'from -e';" }, args: ["-e", "import('./x.mjs').then((m) => console.log(m.default))"], stdout: "from -e\n" },
  { name: "esm-import-in-vm", files: { "x.mjs": "export const v = 'vm';" }, args: ["-e", "const vm = require('vm'); vm.runInThisContext(\"import('./x.mjs')\", { importModuleDynamically: vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER }).then((m) => console.log(m.v))"], stdout: "vm\n", stderr: /^(|[\s\S]*ExperimentalWarning[\s\S]*)$/ },
  // file:////<path>: react-router's vite plugin imports `file:///${path.join(root,...)}`. Its path is //<path>,
  // which Linux reads as /<path>; Chromium's URL drops the extra slash, WebKit's and Firefox's keep it (as node's). Package
  // imports with module-sync (import and require), a resolve hook passing the parent's ?id= on (@tailwindcss/node's), fs.
  { name: "esm-import-file-four-slashes", files: {"pkg/package.json":"{\"name\":\"pkg\",\"imports\":{\"#flag\":{\"default\":\"./flag/false.cjs\",\"module-sync\":\"./flag/true.mjs\"},\"#sync\":{\"module-sync\":\"./flag/true.mjs\",\"default\":\"./flag/false.cjs\"}}}","pkg/flag/true.mjs":"export default true;\n","pkg/flag/false.cjs":"exports.default = false;\n","pkg/flag/index.mjs":"import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\n// react-router's module-sync-enabled/index.mjs (its default first), and the other order\nexport const enabled = require('#flag').default;\nexport const sync = require('#sync').default;\nexport const url = import.meta.url;\n","pkg/dep.mjs":"export default 'dep' + new URL(import.meta.url).search;\n","pkg/child.mjs":"import dep from './dep.mjs';\nimport flag from '#flag';\nimport sync from '#sync';\nexport default [dep, flag, sync, new URL(import.meta.url).search];\n","hook.mjs":"import { isBuiltin } from 'node:module';\n// @tailwindcss/node's esm-cache loader: the parent's ?id= onto what it imports\nexport const resolve = async (specifier, context, next) => {\n  const r = await next(specifier, context);\n  if (r.url === import.meta.url || isBuiltin(r.url) || !context.parentURL) return r;\n  const id = new URL(context.parentURL).searchParams.get('id');\n  if (id === null) return r;\n  const u = new URL(r.url);\n  u.searchParams.set('id', id);\n  return { ...r, url: u.toString() };\n};\n","main.mjs":"import path from 'node:path';\nimport { register } from 'node:module';\nimport { pathToFileURL } from 'node:url';\nconst at = (p) => path.join(process.cwd(), p);\n// react-router's vite plugin: import(`file:///${path.join(packageRoot, 'module-sync-enabled/index.mjs')}`), four slashes\nconst a = await import(`file:///${at('pkg/flag/index.mjs')}`);\nconsole.log('plain', a.enabled, a.sync, a.url.replace(process.cwd(), '<cwd>'));\nif (process.argv[2] === 'hook') register(pathToFileURL(at('hook.mjs')));\nconst b = await import(`file:///${at('pkg/child.mjs')}?id=7`);\nconsole.log('child', JSON.stringify(b.default));\nconst c = await import(`file:///${at('pkg/flag/index.mjs')}?id=8`);\nconsole.log('again', c.enabled, c.sync, c.url.replace(process.cwd(), '<cwd>'));\nconst fs = await import('node:fs');\nconsole.log('fs', fs.existsSync('/' + at('pkg/dep.mjs')), fs.statSync('/' + at('pkg')).isDirectory(), fs.readFileSync('/' + at('pkg/dep.mjs'), 'utf8').length, fs.realpathSync('/' + at('pkg/./flag')).replace(process.cwd(), '<cwd>'));\n"}, args: ["main.mjs"], stdout: "plain false true file://<cwd>/pkg/flag/index.mjs\nchild [\"dep\",{\"default\":false},true,\"?id=7\"]\nagain false true file://<cwd>/pkg/flag/index.mjs?id=8\nfs true true 56 <cwd>/pkg/flag\n" },
  { name: "esm-import-file-four-slashes-hook", files: {"pkg/package.json":"{\"name\":\"pkg\",\"imports\":{\"#flag\":{\"default\":\"./flag/false.cjs\",\"module-sync\":\"./flag/true.mjs\"},\"#sync\":{\"module-sync\":\"./flag/true.mjs\",\"default\":\"./flag/false.cjs\"}}}","pkg/flag/true.mjs":"export default true;\n","pkg/flag/false.cjs":"exports.default = false;\n","pkg/flag/index.mjs":"import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);\n// react-router's module-sync-enabled/index.mjs (its default first), and the other order\nexport const enabled = require('#flag').default;\nexport const sync = require('#sync').default;\nexport const url = import.meta.url;\n","pkg/dep.mjs":"export default 'dep' + new URL(import.meta.url).search;\n","pkg/child.mjs":"import dep from './dep.mjs';\nimport flag from '#flag';\nimport sync from '#sync';\nexport default [dep, flag, sync, new URL(import.meta.url).search];\n","hook.mjs":"import { isBuiltin } from 'node:module';\n// @tailwindcss/node's esm-cache loader: the parent's ?id= onto what it imports\nexport const resolve = async (specifier, context, next) => {\n  const r = await next(specifier, context);\n  if (r.url === import.meta.url || isBuiltin(r.url) || !context.parentURL) return r;\n  const id = new URL(context.parentURL).searchParams.get('id');\n  if (id === null) return r;\n  const u = new URL(r.url);\n  u.searchParams.set('id', id);\n  return { ...r, url: u.toString() };\n};\n","main.mjs":"import path from 'node:path';\nimport { register } from 'node:module';\nimport { pathToFileURL } from 'node:url';\nconst at = (p) => path.join(process.cwd(), p);\n// react-router's vite plugin: import(`file:///${path.join(packageRoot, 'module-sync-enabled/index.mjs')}`), four slashes\nconst a = await import(`file:///${at('pkg/flag/index.mjs')}`);\nconsole.log('plain', a.enabled, a.sync, a.url.replace(process.cwd(), '<cwd>'));\nif (process.argv[2] === 'hook') register(pathToFileURL(at('hook.mjs')));\nconst b = await import(`file:///${at('pkg/child.mjs')}?id=7`);\nconsole.log('child', JSON.stringify(b.default));\nconst c = await import(`file:///${at('pkg/flag/index.mjs')}?id=8`);\nconsole.log('again', c.enabled, c.sync, c.url.replace(process.cwd(), '<cwd>'));\nconst fs = await import('node:fs');\nconsole.log('fs', fs.existsSync('/' + at('pkg/dep.mjs')), fs.statSync('/' + at('pkg')).isDirectory(), fs.readFileSync('/' + at('pkg/dep.mjs'), 'utf8').length, fs.realpathSync('/' + at('pkg/./flag')).replace(process.cwd(), '<cwd>'));\n"}, args: ["main.mjs", "hook"], stdout: "plain false true file://<cwd>/pkg/flag/index.mjs\nchild [\"dep?id=7\",{\"default\":false},true,\"?id=7\"]\nagain false true file://<cwd>/pkg/flag/index.mjs?id=8\nfs true true 56 <cwd>/pkg/flag\n" },
  // ".." at a mount's root goes on from the mount point's parent with the rest of the path, as in Linux: /workspace/../tmp/x
  // is /tmp/x (the mount table had /, without the rest). Sync and batched calls, mkdir (through the parent), ".." at /.
  { name: "fs-dotdot-across-mounts", files: { "main.js": "const fs = require('fs');\nconst c = process.cwd(), up = c + '/..'.repeat(c.split('/').length - 1);\nfs.writeFileSync('/tmp/dotdot-file', 'x');\nconst r = [fs.existsSync(up + '/tmp/dotdot-file'), fs.statSync(up + '/tmp/dotdot-file').isFile(), fs.readFileSync(up + '/tmp/dotdot-file', 'utf8'), fs.readdirSync(up + '/tmp').includes('dotdot-file'), fs.existsSync(up + '/../tmp/dotdot-file')];\nfs.mkdirSync(up + '/tmp/dotdot-dir');\nr.push(fs.statSync('/tmp/dotdot-dir').isDirectory());\nfs.rmdirSync('/tmp/dotdot-dir');\nfs.promises.stat(up + '/tmp/dotdot-file').then((s) => { r.push(s.isFile()); fs.unlinkSync('/tmp/dotdot-file'); console.log(r.join(' ')); });\n" }, args: ["main.js"], stdout: "true true x true true true true\n" },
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
  {
    name: "esm-import-json-attributes",
    files: {
      "main.mjs": "import data from './d.json' with { type: 'json' }; import * as ns from './d.json' with { type: 'json' }; export { default as again } from './d.json' with { type: 'json' }; const dyn = await import('./d.json', { with: { type: 'json' } }); console.log(data.n, ns.default === data, dyn.default === data, data.list.join())",
      "d.json": "{ \"n\": 7, \"list\": [1, 2] }",
    },
    args: ["main.mjs"],
    stdout: "7 true true 1,2\n",
  },
  // A port given to a thread closes with it: its peer gets 'close' (and no longer keeps the process alive).
  { name: "thread-port-close-exit", files: { "main.js": "const { Worker, MessageChannel } = require('worker_threads');\nconst ch = new MessageChannel();\nch.port1.on('message', (m) => console.log('got', m));\nch.port1.on('close', () => console.log('port1 close'));\nconst w = new Worker(\"const { workerData } = require('worker_threads'); workerData.port.postMessage('hi'); setTimeout(() => {}, 50);\", { eval: true, workerData: { port: ch.port2 }, transferList: [ch.port2] });\nw.on('exit', (c) => console.log('exit', c));" }, args: ["main.js"], stdout: "got hi\nport1 close\nexit 0\n" },
  { name: "thread-port-close-terminate", files: { "main.js": "const { Worker, MessageChannel } = require('worker_threads');\nconst ch = new MessageChannel();\nch.port1.on('message', (m) => { console.log('got', m); w.terminate(); });\nch.port1.on('close', () => console.log('port1 close'));\nconst w = new Worker(\"const { parentPort } = require('worker_threads'); parentPort.once('message', ({ port }) => { port.postMessage('hi'); setInterval(() => {}, 1000); });\", { eval: true });\nw.postMessage({ port: ch.port2 }, [ch.port2]);\nw.on('exit', (c) => console.log('exit', c));" }, args: ["main.js"], stdout: "got hi\nport1 close\nexit 1\n" },
  // An asynchronous WebAssembly compilation holds the process as in node (@angular/build's xxhash-wasm: ng build exited
  // before it built anything)
  { name: "wasm-instantiate-holds", files: { "wasm.js": "// A module of 3 MB of code (i32.const 1; drop), which takes the engine a while to compile.\nconst leb = (n) => { const b = []; do { let x = n & 127; n >>>= 7; if (n) x |= 128; b.push(x); } while (n); return b; };\nconst code = new Uint8Array(3 * 2 ** 20 + 2);\nfor (let i = 1; i < code.length - 1; i += 3) code.set([65, 1, 26], i);\ncode[code.length - 1] = 11;\nconst size = leb(code.length), section = leb(1 + size.length + code.length);\nconst head = [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, ...section, 1, ...size];\nconst bytes = new Uint8Array(head.length + code.length);\nbytes.set(head);\nbytes.set(code, head.length);\nprocess.on('beforeExit', () => console.log('beforeExit'));\nif (process.argv[2] === 'compile') WebAssembly.compile(bytes).then((m) => WebAssembly.instantiate(m)).then((i) => console.log('instance', i instanceof WebAssembly.Instance));\nelse WebAssembly.instantiate(bytes).then((r) => console.log(Object.keys(r).join()));\n" }, args: ["wasm.js"], stdout: "module,instance\nbeforeExit\n" },
  { name: "wasm-compile-holds", files: { "wasm.js": "// A module of 3 MB of code (i32.const 1; drop), which takes the engine a while to compile.\nconst leb = (n) => { const b = []; do { let x = n & 127; n >>>= 7; if (n) x |= 128; b.push(x); } while (n); return b; };\nconst code = new Uint8Array(3 * 2 ** 20 + 2);\nfor (let i = 1; i < code.length - 1; i += 3) code.set([65, 1, 26], i);\ncode[code.length - 1] = 11;\nconst size = leb(code.length), section = leb(1 + size.length + code.length);\nconst head = [0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, ...section, 1, ...size];\nconst bytes = new Uint8Array(head.length + code.length);\nbytes.set(head);\nbytes.set(code, head.length);\nprocess.on('beforeExit', () => console.log('beforeExit'));\nif (process.argv[2] === 'compile') WebAssembly.compile(bytes).then((m) => WebAssembly.instantiate(m)).then((i) => console.log('instance', i instanceof WebAssembly.Instance));\nelse WebAssembly.instantiate(bytes).then((r) => console.log(Object.keys(r).join()));\n" }, args: ["wasm.js", "compile"], stdout: "instance true\nbeforeExit\n" },
  { name: "wasm-async-results", files: { "results.js": "// What WebAssembly.compile and instantiate give and reject with (on WebKit: the synchronous constructors, boot.js).\nconst ok = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);\nconst bad = new Uint8Array([0, 97, 115, 109, 2, 0, 0, 0]);\n// a module that imports env.f, a function\nconst imp = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, 9, 1, 3, 101, 110, 118, 1, 102, 0, 0]);\n(async () => {\n  const buf = ok.slice();\n  const p = WebAssembly.compile(buf);\n  buf[4] = 2; // the bytes as they were when it was called\n  console.log('compile', (await p) instanceof WebAssembly.Module);\n  const r = await WebAssembly.instantiate(ok);\n  console.log('instantiate bytes', Object.keys(r).join(), r.module instanceof WebAssembly.Module, r.instance instanceof WebAssembly.Instance);\n  console.log('instantiate module', (await WebAssembly.instantiate(r.module)) instanceof WebAssembly.Instance);\n  console.log('with imports', (await WebAssembly.instantiate(imp, { env: { f() {} } })).instance instanceof WebAssembly.Instance);\n  for (const [what, f] of [['compile bad', () => WebAssembly.compile(bad)], ['instantiate bad', () => WebAssembly.instantiate(bad)], ['no imports', () => WebAssembly.instantiate(imp)], ['import not a function', () => WebAssembly.instantiate(imp, { env: { f: 1 } })], ['not bytes', () => WebAssembly.compile(42)]]) {\n    await f().then(() => console.log(what, 'ok'), (e) => console.log(what, e.constructor.name));\n  }\n})();\n" }, args: ["results.js"], stdout: "compile true\ninstantiate bytes module,instance true true\ninstantiate module true\nwith imports true\ncompile bad CompileError\ninstantiate bad CompileError\nno imports TypeError\nimport not a function LinkError\nnot bytes TypeError\n" },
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
  { name: "fs-open-after-child-create", files: { "t.js": "const fs = require('fs'), cp = require('child_process');\n// a lookup that found nothing, then a child makes the file: the parent opens it (create-expo-app's template)\nfs.mkdirSync('d');\nconsole.log('before', fs.existsSync('d/f.txt'), fs.existsSync('g.txt'));\ncp.execFileSync(process.execPath, ['-e', \"require('fs').writeFileSync('d/f.txt', 'from the child'); require('fs').writeFileSync('g.txt', 'g')\"]);\nconsole.log('sync', fs.readFileSync('d/f.txt', 'utf8'), fs.readFileSync('g.txt', 'utf8'));\nfs.promises.readFile('d/f.txt', 'utf8').then((s) => { console.log('async', s); fs.createReadStream('g.txt', 'utf8').on('data', (x) => console.log('stream', x)); });\n" }, args: ["t.js"], stdout: "before false false\nsync from the child g\nasync from the child\nstream g\n" },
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
  //: three processes at once on one directory, as concurrent npm installs on one cache: files renamed into place
  // (each its own destination; all onto the same ones), a rename over a file another process has open, appends that create.
  { name: "fs-procs-rename", files: PROCS_FS_FILES, args: ["procs.js", "rename"], stdout: "ok | ok | ok; tmp 0; 120 files, 0 bad\n" },
  { name: "fs-procs-rename-over", files: PROCS_FS_FILES, args: ["procs.js", "over"], stdout: "ok | ok | ok; tmp 0; 8 files, 0 bad\n" },
  { name: "fs-procs-rename-open", files: PROCS_FS_FILES, args: ["procs.js", "open"], stdout: "ok | ok | ok; tmp 0; 1 files, 0 bad\n" },
  { name: "fs-procs-append", files: PROCS_FS_FILES, args: ["procs.js", "append"], stdout: "ok | ok | ok; tmp 0; 120 lines, 0 bad\n" },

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
  // An unhandled rejection's Error prints as an uncaught one, its stack and properties (on Firefox it printed as
  // "UnhandledPromiseRejection: This error originated ..."); an engine's own error too.
  { name: "unhandled-rejection-error", args: ["-e", "process.on('exit', (c) => console.log('exit', c)); Promise.reject(Object.assign(new TypeError('boom'), { code: 'E_BOOM' }))"], code: 1, stdout: "exit 1\n", stderr: /^(?![\s\S]*UnhandledPromiseRejection)[\s\S]*TypeError: boom\n {4}at [\s\S]*code: 'E_BOOM'/ },
  { name: "unhandled-rejection-engine-error", args: ["-e", "process.on('exit', (c) => console.log('exit', c)); (async () => null.x)()"], code: 1, stdout: "exit 1\n", stderr: /^(?![\s\S]*UnhandledPromiseRejection)[\s\S]*TypeError: [\s\S]*Node\.js v/ },
  // An uncaught exception emits 'exit' once, as node (its _fatalException does; the exit after it emitted it again).
  { name: "uncaught-exit-once", args: ["-e", "process.on('exit', (c) => console.log('exit', c, process.exitCode)); setTimeout(() => { throw new RangeError('late') })"], code: 1, stdout: "exit 1 1\n", stderr: /RangeError: late/ },
  // An http server's idle keep-alive connections: closeIdleConnections() and close() destroy them at once, a request under way
  // stays (else close() waited for keepAliveTimeout: fastify's 72 s), closeAllConnections() ends it too.
  { name: "http-close-idle", files: { "idle.js": "const http = require('http');\nconst sock = require('path').join(require('os').tmpdir(), 'idle-' + process.pid + '.sock');\nconst srv = http.createServer((req, res) => { if (req.url === '/slow') setTimeout(() => res.end('slow'), 300); else res.end('ok'); });\nsrv.keepAliveTimeout = 60000;\nsrv.listen(sock, async () => {\n  const agent = new http.Agent({ keepAlive: true });\n  const get = (p) => new Promise((resolve) => http.get({ socketPath: sock, path: p, agent }, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve(b)); }).on('error', (e) => resolve(e.code)));\n  console.log(await get('/'), await get('/'));\n  const slow = get('/slow');\n  await new Promise((r) => setTimeout(r, 50));\n  srv.closeIdleConnections();\n  console.log('closeIdleConnections, in flight:', await slow);\n  const slow2 = get('/slow');\n  await new Promise((r) => setTimeout(r, 50));\n  srv.closeAllConnections();\n  console.log('closeAllConnections, in flight:', await slow2);\n  console.log(await get('/'));\n  const t0 = Date.now();\n  srv.close(() => { console.log('closed at once', Date.now() - t0 < 2000); agent.destroy(); });\n});\n" }, args: ["idle.js"], stdout: "ok ok\ncloseIdleConnections, in flight: slow\ncloseAllConnections, in flight: ECONNRESET\nok\nclosed at once true\n" },
  { name: "http-latin1-headers", files: {"t.js":"// Non-ASCII through node's HTTP server and client (unix socket): http_parser gives a header value's and the status\n// line's bytes one char each (ISO-8859-1, 0x80 to 0x9F too, not windows-1252's), so UTF-8 sent as they are comes back\n// with Buffer.from(v, 'latin1').toString('utf8'); a percent-encoded URL as it is.\nconst http = require('http'), net = require('net'), path = require('path'), os = require('os');\nconst sock = path.join(os.tmpdir(), 'h2-' + process.pid + '.sock');\nconst L = (s) => Buffer.from(s).toString('latin1');\nconst U = (v) => Buffer.from(v, 'latin1').toString('utf8');\nconst codes = (s) => [...s].map((c) => c.charCodeAt(0).toString(16)).join(' ');\nconst name = '\\u4e2d\\u6587 \\u20ac\\u2014.txt', reason = '\\u6210\\u529f \\u20ac', value = '\\u4f60\\u597d \\u20ac \\u2014 caf\\u00e9';\nconst srv = http.createServer((req, res) => {\n  const u = new URL(req.url, 'http://x');\n  console.log('server url', req.url, '->', decodeURIComponent(u.pathname), u.searchParams.get('q'));\n  console.log('server x-utf8', U(req.headers['x-utf8']) === value, 'x-c1', codes(req.headers['x-c1']));\n  res.writeHead(200, L(reason), {\n    'content-disposition': \"attachment; filename*=UTF-8''\" + encodeURIComponent(name),\n    'x-raw-disposition': L('attachment; filename=\"' + name + '\"'),\n    'x-c1': '\\x80\\x81\\x85\\x8d\\x90\\x9d\\x9f',\n  });\n  res.end('ok');\n});\nsrv.listen(sock, () => {\n  const p = encodeURI('/\\u4e2d\\u6587/\\u8def\\u5f84') + '?q=' + encodeURIComponent('\\u4f60\\u597d');\n  http.get({ socketPath: sock, path: p, headers: { 'x-utf8': L(value), 'x-c1': '\\x80\\x85\\x8d\\x9f\\xa0\\xff' } }, (res) => {\n    console.log('client status', res.statusCode, U(res.statusMessage) === reason, codes(res.statusMessage).slice(0, 26));\n    const star = /filename\\*=UTF-8''([^;]+)/.exec(res.headers['content-disposition'])[1];\n    console.log('client filename*', decodeURIComponent(star) === name, 'filename=', U(/filename=\"([^\"]+)\"/.exec(res.headers['x-raw-disposition'])[1]) === name, 'x-c1', codes(res.headers['x-c1']));\n    res.resume();\n    // And a parse error's code and reason (llhttp's C strings).\n res.on('end', => {\n srv.on('clientError', (e, s) => { console.log('server clientError', e.code, e.reason, e.bytesParsed); s.destroy(); srv.close(); });\n const c = net.connect(sock, => c.write(Buffer.from('GET / HTTP/1.1\\r\\nx-a: b\\x00c\\r\\n\\r\\n', 'latin1')));\n c.on('data', => {}).on('error', => {});\n });\n });\n});\n"}, args: ["t.js"], stdout: "server url /%%B8%AD%E6%96%87/%E8%B7%AF%%BE%84?q=%%BD%A0%%A5%BD -> /中文/路径 你好\nserver x-utf8 true x-c1 80 85 8d 9f a0 ff\nclient status 200 true e6 88 90 e5 8a 9f 20 e2 82\nclient filename* true filename= true x-c1 80 81 85 8d 90 9d 9f\nserver clientError HPE_INVALID_HEADER_TOKEN Invalid header value char 22\n" },
  { name: "http-url-bytes", files: {"t.js":"// A request target's bytes as node 22's http_parser (llhttp 9) takes them: none from 0x80, no \\t or \\f (HPE_INVALID_URL,\n// its reason and bytesParsed), and node's server answers 400; a percent-encoded one as it is. Over a unix socket.\nconst http = require('http'), net = require('net'), path = require('path'), os = require('os');\nconst sock = path.join(os.tmpdir(), 'h5-' + process.pid + '.sock');\nconst L = (s) => Buffer.from(s).toString('latin1');\nconst errs = [];\nconst show = (s) => JSON.stringify(s).replace(/[\\x7f-\\xff]/g, (c) => '\\\\x' + c.charCodeAt(0).toString(16));\nconst srv = http.createServer((req, res) => { res.end('ok ' + req.url); });\nconst send = (chunks) => new Promise((done) => {\n  let got = '';\n  const c = net.connect(sock, async () => { for (const ch of chunks) { c.write(Buffer.from(ch, 'latin1')); await new Promise((r) => setTimeout(r, 30)); } });\n  c.on('data', (d) => (got += d)).on('close', () => done(got.split('\\r\\n')[0])).on('error', () => done('error'));\n});\nconst get = (p) => new Promise((done) => http.get({ socketPath: sock, path: p }, (res) => { let b = ''; res.on('data', (d) => (b += d)).on('end', () => done(res.statusCode + ' ' + b)); }).on('error', (e) => done(e.code)));\nsrv.listen(sock, async () => {\n  // node's own answer to a parse error (no clientError listener): 400.\n  console.log('raw UTF-8 path', await send(['GET /' + L('\\u4e2d\\u6587') + ' HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n']));\n  console.log('http.get UTF-8 as latin1', await get(L('/\\u4e2d\\u6587?q=\\u4f60\\u597d')));\n  console.log('http.get percent-encoded', await get(encodeURI('/\\u4e2d\\u6587') + '?q=' + encodeURIComponent('\\u4f60\\u597d')));\n  srv.on('clientError', (e, s) => { errs.push(e.code + ' ' + e.reason + ' ' + e.bytesParsed); s.destroy(); });\n  for (const t of ['/a\\x85', '/a?q=\\xe4', '/a#b\\x9f', '*\\x80', '/a\\tb', '/a?\\x0c', 'http://x/\\xe4', 'http://x?\\xe4', 'http://x\\t/', 'http:\\t//x/', 'http:/\\t/x', 'http://x\\xe4/', '/a\\x80\\x01', '/a\\x01\\x80', '/a|{}^']) {\n    const n = errs.length, r = await send(['GET ' + t + ' HTTP/1.1\\r\\nhost: x\\r\\nconnection: close\\r\\n\\r\\n']);\n    console.log(show(t), errs.length > n ? errs.at(-1) : r);\n  }\n  // A URL over two reads: bytesParsed in the second.\n  await send(['GET /ab', 'c\\x85d HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n']);\n  await send(['GET /a?q=', '\\xe4 HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n']);\n  console.log('split', errs.slice(-2).join(', '));\n  srv.close();\n});\n"}, args: ["t.js"], stdout: "raw UTF-8 path HTTP/1.1 400 Bad Request\nhttp.get UTF-8 as latin1 400 \nhttp.get percent-encoded 200 ok /%E4%B8%AD%E6%96%87?q=%E4%BD%A0%E5%A5%BD\n\"/a\\x85\" HPE_INVALID_URL Invalid char in url path 6\n\"/a?q=\\xe4\" HPE_INVALID_URL Invalid char in url query 9\n\"/a#b\\x9f\" HPE_INVALID_URL Invalid char in url fragment start 8\n\"*\\x80\" HPE_INVALID_URL Invalid char in url path 5\n\"/a\\tb\" HPE_INVALID_URL Invalid characters in url 7\n\"/a?\\f\" HPE_INVALID_URL Invalid characters in url 8\n\"http://x/\\xe4\" HPE_INVALID_URL Invalid char in url path 13\n\"http://x?\\xe4\" HPE_INVALID_URL Invalid char in url query 13\n\"http://x\\t/\" HPE_INVALID_URL Invalid characters in url 13\n\"http:\\t//x/\" HPE_INVALID_URL Invalid characters in url 10\n\"http:/\\t/x\" HPE_INVALID_URL Unexpected char in url schema 10\n\"http://x\\xe4/\" HPE_INVALID_URL Unexpected char in url server 12\n\"/a\\x80\\u0001\" HPE_INVALID_URL Invalid char in url path 6\n\"/a\\u0001\\x80\" HPE_INVALID_URL Invalid char in url path 6\n\"/a|{}^\" HTTP/1.1 200 OK\nsplit HPE_INVALID_URL Invalid char in url path 1, HPE_INVALID_URL Invalid char in url query 0\n" },
  { name: "http-url-bytes-more", files: {"t.js":"// More request targets as node 22's http_parser (llhttp 9) takes them: insecureHTTPParser refuses them too, a bad byte\n// in the first or the third read of a request line, a pipelined request's, ASCII ones of each form taken; and a header\n// value and a reason phrase of C1 bytes, one longer than the decoder's 8192-char pieces. Over unix sockets.\nconst http = require('http'), net = require('net'), path = require('path'), os = require('os');\nconst sock = path.join(os.tmpdir(), 'h6-' + process.pid + '.sock');\nconst L = (s) => Buffer.from(s).toString('latin1');\nconst send = (srv, chunks, keep) => new Promise((done) => {\n  let got = '';\n  const c = net.connect(srv.address(), async () => { for (const ch of chunks) { c.write(Buffer.from(ch, 'latin1')); await new Promise((r) => setTimeout(r, 40)); } if (keep) setTimeout(() => c.destroy(), 150); });\n  c.on('data', (d) => (got += d)).on('close', () => done(got.split('\\r\\n')[0])).on('error', () => done('error'));\n});\nconst errs = [];\nconst srv = http.createServer((req, res) => { res.end('ok ' + JSON.stringify(req.url).replace(/[\\x7f-\\xff]/g, (c) => '\\\\x' + c.charCodeAt(0).toString(16))); });\nconst srv2 = http.createServer({ insecureHTTPParser: true }, (req, res) => { res.end('ok'); });\nsrv.listen(sock, () => srv2.listen(sock + '2', async () => {\n  console.log('insecure raw UTF-8', await send(srv2, ['GET /' + L('\\u4e2d') + ' HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n']));\n  console.log('insecure tab', await send(srv2, ['GET /a\\tb HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n']));\n  srv.on('clientError', (e, s) => { errs.push(e.code + ' ' + e.reason + ' ' + e.bytesParsed); s.destroy(); });\n  // The bad byte in the first read of a URL over two reads.\n  await send(srv, ['GET /a\\x85', 'bc HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n']);\n  // The request line over three reads, the bad byte in the third.\n  await send(srv, ['GE', 'T /p', 'ath?q=1&r=\\xe9 HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n']);\n  // A pipelined second request with a bad byte, the first answered.\n  console.log('pipelined', await send(srv, ['GET /one HTTP/1.1\\r\\nhost: x\\r\\n\\r\\nGET /tw\\xf6 HTTP/1.1\\r\\nhost: x\\r\\n\\r\\n']));\n  // Absolute form with userinfo and port, IPv6, CONNECT's authority form, OPTIONS *: ASCII, accepted.\n  for (const t of ['http://u:p@x:81/a?b#c', 'http://[::1]:81/a', '/%E4%B8%AD?x=%C3%A9', '/a;b=c/d.e~f!$&\\'()*+,=:@']) console.log(JSON.stringify(t), await send(srv, ['GET ' + t + ' HTTP/1.1\\r\\nhost: x\\r\\nconnection: close\\r\\n\\r\\n']));\n  console.log('OPTIONS *', await send(srv, ['OPTIONS * HTTP/1.1\\r\\nhost: x\\r\\nconnection: close\\r\\n\\r\\n']));\n  console.log('errors', errs.join(' | '));\n  // A long header value of C1 bytes (past one 8192-char piece) and a reason phrase with them.\n  const big = '\\x80\\x85\\x9f\\xa0\\xff'.repeat(2500);\n  const s3 = http.createServer((req, res) => { const v = req.headers['x-big']; console.log('server big', v.length, v === big); res.writeHead(200, '\\x80 ok \\x9f', { 'x-big': big }); res.end(); });\n  s3.listen(sock + '3', () => http.get({ socketPath: sock + '3', path: '/', headers: { 'x-big': big } }, (res) => {\n    console.log('client big', res.headers['x-big'] === big, [...res.statusMessage].map((c) => c.charCodeAt(0).toString(16)).join(' '));\n    res.resume(); res.on('end', () => { s3.close(); srv.close(); srv2.close(); });\n  }));\n}));\n"}, args: ["t.js"], stdout: "insecure raw UTF-8 HTTP/1.1 400 Bad Request\ninsecure tab HTTP/1.1 400 Bad Request\npipelined HTTP/1.1 200 OK\n\"http://u:p@x:81/a?b#c\" HTTP/1.1 200 OK\n\"http://[::1]:81/a\" HTTP/1.1 200 OK\n\"/%E4%B8%AD?x=%C3%A9\" HTTP/1.1 200 OK\n\"/a;b=c/d.e~f!$&'()*+,=:@\" HTTP/1.1 200 OK\nOPTIONS * HTTP/1.1 200 OK\nerrors HPE_INVALID_URL Invalid char in url path 6 | HPE_INVALID_URL Invalid char in url query 10 | HPE_INVALID_URL Invalid char in url path 37\nserver big 12500 true\nclient big true 80 20 6f 6b 20 9f\n" },
  { name: "http-url-error-again", files: {"t.js":"// A request target's parse error again: a clientError listener that leaves the socket open gets the same error (code,\n// reason, bytesParsed) at each later read, as from node's parser, whichever llhttp refused the URL. Over a unix socket.\nconst http = require('http'), net = require('net'), path = require('path'), os = require('os');\nconst sock = path.join(os.tmpdir(), 'h7-' + process.pid + '.sock');\nlet errs = [];\nconst srv = http.createServer((req, res) => res.end('ok'));\nsrv.on('clientError', (e, s) => { errs.push(e.code + ' ' + e.reason + ' ' + e.bytesParsed); });\nconst run = (first) => new Promise((done) => {\n  errs = [];\n  const c = net.connect(sock, async () => {\n    for (const ch of [first, 'host: x\\r\\n\\r\\n', 'GET / HTTP/1.1\\r\\n\\r\\n']) { c.write(Buffer.from(ch, 'latin1')); await new Promise((r) => setTimeout(r, 60)); }\n    setTimeout(() => c.destroy(), 100);\n  });\n  c.on('data', () => {}).on('close', () => { console.log(JSON.stringify(first).slice(0, 24), errs.join(' | ')); done(); }).on('error', () => {});\n});\nsrv.listen(sock, async () => {\n  await run('GET /a\\x85 HTTP/1.1\\r\\n');\n  await run('GET http://x\\xe4/ HTTP/1.1\\r\\n');\n  await run('GET /a?\\x0c HTTP/1.1\\r\\n');\n  srv.close();\n});\n"}, args: ["t.js"], stdout: "\"GET /a\u0085 HTTP/1.1\\r\\n\" HPE_INVALID_URL Invalid char in url path 6 | HPE_INVALID_URL Invalid char in url path 6 | HPE_INVALID_URL Invalid char in url path 6\n\"GET http://x\u00e4/ HTTP/1.1 HPE_INVALID_URL Unexpected char in url server 12 | HPE_INVALID_URL Unexpected char in url server 12 | HPE_INVALID_URL Unexpected char in url server 12\n\"GET /a?\\f HTTP/1.1\\r\\n\" HPE_INVALID_URL Invalid characters in url 8 | HPE_INVALID_URL Invalid characters in url 8 | HPE_INVALID_URL Invalid characters in url 8\n" },
  // ... and its timeouts: a headersTimeout above requestTimeout is checked as node checks it, the two the other way round
  { name: "http-timeouts-swapped", files: { "t.js": "const http = require('http'), net = require('net');\nconst sock = require('path').join(require('os').tmpdir(), 'swap-' + process.pid + '.sock');\nconst srv = http.createServer({ requestTimeout: 500, headersTimeout: 500, connectionsCheckingInterval: 50 }, (req, res) => { req.resume(); req.on('end', () => res.end('done')); });\n// Above requestTimeout: node checks the two the other way round (headers 500 ms, the whole request 3 s).\nsrv.headersTimeout = 3000;\nsrv.listen(sock, () => {\n  const c = net.connect(sock, () => c.write('POST / HTTP/1.1\\r\\nHost: x\\r\\nContent-Length: 10\\r\\n\\r\\nabc'));\n  let got = '';\n  c.on('data', (d) => (got += d));\n  setTimeout(() => c.end('defghij'), 1000);\n  c.on('close', () => { console.log(got.split('\\r\\n')[0]); srv.close(); });\n});\n" }, args: ["t.js"], stdout: "HTTP/1.1 200 OK\n" },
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
  // ... from a rejection (an async function's require: hash libraries' loaders), on Firefox too: SpiderMonkey's errors have
  // no own stack, by which node told an error from another reason (scripts/build.mjs)
  { name: "fallback-rejected", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "(async () => { require('./x.node') })()"], fallback: { rerun: true }, stdout: "" },
  // ... or what the uncaught error was caused by: a napi-rs loader's "Cannot find native binding", its cause chain copies of each failed attempt (oxlint)
  { name: "fallback-cause", hostOnly: true, files: { "x.node": "not an addon", "load.mjs": "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url); let binding, errors = []; try { binding = require('./x.node') } catch (e) { errors.push(e) } try { binding ??= require('./x.wasi.cjs') } catch (e) { errors.push(e) } if (!binding) { const e = new Error('Cannot find native binding'); e.cause = errors.reduce((prev, cur) => { const x = new Error(cur.message); x.cause = prev; return x }, null); throw e }" }, args: ["load.mjs"], fallback: { rerun: true }, stdout: "" },
  // ---- a host child that falls back: rerun in the guest (here: exit 127, the harness has no guest), or 70 ----
  { name: "child-fallback", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "const cp = require('child_process'); const run = (code, opts, cb) => { const c = cp.spawn(process.execPath, ['-e', code], { stdio: 'pipe', ...opts }); let e = ''; c.stderr.on('data', (d) => (e += d)); c.on('exit', (status) => cb(status, e)); return c; }; run(\"require('./x.node')\", {}, (s1) => { const c = run(\"console.log('out'); require('./x.node')\", {}, (s2, e2) => { console.log(s1, s2, /needs regular node/.test(e2)); run(\"process.stdin.resume(); require('./x.node')\", {}, (s3) => console.log(s3)).stdin.end(); }); })"], stdout: "127 70 true\n127\n" },
  { name: "child-fallback-sync", hostOnly: true, files: { "x.node": "not an addon" }, args: ["-e", "const cp = require('child_process'); const a = cp.spawnSync(process.execPath, ['-e', \"require('./x.node')\"], { encoding: 'utf8' }); const b = cp.spawnSync(process.execPath, ['-e', \"console.log('out'); require('./x.node')\"], { encoding: 'utf8' }); console.log(a.status, b.status, b.stdout.trim(), /needs regular node/.test(b.stderr))"], stdout: "127 70 out true\n" },
  // A napi-rs substitute whose wasm build does not load here (rolldown's before 1.3.4: its loader needs
  // @napi-rs/wasm-runtime, not fetched with it) is no native addon either: the process runs in the guest.
  { name: "substitute-fallback", hostOnly: true, files: { "node_modules/@rolldown/binding-linux-x64-musl/package.json": '{ "name": "@rolldown/binding-linux-x64-musl", "version": "1.2.19" }', "node_modules/@rolldown/binding-linux-x64-musl/rolldown-binding.linux-x64-musl.node": "not an addon" }, args: ["-e", "const fs = require('fs'), d = '/workspace/.webpod/cache/npm-wasm/@rolldown/binding-wasm32-wasi@1.2.19'; fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(d + '/package.json', '{ \"version\": \"1.2.19\" }'); fs.writeFileSync(d + '/rolldown-binding.wasi.cjs', \"const { Worker } = require('node:worker_threads')\\nrequire('@napi-rs/wasm-runtime')\\n\"); const r = require('child_process').spawnSync(process.execPath, ['-e', \"require('./node_modules/@rolldown/binding-linux-x64-musl/rolldown-binding.linux-x64-musl.node')\"], { encoding: 'utf8' }); console.log(r.status, /unexpected napi-rs loader/.test(r.stderr))"], stdout: "127 false\n" },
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
  // ---- assert.ok of a falsy value without a message: an AssertionError ----
  { name: "assert-ok-falsy", files: { "t.js": "const assert = require('assert');\nfor (const f of [() => assert(0), () => assert.ok(''), () => assert.ok(null, undefined)]) {\n  try { f(); } catch (e) { console.log(e.name, e.code, JSON.stringify(e.actual), e.generatedMessage && /^The expression evaluated to a falsy value:|^\\S+ == true$/.test(e.message) ? 'generated message' : JSON.stringify(e.message)); }\n}\n" }, args: ["t.js"], stdout: "AssertionError ERR_ASSERTION 0 generated message\nAssertionError ERR_ASSERTION \"\" generated message\nAssertionError ERR_ASSERTION null generated message\n" },
  // ---- an O_EXCL open of a file that is there is EEXIST, and leaves it as it was ----
  { name: "fs-open-excl", files: {"t.js":"const fs = require('fs'), { O_CREAT, O_EXCL, O_TRUNC, O_RDWR, O_WRONLY } = fs.constants;\nconst show = (f) => JSON.stringify(fs.readFileSync(f, 'utf8'));\nfs.writeFileSync('keep', 'data');\ntry { fs.openSync('keep', 'wx'); } catch (e) { console.log('wx', e.code, show('keep')); }\ntry { fs.openSync('keep', O_CREAT | O_EXCL | O_TRUNC | O_RDWR); } catch (e) { console.log('flags', e.code, show('keep')); }\ntry { fs.writeFileSync('keep', 'x', { flag: 'wx' }); } catch (e) { console.log('writeFileSync wx', e.code, show('keep')); }\nfs.closeSync(fs.openSync('fresh', 'wx')); console.log('fresh', fs.statSync('fresh').size);\nfs.open('keep', 'wx', (e) => {\n  console.log('open wx', e.code, show('keep'));\n  fs.promises.open('keep', O_CREAT | O_EXCL | O_TRUNC | O_WRONLY).catch((e) => console.log('promises', e.code, show('keep')))\n    .then(() => { fs.closeSync(fs.openSync('keep', 'w')); console.log('w', show('keep')); });\n});\n"}, args: ["t.js"], stdout: "wx EEXIST \"data\"\nflags EEXIST \"data\"\nwriteFileSync wx EEXIST \"data\"\nfresh 0\nopen wx EEXIST \"data\"\npromises EEXIST \"data\"\nw \"\"\n" },
  { name: "fs-stat-through-symlink", files: { "t.js": "// The stat cache: a path through a symlink stats as node's after this process's changes under the directory's\n// own name: made, written, removed.\nconst fs = require('fs');\nfs.mkdirSync('real');\nfs.symlinkSync('real', 'alias');\nfs.symlinkSync('real/f', 'flink');\nconst t = (f) => { try { return f(); } catch (e) { return e.code; } };\nconsole.log('before', fs.existsSync('alias/f'), t(() => fs.statSync('alias/f').size), t(() => fs.statSync('flink').size), t(() => fs.readFileSync('alias/f', 'utf8')));\nfs.writeFileSync('real/f', 'abc');\nconsole.log('made', fs.existsSync('alias/f'), fs.statSync('alias/f').size, fs.statSync('flink').size, fs.readFileSync('alias/f', 'utf8'));\nfs.appendFileSync('real/f', 'defg');\nconsole.log('written', fs.statSync('alias/f').size, fs.statSync('flink').size, fs.lstatSync('flink').isSymbolicLink());\nfs.unlinkSync('real/f');\nconsole.log('removed', fs.existsSync('alias/f'), t(() => fs.statSync('flink').size), t(() => fs.readFileSync('alias/f', 'utf8')));\nfs.mkdirSync('real/d');\nconsole.log('a directory', fs.statSync('alias/d').isDirectory(), fs.readdirSync('alias').sort().join());\n" }, args: ["t.js"], stdout: "before false ENOENT ENOENT ENOENT\nmade true 3 3 abc\nwritten 7 7 true\nremoved false ENOENT ENOENT\na directory true d\n" },
  // ---- web streams that end ----
  { name: "webstream-end", files: {"t.js":"const { Readable } = require('stream');\n(async () => {\n  // A ReadableStream that ends: the reader is released at the end (web streams' lazyReadableReleasedError).\n  let k = 0;\n  const rs = new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 2)); if (++k > 3) return c.close(); c.enqueue(new Uint8Array(k)); } }, { highWaterMark: 0 });\n  let n = 0;\n  for await (const c of rs) n += c.length;\n  console.log('for await', n);\n  const r2 = new ReadableStream({ start(c) { c.enqueue('a'); c.close(); } }), rd = r2.getReader();\n  console.log(JSON.stringify(await rd.read()));\n  rd.releaseLock();\n  try { await rd.read(); } catch (e) { console.log(e.name, e.code, e.message); }\n  // undici's way (fetch's body): a node Readable as a web stream, read to its end.\n  let s = '';\n  for await (const c of Readable.toWeb(Readable.from([Buffer.from('xy'), Buffer.from('z')]))) s += Buffer.from(c).toString();\n  console.log('toWeb', s);\n  const res = new Response(new ReadableStream({ async pull(c) { await null; c.enqueue(new TextEncoder().encode('body')); c.close(); } }));\n  let b = '';\n  for await (const c of res.body) b += new TextDecoder().decode(c);\n  console.log('response', b);\n  // The other ways to read a body.\n  const stream = (s) => new ReadableStream({ async pull(c) { await new Promise((r) => setTimeout(r, 1)); c.enqueue(new TextEncoder().encode(s)); c.close(); } });\n  console.log('text', await new Response(stream('a stream')).text(), await new Response('a string').text());\n  console.log('json', JSON.stringify(await new Response(stream('{\"ok\":true}')).json()));\n  console.log('arrayBuffer', (await new Response(stream('12345')).arrayBuffer()).byteLength);\n})();\n"}, args: ["t.js"], stdout: "for await 6\n{\"value\":\"a\",\"done\":false}\nTypeError ERR_INVALID_STATE Invalid state: The reader is not attached to a stream\ntoWeb xyz\nresponse body\ntext a stream a string\njson {\"ok\":true}\narrayBuffer 5\n" },
  { name: "dom-exception", args: ["-e", "const r = AbortSignal.abort().reason; console.log(r instanceof DOMException, r.name, r.code, r.message); const t = AbortSignal.timeout(1); setTimeout(() => console.log(t.reason instanceof DOMException, t.reason.name), 50)"], stdout: "true AbortError 20 This operation was aborted\ntrue TimeoutError\n" },
  // ---- Blob: internalBinding('blob'), Response.blob(), File, object URLs, fs.openAsBlob, byte streams ----
  { name: "blob", args: ["-e","(async () => { const b = new Blob(['héllo ', new Uint8Array([119, 111]), new Blob(['rld'])], { type: 'Text/Plain' }); console.log(b.size, b.type, await b.text(), await b.slice(-5, -1).text(), new Uint8Array(await b.slice(1, 3).arrayBuffer()).join()); console.log(await new Blob([]).text() === '', (await new Blob(['x']).bytes?.())?.length ?? 1) })()"], stdout: "12 text/plain héllo world worl 195,169\ntrue 1\n" },
  { name: "blob-web", args: ["-e","(async () => { console.log(await (await new Response('resp').blob()).text()); const f = new File(['file body'], 'a.txt', { type: 'text/plain', lastModified: 1 }); console.log(f.name, f.size, f.lastModified, f instanceof Blob, await f.text()); const u = URL.createObjectURL(new Blob(['by url'])); const { resolveObjectURL } = require('buffer'); console.log(u.startsWith('blob:nodedata:'), await resolveObjectURL(u).text()); URL.revokeObjectURL(u); console.log(resolveObjectURL(u)); const fd = new FormData(); fd.append('f', new Blob(['part']), 'p.bin'); console.log(await fd.get('f').text(), fd.get('f').name) })()"], stdout: "resp\na.txt 9 1 true file body\ntrue by url\nundefined\npart p.bin\n" },
  { name: "fs-open-as-blob", files: {"data.txt":"from a file"}, args: ["-e","(async () => { const fs = require('fs'); const b = await fs.openAsBlob('data.txt', { type: 'text/plain' }); console.log(b.size, b.type, await b.text(), await b.slice(5).text()); fs.writeFileSync('data.txt', 'changed!'); try { await b.text() } catch (e) { console.log(e.name) } })()"], stdout: "11 text/plain from a file a file\nNotReadableError\n" },
  // ---- a stack read while one is formatted: V8's format, not Error.prepareStackTrace again ----
  { name: "stack-nested", files: {"t.js":"function named() { return new Error('x'); }\nError.prepareStackTrace = (err) => 'outer, inner: ' + new Error('inner').stack.split('\\n')[0] + ' ' + /^    at /.test(new Error('inner').stack.split('\\n')[1]);\nconsole.log(named().stack);\nError.prepareStackTrace = (err, sites) => { const o = {}; Error.captureStackTrace(o); return 'captured: ' + typeof o.stack + ' ' + sites.length; };\nconsole.log(named().stack.replace(/\\d+$/, 'n'));\nError.prepareStackTrace = undefined;\nconsole.log(named().stack.split('\\n')[0]);\n"}, args: ["t.js"], stdout: "outer, inner: Error: inner true\ncaptured: string n\nError: x\n" },
  // ---- module.register's hooks: a module's source the hooks thread transfers (over 4 KiB: not a pooled Buffer) reaches the thread that waits for it ----
  { name: "register-hooks-transfer", files: {"hooks.mjs":"export async function load(url, context, nextLoad) { return nextLoad(url, context); }\n","big.mjs":"export const x = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';\nexport default 42;\n","main.mjs":"import { register } from 'node:module';\nregister('./hooks.mjs', import.meta.url);\nconst m = await import('./big.mjs');\nconsole.log(m.default, m.x.length);\n"}, args: ["main.mjs"], stdout: "42 20000\n" },
  {"name":"fs-cp-mounts","files":{"cp.js":"// fs.cp between mounts (/tmp and /workspace: host mode's 9P shares): a mount's (dev, ino) is its own, so a directory of\n// one is no other's parent (create-react-router: a template unpacked in /tmp, copied to the project). The asynchronous\n// cp only: 0.2's host mode has no fs.cpSync.\nconst fs = require(\"fs\");\nconst cwd = process.cwd(), target = fs.statSync(cwd).ino;\n// a directory of /tmp whose inode number is the cwd's, where the two number their inodes alike (else one)\nconst made = [];\nlet src;\nfor (let i = 0; i < 20000; i++) { src = \"/tmp/cp-\" + process.pid + \"-\" + i; fs.mkdirSync(src); made.push(src); if (fs.statSync(src).ino >= target) break; }\nfs.writeFileSync(src + \"/f.txt\", \"hi\");\nfs.mkdirSync(src + \"/sub\");\nfs.writeFileSync(src + \"/sub/g.txt\", \"there\");\nconst list = (d) => { try { return fs.readdirSync(d, { recursive: true }).sort().join(\",\"); } catch (e) { return e.code; } };\nfs.cp(src, cwd + \"/out2\", { recursive: true }, (e) => {\n  console.log(\"cp\", e ? e.code : \"ok\", list(cwd + \"/out2\"));\n  fs.promises.cp(src, cwd + \"/out3\", { recursive: true }).then(() => {\n    console.log(\"promises.cp ok\", list(cwd + \"/out3\"));\n    // the other way: from the cwd into that directory of /tmp\n return fs.promises.cp(cwd + \"/out2\", src + \"/back\", { recursive: true }).then(() => console.log(\"back ok\", list(src + \"/back\")), => console.log(\"back\", e3.code));\n }, => console.log(\"promises.cp\", e2.code)).then(() => { for (const d of made) fs.rmSync(d, { recursive: true }); });\n});\n"},"args":["cp.js"],"stdout":"cp ok f.txt,sub,sub/g.txt\npromises.cp ok f.txt,sub,sub/g.txt\nback ok f.txt,sub,sub/g.txt\n"},
];
