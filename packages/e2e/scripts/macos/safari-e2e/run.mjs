// Runs e2e specs (packages/e2e/tests) in Safari or the iOS Simulator's Safari through safaridriver, their assertions
// as Playwright's (shim.mjs); the fixture servers are server.mjs's (start it first, with the same PORT etc.). README.md.
//   node --import ./scripts/macos/safari-e2e/register.mjs scripts/macos/safari-e2e/run.mjs [--ios] [--grep text] tests/<spec>.ts...
// WEBDRIVER (default http://127.0.0.1:4444): safaridriver -p 4444; SIM: the simulator's UDID (--ios).
import { registered, test, webdriverPage, contextOf, request } from './shim.mjs';
import { BASE } from '../../../tests/env.ts';
const args = process.argv.slice(2);
const ios = args.includes('--ios');
const gi = args.indexOf('--grep'), grep = gi >= 0 ? args[gi + 1] : null;
const files = args.filter((a, i) => a.endsWith('.ts') && args[i - 1] !== '--grep');
const wdUrl = process.env.WEBDRIVER ?? 'http://127.0.0.1:4444';
const caps = ios ? { platformName: 'iOS', browserName: 'safari', 'safari:useSimulator': true, ...(process.env.SIM ? { 'safari:deviceUDID': process.env.SIM } : {}) } : { browserName: 'safari' };
const results = [];
// (a test's evaluate left running when its page went: as Playwright's, not this run's end)
process.on('unhandledRejection', (e) => console.log('     (unhandled: ' + String(e?.message ?? e).slice(0, 200) + ')'));
for (const f of files) {
  const before = registered.length;
  await import(new URL('../../../' + f, import.meta.url).href);
  for (const t of registered.slice(before)) {
    if (grep && !t.name.includes(grep)) continue;
    const s = await (await fetch(wdUrl + '/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ capabilities: { alwaysMatch: caps } }) })).json();
    if (!s.value?.sessionId) { results.push({ file: f, name: t.name, status: 'error', message: JSON.stringify(s.value) }); console.log('ERR  ' + f + ' > ' + t.name + ': no session: ' + JSON.stringify(s.value)); continue; }
    const wd = { url: wdUrl, id: s.value.sessionId };
    await fetch(wdUrl + '/session/' + wd.id + '/timeouts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ script: 600000, pageLoad: 120000 }) });
    const t0 = Date.now();
    let status = 'passed', message = '';
    const current = { handle: null, frame: null };
    try { await t.fn({ page: webdriverPage(wd, BASE, null, current), context: contextOf(wd, BASE, current), request, browserName: 'webkit', ephemeralPage: null }); }
    catch (e) { if (e instanceof test.Skip) { status = 'skipped'; message = e.message; } else { status = 'failed'; message = String(e?.stack ?? e).slice(0, 4000); } }
    await fetch(wdUrl + '/session/' + wd.id, { method: 'DELETE' }).catch(() => {});
    const r = { file: f, name: t.name, status, ms: Date.now() - t0, message };
    results.push(r);
    console.log((status === 'passed' ? 'ok  ' : status === 'skipped' ? 'skip' : 'FAIL') + ' ' + f + ' > ' + t.name + ' (' + r.ms + ' ms)' + (message ? '\n     ' + message.split('\n').slice(0, 12).join('\n     ') : ''));
  }
}
console.log(JSON.stringify({ summary: { passed: results.filter((r) => r.status === 'passed').length, failed: results.filter((r) => r.status === 'failed' || r.status === 'error').length, skipped: results.filter((r) => r.status === 'skipped').length } }));
