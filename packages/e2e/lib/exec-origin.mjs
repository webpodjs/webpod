// Execution origin (BootOptions.executionOrigin): the static fixture server's files (engine, FS and
// net Workers, images, the SDK with exec-frame.html) on another site than the static pages, as a
// deployment would serve them (docs/deploy.md, "Execution origin"):
//   - everything: COEP require-corp, CORP cross-origin (embedded by the app's isolated page), and
//     Document-Isolation-Policy isolate-and-require-corp (Chromium: isolated in any page, a DIP one too);
//   - /sdk/exec-frame.html: CSP frame-ancestors <the static pages>, scripts and connections to
//     this origin only, no eval;
//   - Worker scripts: CSP with 'wasm-unsafe-eval' (wasm-bindgen, the engine's TB modules), no
//     'unsafe-eval' but in the engine's (/engine/: engine-worker.js runs emscripten's file packager
//     loader, webpod-guest-load.js, with new Function) and host node Workers' (/host-exec/: node's
//     builtins and CommonJS modules are compiled with new Function), which may not connect at all;
//   - /sdk/webpod-exec.json: the app origins that may attach.
// Tests: /exec-security/probe.html gets the frame's CSP, /exec-security/host-worker.js the one host
// node Workers get (connect-src 'none', blob: modules); /exec-strict/ is /sdk/ with a
// webpod-exec.json that admits nobody (the frame's own check, behind frame-ancestors).

export function createExecOriginHandler({ staticHandler, hosts }) {
  const frameCsp = [`frame-ancestors ${hosts.filter((h) => !h.includes('[')).join(' ')}`, "default-src 'self'", "script-src 'self'", "worker-src 'self'", "connect-src 'self'"].join('; ');
  const workerCsp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src *";
  const hostCsp = "default-src 'self'; script-src 'self' blob: data: 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'none'";
  const engineCsp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; connect-src 'self'";
  return (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    let path = url.pathname;
    if (path === '/sdk/webpod-exec.json' || path === '/exec-strict/webpod-exec.json') {
      res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8', 'Cross-Origin-Resource-Policy': 'cross-origin' });
      res.end(JSON.stringify({ hosts: path.startsWith('/sdk/') ? hosts : [] }));
      return;
    }
    if (path.startsWith('/exec-strict/')) {
      path = '/sdk/' + path.slice('/exec-strict/'.length);
      req.url = path + url.search;
    }
    const writeHead = res.writeHead.bind(res);
    res.writeHead = (status, headers = {}) => {
      const h = { ...headers, 'Cross-Origin-Embedder-Policy': 'require-corp', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Document-Isolation-Policy': 'isolate-and-require-corp' };
      delete h['Cross-Origin-Opener-Policy'];
      if (path === '/sdk/exec-frame.html' || path === '/exec-security/probe.html') h['Content-Security-Policy'] = frameCsp;
      else if (path === '/exec-security/host-worker.js' || path.startsWith('/host-exec/')) h['Content-Security-Policy'] = hostCsp;
      else if (path.startsWith('/engine/') && /\.m?js$/.test(path)) h['Content-Security-Policy'] = engineCsp;
      else if (/\.m?js$/.test(path)) h['Content-Security-Policy'] = workerCsp;
      return writeHead(status, h);
    };
    return staticHandler(req, res);
  };
}
