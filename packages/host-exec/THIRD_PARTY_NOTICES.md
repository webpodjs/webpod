# Third-party notices: @webpodjs/host-exec

Our own code (`src/`: the `internalBinding()` layer, the 9P client, the Worker) is Apache-2.0. The
package also ships, unmodified, the following third-party code (design: §2.2).
No GPL component is included, and npm is not bundled (host processes read it from the image).

| Component | Where in dist/ | License |
|---|---|---|
| Node.js `lib/`, the version of node-version.json | `node-lib.json` | MIT, `LICENSE.node` (Node's LICENSE file as released) |
| acorn, acorn-walk (Node's `deps/acorn`) | `node-lib.json` (`internal/deps/acorn/...`) | MIT, in `LICENSE.node` |
| cjs-module-lexer (Node's `deps/cjs-module-lexer`) | `node-lib.json` | MIT, in `LICENSE.node` |
| minimatch (Node's `deps/minimatch`) | `node-lib.json` | ISC, in `LICENSE.node` |
| undici (Node's `deps/undici`) | `node-lib.json` | MIT, in `LICENSE.node` |
| llhttp, the wasm build undici ships | `host-node.js` (`llhttpWasmBase64`) | MIT, in `LICENSE.node` |
| amaro (Node's `deps/amaro`, TypeScript type stripping) | `node-lib.json` | MIT, in `LICENSE.node` |
| V8's ValueSerializer wire format (`v8/src/objects/value-serializer.cc`: tags, layout, version 15), which `src/impl-serdes.js` follows (our JS, no V8 code) | `host-node.js` (`serdes`) | BSD-3-Clause, V8's license in `LICENSE.node` |
| Node.js `src/node_dotenv.cc` (`Dotenv::ParseContent`, ported line for line to `parseDotenv` in `src/impls.js`; `GetDataFromArgs` and `SetEnvironment`, which `--env-file` in `src/boot.js` follows) and `src/node_process_methods.cc` (`LoadEnvFile`), of the version of node-version.json | `host-node.js` | MIT, `LICENSE.node` |
| HdrHistogram_c (Node's `deps/histogram`), ported to JS in `src/impl-loop.js` (`HdrHistogram`: bucket layout, equivalent-value ranges, the percentile iterator) as `src/node_histogram.cc` uses it | `host-node.js` | CC0 1.0 or BSD-2-Clause, in `LICENSE.node` |
| Node.js `lib/internal/fs/cp/cp.js`'s checks and error messages, which `fs.cpSync`'s binding in `src/impl-fs.js` follows | `host-node.js` | MIT, `LICENSE.node` |
| pako 2.1.0, `lib/zlib/*` (a port of zlib) | `host-node.js` (`pakoZlib`) | MIT and zlib License, below |
| zlib 1.3.1 (`inflate.c`, `inftrees.c`, `inffast.c`, `adler32.c`, `crc32.c`), compiled to wasm | `host-node.js` (`zlibInflateWasm`) | zlib License, below |
| SQLite 3.54.1, the official wasm build (`sqlite3.wasm` of @sqlite.org/sqlite-wasm 3.54.1-build1, as published) | `sqlite3.wasm` | public domain (SQLite's blessing; the package's wrapper JS, Apache-2.0, is not shipped) |

The SHA-3 / SHAKE, PBKDF2, HKDF, scrypt and AES (ECB, CBC, CTR, GCM) code of `src/impl-crypto.js` is our own, written
from the specifications (FIPS 202, RFC 8018, RFC 5869, RFC 7914, FIPS 197, NIST SP 800-38D); of node and OpenSSL 3 it
reproduces only error codes and messages, and EVP_PBE_scrypt's memory limit, as node reports them.

## pako

```
(The MIT License)

Copyright (C) 2014-2017 by Vitaly Puzrin and Andrei Tuputcyn

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

pako's `lib/zlib/` is a port of zlib, under the zlib License (zlib itself, below, under the same terms):

```
(C) 1995-2013 Jean-loup Gailly and Mark Adler
(C) 2014-2017 Vitaly Puzrin and Andrey Tupitsin

This software is provided 'as-is', without any express or implied
warranty. In no event will the authors be held liable for any damages
arising from the use of this software.

Permission is granted to anyone to use this software for any purpose,
including commercial applications, and to alter it and redistribute it
freely, subject to the following restrictions:

1. The origin of this software must not be misrepresented; you must not
  claim that you wrote the original software. If you use this software
  in a product, an acknowledgment in the product documentation would be
  appreciated but is not required.
2. Altered source versions must be plainly marked as such, and must not be
  misrepresented as being the original software.
3. This notice may not be removed or altered from any source distribution.
```

## zlib

```
(C) 1995-2022 Jean-loup Gailly and Mark Adler

This software is provided 'as-is', without any express or implied
warranty. In no event will the authors be held liable for any damages
arising from the use of this software.

Permission is granted to anyone to use this software for any purpose,
including commercial applications, and to alter it and redistribute it
freely, subject to the following restrictions:

1. The origin of this software must not be misrepresented; you must not
   claim that you wrote the original software. If you use this software
   in a product, an acknowledgment in the product documentation would be
   appreciated but is not required.
2. Altered source versions must be plainly marked as such, and must not be
   misrepresented as being the original software.
3. This notice may not be removed or altered from any source distribution.
```
