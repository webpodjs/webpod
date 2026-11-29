#!/usr/bin/env node
// Merge probe JSON files (one per browser) into a Markdown capability table.
// Usage: node scripts/summarize.mjs <dir-with-json> [more dirs...]
// Writes to stdout and, when set, appends to $GITHUB_STEP_SUMMARY.

import { appendFile, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const SKIP = new Set(['browser', 'userAgent', 'device', 'sdk', 'results']);

const dirs = process.argv.slice(2);
if (dirs.length === 0) {
  console.error('usage: summarize.mjs <dir> [dir...]');
  process.exit(2);
}

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(p)));
    else if (entry.name.endsWith('.json')) out.push(p);
  }
  return out;
}

const results = [];
for (const dir of dirs) {
  for (const file of await walk(dir)) {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (data.results) {
      // Multi-page report (safari-probe.mjs with several --path): one column per page.
      for (const [path, r] of Object.entries(data.results)) {
        const mode = path.match(/^\/(noiso|coi-sw)\//)?.[1];
        results.push({ name: (data.browser ?? file) + (mode ? ` (${mode})` : ''), data: r });
      }
    } else {
      results.push({ name: data.browser ?? file, data });
    }
  }
}
results.sort((a, b) => a.name.localeCompare(b.name));
if (results.length === 0) {
  console.error('no probe results found');
  process.exit(1);
}

const keys = [...new Set(results.flatMap((r) => Object.keys(r.data)))].filter((k) => !SKIP.has(k));
const cell = (v) => (v === true ? '✅' : v === false ? '❌' : v === undefined ? '—' : String(v));
const lines = [
  '## WebPod browser capability matrix',
  '',
  `| feature | ${results.map((r) => r.name).join(' | ')} |`,
  `|---|${results.map(() => '---').join('|')}|`,
  ...keys.map((k) => `| ${k} | ${results.map((r) => cell(r.data[k])).join(' | ')} |`),
  '',
  ...results.map((r) => `- **${r.name}**: \`${r.data.userAgent ?? '?'}\``),
  '',
];
const md = lines.join('\n');
process.stdout.write(md);
if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, md);
