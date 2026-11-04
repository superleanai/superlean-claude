import assert from 'node:assert/strict';
import { createCipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import test from 'node:test';
import { decryptDesktopCookie, createDesktopCloudClient } from '../lib/desktop-cloud-auth.js';

const account = '11111111-1111-1111-1111-111111111111';
const org = '22222222-2222-2222-2222-222222222222';
function encryptedCookie(platform, prefix = 'v11') {
  const password = 'fake-system-keyring-password';
  const row = { host: '.claude.ai', name: 'sessionKey', value: '' };
  const key = pbkdf2Sync(platform === 'linux' && prefix === 'v10' ? 'peanuts' : password, 'saltysalt', platform === 'darwin' ? 1003 : 1, 16, 'sha1');
  const cipher = createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 32));
  const data = Buffer.concat([createHash('sha256').update(row.host).digest(), Buffer.from('fake-desktop-session')]);
  row.encrypted = Buffer.concat([Buffer.from(prefix), cipher.update(data), cipher.final()]).toString('base64');
  return { row, password };
}

test('Desktop cookie decryption uses the platform keyring and verifies the encrypted hostname', () => {
  for (const [platform, prefix] of [['darwin', 'v10'], ['linux', 'v11'], ['linux', 'v10']]) {
    const { row, password } = encryptedCookie(platform, prefix);
    assert.equal(decryptDesktopCookie(row, { version: 24, password, platform }), 'fake-desktop-session');
    assert.throws(() => decryptDesktopCookie({ ...row, host: '.other.example' }, { version: 24, password, platform }), /Could not unlock/);
  }
  assert.throws(() => decryptDesktopCookie({ value: 'bad\r\ncookie' }, {}), /invalid/);
});

test('Desktop session is used only for fixed Claude endpoints, and redirects or foreign URLs are refused', async () => {
  const calls = [];
  const client = await createDesktopCloudClient({ sessionReader: async () => ({ cookie: 'sessionKey=fake-session', organizationId: org }),
    fetchFn: async (url, options) => {
      calls.push({ url: String(url), options });
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.cookie, 'sessionKey=fake-session');
      return new Response(JSON.stringify(url.pathname === '/api/bootstrap' ? { account: { uuid: account } } : { environments: [], has_more: false }), { status: 200 });
    } });
  assert.equal(client.identity.accountId, account);
  await client.request('/v1/environment_providers?limit=1000');
  await client.request('/v1/environment_providers/env_test');
  assert.ok(calls[1].url.includes(`/private/organizations/${org}/environments?limit=1000`));
  assert.ok(calls[2].url.endsWith('/environments/env_test'));
  assert.throws(() => client.request('https://other.example/v1/environment_providers'), /unexpected/);
  assert.throws(() => client.request('/v1/messages'), /unexpected/);
  await assert.rejects(client.request('/v1/environment_providers/env_test', { method: 'DELETE' }), /unexpected/);
  assert.equal(calls.length, 3);
});

test('an expired Desktop sign-in does not launch or expose response bodies', async () => {
  await assert.rejects(createDesktopCloudClient({ sessionReader: async () => ({ cookie: 'sessionKey=fake-session', organizationId: org }),
    fetchFn: async () => new Response(JSON.stringify({ error: 'private-response-secret' }), { status: 401 }),
  }), e => /Sign in to Desktop/.test(e.message) && !e.message.includes('private-response-secret'));
});
