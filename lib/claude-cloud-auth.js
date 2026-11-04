import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import lockfile from 'proper-lockfile';
import { promisify } from 'node:util';
import { executable } from './desktop.js';
import { nativeEnvironment } from './cloud-environment.js';

const run = promisify(execFile);
const api = 'https://api.anthropic.com';
const validToken = value => typeof value === 'string' && value.length > 10 && !/[\r\n\0]/.test(value);
const signIn = () => new Error('Claude cloud provisioning needs a Claude Code subscription sign-in. Run claude auth login, then retry.');

export function claudeKeychainService(configDirectory, customDirectory) {
  const suffix = customDirectory ? '-' + createHash('sha256').update(configDirectory).digest('hex').slice(0, 8) : '';
  return 'Claude Code-credentials' + suffix;
}

export async function withDirectoryLock(path, operation, { timeout = 30000 } = {}) {
  let release;
  try {
    release = await lockfile.lock(dirname(path), { lockfilePath: path, stale: 10000, update: 4000,
      retries: { retries: Math.ceil(timeout / 150), factor: 1, minTimeout: 150, maxTimeout: 150 } });
  } catch { throw new Error('Another Claude/Superlean configuration operation is still running. Retry when it finishes.'); }
  try { return await operation(); }
  finally { await release(); }
}

export async function createClaudeCloudClient({ directory, env = process.env, home = homedir(), platform = process.platform,
  runCommand = run, fetchFn = fetch, readFileFn = readFile, findExecutable = executable,
} = {}) {
  if (env.CLAUDE_CODE_CUSTOM_OAUTH_URL) throw new Error('Cloud provisioning currently supports the standard Claude sign-in only.');
  const native = nativeEnvironment(env, directory);
  for (const name of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES']) delete native[name];
  let command = await findExecutable('claude', native), prefix = [];
  if (!command) {
    command = await findExecutable('npx', native);
    prefix = ['--yes', '--package=@anthropic-ai/claude-code@latest', '--', 'claude'];
  }
  if (!command) throw signIn();
  let status;
  try {
    const result = await runCommand(command, [...prefix, 'auth', 'status'], { env: native, timeout: 30000, maxBuffer: 65536 });
    status = JSON.parse(result.stdout);
  } catch { throw signIn(); }
  if (!status.loggedIn || status.authMethod !== 'claude.ai' || !/^[a-f0-9-]{36}$/i.test(status.orgId ?? '')) throw signIn();
  const configDirectory = resolve(status.configDirectory ?? env.CLAUDE_CONFIG_DIR ?? join(home, '.claude'));
  const identity = { organizationId: status.orgId,
    accountHash: createHash('sha256').update(JSON.stringify([status.orgId, status.email, configDirectory])).digest('hex') };
  async function tokenFromStore() {
    let source;
    if (platform === 'darwin') {
      try {
        source = (await runCommand('/usr/bin/security', ['find-generic-password', '-a', env.USER || userInfo().username,
          '-w', '-s', claudeKeychainService(configDirectory, Boolean(env.CLAUDE_CONFIG_DIR))],
        { timeout: 15000, maxBuffer: 1024 * 1024 })).stdout;
      } catch (error) {
        if (error.code !== 44) throw new Error('Could not read the Claude Code login from your macOS keychain. Unlock it or run claude auth login, then retry.');
      }
    }
    try {
      source ??= await readFileFn(join(configDirectory, '.credentials.json'), 'utf8');
      const oauth = JSON.parse(source).claudeAiOauth;
      if (!validToken(oauth?.accessToken) || !Array.isArray(oauth.scopes) || !oauth.scopes.includes('user:sessions:claude_code')) throw signIn();
      return oauth;
    } catch { throw signIn(); }
  }
  let token = await tokenFromStore();
  async function refresh(rejectedToken) {
    // Use Claude's own credential writer. Its refresh token never becomes an
    // argument, log entry, or Superlean credential file. Share its directory lock.
    const actual = await realpath(configDirectory);
    await withDirectoryLock(actual + '.lock', async () => {
      token = await tokenFromStore();
      if (rejectedToken && token.accessToken !== rejectedToken && (!token.expiresAt || token.expiresAt > Date.now() + 60000)) return;
      if (!rejectedToken && (!token.expiresAt || token.expiresAt > Date.now() + 60000)) return;
      if (!validToken(token.refreshToken)) throw signIn();
      try {
        await runCommand(command, [...prefix, 'auth', 'login'], { env: { ...native,
          CLAUDE_CODE_OAUTH_REFRESH_TOKEN: token.refreshToken, CLAUDE_CODE_OAUTH_SCOPES: token.scopes.join(' '),
        }, timeout: 45000, maxBuffer: 65536 });
      } catch { throw new Error('Claude could not refresh its saved sign-in. Run claude auth login, then retry.'); }
      token = await tokenFromStore();
    });
  }
  if (token.expiresAt && token.expiresAt <= Date.now() + 60000) await refresh();
  async function request(path, { method = 'GET', body, etag } = {}) {
    if (!token) throw new Error('The Claude environment client has been closed.');
    const target = new URL(path, api);
    if (target.origin !== api || !(target.pathname === '/api/oauth/profile' || /^\/v1\/environment_providers(?:\/cloud\/create|\/env_[A-Za-z0-9_]+(?:\/archive)?)?$/.test(target.pathname))
        || !['GET', 'POST'].includes(method)) throw new Error('Refused an unexpected Claude environment API destination.');
    async function send() {
      let response;
      try {
        response = await fetchFn(target, { method, redirect: 'error', signal: AbortSignal.timeout(15000), headers: {
          authorization: `Bearer ${token.accessToken}`, 'anthropic-beta': 'oauth-2025-04-20,ccr-byoc-2025-07-29',
          'anthropic-version': '2023-06-01', 'x-organization-uuid': identity.organizationId,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(etag ? { 'if-match': etag } : {}),
        }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      } catch { throw new Error('Could not reach the Claude environment API. No client was launched.'); }
      let data;
      try { data = await response.json(); }
      catch { throw new Error(`Claude environment API returned an unreadable response (HTTP ${response.status}).`); }
      return { status: response.status, body: data, etag: response.headers.get('etag') };
    }
    const used = token.accessToken;
    let result = await send();
    if (result.status === 401) { await refresh(used); result = await send(); }
    return result;
  }
  const profile = await request('/api/oauth/profile');
  if (profile.status !== 200 || !/^[a-f0-9-]{36}$/i.test(profile.body.account?.uuid ?? '')
      || profile.body.organization?.uuid !== identity.organizationId) throw new Error('Could not verify the Claude account and organization for cloud provisioning.');
  identity.accountId = profile.body.account.uuid;
  identity.accountHash = createHash('sha256').update(JSON.stringify([identity.organizationId, identity.accountId])).digest('hex');
  return { identity, request, dispose() { token = null; } };
}
