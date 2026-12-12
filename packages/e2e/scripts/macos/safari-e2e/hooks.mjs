// Module hooks for run.mjs: a spec's './fixtures' (and '@playwright/test') is the WebDriver shim; a relative import
// without an extension from a .ts file is that .ts file.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const shim = new URL('./shim.mjs', import.meta.url).href;
export async function resolve(specifier, context, next) {
  if (specifier === '@playwright/test' || ((specifier === './fixtures' || specifier === './fixtures.ts') && context.parentURL?.includes('/tests/'))) return { url: shim, shortCircuit: true };
  if (specifier.startsWith('.') && !/\.[a-z]+$/.test(specifier) && context.parentURL?.endsWith('.ts')) {
    const u = new URL(specifier + '.ts', context.parentURL);
    if (existsSync(fileURLToPath(u))) return { url: u.href, shortCircuit: true };
  }
  return next(specifier, context);
}
