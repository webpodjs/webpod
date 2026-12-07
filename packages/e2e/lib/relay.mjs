// webpod-relay for tests: `serve` on loopback with --allow-private (a mock server there is a destination),
// a secret of its own, and tokens for it.
//
//   const relay = await startRelay();       // { url: "ws://127.0.0.1:<port>/v1/connect", token(claims?), close() }
//
// The binary: WEBPOD_RELAY, else the workspace's debug build (cargo build -p webpod-relay), built when missing.

import { execFileSync, spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';

const workspace = new URL('../../..', import.meta.url).pathname;
export const relayBinary = process.env.WEBPOD_RELAY ?? workspace + 'target/debug/webpod-relay';

export async function startRelay() {
  if (!existsSync(relayBinary)) execFileSync('cargo', ['build', '-q', '-p', 'webpod-relay'], { cwd: workspace, stdio: 'inherit' });
  const secret = randomBytes(32).toString('hex');
  const p = spawn(relayBinary, ['serve', '--listen', '127.0.0.1:0', '--secret-env', 'TEST_RELAY_SECRET', '--allow-private'], {
    env: { ...process.env, TEST_RELAY_SECRET: secret },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  const url = await new Promise((resolve, reject) => {
    let err = '';
    p.stderr.on('data', (d) => {
      err += d;
      // (the whole line: stderr can come in pieces, and a URL cut at "ws://127" is another host)
      const m = /listening on (ws:\/\/\S+)\n/.exec(err);
      if (m) resolve(m[1]);
    });
    p.on('exit', (code) => reject(new Error('webpod-relay exited ' + code + ': ' + err)));
  });
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  /** An HS256 token (docs/design/relay-protocol.md §4) for 30 minutes; claims: e.g. { allow: ["host:port"] }. */
  const token = (claims = {}) => {
    const now = Math.floor(Date.now() / 1000);
    const body = b64({ alg: 'HS256', typ: 'JWT' }) + '.' + b64({ sub: 'test', aud: 'webpod-relay', iat: now, exp: now + 1800, ...claims });
    return body + '.' + createHmac('sha256', secret).update(body).digest('base64url');
  };
  return { url, token, close: () => p.kill() };
}
