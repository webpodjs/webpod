#!/usr/bin/env node
// A/B of the execution origin's control port: fixtures/exec-bench alternately in the page and
// in the execution origin (A B A B ...), on the fixture server (node server.mjs, staged like
// pod-boot). BROWSERS=chromium,firefox,webkit ROUNDS=2; OUT=<file> writes the raw results.
import { writeFileSync } from 'node:fs';
import * as playwright from 'playwright';

const base = process.env.BASE ?? 'http://localhost:4173';
const rounds = Number(process.env.ROUNDS ?? 2);
const results = [];
for (const name of (process.env.BROWSERS ?? 'chromium').split(',')) {
  const browser = await playwright[name].launch();
  for (let i = 0; i < rounds; i++) {
    for (const exec of [0, 1]) {
      const page = await browser.newPage();
      await page.goto(`${base}/exec-bench/index.html?exec=${exec}&pod=bench-${name}-${i}-${exec}-${Date.now()}`);
      const r = await page.evaluate(() => window.__bench);
      await page.close();
      results.push({ browser: name, version: browser.version(), round: i, ...r });
      console.log(name, exec ? 'exec ' : 'page ', JSON.stringify(r));
    }
  }
  await browser.close();
}
if (process.env.OUT) writeFileSync(process.env.OUT, JSON.stringify(results, null, 1));
