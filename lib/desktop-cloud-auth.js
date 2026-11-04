import { execFile } from 'node:child_process';
import { createDecipheriv, createHash, pbkdf2Sync } from 'node:crypto';
import { access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { executable } from './desktop.js';

const run = promisify(execFile);
const uuid = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);

export function decryptDesktopCookie(row, { version, password, platform }) {
  if (row.value) {
    if (/[\r\n\0;]/.test(row.value)) throw new Error('The saved Desktop cookie is invalid.');
    return row.value;
  }
  const encrypted = Buffer.from(row.encrypted, 'base64');
  const prefix = encrypted.subarray(0, 3).toString();
  if (!['v10', 'v11'].includes(prefix)) throw new Error('Unsupported Desktop cookie encryption.');
  const passphrase = platform === 'linux' && prefix === 'v10' ? 'peanuts' : password;
  if (!passphrase) throw new Error('The Desktop login needs access to its system keyring.');
  const key = pbkdf2Sync(passphrase, 'saltysalt', platform === 'darwin' ? 1003 : 1, 16, 'sha1');
  try {
    const cipher = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 32));
    let plain = Buffer.concat([cipher.update(encrypted.subarray(3)), cipher.final()]);
    if (version >= 24) {
      const hash = createHash('sha256').update(row.host).digest();
      if (plain.length < 32 || !plain.subarray(0, 32).equals(hash)) throw new Error();
      plain = plain.subarray(32);
    }
    const value = plain.toString('utf8');
    if (/[\r\n\0;]/.test(value)) throw new Error();
    return value;
  } catch { throw new Error('Could not unlock the saved Claude Desktop session.'); }
}

async function linuxPassword(runCommand, findExecutable, env) {
  const secretTool = await findExecutable('secret-tool', env);
  if (secretTool) {
    try { return (await runCommand(secretTool, ['lookup', 'application', 'Claude'], { timeout: 15000 })).stdout.trimEnd(); }
    catch { throw new Error('Unlock the Claude Desktop keyring and retry.'); }
  }
  const gjs = await findExecutable('gjs', env);
  if (!gjs) throw new Error('Reading the Desktop login on Linux requires secret-tool (libsecret-tools) or gjs with libsecret introspection.');
  const script = `const Secret=imports.gi.Secret;
const schema=new Secret.Schema('chrome_libsecret_os_crypt_password_v2',Secret.SchemaFlags.DONT_MATCH_NAME,{application:Secret.SchemaAttributeType.STRING});
const password=Secret.password_lookup_sync(schema,{application:'Claude'},null);
if(!password)throw new Error('Claude keyring entry unavailable');
print(password);`;
  try { return (await runCommand(gjs, ['-c', script], { timeout: 15000, maxBuffer: 65536 })).stdout.trimEnd(); }
  catch { throw new Error('Could not access the Claude Desktop login in your Linux keyring. Unlock it and retry.'); }
}

export async function readDesktopSession({ env = process.env, home = homedir(), platform = process.platform,
  runCommand = run, findExecutable = executable,
} = {}) {
  const dataDirectory = env.SUPERLEAN_DESKTOP_DATA_DIR ?? (platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'Claude') : join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'Claude'));
  let cookies;
  for (const path of [join(dataDirectory, 'Cookies'), join(dataDirectory, 'Network', 'Cookies')]) {
    try { await access(path); cookies = path; break; } catch { /* try the other Chromium location */ }
  }
  if (!cookies) throw new Error('Sign in to Claude Desktop once, then retry. Its saved session was not found.');
  let stored;
  try {
    const response = await runCommand(process.execPath, [fileURLToPath(new URL('./desktop-cookie-reader.js', import.meta.url)), cookies],
      { env: { ...env, NODE_NO_WARNINGS: '1' }, timeout: 15000, maxBuffer: 1024 * 1024 });
    stored = JSON.parse(response.stdout);
  } catch { throw new Error('Could not read the Claude Desktop login. Node.js 22.13+ is required.'); }
  if (!Array.isArray(stored.rows) || !stored.rows.some(row => row.name === 'sessionKey')) throw new Error('Sign in to Claude Desktop once, then retry.');
  let password;
  if (stored.rows.some(row => !row.value && Buffer.from(row.encrypted, 'base64').subarray(0, 3).toString() !== 'v10') || platform === 'darwin') {
    if (platform === 'darwin') {
      try { password = (await runCommand('/usr/bin/security', ['find-generic-password', '-w', '-s', 'Claude Safe Storage'], { timeout: 15000, maxBuffer: 65536 })).stdout.trimEnd(); }
      catch { throw new Error('Allow access to Claude Safe Storage in your macOS keychain, then retry. No CA trust is requested.'); }
    } else if (platform === 'linux') password = await linuxPassword(runCommand, findExecutable, env);
    else throw new Error('Automatic Desktop provisioning supports macOS and Linux.');
  }
  const values = new Map();
  for (const row of stored.rows) values.set(row.name, decryptDesktopCookie(row, { version: stored.version, password, platform }));
  const session = values.get('sessionKey');
  if (!session || /[\r\n\0;]/.test(session)) throw new Error('The saved Desktop sign-in is not usable. Sign in to Desktop again.');
  return { cookie: [...values].map(([name, value]) => `${name}=${value}`).join('; '), organizationId: values.get('lastActiveOrg') };
}

