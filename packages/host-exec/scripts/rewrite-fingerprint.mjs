// The rewrites' fingerprints, the versions of their caches: the AsyncLocalStorage rewrite's (src/impl-acf.js,
// $WEBPOD_ACF_CACHE/v<acf>) and the ES module rewrite's (src/impl-esm.js, its files e<esm>-... in that directory). What
// makes a rewrite's output goes in, nothing else, so a release that changes other code keeps the caches: for the
// AsyncLocalStorage one acf-rewrite.js, acf-scan.js and acorn-scopes.js whole, impl-acf.js between its "rewrite
// fingerprint" markers and node's acorn; for the ES module one that fingerprint, impl-esm.js and worker.js (the URLs it
// writes) between their markers and node's acorn-walk. scripts/build.mjs puts them in dist/host-node.js.
import { createHash } from "node:crypto";

export const BEGIN = "// rewrite fingerprint: begin", END = "// rewrite fingerprint: end";

/** The parts of text between its markers (each on a line of its own, in pairs); throws when there are none or one is unpaired. */
export function marked(name, text) {
  const lines = text.split("\n"), out = [];
  let open = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === BEGIN) { if (open >= 0) throw new Error(name + ":" + (i + 1) + ": a rewrite fingerprint begin inside another"); open = i; }
    else if (t === END) { if (open < 0) throw new Error(name + ":" + (i + 1) + ": a rewrite fingerprint end without its begin"); out.push(lines.slice(open + 1, i).join("\n")); open = -1; }
  }
  if (open >= 0) throw new Error(name + ":" + (open + 1) + ": a rewrite fingerprint begin without its end");
  if (!out.length) throw new Error(name + ": no rewrite fingerprint markers");
  return out;
}

const sha = (parts) => { const h = createHash("sha256"); for (const p of parts) h.update(p).update("\0"); return h.digest("hex").slice(0, 12); };

/** read(file): src/<file>'s text; acorn, acornWalk: node's (deps/acorn/acorn/dist/acorn.js, deps/acorn/acorn-walk/dist/walk.js). */
export function rewriteFingerprints(read, { acorn, acornWalk }) {
  const acf = sha([read("acf-rewrite.js"), read("acf-scan.js"), read("acorn-scopes.js"), ...marked("impl-acf.js", read("impl-acf.js")), acorn]);
  const esm = sha([acf, ...marked("impl-esm.js", read("impl-esm.js")), ...marked("worker.js", read("worker.js")), acornWalk]);
  return { acf, esm };
}
