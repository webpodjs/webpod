# An execution origin per embedder

User documentation: `docs/deploy.md`, "An execution origin per embedder". Code: `packages/sdk/src/exec/namespace.ts`, the check in `exec/frame.ts`, the iframe's referrer policy in `exec/client.ts`; the vite plugin's `executionOrigin.namespace`; webpodjs/webpod-exec's Worker for webpodexec.top.

## The problem

A shared execution origin (`webpodexec.top`, `hosts: ["*"]`) is safe because browsers key an embedded frame's storage by the top-level site: each app's frame is empty and its own. That holds only while each embedder is a top-level site of its own. Pages that are top-level pages of one site (tabs that a product opens for each site that uses it, on subdomains of one shared domain) share the top-level site, so a frame of `webpodexec.top` in any of them is in one storage partition: every such page's pods are in it, and code that runs in any of those pages can frame the execution origin and boot, read or delete the others' pods. Such pages could only refuse to frame an execution origin at all.

## The design

- **One origin per embedder.** `https://<key>.<domain>/...`, `<key>` derived from the embedder's origin. Chromium, Firefox and WebKit key a frame's storage by the frame's origin and the top-level site (and Chromium by an ancestor bit), so two keys never share storage under any top-level site. Cookies are not used by the frame; listing the domain on the Public Suffix List is not needed (it would make each key a site of its own, which changes nothing for storage but costs a registration).
- **The key**: the first 16 bytes of SHA-256 over the serialized origin of the page that boots the pod, as 32 lowercase hex digits: one DNS label, case-insensitive, and 128 bits, so that no embedder can find an origin of its own whose key is another's (a 64-bit key could be matched by trying names under a wildcard domain).
- **The URL**: `{key}` as the first label of `executionOrigin`'s host name, filled in by the SDK for the page (`resolveExecutionOrigin`) before anything uses the URL: the frame's URL, the LAN's place, the storage registry and the `Pod.listStorage` family. `{id}` of the preview relay is the precedent. `NAMESPACED_EXECUTION_ORIGIN` is webpodexec.top's.
- **Opt-in**: `Pod.defaultExecutionOrigin` stays the bare host, whose storage existing pods have. There is no migration: a namespaced origin's partition starts empty.

## Checks

1. **The frame** (the authority): a frame whose host's first label is 32 hex digits answers `webpod-exec-attach` only from a parent whose origin's key is that label, and refuses before any storage is opened. It holds whatever served the page (a cache, a service worker).
2. **The host** (defence in depth, and the only line for old versions): on `<key>.<domain>`, documents (`.html`, `.htm`, `.xhtml`, `.svg`, `.xml`) are served only to a request whose `Referer` has an origin of that key, and only the frame page of SDK versions that have check 1. An older version's frame admits any embedder its `webpod-exec.json` lists (`"*"` on webpodexec.top) and must not run on a key host; another page of the SDK's `dist` (`preview-relay.html` registers a service worker as it loads) must not run in another embedder's partition. The SDK's iframe sends its page's origin as the referrer (`referrerPolicy="origin"`) whatever the page's policy; a request without one is refused.

`frame-ancestors` stays `*`: it checks every ancestor, and an embedder that is itself a frame (an embed in another site's page) has that page as an ancestor too, which a key cannot name.

## Deployment (webpodexec.top)

A proxied wildcard DNS record `*` and a route `*.webpodexec.top/*` for the Worker, beside the custom domains; Universal SSL covers `*.webpodexec.top`. The Worker runs first for those documents under `/webpod/` only (`assets.run_worker_first`), serving the bare hosts' as before through `env.ASSETS` (whose answers keep `_headers`); every other file is a static asset on every host. `exec.webpod.top` has no namespaces (`*.exec.webpod.top` is two labels, outside Universal SSL).

Dev servers: `<key>.localhost` (the vite plugin's `executionOrigin.namespace`), another site than `localhost` and `127.0.0.1`, where the browser resolves `*.localhost` to loopback.
