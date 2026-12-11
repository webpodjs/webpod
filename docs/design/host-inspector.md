# Host inspector: debugging host processes in place

Status: **proposed**. Builds on the user guide's host processes page ([../host-exec.md](../host-exec.md)) and on host-exec's code coverage (`packages/host-exec/src/coverage.js`), whose source instrumentation it shares.

## 1. Problem

A host process runs Node's JavaScript library in a browser Worker, on the realm's engine (V8, SpiderMonkey or JavaScriptCore). The engine's own debugger is not reachable from a page: there is no V8 inspector a Worker can open, and no debugging protocol on the other engines. So today a node started with an inspector option (`--inspect`, `--inspect-brk`, `--inspect-wait`, in `NODE_OPTIONS` too) or that calls `inspector.open()` runs in the guest instead (a fallback at its start), where the guest's native node has V8's inspector.

That works, but the program then runs on emulated Linux: it starts in seconds instead of milliseconds, its file system calls are tens of times slower, and it is a different process from the one the user ran without the debugger (another node, other timings, guest-only paths). Debugging a vite server, a test runner or an IDE's extension host this way is slow enough to be impractical, and a debugger that changes where the program runs hides host-mode bugs instead of finding them.

Goal: a node started with an inspector option stays a host process and serves the Chrome DevTools Protocol (CDP) on its inspector port, as native node does, so that a CDP client inside the pod (VS Code's js-debug in a host process, the guest's tools, the app through `pod.net.connect`) debugs it: breakpoints, stepping, call stack, scopes and variables, evaluation, pause on exceptions, `debugger;`, console messages, source maps.

Non-goals (first version): live edit (`Debugger.setScriptSource`), `restartFrame`, heap snapshots and the sampling profilers (`HeapProfiler`, `Profiler.start`), async stack traces, debugging node's own lib, debugging `worker_threads` threads (`NodeWorker`), and inspecting engine internals no JavaScript can see (a promise's state, a function's `[[Scopes]]`, a proxy's target). These answer CDP errors; the process keeps running on the host.

## 2. Approach

The engine cannot pause a Worker from outside, but code can pause itself: a Worker may block in `Atomics.wait`. So, as coverage counts blocks by instrumenting the code host mode compiles, the inspector **instruments the program's code with probes** that the debugger arms, and a paused program waits inside a probe, serving the debugger's requests from there, synchronously, on its own objects. The CDP endpoint itself lives on another thread, since the paused thread runs no event loop.

```
CDP client (js-debug, ...) --TCP, pod's port space--> inspector io Worker --SAB mailbox--> debuggee (host process Worker)
                                                     <--------- postMessage -------------
```

