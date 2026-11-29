// Test CA + localhost leaf certificate for the tls-origin fixture, made with the
// openssl CLI (OpenSSL or LibreSSL) and cached in a directory.
//
// An existing CA (ca.pem + ca.key) is reused, so a long-lived CA trusted once
// by a machine keeps working; only the leaf is
// (re)issued when missing or not signed by that CA. A new CA is name-constrained
// to localhost and loopback addresses, so its key cannot mint certificates for
// real sites.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const CONFIG = `[req]
distinguished_name = dn
prompt = no
[dn]
CN = WebPod E2E Test CA
O = WebPod test (localhost only)
[v3_ca]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
nameConstraints = critical, permitted;DNS:localhost, permitted;IP:127.0.0.0/255.0.0.0, permitted;IP:0:0:0:0:0:0:0:1/FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF
[v3_leaf]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, IP:127.0.0.1, IP:::1
`;

const run = (...args) => execFileSync('openssl', args, { stdio: ['ignore', 'pipe', 'pipe'] });

function signedBy(cert, ca) {
  try {
    run('verify', '-CAfile', ca, cert);
    return true;
  } catch {
    return false;
  }
}

export function loadTestCertificates(dir) {
  const f = {
    ca: join(dir, 'ca.pem'),
    caKey: join(dir, 'ca.key'),
    cert: join(dir, 'localhost.pem'),
    key: join(dir, 'localhost.key'),
    cnf: join(dir, 'openssl.cnf'),
    csr: join(dir, 'localhost.csr'),
    srl: join(dir, 'ca.srl'),
  };
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(f.cnf, CONFIG);
  if (!existsSync(f.ca) || !existsSync(f.caKey)) {
    run('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '3650',
      '-keyout', f.caKey, '-out', f.ca, '-config', f.cnf, '-extensions', 'v3_ca');
  }
  if (!existsSync(f.cert) || !existsSync(f.key) || !signedBy(f.cert, f.ca)) {
    run('req', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-keyout', f.key, '-out', f.csr,
      '-subj', '/CN=localhost', '-config', f.cnf);
    // 397 days: Apple platforms reject longer-lived TLS server certificates.
    run('x509', '-req', '-sha256', '-days', '397', '-in', f.csr, '-CA', f.ca, '-CAkey', f.caKey,
      '-CAcreateserial', '-CAserial', f.srl, '-out', f.cert, '-extfile', f.cnf, '-extensions', 'v3_leaf');
  }
  return { ca: readFileSync(f.ca, 'utf8'), cert: readFileSync(f.cert, 'utf8'), key: readFileSync(f.key, 'utf8') };
}
