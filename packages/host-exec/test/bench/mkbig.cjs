// big.cjs for load.js: async-heavy CommonJS sources (undici's bundle and acorn from node's source, as cached by the
// build: ~/.cache/webpod/node-src/v<version>, or NODE_SRC), each wrapped in a function that is never called, so
// loading it is compiling (and, in host mode, the await rewrite of impl-acf.js) only.
const fs = require('fs'), path = require('path'), os = require('os');
const version = require('../../node-version.json').version;
const src = process.env.NODE_SRC || path.join(process.env.WEBPOD_CACHE_DIR || path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'webpod'), 'node-src', 'v' + version);
const files = ['deps/undici/undici.js', 'deps/acorn/acorn/dist/acorn.js', 'deps/minimatch/index.js'].map((f) => path.join(src, f));
const parts = files.map((f) => 'function (module, exports, require) {\n' + fs.readFileSync(f, 'utf8').replace(/^#!.*/, '') + '\n}');
fs.writeFileSync(path.join(__dirname, 'big.cjs'), 'module.exports = [' + parts.join(',\n') + '];\n');
const text = fs.readFileSync(path.join(__dirname, 'big.cjs'), 'utf8');
console.log('big.cjs: ' + text.length + ' bytes, ' + (text.match(/\bawait\b/g) || []).length + ' awaits');
