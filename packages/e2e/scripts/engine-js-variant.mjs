#!/usr/bin/env node
// Diagnostic variants of a QEMU-Wasm engine build's qemu-system-x86_64.js. The wasm is not
// touched; only the emscripten JS glue is rewritten. Matches the (41bb831) build; it fails
// loudly when a pattern is missing in another build.
//
//   node scripts/engine-js-variant.mjs nowaitasync <in.js> <out.js>
//     emscripten's pthread mailbox never uses Atomics.waitAsync (falls back to postMessage).
//   node scripts/engine-js-variant.mjs instr <in.js> <out.js> [report-path]
//     per-thread counters, POSTed with a synchronous XHR at most every 2 s (pthreads never return
//     to their event loop, so fetch() would never be sent) to report-path (default
//     /__report?id=jsstats, served by server.mjs; read back with GET /__report/jsstats):
//       lj / ljTime          longjmps (JS SjLj: throw Infinity) and ms from throw to invoke_* catch
//       n                    TB modules (instantiate_wasm calls); mod / inst / slot / set / gfa /
//                            total = ms in new Module, new Instance, getEmptyTableSlot, table.set,
//                            getFunctionAddress and the whole instantiate_wasm
//       exc / excMsg         non-longjmp exceptions caught by invoke_*
//       hist                 [now, lj, ljTime, n, mod, inst, slot, set, gfa, total, tableLength]
//     Counters are only posted from those call sites, so a gap in hist means the thread made none.
import { readFileSync, writeFileSync } from 'node:fs';

const [mode, input, output, report = '/__report?id=jsstats'] = process.argv.slice(2);
if (!['nowaitasync', 'instr'].includes(mode) || !input || !output) {
  console.error('usage: engine-js-variant.mjs nowaitasync|instr <in.js> <out.js> [report-path]');
  process.exit(2);
}
let s = readFileSync(input, 'utf8');
const rep = (a, b) => {
  if (!s.includes(a)) throw new Error('pattern not found: ' + a.slice(0, 80));
  s = s.replace(a, b);
};

if (mode === 'nowaitasync') {
  rep('if(typeof Atomics.waitAsync==="function"){var wait=Atomics.waitAsync(', 'if(false){var wait=Atomics.waitAsync(');
} else {
  rep('function instantiate_wasm(){',
    'var __st={tid:Math.random().toString(36).slice(2,8),exc:0,excMsg:[],lj:0,ljT:0,ljTime:0,ljMax:0,n:0,slice:0,mod:0,inst:0,reg:0,slot:0,set:0,gfa:0,total:0,maxTotal:0,rm:0,len:0,last:0,hist:[]};' +
    'function __stPost(){var now=performance.now();if(now-__st.last<2000)return;__st.last=now;__st.len=wasmTable.length;' +
    '__st.hist.push([Math.round(now),__st.lj,Math.round(__st.ljTime),__st.n,Math.round(__st.mod),Math.round(__st.inst),Math.round(__st.slot),Math.round(__st.set),Math.round(__st.gfa),Math.round(__st.total),__st.len]);' +
    'if(__st.hist.length>200)__st.hist.shift();' +
    'try{var x=new XMLHttpRequest();x.open("POST",' + JSON.stringify(report) + ',false);x.setRequestHeader("Content-Type","application/json");x.send(JSON.stringify(__st))}' +
    'catch(e){if(!__st.err){__st.err=1;console.log("[stats] xhr "+e)}}}' +
    'function instantiate_wasm(){var __t0=performance.now();');
  rep('const wasmBytes=new Uint8Array(HEAP8.slice(wasm_begin,wasm_begin+wasm_size));',
    'const wasmBytes=new Uint8Array(HEAP8.slice(wasm_begin,wasm_begin+wasm_size));__st.slice+=performance.now()-__t0;');
  rep('const mod=new WebAssembly.Module(wasmBytes);const inst=new WebAssembly.Instance(mod,{"env":{"buffer":wasmMemory},"helper":helper});Module.__wasm32_tb.inst_gc_registry.register(inst,"instance");const fidx=addFunction(inst.exports.start,"ii");return fidx}',
    'var __t2=performance.now();const mod=new WebAssembly.Module(wasmBytes);var __t3=performance.now();__st.mod+=__t3-__t2;' +
    'const inst=new WebAssembly.Instance(mod,{"env":{"buffer":wasmMemory},"helper":helper});var __t4=performance.now();__st.inst+=__t4-__t3;' +
    'Module.__wasm32_tb.inst_gc_registry.register(inst,"instance");__st.reg+=performance.now()-__t4;' +
    'const fidx=addFunction(inst.exports.start,"ii");var tt=performance.now()-__t0;__st.total+=tt;if(tt>__st.maxTotal)__st.maxTotal=tt;__st.n++;__stPost();return fidx}');
  rep('var addFunction=(func,sig)=>{var rtn=getFunctionAddress(func);if(rtn){return rtn}var ret=getEmptyTableSlot();try{setWasmTableEntry(ret,func)}',
    'var addFunction=(func,sig)=>{var __a=performance.now();var rtn=getFunctionAddress(func);var __b=performance.now();__st.gfa+=__b-__a;if(rtn){return rtn}' +
    'var ret=getEmptyTableSlot();var __c=performance.now();__st.slot+=__c-__b;try{setWasmTableEntry(ret,func);__st.set+=performance.now()-__c}');
  rep('function remove_module_js(){', 'function remove_module_js(){__st.rm++;');
  rep('__emscripten_throw_longjmp=()=>{throw Infinity};', '__emscripten_throw_longjmp=()=>{__st.lj++;__st.ljT=performance.now();__stPost();throw Infinity};');
  const n = s.split('catch(e){stackRestore(sp);').length - 1;
  if (!n) throw new Error('no invoke_* wrappers found');
  s = s.split('catch(e){stackRestore(sp);').join(
    'catch(e){stackRestore(sp);if(e!==e+0){__st.exc++;if(__st.excMsg.length<20)__st.excMsg.push(String(e&&e.stack||e).slice(0,300));__stPost()}' +
    'if(__st.ljT){var __d=performance.now()-__st.ljT;__st.ljTime+=__d;if(__d>__st.ljMax)__st.ljMax=__d;__st.ljT=0}');
}
writeFileSync(output, s);
console.log(mode + ': wrote ' + output + ' (' + s.length + ' bytes)');
