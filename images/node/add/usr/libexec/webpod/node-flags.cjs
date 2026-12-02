// webpod: the V8 flags of the image's node wrapper (V8's tiers for an emulated CPU) out of
// process.execArgv. Tools pass execArgv on in their children's NODE_OPTIONS (next build's workers, next dev's
// server), and node exits 9 on a V8 flag there. The wrapper puts the flags on the command line, where V8 takes them
// before it starts, then this: the flags before it in execArgv are the wrapper's. A process that preloads it without
// the wrapper (a child of process.execPath: fork() passes execArgv on, or a NODE_OPTIONS made of it) gets them here,
// once its main thread runs: WEBPOD_NODE_FLAGS, else the wrapper's.
"use strict";
const argv = process.execArgv;
const at = argv.indexOf("--require=" + __filename);
if (at > 0) argv.splice(0, at);
else if (require("worker_threads").isMainThread) {
  const flags = process.env.WEBPOD_NODE_FLAGS ?? "--no-maglev --no-sparkplug --invocation-count-for-turbofan=30000 --invocation-count-for-osr=8000";
  if (flags.trim()) require("v8").setFlagsFromString(flags);
}