- **Debuggee** (the host process's Worker): its code instrumented (section 3), a debugger agent (`src/inspector/agent.js`, a lazy chunk like coverage) that implements the CDP domains (section 5) on the process's own objects.
- **Inspector io Worker** (`dist/inspector-io.js`, no node lib): the HTTP and WebSocket endpoint node's inspector serves (section 4). It does not pause and does not hold any of the program's objects: it frames messages, nothing more.
- **Channel**: io to debuggee through a mailbox on a `SharedArrayBuffer` (a ring of CDP messages, a word the io bumps and `Atomics.notify`s); debuggee to io by `postMessage`, which a blocked Worker can still send. While the program runs, the agent takes the mailbox's messages in its event loop (`Atomics.waitAsync` on the word where the engine has it, else a poke message the io posts with each write); while it is paused, it waits on the word in `Atomics.wait`. Every probe also reads one word of the mailbox, the pause request, so `Debugger.pause` stops a busy loop too.

The controller (the SDK's `HostExecController`) starts the io Worker when a process opens its inspector (a `inspector-open` message, answered as `listen` is, synchronously on `ctl`), gives it a net client of its own (as each process has) and the mailbox, and holds its port in the pod's port space with the same code as a process's `listen` (net Worker and guest agent: section 4). It ends it with the process.

## 3. Instrumentation

Only while the inspector is open, and only code that host mode compiles from `file:` URLs (CommonJS, ES modules, `require()` of ES modules, `vm.Script`, `vm.compileFunction`; under `node_modules` too, where breakpoints are often set; never node's lib), at the points where coverage instruments today (`impl-misc.js`, `impl-esm.js`, `impl-vm.js`). The rewrite has coverage's properties: it only adds text, never a line break, so positions map back (`positionMap`: stack traces, `Function.prototype.toString` and every position the agent reports are the file's), and it composes with the rewrites that follow it (`AsyncLocalStorage`'s, `import()`'s, direct `eval`'s) as coverage's does. Both may be on at once (coverage's first).

For each script, with `id` its CDP `scriptId` and `k` a breakable location:

- **Breakable locations**: the start of each statement (V8's statement positions), the `return` of a function, a `debugger;`, and the function's end (for step out and the frame's last location). The script's table of them, mapped to the file's lines and columns, answers `Debugger.getPossibleBreakpoints` and resolves breakpoints (V8's rule: the first location at or after the requested line and column).
- **Probe** at each location: `$s.k=k,($P[0]|$b[k])&&$h(k,$s,()=>[..],(i,v)=>{..})` (names abbreviated: the real ones are `__wp_` names, as coverage's): `$s.k` records the frame's current location (an integer store), `$b` is the script's breakpoint byte map, `$P[0]` the mailbox's pause and step word. Unarmed, a probe is a store, a load and a branch. Armed, `$h` (the agent) decides whether to pause (a breakpoint's condition, a step's target frame, the pause request) and the two closures are created only then: a getter of the bindings visible at that statement (each wrapped for its temporal dead zone) and a setter of the assignable ones, from the parser's scopes (`acorn-scopes.js`). No `eval` is added: a function keeps the engine's optimizations.
- **Frames**: each function starts with `const $s=$e(fn,this,new.target)` (arguments are its parameters' bindings) and its body runs in a `try { } catch (e) { $x(e,$s); throw e } finally { $o($s) }`: a shadow call stack with each frame's function, `this`, current location and, through the probes, its scopes. Closure scopes are the enclosing function's frame record, kept by the closure as any captured variable. An `await` and a `yield` leave the frame and enter it again when the function resumes (the same places as the `AsyncLocalStorage` rewrite's, `acf-rewrite.js`), so the stack is the synchronous one, as V8's.
- **Exceptions**: `$x` is where pause on exceptions stops, in the innermost instrumented frame the exception goes through (where V8 would stop at the throwing expression: the same frame for a `throw` of the program's, its caller's line for one of a built-in). Caught or uncaught is predicted as V8 does, from the `try` blocks with a `catch` that are open in the shadow stack (each such block counts itself in its frame), a promise rejection with no handler yet counting as uncaught.
- **Scripts**: the agent reports each instrumented script (`Debugger.scriptParsed`: url, hash, line counts, `sourceMapURL` from its `//# sourceMappingURL=`, `isModule`) with its source as the file has it (`Debugger.getScriptSource`), before its first statement runs, where `Debugger.setInstrumentationBreakpoint` (`beforeScriptExecution`, `beforeScriptWithSourceMapExecution`: js-debug's way to set breakpoints in source-mapped files before they run) may pause.

Code compiled before the inspector opened (`inspector.open()` late in a program) has no probes: its scripts are reported (their source is known), but a breakpoint there does not bind (`Debugger.breakpointResolved` never comes), as for code V8 cannot break in. A program started with an inspector option, or a preload that opens it (js-debug's bootloader), has every one of its scripts instrumented.

## 4. The inspector endpoint

As node's (`src/inspector_socket_server.cc`):

- **Options**: `--inspect[=[host:]port]`, `--inspect-brk`, `--inspect-wait`, `--inspect-port`, `--inspect-publish-uid`, on the command line and in `NODE_OPTIONS`; `inspector.open(port, host, wait)`, `inspector.url()`, `inspector.waitForDebugger()`, `inspector.close()`; `process.debugPort`. Default `127.0.0.1:9229`; port 0 a free one. `Debugger listening on ws://<host>:<port>/<uuid>` and `For help, see: https://nodejs.org/en/docs/inspector` on stderr, `Starting inspector on <host>:<port> failed: address already in use` when it is taken (the program runs on, as node's), `Debugger attached.`, `Waiting for the debugger to disconnect...` at the end while a client is connected (`NodeRuntime.waitingForDisconnect`). `--inspect-brk` pauses at the main script's first statement, `--inspect-wait` and `waitForDebugger()` wait for `Runtime.runIfWaitingForDebugger`.
- **HTTP**: `GET /json`, `/json/list`, `/json/version` (`Browser: node.js/<version>`, `Protocol-Version: 1.1`), `/json/protocol` absent (404, as a build without it); a WebSocket at `/<uuid>`. Several sessions at once, each with its own breakpoints and enabled domains, as V8's.
- **Port space**: the port is held as a host process's `listen` holds one: in the net Worker (other host processes, `pod.fetch`, `pod.net.connect`) and in the guest through its agent (`curl localhost:9229/json/list` in a terminal, a debugger in the guest), `EADDRINUSE` against both. `pod.net.on("listen")` reports it with `inspector: true`.

## 5. Protocol coverage

What js-debug, Chrome DevTools and node's own `node inspect` use when they attach to node:

| Domain | Methods and events |
|---|---|
| Runtime | `enable` / `disable` (`executionContextCreated` of the process's one context), `runIfWaitingForDebugger`, `evaluate` (global, `includeCommandLineAPI`: `require`), `callFunctionOn`, `getProperties` (own and accessor properties, `[[Prototype]]`, the internal properties JavaScript can compute: a Map's and Set's entries, a bound function's target, a date's value), `releaseObject`, `releaseObjectGroup`, `getIsolateId`, `globalLexicalScopeNames`, `compileScript` / `runScript`, `consoleAPICalled` (node's console calls, as node's `consoleCall` sends them besides writing stdout), `exceptionThrown`, remote objects with previews |
| Debugger | `enable` / `disable`, `scriptParsed`, `getScriptSource`, `setBreakpointByUrl` (`url`, `urlRegex`, `scriptHash`, condition), `setBreakpoint`, `removeBreakpoint`, `breakpointResolved`, `getPossibleBreakpoints`, `setBreakpointsActive`, `setSkipAllPauses`, `pause`, `resume`, `stepOver`, `stepInto`, `stepOut`, `continueToLocation`, `paused` / `resumed` (`callFrames` with `scopeChain`: local, block, closure, module, global), `evaluateOnCallFrame`, `setVariableValue`, `setPauseOnExceptions`, `setInstrumentationBreakpoint`, `setBlackboxPatterns` / `setBlackboxedRanges` (stepping skips them), `setAsyncCallStackDepth` (accepted, no async frames) |
| Profiler | coverage, as today's in-process `Session` (`startPreciseCoverage`, `takePreciseCoverage`, ...) |
| NodeRuntime | `enable`, `notifyWhenWaitingForDisconnect` |
| Others | an error (`'<method>' wasn't found`), as for a domain node does not have |

`evaluateOnCallFrame` compiles the expression as a function of the frame's bindings (the getter's names), calls it with the frame's `this`, and writes back the assignments to a binding (`x = 5` in the Debug Console) through the setter; an expression that declares a new binding there keeps it for the session only. The in-process `node:inspector` `Session` keeps what it has (coverage); the rest of its methods fall back as today.

## 6. Routing

The routes that send `--inspect*` to the guest today, the SDK's (`route.ts`, `pod.spawn`), host-exec's for a host process's children (`spawn-route.js`) and the guest's node shim (`shim.rs`, a node started in the guest), keep such a process on the host when the host-exec build has the inspector (a capability in what the controller tells the agent, `HostExecInfo`; an older agent or build: the guest, as today). `WEBPOD_INSPECT=guest` in the environment (and `WEBPOD_NODE=guest`) still runs it in the guest. A host-only pod runs it on the host instead of refusing it. A child of a debugged process inherits its options as in node (a second `--inspect=9229` fails to bind and runs on; js-debug's bootloader picks port 0).

## 7. Security boundary

- **What it gives**: whoever connects to the inspector port runs arbitrary code in the debuggee, as with native node. The debuggee is a host process: it can already do what host processes can (the pod's files, network and ports), in the execution origin's Workers. The inspector adds no channel to the app's origin and no capability beyond the pod.
- **Who can reach it**: only what reaches the pod's port space, which is what native node's `127.0.0.1` is inside the pod: the guest's programs, host processes, and the app (`pod.fetch`, `pod.net.connect`). Previews are refused: `pod.net.expose` of an inspector port fails (`EACCES`), so a preview URL or a relay never carries it; a host given as `0.0.0.0` only adds the guest's own address, as with any listener. The io Worker checks the HTTP `Host` header as node does (an IP address or `localhost`, against DNS rebinding) and refuses a WebSocket upgrade with an `Origin` (a page).
- **Evaluation**: `evaluate`, `callFunctionOn` and `evaluateOnCallFrame` compile in the debuggee's realm, with the program's own capabilities. Nothing the client sends is evaluated in the io Worker or the controller.
- **Without the inspector** no code is instrumented, no Worker is started and no port is held: the cost of this feature for every other process is a check of its options.

## 8. Performance

Instrumented code runs slower (a store and a load per statement, a `try` per function): to be measured, against the coverage's 20 % (vitest on unjs's tests). The guest's node is the alternative it is measured against, too: a vite dev server under the debugger on the host against in the guest (start and first response).

## 9. Test plan

- **Unit** (`packages/host-exec/test`, node): the instrumentation over a corpus (node's lib's own modules, the fixtures of coverage's tests, minified bundles): the code parses and runs as before, positions map back, every location offered is one V8 offers (native node's `Debugger.getPossibleBreakpoints` for the same file).
- **Protocol scenarios**, one CDP client script run against native node and against a host process, compared: `--inspect-brk` pause on entry; a breakpoint by url and line before the script loads and in a loaded one (CommonJS, ES module, TypeScript through a source map); conditional breakpoints; step over, into and out across functions, `await` and generators; call frames' scopes and their variables; `evaluateOnCallFrame` and `setVariableValue`; pause on caught and uncaught exceptions; `debugger;`; `Debugger.pause` of a busy loop; console messages; `--inspect-wait`; the end with `Waiting for the debugger to disconnect...`; `/json/list` and `/json/version`; port 0 and a port in use; `inspector.open()` from a preload.
- **e2e** (`packages/e2e`, Chromium, Firefox and WebKit): the scenarios in a pod, the debuggee a host process and the client another (and one from the guest: `/json/list` over `localhost`), `runner` `"host"` for the debuggee; `pod.net.expose` of the port refused; a process without an inspector option unchanged (no io Worker, no instrumentation).
- **js-debug**: a launch with `attachSimplePort` and one with its bootloader (`NODE_OPTIONS`, its watchdog a host process, its Unix socket a host process's) against a host process, from a script driving its DAP (the editor's own tests follow when it takes this up).
- Safari on macOS and iOS (beyond Playwright's WebKit): the e2e scenarios once.
