#!/usr/bin/env node
// The static assets' _headers (build.sh): this directory's _headers, then for each version from 0.3.0 on a rule that
// lets its preview worker take the scope "/" from its version directory (Service-Worker-Allowed: its relay serves the
// preview at the origin's root). Older versions' relays register their worker in their directory: their files
// keep the headers they were deployed with (a rule for every version's worker added the header to theirs too).
// Usage: node headers.mjs <version>...   (prints the file)
import { readFileSync } from "node:fs";

/** Whether a version's relay serves its preview at the origin's root (0.3.0 on, pre-releases of 0.3.0 too). */
export const atRoot = (version) => {
  const [major, minor] = version.split(".").map((n) => parseInt(n, 10));
  return major > 0 || minor >= 3;
};

/** `base` (_headers) with the rules of `versions`. */
export function headersFor(base, versions) {
  const rules = versions.filter(atRoot).map((v) => `/v${v}/preview-serviceworker.js\n  Service-Worker-Allowed: /\n`);
  return base.replace(/\n*$/, "\n") + rules.join("");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.stdout.write(headersFor(readFileSync(new URL("./_headers", import.meta.url), "utf8"), process.argv.slice(2)));
}
