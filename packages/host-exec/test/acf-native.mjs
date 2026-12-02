// The await rewrite (src/acf-scan.js; src/acf-rewrite.js where the scan gives up, as impl-acf.js does) on native
// node, to check that rewritten sources behave as the originals:
//   node --expose-internals --experimental-async-context-frame --import packages/host-exec/test/acf-native.mjs app.js
// V8 keeps the frames itself; __wp_acf is node's own AsyncContextFrame get/set (t: as it is), every CommonJS and ES
// module from a file is rewritten. ACF_ONLY / ACF_NOT=<regex>: the URLs rewritten (or not), to bisect; ACF_SCAN=0:
// acorn's parse for all; ACF_NATIVE_STATS=1: how many at exit. (A rewrite that changed what await (a, b) gives was
// found this way: next.)
import { createRequire, registerHooks } from 'node:module';
import { acfEdits, applyEdits, ACF_HINT } from '../src/acf-rewrite.js';
import { acfScan } from '../src/acf-scan.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
const { version } = createRequire(import.meta.url)('../node-version.json');
const nodeSrc = process.env.NODE_SRC || join(process.env.WEBPOD_CACHE_DIR || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'webpod'), 'node-src', 'v' + version);
const acorn = await import(join(nodeSrc, 'deps/acorn/acorn/dist/acorn.mjs'));
const require = createRequire(import.meta.url);
const ACF = require('internal/async_context_frame');
const none = {};
globalThis.__wp_acf = { c: () => ACF.current(), k: (f) => { if (f !== none) ACF.set(f); return none; }, v: (x) => x, t: (x) => x, n: none };
let n = 0, scanned = 0, failed = 0;
const rewrite = (src, module) => {
  if (!ACF_HINT.test(src)) return src;
  const parse = (c, m) => acorn.parse(c, { ecmaVersion: 'latest', sourceType: m ? 'module' : 'script', allowHashBang: true, allowReturnOutsideFunction: !m, allowAwaitOutsideFunction: m });
  let e = process.env.ACF_SCAN === '0' ? null : acfScan(src, { module });
  if (e) scanned++;
  else try { e = acfEdits(src, parse(src, module), (c) => parse(c, false)); } catch { failed++; return src; }
  n++;
  return e.length ? applyEdits(src, e) : src;
};
registerHooks({
  load(url, context, nextLoad) {
    const r = nextLoad(url, context);
    if (!url.startsWith('file:') || !(r.format === 'commonjs' || r.format === 'module' || (r.format == null && /\.c?js$/.test(url)))) return r;
    if (r.source == null) r.source = require('fs').readFileSync(new URL(url));
    if (process.env.ACF_ONLY && !new RegExp(process.env.ACF_ONLY).test(url)) return r;
    if (process.env.ACF_NOT && new RegExp(process.env.ACF_NOT).test(url)) return r;
    const src = typeof r.source === 'string' ? r.source : Buffer.from(r.source).toString('utf8');
    return { ...r, source: rewrite(src, r.format === 'module') };
  },
});
process.on('exit', () => { if (process.env.ACF_NATIVE_STATS) process.stderr.write('acf-native: ' + n + ' rewritten (' + scanned + ' by the scan), ' + failed + ' failed\n'); });
