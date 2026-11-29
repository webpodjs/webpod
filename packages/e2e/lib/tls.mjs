// Test CA + localhost leaf certificate for the tls-origin fixture, generated
// once with the openssl CLI (OpenSSL or LibreSSL) and cached on disk.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CONFIG = `[req]
distinguished_name = dn
prompt = no
[dn]
CN = WebPod E2E Test CA
[v3_ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
[v3_leaf]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, IP:127.0.0.1, IP:::1
`;

export function loadTestCertificates(dir) {
  const files = { ca: join(dir, 'ca.pem'), cert: join(dir, 'localhost.pem'), key: join(dir, 'localhost.key') };
  if (!Object.values(files).every((f) => existsSync(f))) {
    mkdirSync(dir, { recursive: true });
    const cnf = join(dir, 'openssl.cnf');
    writeFileSync(cnf, CONFIG);
    const run = (...args) => execFileSync('openssl', args, { stdio: ['ignore', 'ignore', 'pipe'] });
    const caKey = join(dir, 'ca.key');
    const csr = join(dir, 'localhost.csr');
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
      '-keyout', caKey, '-out', files.ca, '-config', cnf, '-extensions', 'v3_ca');
    run('req', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', files.key, '-out', csr,
      '-subj', '/CN=localhost', '-config', cnf);
    run('x509', '-req', '-sha256', '-days', '825', '-in', csr, '-CA', files.ca, '-CAkey', caKey,
      '-CAcreateserial', '-out', files.cert, '-extfile', cnf, '-extensions', 'v3_leaf');
  }
  return {
    ca: readFileSync(files.ca, 'utf8'),
    cert: readFileSync(files.cert, 'utf8'),
    key: readFileSync(files.key, 'utf8'),
  };
}
