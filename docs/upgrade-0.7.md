# Upgrading to 0.7

[English](upgrade-0.7.md) | [简体中文](upgrade-0.7.zh-CN.md)

This page covers what an app built on 0.6.x needs to change, or should know, when it moves to 0.7.0. The [release notes](release-notes/0.7.0.md) list everything; this page is only the part that asks something of the app.

## Deploying

- **Deploy 0.7's engine, FS and net Workers, host-exec and SDK together**, as for any release, and an execution origin of your own with them (webpodexec.top serves `webpod/v0.7.0/`). The Vite plugin copies them all.
- **host-exec has new files**: `landlock.js` (landlock-run for host processes) and the chunk `host-node-node-addon-system.js` (@deepseek-ai/node-addon-system's flock, loaded at the addon's `dlopen`; `host-node-chunks.json` lists the chunks). A deployment that lists its files adds them, with the same headers as host-exec's other files.
- **`host-exec/*`'s CSP has `data:` in `script-src`**: `default-src 'self'; script-src 'self' blob: data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'` (the Vite plugin's `HOST_EXEC_CSP`, its `dist-exec/_headers`, [Deploying](deploy.md)). Host processes load the small modules they make around a program's ES modules from data: URLs; under a CSP without `data:` (headers of your own written for 0.6) they make blobs of them, as 0.6 did, and a start of many modules is slower (DeepSeek Harness's by 0.35 s). `'unsafe-eval'` and `blob:` were there already: `data:` lets no code run that could not before.
- **webpodexec.top serves the 0.6 and 0.7 lines only**: 0.7.0 drops 0.5.x ([webpod-exec's README](https://github.com/webpodjs/webpod-exec#versions-served), "Versions served"). An app on SDK 0.5.x whose pods use the default execution origin (`hostExec.node` and no `executionOrigin`) stops booting there (`ENGINE_UNAVAILABLE`): upgrade it, give it an execution origin of its own, or set `executionOrigin: false`.

## The pod's servers

- **`pod.fetch` keeps the cookies the pod's servers set** (`pod.net.cookies`, by host and port, path, expiry and `Secure`, as a browser does, for as long as the `Pod` object lives) and sends them back, which a browser's `fetch()` could not do with `Cookie` and `Set-Cookie`. An app that read `Set-Cookie` some other way and set `Cookie` itself can stop; one that must not send a server's cookies back clears them (`pod.net.cookies`, [guide.md](guide.md)).
- **`pod.net.webSocket(url, protocols?, { headers? })`** opens a WebSocket to a server in the pod with the same cookies, and **`pod.spawn("node", args, { ipc: true })`** an IPC channel to a host node process (`p.ipc`). Both are new: nothing changes for an app that does not use them.

## Host processes

- **Read-only trees**: `pod.hostExec.addTree` also takes a deferred tree (`DeferredHostTree`: its entries now, its files' data in parts later). A tree given as before behaves as before.
- **Host-only pods' default tools** are busybox, ripgrep and jq besides coreutils, each downloaded on its commands' first use, and the host shell has more builtins (`uname`, `stat`, `ps`, `timeout`, ...). A script that found `grep` missing and fell back to something else now gets busybox's. `hostExec.defaultTools: false` registers none, as before.
- **The rewrite cache** (`/workspace/.webpod/cache/acf`) has a `pack/` directory of small rewrites; deleting the cache stays safe.

## Images

- **The images are rebuilt**, as for any release, with boot snapshots made for 0.7's engine, whose guest kernel has Landlock. Images of your own are built again with 0.7's `webpod-build` for their boot snapshots to resume.
