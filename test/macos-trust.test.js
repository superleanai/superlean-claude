import assert from 'node:assert/strict';
import { X509Certificate } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after, before } from 'node:test';
import { ensureCertificates } from '../lib/cloud-certificates.js';
import { trustDesktopCA } from '../lib/desktop.js';
import { hasScopedMacTrust } from '../lib/macos-trust.js';

const rule = host => `<dict><key>kSecTrustSettingsPolicy</key><data>KoZIhvdjZAED</data><key>kSecTrustSettingsPolicyName</key><string>sslServer</string><key>kSecTrustSettingsPolicyString</key><string>${host}</string></dict>`;
const xml = hosts => `<?xml version="1.0"?><plist version="1.0"><array>${hosts.map(rule).join('')}</array></plist>`;
const sha = pem => new X509Certificate(pem).fingerprint256.replaceAll(':', '');
const sha1 = pem => new X509Certificate(pem).fingerprint.replaceAll(':', '');
const fail = stderr => Object.assign(new Error(stderr), { code: 1, stderr });
let root, certificates, other;
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'superlean-macos-trust-test-'));
  certificates = await ensureCertificates(join(root, 'current'));
  other = await ensureCertificates(join(root, 'other'));
});
after(() => rm(root, { recursive: true, force: true }));

test('only explicit SSL rules for the exact host set are recognized as scoped macOS trust', () => {
  assert.equal(hasScopedMacTrust(xml(certificates.hosts), certificates.hosts), true);
  for (const value of [null, '<array/>', '<array><dict/></array>', xml(['claude.ai']), xml(['claude.ai', 'claude.ai']),
    xml(['claude.ai', '*.anthropic.com']), xml([...certificates.hosts, 'unrelated.invalid']),
    xml(certificates.hosts).replace('KoZIhvdjZAED', 'AAAA'),
    xml(certificates.hosts).replace('<data>KoZIhvdjZAED</data>', '<data>KoZIhvdjZAED!!</data>'),
    xml(certificates.hosts).replace('</dict>', '<key>kSecTrustSettingsAllowedError</key><integer>0</integer></dict>'),
    xml(certificates.hosts).replace('</dict>', '<key>kSecTrustSettingsResult</key><integer>2</integer></dict>'),
    xml(certificates.hosts).replace('</dict>', '<key>unknown</key><string>anything</string></dict>')]) {
    assert.equal(hasScopedMacTrust(value, certificates.hosts), false, value);
  }
});

function fixture({ existing, legacy = false, acceptProbe = false, brokenVerify = false, corruptSave = false, denySave = false } = {}) {
  const certs = { ...certificates, retired: legacy ? [{ ca: other.ca, caPath: other.caPath }] : [] };
  const installed = new Map();
  const settings = new Map();
  if (existing !== undefined) { installed.set(sha(certs.ca), certs.ca.toString()); settings.set(sha1(certs.ca), existing); }
  if (legacy) { installed.set(sha(other.ca), other.ca.toString()); settings.set(sha1(other.ca), '<array/>'); }
  const calls = [];
  const runCommand = async (tool, args) => {
    calls.push({ tool, args });
    assert.ok(['/usr/bin/security', '/usr/bin/plutil'].includes(tool));
    assert.ok(!args.includes('-d'), 'never write admin trust');
    if (tool.endsWith('plutil')) {
      const [, path] = args;
      const match = /^trustList\.([A-F0-9]+)(\.trustSettings)?$/.exec(path);
      if (!match || !settings.has(match[1])) throw fail('Could not extract value: No value at that key path');
      return { stdout: settings.get(match[1]) };
    }
    switch (args[0]) {
      case 'trust-settings-export': return { stdout: '' };
      case 'find-certificate': return { stdout: [...installed.values()].join('\n') };
      case 'remove-trusted-cert': {
        const pem = args[1] === certs.caPath ? certs.ca : other.ca;
        settings.delete(sha1(pem)); return { stdout: '' };
      }
      case 'delete-certificate': installed.delete(args[2]); return { stdout: '' };
      case 'add-trusted-cert': {
        assert.equal(args.at(-1), certs.caPath);
        assert.equal(args[args.indexOf('-p') + 1], 'ssl');
        const hosts = args.flatMap((value, i) => value === '-s' ? [args[i + 1]] : []);
        assert.deepEqual(hosts, certs.hosts);
        if (denySave) throw fail('User denied authorization');
        installed.set(sha(certs.ca), certs.ca.toString());
        settings.set(sha1(certs.ca), corruptSave ? '<array/>' : xml(hosts));
        return { stdout: '' };
      }
      case 'verify-cert': {
        assert.ok(!args.includes('-r'), 'explicit root anchors would bypass the trust entry being tested');
        assert.ok(args.includes('-L'));
        if (brokenVerify) throw Object.assign(new Error('missing tool'), { code: 'ENOENT' });
        const file = args[args.indexOf('-c') + 1];
        if (file.endsWith('/server.pem') || acceptProbe) return { stdout: 'certificate verification successful' };
        throw fail('Cert Verify Result: CSSMERR_TP_NOT_TRUSTED');
      }
      default: throw new Error(`Unexpected command ${args[0]}`);
    }
  };
  return { certs, calls, settings, installed, options: { platform: 'darwin', home: root, runCommand } };
}

