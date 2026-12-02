# TLS server fixtures

Dev servers over https in host mode: their TLS servers take plaintext connections as TLS sockets (src/impl-net.js
TLSWrap), a client of the pod's localhost does plaintext TLS too (packages/net-worker). Each runs with run.mjs --npm
--build: npm install in host mode, then dev.cjs twice (it starts the dev server, fetches from it over https and writes
what it served to dist/), dist/ compared with a native run's (sha1).

```sh
cd packages/host-exec
F=test/fixtures/tls
BUILD_ARGS='["dev.cjs"]' node test/run.mjs --npm $F/vite-basic-ssl --build # vite 7 + @vitejs/plugin-basic-ssl: http2's secure server with allowHTTP1, HMR
BUILD_ARGS='["dev.cjs"]' node test/run.mjs --npm $F/wds-https --build # webpack-dev-server 5, server: "https" (selfsigned on WebCrypto), HMR; needs vm contexts
```

The page's side (previews: plaintext HTTP/1.1 from the net Worker) is in test/net-cases.js (net-listen-https,
net-listen-http2-http1, net-listen-tls). vite-basic-ssl/verify.cjs has clients in the pod that check the server's
certificate (none, or the plugin's as their ca) print what they got, as native node does: compat
case https-verify runs it in a pod.
