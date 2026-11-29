#!/usr/bin/env node
// Summarizes engine-diag-linux.mjs results: node scripts/engine-diag-summary.mjs <result.json>...
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
const s = (ms) => (ms == null ? '—' : (ms / 1000).toFixed(1));
console.log('| run | browser | q | env | outcome | channels s | init ready s | shell s | TB @5/10/15/30/60 s |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const f of process.argv.slice(2)) {
  const r = JSON.parse(readFileSync(f, 'utf8'));
  const d = r.diag ?? {};
  const st = d.final ?? d.samples?.at(-1)?.state ?? {};
  const tb = [5, 10, 15, 30, 60].map((t) => {
    const x = d.samples?.find((x) => Math.round(x.tMs / 1000) === t);
    if (!x) return '';
    return x.jit?.tbCount ?? (x.qmpStatus?.timeout ? 'to' : '–');
  });
  const env = Object.entries(r.env ?? {}).map(([k, v]) => k.replace(/^JSC_/, '') + '=' + v).join(' ');
  console.log('| ' + [basename(f, '.json'), r.browser + ' ' + r.version, r.q, env || '—', d.outcome, s(st.channelsMs), s(st.readyMs), s(st.shellMs), tb.join(' / ')].join(' | ') + ' |');
}
