// Copies the ring implementation from @webpodjs/abi so the SDK's dist/ has no runtime imports, and host-exec's tool
// resolver (src/tools/resolve.js: what a wpm launcher runs), which the controller routes pod.spawn's tools with.
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
copyFileSync(new URL("../../abi/src/ring.ts", import.meta.url), new URL("../src/host/ring.ts", import.meta.url));
const resolve = readFileSync(new URL("../../host-exec/src/tools/resolve.js", import.meta.url), "utf8");
writeFileSync(new URL("../src/host-exec/tool-resolve.ts", import.meta.url), "// @ts-nocheck\n// Copied from packages/host-exec/src/tools/resolve.js by scripts/sync-abi.mjs: edit that file.\n" + resolve);
