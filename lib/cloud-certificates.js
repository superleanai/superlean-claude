import { execFile } from 'node:child_process';
import { createHash, createPrivateKey, randomBytes, X509Certificate } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isIP } from 'node:net';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
function rootConfig(hosts) {
  const dns = hosts.filter(host => !isIP(host));
  const ips = hosts.filter(host => isIP(host));
  if (dns.some(host => dns.some(other => other !== host && other.endsWith(`.${host}`)))) {
    throw new Error('Overlapping certificate hostname scopes are not supported.');
  }
  const constraints = [
    ...dns.map(host => `permitted;DNS:${host}`),
    ...dns.map(host => `excluded;DNS:.${host}`),
    ...(ips.length ? ips.map(host => `permitted;IP:${host}/${isIP(host) === 4 ? '255.255.255.255' : 'ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff'}`)
      : ['excluded;IP:0.0.0.0/0.0.0.0', 'excluded;IP:0:0:0:0:0:0:0:0/0:0:0:0:0:0:0:0']),
  ];
  return `[req]
prompt=no
distinguished_name=dn
x509_extensions=ca
[dn]
CN=Superlean local cloud configuration
[ca]
basicConstraints=critical,CA:TRUE,pathlen:0
keyUsage=critical,keyCertSign,cRLSign
extendedKeyUsage=critical,serverAuth
nameConstraints=critical,${constraints.join(',')}
subjectKeyIdentifier=hash
`;
}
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
  const hosts = [...new Set(['api.anthropic.com', 'claude.ai', ...extraHosts].map(host => host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '')))].sort();
  const configuration = leafConfig(hosts);
  const authorityConfig = rootConfig(hosts);
  const scopeHash = createHash('sha256').update(authorityConfig).digest('hex');
  const folder = join(directory, 'cloud');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);
  const caPath = join(folder, 'ca.pem');
  const keyPath = join(folder, 'server.key');
  const certPath = join(folder, 'server.pem');
  const policyPath = join(folder, 'authority-policy.json');
  async function scoped(authority) {
    try {
      const policy = JSON.parse(await readFile(policyPath, 'utf8'));
      return policy.fingerprint256 === authority.fingerprint256 && policy.scopeHash === scopeHash;
    } catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
      throw error;
    }
  }
  async function retiredAuthorities() {
    const retired = [];
    for (const name of await readdir(folder)) {
      const match = /^retired-ca-([A-F0-9]{64})\.pem$/.exec(name);
      if (!match) continue;
      const path = join(folder, name), pem = await readFile(path);
      const cert = new X509Certificate(pem);
      if (cert.fingerprint256.replaceAll(':', '') !== match[1]) throw new Error('A retired Superlean CA file does not match its fingerprint.');
      retired.push({ ca: pem, caPath: path });
    }
    return retired;
  }
  async function load() {
    try {
      const [ca, key, cert] = await Promise.all([readFile(caPath), readFile(keyPath), readFile(certPath)]);
      const authority = new X509Certificate(ca), leaf = new X509Certificate(cert);
      if (!await scoped(authority)) return null;
      if (!leaf.checkPrivateKey(createPrivateKey(key)) || !leaf.verify(authority.publicKey)
          || Date.parse(leaf.validTo) < Date.now() + 86400000 || Date.parse(authority.validTo) < Date.now() + 86400000) return null;
      if (hosts.some((host) => {
        const unwrapped = host.replace(/^\[|\]$/g, '');
        return isIP(unwrapped) ? !leaf.checkIP(unwrapped) : !leaf.checkHost(host);
      })) return null;
      return { folder, caPath, ca, key, hosts, retired: await retiredAuthorities(), cert: Buffer.concat([cert, ca]) };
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
    await writeFile(join(folder, 'ca.cnf'), authorityConfig, { mode: 0o600 });
    await writeFile(join(folder, 'server.cnf'), configuration, { mode: 0o600 });
    let hasRoot = false;
    try {
      const root = new X509Certificate(await readFile(caPath));
      hasRoot = await scoped(root) && root.checkPrivateKey(createPrivateKey(await readFile(caKey))) && Date.parse(root.validTo) > Date.now() + 86400000;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!hasRoot) {
      // Keep the old public certificate so trust can be removed by fingerprint,
      // including after an interrupted migration. Never retain its signing key.
      try {
        const old = new X509Certificate(await readFile(caPath));
        if (!old.ca || old.subject !== 'CN=Superlean local cloud configuration') {
          throw new Error('The local CA file is not a recognized Superlean authority.');
        }
        const retired = join(folder, `retired-ca-${old.fingerprint256.replaceAll(':', '')}.pem`);
        await writeFile(retired, old.toString(), { mode: 0o600 });
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const nextKey = join(folder, 'ca.next.key'), nextCA = join(folder, 'ca.next.pem');
      await openssl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-config', join(folder, 'ca.cnf'), '-keyout', nextKey, '-out', nextCA]);
      for (const file of [nextKey, nextCA]) await chmod(file, 0o600);
      await rename(nextKey, caKey);
      await rename(nextCA, caPath);
      const fingerprint256 = new X509Certificate(await readFile(caPath)).fingerprint256;
      const nextPolicy = join(folder, 'authority-policy.next.json');
      await writeFile(nextPolicy, JSON.stringify({ fingerprint256, scopeHash }) + '\n', { mode: 0o600 });
      await rename(nextPolicy, policyPath);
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

// These certificates have valid signatures and names, but deliberately exceed
// the CA's scope. They are used to test actual trust evaluation, not hostname
// mismatch handling. The temporary public certificates/CSRs are always removed.
export async function scopeProbes(certificates) {
  const folder = await mkdtemp(join(certificates.folder, 'verify-scope-'));
  try {
    const specs = [
      { name: 'unrelated', hostname: 'unrelated.invalid', san: 'DNS:unrelated.invalid', policy: 'ssl', purpose: 'sslserver' },
      { name: 'subdomain', hostname: 'child.claude.ai', san: 'DNS:child.claude.ai', policy: 'ssl', purpose: 'sslserver' },
      { name: 'ipv4', hostname: '127.0.0.1', san: 'IP:127.0.0.1', policy: 'ssl', purpose: 'sslserver' },
      { name: 'ipv6', hostname: '::1', san: 'IP:::1', policy: 'ssl', purpose: 'sslserver' },
      { name: 'cn-only', hostname: 'unrelated.invalid', policy: 'ssl', purpose: 'sslserver' },
      { name: 'code-signing', hostname: 'claude.ai', san: 'DNS:claude.ai', eku: 'codeSigning', policy: 'codeSign', purpose: 'any' },
      { name: 'basic-policy', hostname: 'claude.ai', san: 'DNS:claude.ai', policy: 'basic', purpose: 'any' },
      { name: 'client', hostname: 'claude.ai', san: 'DNS:claude.ai', eku: 'clientAuth', policy: 'ssl', purpose: 'sslclient', client: true },
    ];
    for (const spec of specs) {
      const config = join(folder, `${spec.name}.cnf`), csr = join(folder, `${spec.name}.csr`);
      spec.certPath = join(folder, `${spec.name}.pem`);
      await writeFile(config, `[leaf]\nbasicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=${spec.eku ?? 'serverAuth'}\n${spec.san ? `subjectAltName=${spec.san}\n` : ''}`, { mode: 0o600 });
      await openssl(['req', '-new', '-key', join(certificates.folder, 'server.key'), '-subj', `/CN=${spec.hostname}`, '-out', csr]);
      await openssl(['x509', '-req', '-in', csr, '-CA', certificates.caPath, '-CAkey', join(certificates.folder, 'ca.key'),
        '-set_serial', `0x${randomBytes(16).toString('hex')}`, '-days', '1', '-extfile', config, '-extensions', 'leaf', '-out', spec.certPath]);
    }
    return { specs, cleanup: () => rm(folder, { recursive: true, force: true }) };
  } catch (error) { await rm(folder, { recursive: true, force: true }); throw error; }
}

async function openssl(args) {
  try { await run('openssl', args, { timeout: 20000 }); } catch (error) {
    if (error.code === 'ENOENT') throw new Error('Cloud launch requires OpenSSL. Install openssl, then retry.');
    throw new Error('OpenSSL could not generate the local cloud proxy certificate.');
  }
}
