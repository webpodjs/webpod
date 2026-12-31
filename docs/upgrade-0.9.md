# Upgrading to 0.9

[English](upgrade-0.9.md) | [简体中文](upgrade-0.9.zh-CN.md)

This page covers what an app built on 0.8.x needs to change, or should know, when it moves to 0.9.0. The [release notes](release-notes/0.9.0.md) list everything; this page is only the part that asks something of the app.

## Execution origin

- **An execution origin per embedder is new and opt-in** ([deploy.md](deploy.md), "An execution origin per embedder"): nothing changes for an app that keeps `Pod.defaultExecutionOrigin` or its own `executionOrigin`. An app whose pages share a top-level site with other embedders' (pages on subdomains of one domain) sets `Pod.defaultExecutionOrigin = NAMESPACED_EXECUTION_ORIGIN` (or gives it as `executionOrigin`), and passes the same value to `Pod.listStorage`, `Pod.deleteStorage`, `Pod.listSharedStorage` and `Pod.deleteSharedStorage`.
- **Its storage is new**: pods that ran in the shared execution origin stay there, and boot empty in the namespaced one; nothing is moved. An app that switches and wants its users' pods should copy their files over itself (for instance with `exportTar` and `importTar` of the workspace), or keep booting the old pods where they are.
- **The key is of the embedding page's origin**: the same app on another origin (another subdomain, port or scheme) has another execution origin, with other pods.
- **The SDK's iframe now sends its page's origin as the referrer** (`referrerPolicy="origin"`), for every execution origin: an execution origin of your own sees the app's origin in its `Referer`, as it did under the default policy.
- **An execution origin of your own on `<key>.<domain>`** serves only 0.9's frame (or later) there, with the `Referer` check for its pages: an older frame admits any app its `webpod-exec.json` lists. webpodjs/webpod-exec's Worker does it for webpodexec.top.
