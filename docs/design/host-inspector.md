# Host inspector: debugging host processes in place

Status: **implemented** (host-exec's `src/inspector/`: `instrument.js`, `runtime.js`, `agent.js`, `mailbox.js`, `io.js`, `process.js` (the chunk `inspector`), `inspector-worker.js`; the inspector binding in `impl-inspector.js`; the SDK controller's `inspector-open`; the routes; tests: `packages/host-exec/test/inspector-cases.js` (natively and in Chromium, Firefox and WebKit), `test/js-debug.mjs`). Builds on the user guide's host processes page ([../host-exec.md](../host-exec.md), "Debugging") and on host-exec's code coverage (`packages/host-exec/src/coverage.js`), whose compile hooks it shares.

## 1. Problem

A host process runs Node's JavaScript library in a browser Worker, on the realm's engine (V8, SpiderMonkey or JavaScriptCore). The engine's own debugger is not reachable from a page: there is no V8 inspector a Worker can open, and no debugging protocol on the other engines. So up to 0.5 a node started with an inspector option (`--inspect`, `--inspect-brk`, `--inspect-wait`, in `NODE_OPTIONS` too) ran in the guest instead (a fallback at its start), where the guest's native node has V8's inspector, and one that called `inspector.open()` (VS Code's JavaScript debugger's bootloader) fell back there too.

That works, but the program then runs on emulated Linux: it starts in seconds instead of milliseconds, its file system calls are tens of times slower, and it is a different process from the one the user ran without the debugger. Debugging a vite server, a test runner or an IDE's extension host this way is slow enough to be impractical, and a debugger that changes where the program runs hides host-mode bugs instead of finding them.

Goal: a node started with an inspector option stays a host process and serves the Chrome DevTools Protocol (CDP) on its inspector port, as native node does, so that a CDP client inside the pod (VS Code's js-debug in a host process, the guest's tools, the app through `pod.net.connect`) debugs it: breakpoints, stepping, call stack, scopes and variables, evaluation, pause on exceptions, `debugger;`, console messages, source maps.

Non-goals (this version): live edit (`Debugger.setScriptSource`), `restartFrame`, heap snapshots and the sampling profilers, async stack traces, debugging node's own lib, debugging `worker_threads` threads (`NodeWorker`), and inspecting what JavaScript cannot see (a promise's state, a proxy's target). These answer CDP errors; the process keeps running on the host.

## 2. Approach

The engine cannot pause a Worker from outside, but code can pause itself: a Worker may block in `Atomics.wait`. So, as coverage counts blocks by instrumenting the code host mode compiles, the inspector **instruments the program's code with probes** that the debugger arms, and a paused program waits inside a probe, serving the debugger's requests from there, synchronously, on its own objects. The CDP endpoint lives on another thread, since the paused thread runs no event loop.

```
CDP client (js-debug, ...) --TCP, the pod's port space--> io Worker --mailbox (SharedArrayBuffer)--> debuggee (the host process's Worker)
                                                                  <------------- MessagePort ---------------
```

- **Debuggee** (the host process's Worker): its code instrumented (section 3) on a runtime (`runtime.js`: what the probes call), and a debugger agent (`agent.js`) that implements the CDP domains (section 5) on the process's own objects. They are the chunk `inspector` (`process.js` is its entry), loaded when the process opens its inspector: a process without one loads nothing and instruments nothing.
- **io Worker** (`inspector-worker.js`, next to `worker.js`: `net-client.js`, `inspector/io.js`, `inspector/mailbox.js` as one classic script, no node lib): the HTTP and WebSocket endpoint node's inspector serves (section 4). It does not pause and holds none of the program's objects: it frames messages.
- **Channel**: io to debuggee through a mailbox on a `SharedArrayBuffer` (`mailbox.js`: a header of int32s, the pause word, the bytes written and read, a counter the io bumps and `Atomics.notify`s, and a ring of length-prefixed UTF-8 messages); debuggee to io by a `MessagePort`, which a blocked Worker can still post to. While the program runs, the io also posts a poke on the port with each write, and the agent takes the mailbox's messages in its event loop; while it is paused (or waits for a debugger, or for its sessions to go at the end), it waits on the counter in `Atomics.wait`. The io raises the pause word for `Debugger.pause`, after the message is in the mailbox, which the probes of a loop's body read (`Atomics.load`): a busy loop stops at its next iteration.

The process opens its inspector with `inspector-open` (like `listen`, it blocks on `ctl` for `{ port, req } | { error }`), with the mailbox and the port's other end. The controller (the SDK's `HostExecController`) starts the io Worker, gives it a net Worker host socket of its own (`<pid>/inspector`), holds the port for it as a process's `listen` (net Worker and guest agent: section 4), and hands it the mailbox, the port, the address and the target's title and URL. It ends it with the process (or `inspector-close`). At its end the process posts a bye: the io closes its sessions' connections (a WebSocket close, then FIN), sets a word of the mailbox, and the process waits for that (up to 1 s) before it exits, so that a debugger and js-debug's watchdog see the end at once.

