// A subset of Playwright Test's API on WebDriver (safaridriver): test(), expect(), and a page of goto, evaluate,
// waitForTimeout, waitForFunction, reload. run.mjs runs what the specs register.
import { isDeepStrictEqual, inspect } from 'node:util';
export const registered = [];
class Skip extends Error {}
export const test = Object.assign((name, a, b) => registered.push({ name, fn: typeof a === 'function' ? a : b }), {
  skip: (cond, why) => { if (cond === undefined || cond === true) throw new Skip(why ?? 'skipped'); },
  fixme: (cond, why) => { if (cond === undefined || cond === true) throw new Skip(why ?? 'fixme'); },
  slow: () => {}, setTimeout: () => {}, describe: Object.assign((n, f) => f(), { configure: () => {}, serial: (n, f) => f() }),
  beforeEach: () => {}, afterEach: () => {}, beforeAll: () => {}, afterAll: () => {}, use: () => {}, info: () => ({ annotations: [] }),
});
test.Skip = Skip;
// (toEqual as Playwright's: undefined properties do not count)
const clean = (v) => Array.isArray(v) ? v.map(clean) : v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype ? Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, clean(x)])) : v;
const show = (v) => inspect(v, { depth: 6, breakLength: 200 }).slice(0, 2000);
// toEqual's equality, with the asymmetric matchers (expect.any, stringMatching, objectContaining, ...)
const ASYM = Symbol('asym');
const asym = (f, name) => ({ [ASYM]: f, toString: () => name, [inspect.custom]: () => name });
function eq(a, e) {
  if (e && e[ASYM]) return e[ASYM](a);
  if (Object.is(a, e)) return true;
  if (typeof a !== 'object' || typeof e !== 'object' || !a || !e) return false;
  if (Array.isArray(a) !== Array.isArray(e)) return false;
  if (Array.isArray(a)) return a.length === e.length && a.every((x, i) => eq(x, e[i]));
  if (a instanceof RegExp || e instanceof RegExp) return String(a) === String(e);
  const ka = Object.keys(a).filter((k) => a[k] !== undefined), ke = Object.keys(e).filter((k) => e[k] !== undefined);
  return ka.length === ke.length && ke.every((k) => eq(a[k], e[k]));
}
export function expect(actual, message) {
  const make = (neg) => {
    const check = (ok, what) => { if (ok === neg) throw new Error((message ? message + ': ' : '') + (neg ? 'not ' : '') + what + '\n  actual: ' + show(actual)); };
    const m = {
      toEqual: (e) => check(eq(actual, e), 'toEqual ' + show(e)),
      toStrictEqual: (e) => check(isDeepStrictEqual(actual, e), 'toStrictEqual ' + show(e)),
      toBe: (e) => check(Object.is(actual, e), 'toBe ' + show(e)),
      toBeUndefined: () => check(actual === undefined, 'toBeUndefined'),
      toBeDefined: () => check(actual !== undefined, 'toBeDefined'),
      toBeNull: () => check(actual === null, 'toBeNull'),
      toBeTruthy: () => check(!!actual, 'toBeTruthy'),
      toBeFalsy: () => check(!actual, 'toBeFalsy'),
      toContain: (e) => check(actual?.includes?.(e) ?? false, 'toContain ' + show(e)),
      toMatch: (e) => check(typeof actual === 'string' && (e instanceof RegExp ? e.test(actual) : actual.includes(e)), 'toMatch ' + show(e)),
      toBeGreaterThan: (e) => check(actual > e, 'toBeGreaterThan ' + e),
      toBeGreaterThanOrEqual: (e) => check(actual >= e, 'toBeGreaterThanOrEqual ' + e),
      toBeLessThan: (e) => check(actual < e, 'toBeLessThan ' + e),
      toBeLessThanOrEqual: (e) => check(actual <= e, 'toBeLessThanOrEqual ' + e),
      toHaveLength: (e) => check(actual?.length === e, 'toHaveLength ' + e),
      toHaveProperty: (k, v) => check(actual != null && k in Object(actual) && (v === undefined || isDeepStrictEqual(actual[k], v)), 'toHaveProperty ' + k),
      toMatchObject: (e) => check(Object.entries(e).every(([k, v]) => (v && typeof v === 'object' && !v[ASYM] && !Array.isArray(v) ? expectOk(() => expect(actual?.[k]).toMatchObject(v)) : eq(actual?.[k], v))), 'toMatchObject ' + show(e)),
      toBeInstanceOf: (c) => check(actual instanceof c, 'toBeInstanceOf'),
      toContainEqual: (e) => check(Array.isArray(actual) && actual.some((x) => eq(x, e)), 'toContainEqual ' + show(e)),
    };
    return m;
  };
  const m = make(false);
  m.not = make(true);
  return m;
}
const expectOk = (f) => { try { f(); return true; } catch { return false; } };
expect.any = (C) => asym((v) => v != null && (v.constructor === C || v instanceof C || (C === Number && typeof v === 'number') || (C === String && typeof v === 'string') || (C === Boolean && typeof v === 'boolean')), 'Any<' + C.name + '>');
expect.anything = () => asym((v) => v != null, 'Anything');
expect.stringMatching = (re) => asym((v) => typeof v === 'string' && (re instanceof RegExp ? re.test(v) : v.includes(re)), 'StringMatching ' + re);
expect.stringContaining = (x) => asym((v) => typeof v === 'string' && v.includes(x), 'StringContaining ' + x);
expect.objectContaining = (o) => asym((v) => v != null && Object.entries(o).every(([k, x]) => eq(v[k], x)), 'ObjectContaining ' + show(o));
expect.arrayContaining = (arr) => asym((v) => Array.isArray(v) && arr.every((x) => v.some((y) => eq(y, x))), 'ArrayContaining ' + show(arr));
expect.closeTo = (n, d = 2) => asym((v) => Math.abs(v - n) < 10 ** -d / 2, 'CloseTo ' + n);
expect.poll = (fn, o = {}) => {
  const timeout = o.timeout ?? 5000;
  const wrap = (neg) => new Proxy({}, { get: (_, name) => async (...a) => {
    const end = Date.now() + timeout;
    for (;;) {
      const v = await fn();
      try { const m = expect(v, o.message); (neg ? m.not : m)[name](...a); return; }
      catch (e) { if (Date.now() > end) throw e; }
      await new Promise((r) => setTimeout(r, 100));
    }
  } });
  const m = wrap(false);
  m.not = wrap(true);
  return m;
};
export async function runProbe(page, path) {
  await page.goto(path);
  return page.evaluate(() => window.__webpodProbe);
}
export async function waitAcrossReloads(page, fn, timeoutMs = 15000) { return page.waitForFunction(fn, null, { timeout: timeoutMs }); }