test('macOS installation verifies saved scope and real evaluation commands without widening trust', async () => {
  const f = fixture();
  await trustDesktopCA(f.certs, f.options);
  assert.equal(f.calls.filter(c => c.args[0] === 'add-trusted-cert').length, 1);
  const checks = f.calls.filter(c => c.args[0] === 'verify-cert');
  assert.ok(checks.some(c => c.args.includes('unrelated.invalid')));
  assert.ok(checks.some(c => c.args.includes('codeSign')));
  assert.ok(checks.some(c => c.args.includes('basic')));
  assert.ok(checks.some(c => c.args.includes('-C')));
  await trustDesktopCA(f.certs, f.options);
  assert.equal(f.calls.filter(c => c.args[0] === 'add-trusted-cert').length, 1, 'no repeated password prompt when actual settings are already scoped');
});

test('existing unrestricted macOS trust is removed before the restricted entry is written', async () => {
  const f = fixture({ existing: '<array/>' });
  await trustDesktopCA(f.certs, f.options);
  assert.ok(f.calls.findIndex(c => c.args[0] === 'remove-trusted-cert') < f.calls.findIndex(c => c.args[0] === 'add-trusted-cert'));
});

test('retired CA trust and certificate are removed by exact identity during migration', async () => {
  const f = fixture({ legacy: true });
  await trustDesktopCA(f.certs, f.options);
  assert.ok(!f.installed.has(sha(other.ca)));
  assert.ok(!f.settings.has(sha1(other.ca)));
  assert.ok(f.calls.findIndex(c => c.args[0] === 'delete-certificate') < f.calls.findIndex(c => c.args[0] === 'add-trusted-cert'));
});

for (const mode of ['acceptProbe', 'brokenVerify', 'corruptSave', 'denySave']) {
  test(`macOS fails closed for ${mode}`, async () => {
    const f = fixture({ [mode]: true });
    await assert.rejects(trustDesktopCA(f.certs, f.options));
    assert.ok(!f.settings.has(sha1(f.certs.ca)), 'no trusted fallback remains');
  });
}

test('an unrelated CA with the same label is preserved and blocks automatic migration', async () => {
  const f = fixture();
  f.installed.set(sha(other.ca), other.ca.toString());
  await assert.rejects(trustDesktopCA(f.certs, f.options), /different Superlean CA/);
  assert.ok(f.installed.has(sha(other.ca)));
  assert.ok(!f.calls.some(c => ['add-trusted-cert', 'remove-trusted-cert', 'delete-certificate'].includes(c.args[0])));
});

test('macOS removal clears scoped trust without installing or running verification probes', async () => {
  const f = fixture({ existing: xml(certificates.hosts), legacy: true });
  await trustDesktopCA(f.certs, { ...f.options, remove: true });
  assert.equal(f.installed.size, 0);
  assert.equal(f.settings.size, 0);
  assert.ok(!f.calls.some(c => ['add-trusted-cert', 'verify-cert'].includes(c.args[0])));
});
