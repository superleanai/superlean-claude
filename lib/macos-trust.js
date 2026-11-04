import { X509Certificate } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { scopeProbes } from './cloud-certificates.js';

const security = '/usr/bin/security';
const plutil = '/usr/bin/plutil';
const sslOID = Buffer.from('2a864886f763640103', 'hex'); // Apple's SSL policy OID.
const fingerprint = pem => new X509Certificate(pem).fingerprint256.replaceAll(':', '');
const missingTrust = error => error.code === 1 && /no trust settings were found|specified item could not be found/i.test(error.stderr ?? '');

// plutil extracts just this certificate's array from Apple's exported plist.
// Accept only the small, explicit set of fields we install. Unknown or malformed
// records cannot accidentally be treated as a restricted trust entry.
export function hasScopedMacTrust(xml, hosts) {
  let body = xml?.match(/<array>([\s\S]*?)<\/array>/)?.[1];
  if (body === undefined) return false;
  const rules = [];
  body = body.replace(/<dict>([\s\S]*?)<\/dict>/g, (_, content) => {
    const rule = new Map();
    const remainder = content.replace(/<key>([^<]+)<\/key>\s*<(string|data|integer)>([^<]*)<\/\2>/g, (_, key, type, value) => {
      if (rule.has(key)) rule.set('__duplicate__', true);
      rule.set(key, { type, value: value.trim() });
      return '';
    });
    if (remainder.trim()) rule.set('__malformed__', true);
    rules.push(rule);
    return '';
  });
  if (body.trim() || rules.length !== hosts.length) return false;
  const remaining = new Set(hosts);
  const allowed = new Set(['kSecTrustSettingsPolicy', 'kSecTrustSettingsPolicyName', 'kSecTrustSettingsPolicyString', 'kSecTrustSettingsResult']);
  for (const rule of rules) {
    if ([...rule.keys()].some(key => !allowed.has(key))) return false;
    const policy = rule.get('kSecTrustSettingsPolicy'), host = rule.get('kSecTrustSettingsPolicyString');
    const result = rule.get('kSecTrustSettingsResult');
    const data = policy?.value?.replace(/\s/g, '');
    const validPolicy = policy?.type === 'data' ? /^[A-Za-z0-9+/]*={0,2}$/.test(data) && Buffer.from(data, 'base64').equals(sslOID)
      : policy?.type === 'string' && policy.value === '1.2.840.113635.100.1.3';
    if (!validPolicy || host?.type !== 'string' || !remaining.delete(host.value)
        || (result && (result.type !== 'integer' || result.value !== '1'))) return false;
  }
  return remaining.size === 0;
}

async function extract(run, path, key) {
  try { return (await run(plutil, ['-extract', key, 'xml1', '-o', '-', path])).stdout; }
  catch (error) {
    if (error.code === 1 && /no value at that key path|could not extract value|does not exist/i.test(`${error.stderr ?? ''}${error.stdout ?? ''}`)) return null;
    throw error;
  }
}

async function exportSettings(run, path) {
  try { await run(security, ['trust-settings-export', path]); return true; }
  catch (error) { if (missingTrust(error)) return false; throw error; }
}

async function removeTrust(run, caPath) {
  try { await run(security, ['remove-trusted-cert', caPath]); }
  catch (error) { if (!missingTrust(error)) throw error; }
}

export async function verifyMacTrust(certificates, run) {
  const check = (certPath, policy, hostname, client = false) => run(security,
    ['verify-cert', '-L', '-c', certPath, '-c', certificates.caPath, '-p', policy,
      ...(policy === 'ssl' ? ['-n', hostname] : []), ...(client ? ['-C'] : [])]);
  for (const host of certificates.hosts) {
    try { await check(join(certificates.folder, 'server.pem'), 'ssl', host); }
    catch { throw new Error(`macOS rejected server TLS trust for ${host}.`); }
  }
  const probes = await scopeProbes(certificates);
  try {
    for (const probe of probes.specs) {
      if (certificates.hosts.includes(probe.hostname) && probe.policy === 'ssl' && !probe.client) continue;
      let rejected = false;
      try { await check(probe.certPath, probe.policy, probe.hostname, probe.client); }
      catch (error) {
        // A broken/missing tool is not evidence of a certificate rejection.
        if (error.code !== 1 || !/Cert Verify Result|SecTrustEvaluate result|certificate verification failed/i.test(`${error.stderr ?? ''}${error.stdout ?? ''}`)) {
          throw new Error(`macOS could not verify rejection of the ${probe.name} certificate.`);
        }
        rejected = true;
      }
      if (!rejected) throw new Error(`macOS accepted the ${probe.name} certificate outside Superlean's trust scope.`);
    }
  } finally { await probes.cleanup(); }
}

export async function trustMacCA(certificates, { remove, home, run }) {
  const keychain = join(home, 'Library', 'Keychains', 'login.keychain-db');
  const temporary = await mkdtemp(join(certificates.folder, 'trust-settings-'));
  const settings = join(temporary, 'user.plist');
  try {
    const exported = await exportSettings(run, settings);
    let installed = [];
    try {
      const { stdout } = await run(security, ['find-certificate', '-a', '-c', 'Superlean local cloud configuration', '-p', keychain]);
      installed = stdout.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
    } catch (error) { if (typeof error.code !== 'number') throw error; }
    const retired = new Map((certificates.retired ?? []).map(old => [fingerprint(old.ca), old]));
    const current = fingerprint(certificates.ca);
    if (installed.some(pem => fingerprint(pem) !== current && !retired.has(fingerprint(pem)))) {
      throw new Error('A different Superlean CA is installed. Remove it from Keychain Access before retrying.');
    }
    // Remove legacy broad trust before installing the constrained replacement.
    // Only exact certificates retained from this installation may be removed.
    for (const [hash, old] of retired) {
      const sha1 = new X509Certificate(old.ca).fingerprint.replaceAll(':', '');
      if (exported && await extract(run, settings, `trustList.${sha1}`)) await removeTrust(run, old.caPath);
      if (installed.some(pem => fingerprint(pem) === hash)) {
        await run(security, ['delete-certificate', '-Z', hash, keychain]);
      }
    }
    if (remove) {
      await removeTrust(run, certificates.caPath);
      if (installed.some(pem => fingerprint(pem) === current)) await run(security, ['delete-certificate', '-Z', current, keychain]);
      return;
    }
    const sha1 = new X509Certificate(certificates.ca).fingerprint.replaceAll(':', '');
    const key = `trustList.${sha1}.trustSettings`;
    const existing = exported ? await extract(run, settings, key) : null;
    if (!installed.some(pem => fingerprint(pem) === current) || !hasScopedMacTrust(existing, certificates.hosts)) {
      if (exported && await extract(run, settings, `trustList.${sha1}`)) await removeTrust(run, certificates.caPath);
      await run(security, ['add-trusted-cert', '-r', 'trustRoot', '-p', 'ssl',
        ...certificates.hosts.flatMap(host => ['-s', host]), '-k', keychain, certificates.caPath]);
      if (!await exportSettings(run, settings) || !hasScopedMacTrust(await extract(run, settings, key), certificates.hosts)) {
        await removeTrust(run, certificates.caPath);
        throw new Error('macOS did not save the restricted Superlean trust settings. Desktop was not launched.');
      }
    }
    try { await verifyMacTrust(certificates, run); }
    catch (error) {
      await removeTrust(run, certificates.caPath);
      throw new Error(`Superlean certificate scope verification failed: ${error.message} CA trust was removed and Desktop was not launched.`);
    }
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