## 3. Instrumentation

Only while the inspector is open, and only code that host mode compiles from `file:` URLs (CommonJS, ES modules, `require()` of ES modules, `vm.Script`, `vm.compileFunction`; never node's lib), at the places coverage instruments (`impl-misc.js`, `impl-esm.js`, `impl-vm.js`: `lazy.js`'s `coverage` facade routes them to the inspector while it is open). As coverage's, the rewrite only adds text, never a line break (but after all of a top level's source, which may end in a line comment), so positions map back (`positionMap` of its edits: stack traces, `Function.prototype.toString` and every position the agent reports are the file's), and it composes with the rewrites that follow (`AsyncLocalStorage`'s, `import()`'s). Each insertion is marked with its length (` /*@wp<n>*/`), so `strip()` takes them out of a function's source (`Function.prototype.toString`, previews).

For a script of id `S`, a function `F` of depth `D` (the top level: 0) and a breakable location `K`:

- **Breakable locations**: the start of each statement (but function declarations, imports, directives, empty statements), a loop's test and update (as V8's: an expression probe `(PROBE, test)`), a function's closing brace (its end, for stepping) and a concise arrow's body. The script's table of them (line, column, function, block scope, offset, flags: end, `debugger`, return, in a `try` with a `catch`) answers `Debugger.getPossibleBreakpoints` and resolves breakpoints (V8's rule: the first location at or after the requested line and column).
- **Probe**: `__wp_b$S[K]&&__wp_d.h(S,K,__wp_aD,BLK,()=>this)`. `__wp_b$S` is the script's byte map, whose bits the agent sets (a breakpoint, a step, a script's first statement for an instrumentation breakpoint or `--inspect-brk`, a `debugger;`). Unarmed, a probe is a load and a branch. The first probe of a loop's body also reads the pause word: `(Atomics.load(__wp_P,0)|__wp_b$S[K])`. A script's top level keeps its completion value (`vm.runInThisContext`'s result): there a probe is a block of a declaration (`{let __wp_v=...}`).
- **Scopes**: each function's body starts with a function declaration of its scope's accessor, `function __wp_aD(__wp_i,__wp_s,__wp_v){...}`: binding `__wp_i` read, or written with `__wp_v` when `__wp_s` (only the assignable ones), `-1` the enclosing function's accessor (`__wp_a(D-1)`, lexically there: the closure scopes are the enclosing activations' live bindings). The block scopes around a statement are an arrow of the same shape in its probe (`BLK`, 0 when none), made only when the probe fires; the frame's `this` a thunk (`()=>this`, which a derived constructor's TDZ makes throw: no `this` then). No `eval` is added. The names are the declarations' (parameters, `var`, `let`, `const`, `class`, function declarations, imports), from the AST; the accessors' own names are `__wp_` names, so that no binding of the program is hidden.
- **Two tiers**: the program's own code (outside `node_modules`) is the full tier, which also keeps a shadow stack of `(S, F, accessor)` entries: `__wp_d.e(S,F,__wp_aD)` on entry, `return __wp_d.o((x))` and `__wp_d.o()` at the end of the body, `await` and `yield` leave and enter it again (`__wp_d.r`, `__wp_d.g`, `__wp_d.y`; a `for await`'s iterable wrapped, `__wp_d.fa`), and each `catch` and `finally` block heals it (`__wp_d.k`: the entries a throw went past are gone). Code under `node_modules` is the lean tier: probes and accessors only. The shadow stack gives an outer frame's scopes; without it (the lean tier) only the paused frame has scopes. An event loop's turn (`impl-loop.js`) clears the shadow stack: nothing of the program's is below it.
- **The call stack** at a pause is the engine's (`Error.captureStackTrace` with V8's CallSites, which `stack-trace.js` gives every engine, their positions the files'): its frames in instrumented scripts, the paused one's location and scopes from its probe, the others' locations from their CallSites and their scopes from the shadow stack (matched in order by script and function).
- **Exceptions**: `throw x` is `throw __wp_d.th(S,K,__wp_aD,BLK,()=>this,(x))`, where pause on exceptions stops (at the throw, with its scopes). Caught or not is predicted from the try blocks with a catch around the throw and around the call sites of the stack's frames (the script's `tries` ranges). An exception the engine throws (`null.x`) does not pause.
- **Scripts**: the agent reports each instrumented script (`Debugger.scriptParsed`: URL, hash, line counts, `sourceMapURL` from its `//# sourceMappingURL=`, `isModule`) with its source (`Debugger.getScriptSource`), before its code runs.

