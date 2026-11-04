import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cloudArguments, environmentState, forgetEnvironment, nativeEnvironment, saveEnvironment } from '../lib/cloud-environment.js';
import { removeCloudCertificates } from '../lib/remove-cloud-certificates.js';
import { ensureCertificates } from '../lib/cloud-certificates.js';

const variables = { ANTHROPIC_BASE_URL: 'https://example.test/anthropic', ANTHROPIC_CUSTOM_HEADERS: 'X-SuperleanAI-Key: private#test' };
async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'superlean-environment-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('configuration changes require setup again; registration stores no key and deletes the paste file', async t => {
  const directory = await temporary(t);
  assert.equal(await environmentState(directory, variables), null);
  const path = join(directory, 'cloud.env');
  await writeFile(path, 'legacy private paste file', { mode: 0o600 });
  await saveEnvironment(directory, variables, 'env_test');
  await assert.rejects(stat(path), { code: 'ENOENT' });
  assert.equal((await environmentState(directory, variables)).configurationMatches, true);
  assert.equal((await environmentState(directory, { ...variables, ANTHROPIC_CUSTOM_HEADERS: 'X-Key: changed' })).configurationMatches, false);
  assert.ok(!(await readFile(join(directory, 'cloud-environment.json'), 'utf8')).includes('private#test'));
  await assert.rejects(saveEnvironment(directory, variables, 'ccpool_test'), /env_/);
});

test('forgetting an archived environment clears local registration without changing the login', async t => {
  const directory = await temporary(t);
  await saveEnvironment(directory, variables, 'env_archived');
  await writeFile(join(directory, 'cloud.env'), 'legacy private paste file');
  await writeFile(join(directory, 'claude.env.sh'), 'preserve-login');
  await forgetEnvironment(directory);
  assert.equal(await environmentState(directory, variables), null);
  await assert.rejects(stat(join(directory, 'cloud.env')), { code: 'ENOENT' });
  assert.equal(await readFile(join(directory, 'claude.env.sh'), 'utf8'), 'preserve-login');
  await forgetEnvironment(directory);
});

test('CLI invocation selects the environment while preserving supplied JSON and file settings', async t => {
  const directory = await temporary(t);
  const settings = { model: 'test', env: { KEEP: 'value' }, remote: { keep: true, defaultEnvironmentId: 'env_old' } };
  const file = join(directory, 'settings with spaces.json');
  await writeFile(file, JSON.stringify(settings));
  for (const option of [['--settings', file], ['--settings=' + JSON.stringify(settings)]]) {
    const result = await cloudArguments([...option, '--cloud', 'literal $() task'], 'env_new');
    const json = result[0] === '--settings' ? result[1] : result[0].slice('--settings='.length);
    assert.deepEqual(JSON.parse(json), { ...settings, remote: { keep: true, defaultEnvironmentId: 'env_new' } });
    assert.deepEqual(result.slice(-2), ['--cloud', 'literal $() task']);
    assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), settings);
  }
  await assert.rejects(cloudArguments(['--environment', 'ccpool_test', '--cloud', 'task'], 'env_test'), /self-hosted/);
});

test('native launch removes only our inference overrides and old extra CA, preserving user proxy trust', () => {
  const env = { ...variables, ANTHROPIC_API_KEY: '', NODE_EXTRA_CA_CERTS: '/installation/cloud/ca.pem', HTTPS_PROXY: 'http://corporate:8080', CLAUDE_CODE_OAUTH_TOKEN: 'native' };
  assert.deepEqual(nativeEnvironment(env, '/installation'), { HTTPS_PROXY: 'http://corporate:8080', CLAUDE_CODE_OAUTH_TOKEN: 'native' });
  assert.equal(nativeEnvironment({ NODE_EXTRA_CA_CERTS: '/user/ca.pem' }, '/installation').NODE_EXTRA_CA_CERTS, '/user/ca.pem');
});

test('CA-free removal on a fresh installation needs no tools and creates no files', async t => {
  const directory = await temporary(t);
  assert.equal(await removeCloudCertificates(directory, { runCommand: () => assert.fail('No command expected') }), false);
  await assert.rejects(stat(join(directory, 'cloud')), { code: 'ENOENT' });
});

test('migration removes matching certificates from both NSS stores and deletes keys, preserving unrelated files', async t => {
  const directory = await temporary(t), certificates = await ensureCertificates(directory), home = join(directory, 'home');
  for (const relative of ['.pki/nssdb', '.local/share/pki/nssdb']) {
    await mkdir(join(home, relative), { recursive: true });
    await writeFile(join(home, relative, 'cert9.db'), 'fixture');
  }
  await writeFile(join(certificates.folder, 'personal-notes'), 'preserve');
  const calls = [];
  assert.equal(await removeCloudCertificates(directory, { home, platform: 'linux', findExecutable: async () => 'certutil', runCommand: async (_, args) => {
    calls.push(args);
    if (args[0] === '-L') return { stdout: certificates.ca.toString() };
    return { stdout: '' };
  } }), true);
  assert.equal(calls.filter(args => args[0] === '-D').length, 2);
  assert.ok(calls.every(args => !args.includes('-A') && !args.includes('-N')));
  await assert.rejects(stat(join(certificates.folder, 'ca.key')), { code: 'ENOENT' });
  await assert.rejects(stat(certificates.caPath), { code: 'ENOENT' });
  assert.equal(await readFile(join(certificates.folder, 'personal-notes'), 'utf8'), 'preserve');
});

test('a failed trust removal keeps the public CA and private keys for a safe retry', async t => {
  const directory = await temporary(t), certificates = await ensureCertificates(directory), home = join(directory, 'home');
  await mkdir(join(home, '.pki/nssdb'), { recursive: true });
  await writeFile(join(home, '.pki/nssdb/cert9.db'), 'fixture');
  await assert.rejects(removeCloudCertificates(directory, { home, platform: 'linux', findExecutable: async () => 'certutil', runCommand: async (_, args) => {
    if (args[0] === '-L') return { stdout: certificates.ca.toString() };
    throw new Error('removal refused');
  } }), /removal refused/);
  assert.equal((await readFile(certificates.caPath)).toString(), certificates.ca.toString());
  await stat(join(certificates.folder, 'ca.key'));
});
