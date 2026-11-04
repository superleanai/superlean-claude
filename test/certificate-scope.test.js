import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { once } from 'node:events';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import { ensureCertificates, scopeProbes } from '../lib/cloud-certificates.js';
import { trustDesktopCA } from '../lib/desktop.js';

const run = promisify(execFile);

async function assertTLSRejected(certs, cert, hostname) {
  const server = tls.createServer({ key: certs.key, cert });
  server.on('tlsClientError', () => {});
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  try {
    await assert.rejects(new Promise((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port: server.address().port,
        ...(!isIP(hostname) ? { servername: hostname } : {}), ca: certs.ca,
        checkServerIdentity: (_name, certificate) => tls.checkServerIdentity(hostname, certificate) });
      socket.once('secureConnect', () => { socket.destroy(); resolve(); });
      socket.once('error', reject);
    }), error => /subtree|constraint|path length/i.test(error.message));
  } finally { await new Promise(resolve => server.close(resolve)); }
}

test('a scoped CA accepts only the configured server hostnames even when the signing key issues other certificates', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'superlean-ca-scope-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const certs = await ensureCertificates(directory);
  assert.deepEqual(new X509Certificate(certs.ca).keyUsage, ['1.3.6.1.5.5.7.3.1']);
  for (const host of certs.hosts) {
    await run('openssl', ['verify', '-CAfile', certs.caPath, '-purpose', 'sslserver', '-verify_hostname', host, join(certs.folder, 'server.pem')]);
  }
  const probes = await scopeProbes(certs);
  try {
    for (const probe of probes.specs) {
      // "any" checks crypto/path integrity, not Apple's separate code-signing
      // and basic trust policies. Those policies are tested on macOS at launch.
      if (probe.purpose === 'any') {
        await run('openssl', ['verify', '-CAfile', certs.caPath, '-purpose', 'any', probe.certPath]);
      } else {
        await assert.rejects(run('openssl', ['verify', '-CAfile', certs.caPath, '-purpose', probe.purpose, probe.certPath]),
          error => error.code === 2 && /permitted subtree violation|excluded subtree violation|unsuitable certificate purpose/.test(error.stderr));
      }
    }
    // Exercise the actual Node TLS verifier used with NODE_EXTRA_CA_CERTS too.
    for (const probe of probes.specs.filter(p => ['unrelated', 'subdomain', 'ipv4', 'ipv6', 'cn-only'].includes(p.name))) {
      await assertTLSRejected(certs, await readFile(probe.certPath), probe.hostname);
    }
    // A stolen signing key must not bypass scope by supplying a replacement
    // root certificate with the same key/subject but without its constraints.
    const forgedConfig = join(directory, 'forged.cnf'), forgedCA = join(directory, 'forged.pem');
    await writeFile(forgedConfig, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\nCN=Superlean local cloud configuration\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
    await run('openssl', ['req', '-x509', '-key', join(certs.folder, 'ca.key'), '-days', '1', '-config', forgedConfig, '-out', forgedCA]);
    await assertTLSRejected(certs, Buffer.concat([await readFile(probes.specs[0].certPath), await readFile(forgedCA)]), 'unrelated.invalid');
  } finally { await probes.cleanup(); }
  assert.ok(!(await readdir(certs.folder)).some(name => name.startsWith('verify-scope-')));
});

test('an installed legacy CA migrates without leaving its broad trust in the user NSS store', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'superlean-ca-migration-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const folder = join(directory, 'cloud');
  await mkdir(folder, { mode: 0o700 });
  const legacyConfig = join(directory, 'legacy.cnf');
  await writeFile(legacyConfig, '[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ca\n[dn]\nCN=Superlean local cloud configuration\n[ca]\nbasicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign,cRLSign\n');
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '3650', '-config', legacyConfig,
    '-keyout', join(folder, 'ca.key'), '-out', join(folder, 'ca.pem')]);
  const oldCA = await readFile(join(folder, 'ca.pem'));
  const oldPath = join(directory, 'legacy.pem');
  await writeFile(oldPath, oldCA, { mode: 0o600 });
  const original = { folder, ca: oldCA, caPath: oldPath };
  const { executable } = await import('../lib/desktop.js');
  const certutil = process.platform === 'linux' && await executable('certutil');
  const options = { platform: 'linux', home: directory };
  if (certutil) {
    await trustDesktopCA(original, options);
    const { stdout } = await run(certutil, ['-L', '-d', `sql:${join(directory, '.local/share/pki/nssdb')}`,
      '-n', 'Superlean cloud session configuration', '-a']);
    assert.equal(new X509Certificate(stdout).fingerprint256, new X509Certificate(oldCA).fingerprint256);
  }
  const replacement = await ensureCertificates(directory);
  assert.notDeepEqual(replacement.ca, original.ca);
  assert.equal(new X509Certificate(replacement.retired[0].ca).fingerprint256, new X509Certificate(original.ca).fingerprint256);
  assert.notDeepEqual(new X509Certificate(replacement.ca).publicKey.export({ type: 'spki', format: 'der' }),
    new X509Certificate(original.ca).publicKey.export({ type: 'spki', format: 'der' }));
  const again = await ensureCertificates(directory);
  assert.deepEqual(again.ca, replacement.ca);
  assert.equal(again.retired.length, 1, 'interrupted trust migration can be retried');
  if (certutil) {
      await trustDesktopCA(replacement, options);
      await trustDesktopCA(replacement, options);
      const { stdout } = await run(certutil, ['-L', '-d', `sql:${join(directory, '.local/share/pki/nssdb')}`,
        '-n', 'Superlean cloud session configuration', '-a']);
      assert.equal(new X509Certificate(stdout).fingerprint256, new X509Certificate(replacement.ca).fingerprint256);
      await trustDesktopCA(replacement, { ...options, remove: true });
  }
});