Code compiled before the inspector opened (`inspector.open()` late in a program) has no probes: its scripts are not reported, and a breakpoint there does not bind. A program started with an inspector option, or a preload that opens it (js-debug's bootloader), has every one of its scripts instrumented. While the inspector is open coverage instruments nothing (a gap: the two are not on at once).

## 4. The inspector endpoint

As node's (`src/inspector_socket_server.cc`, `src/inspector_agent.cc`):

- **Options** (`boot.js inspectorOptions`): `--inspect[=[host:]port]`, `--inspect-brk`, `--inspect-wait`, `--inspect-port` (`--debug-port`), on the command line and in `NODE_OPTIONS`; `inspector.open(port, host, wait)`, `inspector.url()`, `inspector.waitForDebugger()`, `inspector.close()` (the inspector binding: `open`, `url`, `isEnabled`, `waitForDebugger`, `callAndPauseOnStart`, `console`, `consoleCall`); `process.debugPort`. Default `127.0.0.1:9229`; port 0 a free one. On stderr `Debugger listening on ws://<host>:<port>/<uuid>` and `For help, see: https://nodejs.org/en/docs/inspector`, `Starting inspector on <host>:<port> failed: address already in use` when the port is taken (the program runs on), `Debugger attached.`, and `Waiting for the debugger to disconnect...` at the end while a session is connected: then the sessions that asked (`NodeRuntime.notifyWhenWaitingForDisconnect`) get `NodeRuntime.waitingForDisconnect`, else `Runtime.executionContextDestroyed` (what js-debug takes for the end), and the process waits for them to go. The inspector is opened before the program's first script (preloads too); `--inspect-wait` and `--inspect-brk` wait there for `Runtime.runIfWaitingForDebugger`, and `--inspect-brk` pauses at the main script's first statement (`Break on start`, CommonJS or ES module: the first probe of the script the main path names).
- **HTTP**: `GET /json`, `/json/list`, `/json/version` (`Browser: node.js/<version>`, `Protocol-Version: 1.1`), `/json/activate/<id>`; a WebSocket at `/<uuid>`. Several sessions at once, each with its own enabled domains, breakpoints and objects.
- **Port space**: the port is held as a host process's `listen` holds one: in the net Worker (other host processes, `pod.fetch`, `pod.net.connect`) and in the guest through its agent (`curl localhost:9229/json/list` in a terminal), `EADDRINUSE` against both. `pod.net.on("listen")` reports it with `inspector: true`.

## 5. Protocol coverage

What js-debug, Chrome DevTools and node's `node inspect` use when they attach to node:

| Domain | Methods and events |
|---|---|
| Runtime | `enable` / `disable` (`executionContextCreated` of the process's one context, the console messages buffered before), `runIfWaitingForDebugger`, `evaluate` (indirect eval, `require` with `includeCommandLineAPI`, `replMode`'s top-level `await`, `throwOnSideEffect`: only expressions that read), `callFunctionOn`, `getProperties` (own and accessor properties, `[[Prototype]]`, a Map's and Set's `[[Entries]]`, a date's value), `awaitPromise`, `releaseObject`, `releaseObjectGroup`, `getIsolateId`, `getHeapUsage`, `globalLexicalScopeNames`, `compileScript` / `runScript`, `addBinding` / `bindingCalled`, `consoleAPICalled` (node's console methods are wrapped in the binding's `consoleCall`, as node's), `exceptionThrown`, remote objects with previews |
| Debugger | `enable` / `disable`, `scriptParsed`, `getScriptSource`, `setBreakpointByUrl` (`url`, `urlRegex`, `scriptHash`, `condition`), `setBreakpoint`, `removeBreakpoint`, `breakpointResolved`, `getPossibleBreakpoints`, `setBreakpointsActive`, `setSkipAllPauses`, `pause`, `resume`, `stepOver`, `stepInto`, `stepOut`, `continueToLocation`, `paused` / `resumed` (`callFrames` with `scopeChain`: block, local, closure, module or script, global; reasons `other`, `step`, `exception`, `instrumentation`, `Break on start`), `evaluateOnCallFrame`, `setVariableValue`, `setPauseOnExceptions`, `setInstrumentationBreakpoint`, `setBlackboxPatterns` (stepping into such a script goes on), `setAsyncCallStackDepth` (accepted, no async frames) |
| NodeRuntime | `enable`, `notifyWhenWaitingForDisconnect` / `waitingForDisconnect` |
| Profiler, NodeWorker | `enable` / `disable` (accepted, nothing else) |
| Others | an error (`'<method>' wasn't found`), as for a domain node does not have |

`evaluateOnCallFrame` (and a breakpoint's condition) compiles a function of the frame's bindings (innermost first, a name once), `new Function(...names, "return [eval(expr), [...names]]")`, calls it with the frame's `this`, and writes the bindings it changed back through their accessors (`x = 5` in the Debug Console). Stepping: into arms every probe; over arms the probes of the paused frame's function and of its callers', and pauses at one whose engine stack is no deeper than the paused one's (across an `await`, the function's next probe); out, its callers'. The in-process `node:inspector` `Session` keeps what it had (coverage).

## 6. Routing

The routes that sent `--inspect*` to the guest, the SDK's (`route.ts`, `pod.spawn`), host-exec's for a host process's children (`spawn-route.js`) and the guest's node shim (`shim.rs`, a node started in the guest), keep such a process on the host. The shim does so when the host announces the runner `node --inspect` (`runners_needed`; an older SDK does not, and the node stays in the guest). `WEBPOD_INSPECT=guest` in the environment (and `WEBPOD_NODE=guest`) still runs it in the guest. `--experimental-network-inspection` (js-debug's launch adds it) runs on the host too. A child of a debugged process inherits its options as in node (a second `--inspect=9229` fails to bind and runs on; js-debug's bootloader opens port 0).

## 7. Security boundary

- **What it gives**: whoever connects to the inspector port runs arbitrary code in the debuggee, as with native node. The debuggee is a host process: it can already do what host processes can (the pod's files, network and ports), in the execution origin's Workers. The inspector adds no channel to the app's origin and no capability beyond the pod.
- **Who can reach it**: only what reaches the pod's port space, which is what native node's `127.0.0.1` is inside the pod: the guest's programs, host processes, and the app (`pod.fetch`, `pod.net.connect`). Previews are refused: `pod.net.expose` of an inspector port fails (`EACCES`), so a preview URL never carries it; a host given as `0.0.0.0` only adds the guest's own address, as with any listener. The io checks the HTTP `Host` header as node does (an IP address or `localhost`, against DNS rebinding) and refuses a WebSocket upgrade with an `Origin` other than DevTools'.
- **Evaluation**: `evaluate`, `callFunctionOn` and `evaluateOnCallFrame` compile in the debuggee's realm, with the program's own capabilities. Nothing a client sends is evaluated in the io Worker or the controller.
- **Without the inspector** no code is instrumented, no chunk is loaded, no Worker is started and no port is held. What remains for every process: node's console methods go through the binding's `consoleCall` (one call more, which reports to sessions only when there are some), and an event loop's turn and a compile check whether an inspector is open.

## 8. Performance

Measured with host-exec's harness (`test/run.mjs --project`), Chromium, Firefox and WebKit (Playwright), two runs each:

| | plain | inspector open, no client | a debugger attached |
|---|---|---|---|
| `vite dev` (6.3) ready | 0.46–0.66 s | 1.38–1.67 s | 1.37–1.71 s |
| its first two responses (`/`, `/src/main.js`) | 0.05–0.15 s | 0.12–0.27 s | 0.16–0.25 s |

Natively (node 22.23.5): ready in 0.11–0.19 s, the responses in 0.04 s, with or without the inspector.

Against the guest, which ran such a node up to 0.5 (one Mac, Playwright's WebKit; the guest's on 0.5.0's release, a `node-fast` pod of its execution origin; the host's on host-exec's harness; two runs each, the first one's cold cache in parentheses):

| `vite dev` | host, plain | host, inspector open | host, a debugger attached | guest, plain | guest, `--inspect` | guest, a debugger attached |
|---|---|---|---|---|---|---|
| ready | 0.22–0.24 s | 0.54–0.57 s | 0.56–0.57 s | 13.8–14.9 s | 13.5 s (95.6 s) | 16.1–25.1 s |
| first two responses | 0.03–0.05 s | 0.08–0.09 s | 0.08 s | 3.0–4.2 s | 3.4 s (20.1 s) | 4.3–4.7 s | The cost is the instrumentation of what runs (vite's bundles, in the lean tier) and the slower code. On a CPU-bound worst case (TypeScript's `tsc` checking the SDK, natively with the instrumentation applied by `test/inspector-native.mjs`): 2.5 s plain, 5.9 s with all of it in the lean tier, 9.4 s with all of it in the full tier.

VS Code's JavaScript debugger (js-debug 1.140's DAP server, a host process, `test/js-debug.mjs`): its default launch of a small program, from the start of js-debug to the first breakpoint, 1.4 s in Chromium (0.6 s natively); with a child it also debugs, the run (two breakpoints, the stack, the scopes, an evaluation at each) takes 2.5–2.7 s (1.8 s natively).

## 9. Tests

- **The instrumentation on native node** (`test/inspector-native.mjs`, `node --import`): programs and packages (npm, TypeScript's `tsc`) run instrumented as they do without.
- **Protocol scenarios** (`test/inspector-cases.js`, part of `test/run.mjs --net` and `--native --net`): a CDP client starts a node with an inspector option as its child and prints what it sees; the transcript is native node's: `/json/list` and `/json/version`, `--inspect-brk`'s break on start (CommonJS and ES module), a breakpoint by URL before its script loaded and its hit, a conditional breakpoint, step over and out (across `await` too), a frame's scopes and its variables (a binding in its TDZ), `evaluateOnCallFrame`, `setVariableValue` and its effect, `debugger;`, pause on a caught exception, `Debugger.pause` of a busy loop and a write that ends it, console messages, `--inspect-wait`, global evaluation with `require`, previews, properties, `callFunctionOn`, an exception's details, a second inspector on a taken port, the end's wait for the debugger to disconnect. `INSPECT_HARNESS=test/inspector-host.mjs` runs them on native node with the host inspector's code (its io on a thread with node's net), for working on it.
- **js-debug** (`test/js-debug.mjs`): its DAP server launches a program as VS Code's F5 does (bootloader, watchdog), with a child; breakpoints in both, the stack, scopes, variables, evaluation, continue, the end; compared with native node.
- **Routing**: the SDK's `routeTopLevel` and the agent's `plan` and `runners_needed` (unit tests).
