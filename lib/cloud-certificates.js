import { execFile } from 'node:child_process';
import { createPrivateKey, X509Certificate } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const rootConfig = `[req]
prompt=no
distinguished_name=dn
x509_extensions=ca
[dn]
CN=Superlean local cloud configuration
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
`;
function leafConfig(hosts) {
  const names = hosts.map((host) => {
    const unwrapped = host.replace(/^\[|\]$/g, '');
    if (isIP(unwrapped)) return `IP:${unwrapped}`;
    if (!/^[a-z0-9.-]+$/i.test(host)) throw new Error('Invalid hostname for the cloud proxy certificate.');
    return `DNS:${host}`;
  });
  return `[req]
prompt=no
distinguished_name=dn
[dn]
CN=Superlean cloud configuration proxy
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=${names.join(',')}
`;
}

export async function ensureCertificates(directory, { extraHosts = [] } = {}) {
  const hosts = [...new Set(['api.anthropic.com', 'claude.ai', ...extraHosts])];
  const configuration = leafConfig(hosts);
  const folder = join(directory, 'cloud');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);
  const caPath = join(folder, 'ca.pem');
  const keyPath = join(folder, 'server.key');
  const certPath = join(folder, 'server.pem');
  async function load() {
    try {
      const [ca, key, cert] = await Promise.all([readFile(caPath), readFile(keyPath), readFile(certPath)]);
      const authority = new X509Certificate(ca), leaf = new X509Certificate(cert);
      if (!leaf.checkPrivateKey(createPrivateKey(key)) || !leaf.verify(authority.publicKey)
          || Date.parse(leaf.validTo) < Date.now() + 86400000 || Date.parse(authority.validTo) < Date.now() + 86400000) return null;
      if (hosts.some((host) => {
        const unwrapped = host.replace(/^\[|\]$/g, '');
        return isIP(unwrapped) ? !leaf.checkIP(unwrapped) : !leaf.checkHost(host);
      })) return null;
      return { folder, caPath, ca, key, cert: Buffer.concat([cert, ca]) };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  const existing = await load();
  if (existing) return existing;
  const lock = join(folder, 'certificate.lock');
  const deadline = Date.now() + 30000;
  for (;;) {
    try { await mkdir(lock, { mode: 0o700 }); break; } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) throw new Error(`Certificate generation is locked. If no Superlean launcher is running, remove ${lock} and retry.`);
      await setTimeout(100);
    }
  }
  try {
    const ready = await load();
    if (ready) return ready;
    const caKey = join(folder, 'ca.key');
    await writeFile(join(folder, 'ca.cnf'), rootConfig, { mode: 0o600 });
    await writeFile(join(folder, 'server.cnf'), configuration, { mode: 0o600 });
    let hasRoot = false;
    try {
      const root = new X509Certificate(await readFile(caPath));
      hasRoot = root.checkPrivateKey(createPrivateKey(await readFile(caKey))) && Date.parse(root.validTo) > Date.now() + 86400000;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!hasRoot) {
      await openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-config', join(folder, 'ca.cnf'), '-keyout', caKey, '-out', caPath]);
    }
    const pendingKey = join(folder, 'server.next.key'), pendingCert = join(folder, 'server.next.pem');
    await openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-config', join(folder, 'server.cnf'), '-keyout', pendingKey, '-out', join(folder, 'server.csr')]);
    await openssl(['x509', '-req', '-in', join(folder, 'server.csr'), '-CA', caPath, '-CAkey', caKey,
      '-set_serial', String(Date.now()), '-days', '365', '-extfile', join(folder, 'server.cnf'), '-extensions', 'leaf', '-out', pendingCert]);
    for (const file of [caKey, caPath, pendingKey, pendingCert]) await chmod(file, 0o600);
    await rename(pendingKey, keyPath);
    await rename(pendingCert, certPath);
    const result = await load();
    if (!result) throw new Error('Generated cloud proxy certificates failed verification.');
    return result;
  } finally { await rm(lock, { recursive: true, force: true }); }
}

async function openssl(args) {
  try { await run('openssl', args, { timeout: 20000 }); } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Cloud launch requires OpenSSL. Install openssl, then retry.');
    throw new Error('OpenSSL could not generate the local cloud proxy certificate.');
  }
}
