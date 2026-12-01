// Global lookups in a vm context against the same code in this one.
const vm = require('vm');
const code = 'var s = 0; for (var i = 0; i < N; i++) { s += Math.max(i, k) + (typeof Array === "function" ? 1 : 0); } s';
const N = Number(process.argv[2] ?? 300000);
const t0 = performance.now(); new Function('N', 'k', code.replace(/var /g, 'let ') + ';return s')(N, 1); const plain = performance.now() - t0;
const c = vm.createContext({ N, k: 1 });
const t1 = performance.now(); vm.runInContext(code, c); const ctxMs = performance.now() - t1;
const fn = vm.compileFunction('let s = 0; for (let i = 0; i < N; i++) { s += Math.max(i, k) + (typeof Array === "function" ? 1 : 0); } return s', [], { parsingContext: c });
const t2 = performance.now(); fn(); const cfMs = performance.now() - t2;
console.log(JSON.stringify({ N, plainMs: Math.round(plain), runInContextMs: Math.round(ctxMs), compileFunctionMs: Math.round(cfMs) }));
