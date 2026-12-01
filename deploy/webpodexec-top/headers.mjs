// Prints webpodexec.top's _headers: for every version, the headers its own @webpodjs/vite-plugin gives an execution
// origin's files (executionHeaders(path, hosts), hosts "*"), on the paths of that version's directory. A path that
// several blocks match gets every block's headers, and a second CSP would only narrow the first: so the only block
// on every path is the one without a CSP, and each CSP block is on paths no other CSP block matches.
// Usage: node headers.mjs <dist> <version>...   (<dist>/plugins/v<version>: the plugin's dist, build.sh)
import { pathToFileURL } from "node:url";
import { join } from "node:path";

export const HOSTS = ["*"];

/** The _headers text for `versions`, given `headersOf(version)` = that version's executionHeaders. */
export function headersFile(versions, headersOf) {
  const block = (path, h) => `${path}\n${Object.entries(h).map(([k, v]) => `  ${k}: ${v}\n`).join("")}`;
  const blocks = [
    "# Headers of webpodexec.top's static assets (build.sh, from each version's @webpodjs/vite-plugin).\n",
    // Every file, as the plugin's root: cross-origin isolated, embeddable by any app.
    block("/*", headersOf(versions.at(-1))(`/`, HOSTS)),
    // Under /webpod/ only versions' directories, whose files never change.
    block("/webpod/*", { "Cache-Control": "public, max-age=31536000, immutable" }),
  ];
  for (const v of versions) {
    const h = headersOf(v);
    const base = `/webpod/v${v}`;
    const csp = (path) => ({ "Content-Security-Policy": h(path, HOSTS)["Content-Security-Policy"] });
    blocks.push(block(`${base}/sdk/exec-frame.html`, csp(`${base}/sdk/exec-frame.html`)));
    for (const dir of ["engine", "fs-worker", "net-worker", "host-exec"]) {
      const c = csp(`${base}/${dir}/x.js`);
      if (c["Content-Security-Policy"]) blocks.push(block(`${base}/${dir}/*`, c));
    }
  }
  return blocks.join("");
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [dist, ...versions] = process.argv.slice(2);
  const plugins = {};
  for (const v of versions) plugins[v] = (await import(pathToFileURL(join(dist, "plugins", `v${v}`, "index.js")).href)).executionHeaders;
  process.stdout.write(headersFile(versions, (v) => plugins[v]));
}
