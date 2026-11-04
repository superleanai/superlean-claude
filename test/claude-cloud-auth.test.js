import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeKeychainService, createClaudeCloudClient } from '../lib/claude-cloud-auth.js';
const org = '22222222-2222-2222-2222-222222222222', account = '11111111-1111-1111-1111-111111111111';

test('native sign-in is kept in memory and sent only to Claude, with no inference overrides', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'superlean-claude-auth-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const calls = [], commands = [];
  let credential = { accessToken: 'fake-native-access-token', refreshToken: 'fake-native-refresh-token', scopes: ['user:sessions:claude_code'], expiresAt: Date.now() + 3600000 };
  const client = await createClaudeCloudClient({ directory, platform: 'linux',
    env: { ANTHROPIC_BASE_URL: 'https://gateway.example', ANTHROPIC_CUSTOM_HEADERS: 'X-Key: fake-superlean-key' },
    findExecutable: async () => '/fake/claude',
    readFileFn: async () => JSON.stringify({ claudeAiOauth: credential }),
    runCommand: async (command, args, options) => {
      commands.push({ command, args, options });
      assert.equal(options.env.ANTHROPIC_BASE_URL, undefined);
      if (args.at(-1) === 'login') {
        assert.equal(options.env.CLAUDE_CODE_OAUTH_REFRESH_TOKEN, credential.refreshToken);
        assert.ok(!args.includes(credential.refreshToken));
        credential = { ...credential, accessToken: 'fake-replacement-access-token' };
        return { stdout: 'Login successful.' };
      }
      return { stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', orgId: org, email: 'user@example.test', configDirectory: directory }) };
    },
    fetchFn: async (url, options) => {
      calls.push({ url: String(url), options });
      assert.equal(url.origin, 'https://api.anthropic.com');
      assert.equal(options.redirect, 'error');
      assert.ok(!JSON.stringify(options.headers).includes('fake-superlean-key'));
      if (url.pathname === '/api/oauth/profile') return new Response(JSON.stringify({ account: { uuid: account }, organization: { uuid: org } }), { status: 200 });
      return new Response('{}', { status: calls.filter(c => c.url.includes('environment_providers')).length === 1 ? 401 : 200 });
    } });
  assert.equal((await client.request('/v1/environment_providers')).status, 200);
  assert.equal(commands.length, 2);
  await assert.rejects(client.request('https://gateway.example/v1/environment_providers'), /unexpected/);
  assert.equal(calls.length, 3);
  assert.ok(!JSON.stringify(client).includes('fake-native'));
});

test('macOS keychain service isolates custom Claude configuration directories', () => {
  assert.equal(claudeKeychainService('/home/user/.claude', false), 'Claude Code-credentials');
  assert.match(claudeKeychainService('/custom/config', true), /^Claude Code-credentials-[a-f0-9]{8}$/);
  assert.notEqual(claudeKeychainService('/one', true), claudeKeychainService('/two', true));
});