export async function createDesktopCloudClient({ env = process.env, fetchFn = fetch, sessionReader = readDesktopSession, ...options } = {}) {
  const session = await sessionReader({ env, ...options });
  const os = (options.platform ?? process.platform) === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  const userAgent = env.SUPERLEAN_DESKTOP_USER_AGENT ?? `Mozilla/5.0 (${os}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36`;
  async function fetchJSON(path, { method = 'GET', body, etag } = {}) {
    if (!session.cookie) throw new Error('The Desktop environment client has been closed.');
    const url = new URL(path, 'https://claude.ai');
    if (url.origin !== 'https://claude.ai' || !['GET', 'POST'].includes(method) || !(url.pathname === '/api/bootstrap' || /^\/v1\/environment_providers\/private\/organizations\/[a-f0-9-]{36}\/(?:environments(?:\/env_[A-Za-z0-9_]+(?:\/archive)?)?|cloud\/create)$/.test(url.pathname))) throw new Error('Refused an unexpected Desktop environment API destination.');
    let response;
    try {
      response = await fetchFn(url, { method, redirect: 'error', signal: AbortSignal.timeout(15000), headers: {
        cookie: session.cookie, origin: 'https://claude.ai', referer: 'https://claude.ai/code',
        'user-agent': userAgent, 'anthropic-client-platform': 'desktop_app',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(etag ? { 'if-match': etag } : {}),
      }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    } catch { throw new Error('Could not reach Claude Desktop\'s environment API. No client was launched.'); }
    let data;
    try { data = await response.json(); }
    catch { throw new Error(`Claude Desktop environment API returned an unreadable response (HTTP ${response.status}).`); }
    return { status: response.status, body: data, etag: response.headers.get('etag') };
  }
  const bootstrap = await fetchJSON('/api/bootstrap');
  if (bootstrap.status !== 200 || !uuid(bootstrap.body.account?.uuid) || !uuid(session.organizationId)) throw new Error('Could not verify the Claude Desktop account. Sign in to Desktop and select your organization, then retry.');
  const identity = { accountId: bootstrap.body.account.uuid, organizationId: session.organizationId };
  identity.accountHash = createHash('sha256').update(JSON.stringify([identity.organizationId, identity.accountId])).digest('hex');
  return { identity, dispose() { session.cookie = ''; }, request(path, options) {
    const url = new URL(path, 'https://claude.ai');
    if (url.origin !== 'https://claude.ai') throw new Error('Refused an unexpected Desktop environment API destination.');
    const base = `/v1/environment_providers/private/organizations/${identity.organizationId}`;
    let mapped;
    if (url.pathname === '/v1/environment_providers') mapped = base + '/environments';
    else if (url.pathname === '/v1/environment_providers/cloud/create') mapped = base + '/cloud/create';
    else if (/^\/v1\/environment_providers\/env_[A-Za-z0-9_]+(?:\/archive)?$/.test(url.pathname)) mapped = base + '/environments/' + url.pathname.split('/').slice(3).join('/');
    else throw new Error('Refused an unexpected Desktop environment API path.');
    return fetchJSON(mapped + url.search, options);
  } };
}