/** A WebDriver session's page: its window (handle), frames, and its context's new pages (windows of the session). */
export function webdriverPage(wd, base, handle = null, current = { handle: null, frame: null }) {
  const raw = async (method, path, body) => {
    const r = await fetch(wd.url + '/session/' + wd.id + path, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json();
    if (j.value?.error) throw new Error(j.value.error + ': ' + j.value.message);
    return j.value;
  };
  // (this page's window, its top frame or the frame given, before each command)
  const focus = async (frame = null) => {
    if (handle === null) handle = await raw('GET', '/window');
    if (current.handle !== handle) { await raw('POST', '/window', { handle }); current.handle = handle; current.frame = null; }
    if (current.frame !== frame) {
      await raw('POST', '/frame', { id: null });
      if (frame) await raw('POST', '/frame', { id: frame });
      current.frame = frame;
    }
  };
  let inFrame = null;
  const call = async (method, path, body) => { await focus(inFrame); return raw(method, path, body); };
  // An evaluate runs in the background of the page (no WebDriver request waits for it: safaridriver's and node's
  // timeouts), polled; TRACE_EVAL=1 traces its pod's spawns, shell commands and fetches (window.__trace) and prints them.
  let evals = 0;
  const exec = async (fn, arg) => {
    const id = ++evals + '-' + Date.now();
    const trace = process.env.TRACE_EVAL ? 'const t0 = Date.now(); const log = (s) => w.__trace.push(Math.round((Date.now() - t0) / 100) / 10 + "s " + s);' +
      'const pod = w.__pod; if (pod && !pod.__traced) { pod.__traced = true; const sp = pod.spawn.bind(pod); pod.spawn = (c, a, o) => { log("spawn " + c + " " + JSON.stringify(a || []).slice(0, 200)); const p = sp(c, a, o); p.exit?.then((x) => log("exit " + c + " " + JSON.stringify(x)), () => {}); return p; }; const f = pod.fetch?.bind(pod); if (f) pod.fetch = (...x) => { log("fetch " + String(x[0]).slice(0, 120)); return f(...x).then((r) => (log("fetched " + r.status), r), (e) => (log("fetch error " + e), Promise.reject(e))); }; }' +
      'if (w.__sh && !w.__sh.__traced) { const s0 = w.__sh; w.__sh = (c) => { log("sh " + String(c).slice(0, 200)); return s0(c).then((r) => (log("sh done " + JSON.stringify(r).slice(0, 200)), r), (e) => (log("sh error " + e), Promise.reject(e))); }; w.__sh.__traced = true; }' : '';
    const start = 'const w = window; w.__trace = w.__trace || []; w.__evals = w.__evals || {}; const id = arguments[1]; w.__evals[id] = null;' + trace +
      'try { Promise.resolve((' + fn.toString() + ')(arguments[0])).then((v) => { w.__evals[id] = { ok: v === undefined ? null : v, undef: v === undefined }; }, (e) => { w.__evals[id] = { err: String(e && e.stack || e) }; }); } catch (e) { w.__evals[id] = { err: String(e && e.stack || e) }; } return 1;';
    await call('POST', '/execute/sync', { script: start, args: [arg ?? null, id] });
    let seen = 0;
    for (let i = 0; ; i++) {
      await new Promise((r) => setTimeout(r, i < 20 ? 50 : 500));
      const st = await call('POST', '/execute/sync', { script: 'const w = window, r = w.__evals && w.__evals[arguments[0]]; if (r) delete w.__evals[arguments[0]]; return [r === undefined ? { err: "the page went (a navigation or reload) before the evaluate ended" } : r, (w.__trace || []).slice(arguments[1])]', args: [id, seen] });
      for (const l of st[1]) console.log('     [trace] ' + l);
      seen += st[1].length;
      if (st[0]) { if (st[0].err) throw new Error('page.evaluate: ' + st[0].err); return st[0].undef ? undefined : st[0].ok; }
    }
  };
  const page = {
    inFrame: async (el, f) => { inFrame = el; try { return await f(); } finally { inFrame = null; } },
    // (then its load, as Playwright's goto waits for it)
    goto: async (u) => {
      const target = new URL(u, base).href;
      await call('POST', '/url', { url: target });
      // (iOS's navigate of a new window returns before it leaves about:blank)
      for (let i = 0; i < 600; i++) { const st = await exec(() => [document.readyState, location.href]).catch(() => ['', '']); if (st[0] === 'complete' && st[1] !== 'about:blank') break; await new Promise((r) => setTimeout(r, 100)); }
    },
    reload: () => call('POST', '/refresh', {}),
    evaluate: exec,
    waitForTimeout: (ms) => new Promise((r) => setTimeout(r, ms)),
    waitForFunction: async (fn, arg, o = {}) => {
      const end = Date.now() + (o.timeout ?? 30000);
      for (;;) {
        try { const v = await exec(fn, arg); if (v) return { jsonValue: async () => v }; } catch (e) { if (Date.now() > end) throw e; }
        if (Date.now() > end) throw new Error('waitForFunction: timeout');
        await new Promise((r) => setTimeout(r, 200));
      }
    },
    on: () => {}, url: () => call('GET', '/url'),
    // (then another window of the session is the current one: a new window needs one)
    close: async () => { await focus(null); const left = await raw('DELETE', '/window'); current.handle = null; current.frame = null; if (left?.length) { await raw('POST', '/window', { handle: left[0] }); current.handle = left[0]; } },
    context: () => contextOf(wd, base, current),
    // A frame whose URL matches (frame({ url })): its own page object, the commands in it
    frame: (o) => frameOf(o),
    frames: () => [],
    click: async (sel) => { const el = await call('POST', '/element', { using: 'css selector', value: sel }); await call('POST', '/element/' + Object.values(el)[0] + '/click', {}); },
  };
  return page;
  async function frameOfAsync(o) {
    await focus(null);
    const els = await raw('POST', '/elements', { using: 'css selector', value: 'iframe' });
    for (const el of els) {
      await raw('POST', '/frame', { id: el });
      const href = await raw('POST', '/execute/sync', { script: 'return location.href', args: [] });
      await raw('POST', '/frame', { id: null });
      const u = o?.url;
      if (!u || (u instanceof RegExp ? u.test(href) : typeof u === 'function' ? u(new URL(href)) : href.includes(u))) return el;
    }
    return null;
  }
  function frameOf(o) {
    // (Playwright's frame() is synchronous: the frame is looked up at its first command)
    let el;
    const sub = webdriverPage(wd, base, handle, current);
    const run = (name) => async (...a) => { el ??= await frameOfAsync(o); if (!el) throw new Error('no frame ' + String(o?.url)); return sub.inFrame(el, () => sub[name](...a)); };
    return { evaluate: run('evaluate'), click: run('click'), waitForFunction: run('waitForFunction') };
  }
}

/** A WebDriver session as a browser context: new pages are new windows of it. setOffline has no WebDriver means. */
export function contextOf(wd, base, current = { handle: null, frame: null }) {
  return {
    newPage: async () => {
      const r = await fetch(wd.url + '/session/' + wd.id + '/window/new', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'tab' }) });
      const j = await r.json();
      if (j.value?.error) throw new Error(j.value.error + ': ' + j.value.message);
      return webdriverPage(wd, base, j.value.handle, current);
    },
    pages: () => [],
    setOffline: () => { throw new test.Skip('context.setOffline: no WebDriver means for it in Safari'); },
    close: async () => {},
  };
}
/** Playwright's request fixture, on node's fetch. */
export const request = {
  get: async (u, o = {}) => { const { BASE } = await import('../../../tests/env.ts'); const r = await fetch(new URL(u, BASE), { headers: o.headers }); const body = Buffer.from(await r.arrayBuffer()); return { status: () => r.status, ok: () => r.ok, headers: () => Object.fromEntries(r.headers), text: async () => body.toString(), json: async () => JSON.parse(body.toString()), body: async () => body }; },
};
