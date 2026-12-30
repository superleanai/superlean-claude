import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { ClassicLevel } from 'classic-level';
import { install, shellQuote } from '../lib/install.js';
import { configureClaude } from '../lib/configure-claude.js';
import { saveEnvironment } from '../lib/cloud-environment.js';

async function configure(result) {
  return configureClaude({ directory: result.directory, baseUrl: 'https://proxy.example.test', apiKey: '', userKey: 'test-user-key' });
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'superlean-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home with 'quotes' and $dollars");
  const fakeBin = join(root, 'fake-bin');
  await mkdir(home);
  await mkdir(fakeBin);
  await symlink(process.execPath, join(fakeBin, 'node'));
  return { root, home, fakeBin };
}

async function fake(path, source) {
  await writeFile(path, `#!/bin/sh\n${source}\n`, { mode: 0o700 });
}

async function stubCloudAPI(result, home) {
  // Isolated authenticated API stand-in. These installed-launcher tests never
  // access the developer's real cookie store, keyring, or network.
  const identity = { accountId: 'test-account', organizationId: 'test-org', accountHash: 'test-hash' };
  await writeFile(join(result.directory, 'lib', 'desktop-cloud-auth.js'), `
    export async function createDesktopCloudClient({env}) {
      const identity=${JSON.stringify(identity)};
      const provider={environment_id:'env_test',name:'Superlean',description:'Managed by Superlean Claude (personal cloud inference).',kind:'anthropic_cloud',state:'active',owner_account_uuid:identity.accountId,
        config:{environment:{ANTHROPIC_BASE_URL:env.ANTHROPIC_BASE_URL,ANTHROPIC_CUSTOM_HEADERS:env.ANTHROPIC_CUSTOM_HEADERS},network_config:{allowed_hosts:['proxy.example.test'],allow_default_hosts:true}}};
      return {identity,request:async(path)=>({status:200,body:path.includes('?')?{environments:[provider],has_more:false}:provider})};
    }`);
  await writeFile(join(result.directory, 'lib', 'claude-cloud-auth.js'), `
    export async function createClaudeCloudClient(){return {identity:${JSON.stringify(identity)}}}
    export async function withDirectoryLock(path,operation){return operation()}
  `);
  const db = new ClassicLevel(join(home, '.config', 'Claude', 'Local Storage', 'leveldb'));
  await db.open(); await db.close();
}

test('reinstallation preserves overrides and startup contents without duplicate PATH blocks', async (t) => {
  const { home } = await fixture(t);
  const profile = join(home, '.zshrc');
  await writeFile(profile, '# my settings\nexport EXISTING=yes');
  const first = await install({ home, shell: '/bin/zsh' });
  assert.deepEqual(Object.keys(first.launchers), ['claude', 'desktop']);
  const override = "export CUSTOM='personal value'\n";
  await writeFile(first.envPath, override);
  const mockPath = join(first.directory, 'mock-count-tokens.json');
  const customMock = '{"input_tokens":123,"superlean_cut":{"mock":true}}\n';
  await writeFile(mockPath, customMock);
  const originalProfile = await readFile(profile, 'utf8');
  await install({ home, shell: '/bin/zsh' });
  assert.equal(await readFile(first.envPath, 'utf8'), override);
  assert.equal(await readFile(mockPath, 'utf8'), customMock);
  assert.equal(await readFile(profile, 'utf8'), originalProfile);
  assert.equal(originalProfile.split('# >>> Superlean >>>').length, 2);
  assert.ok(originalProfile.startsWith('# my settings\nexport EXISTING=yes\n'));
  assert.equal((await stat(first.envPath)).mode & 0o777, 0o600);
  assert.equal((await stat(first.launchers.claude)).mode & 0o777, 0o700);
  assert.equal((await stat(first.launchers.desktop)).mode & 0o777, 0o700);
  const env = { ...process.env, HOME: home };
  const script = `. ${shellQuote(profile)}; . ${shellQuote(profile)}; printf '%s' "$PATH"`;
  const output = execFileSync('/bin/sh', ['-c', script], { env, encoding: 'utf8' });
  assert.equal(output.split(':').filter((entry) => entry === first.binDir).length, 1);
});

// On a Mac, sudo keeps the home folder.
test('installation refuses to leave files of root in the home folder of somebody else', { skip: process.getuid() === 0 }, async (t) => {
  const { home } = await fixture(t);
  t.mock.method(process, 'getuid', () => 0);
  const before = process.env.SUDO_UID;
  t.after(() => { if (before === undefined) delete process.env.SUDO_UID; else process.env.SUDO_UID = before; });
  process.env.SUDO_UID = '1000';
  await assert.rejects(install({ home, profile: false }), /belongs to another user\. Run this command without sudo/);
  await assert.rejects(stat(join(home, '.superlean')), { code: 'ENOENT' });

  delete process.env.SUDO_UID; // root itself, for example in a container
  await install({ home, profile: false });
  await assert.rejects(install({ home, profile: false }), /belongs to another user/);
});

test('the Claude launcher applies defaults then overrides, preserves cwd/arguments, and returns the Claude exit code', async (t) => {
  const { home, fakeBin, root } = await fixture(t);
  const result = await install({ home, profile: false });
  await configure(result);
  await writeFile(join(result.directory, 'defaults.sh'), "export CUSTOM='default'\nexport DEFAULT_ONLY=yes\n");
  await writeFile(result.envPath, "export CUSTOM='personal value'\n");
  await fake(join(fakeBin, 'claude'), 'if [ "$1" = auth ] && [ "$2" = status ]; then printf \'%s\' \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi\nprintf "%s\\n" "$CUSTOM" "$DEFAULT_ONLY" "$PWD" "$#" "$@"; exit 23');
  const args = ['--model', 'a value', "literal ' $() `command`", ''];
  const child = spawnSync(result.launchers.claude, args, {
    env: { ...process.env, HOME: home, PATH: fakeBin }, cwd: root, encoding: 'utf8',
  });
  assert.equal(child.status, 23, child.stderr);
  assert.deepEqual(child.stdout.trimEnd().split('\n'), ['personal value', 'yes', root, '4', ...args.slice(0, -1)]);
  assert.ok(child.stdout.endsWith('\n\n'), 'empty final argument is preserved');
});

test('missing Claude uses its official npm package with no argument interpolation', async (t) => {
  const { home, fakeBin } = await fixture(t);
  const result = await install({ home, profile: false });
  await configure(result);
  await fake(join(fakeBin, 'npx'), 'if [ "$5" = auth ] && [ "$6" = status ]; then printf \'%s\' \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi\nprintf "%s\\n" "$@"; exit 7');
  const child = spawnSync(result.launchers.claude, ['--help', 'a b'], {
    env: { ...process.env, HOME: home, PATH: fakeBin }, encoding: 'utf8',
  });
  assert.equal(child.status, 7);
  assert.deepEqual(child.stdout.trimEnd().split('\n'), ['--yes', '--package=@anthropic-ai/claude-code@latest', '--', 'claude', '--help', 'a b']);
});

test('missing npm gives a useful error and a failing environment file prevents launching', async (t) => {
  const { home, fakeBin } = await fixture(t);
  const result = await install({ home, profile: false });
  const env = { ...process.env, HOME: home, PATH: fakeBin };
  const missing = spawnSync(result.launchers.claude, [], { env, encoding: 'utf8' });
  assert.equal(missing.status, 127);
  assert.match(missing.stderr, /Node.js 22/);
  await fake(join(fakeBin, 'claude'), 'if [ "$1" = auth ] && [ "$2" = status ]; then printf \'%s\' \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi\necho should-not-run');
  await writeFile(result.envPath, 'false\n');
  const broken = spawnSync(result.launchers.claude, [], { env, encoding: 'utf8' });
  assert.equal(broken.status, 1);
  assert.equal(broken.stdout, '');
});

test('Bash setup supports interactive and login shells; no-profile touches neither', async (t) => {
  const { home } = await fixture(t);
  const bashProfile = join(home, '.bash_profile');
  await writeFile(bashProfile, '# login settings\n');
  const result = await install({ home, shell: '/bin/bash' });
  assert.deepEqual(result.profiles, [join(home, '.bashrc'), bashProfile]);
  assert.match(await readFile(bashProfile, 'utf8'), /^# login settings\n/);
  const before = await readFile(bashProfile, 'utf8');
  await install({ home, shell: '/bin/bash', profile: false });
  assert.equal(await readFile(bashProfile, 'utf8'), before);
  await assert.rejects(stat(join(home, '.profile')), { code: 'ENOENT' });
});

test('CLI installs and immediately launches in the calling project with isolated HOME', async (t) => {
  const { home, fakeBin, root } = await fixture(t);
  const result = await install({ home, profile: false });
  await configure(result);
  await fake(join(fakeBin, 'claude'), 'if [ "$1" = auth ] && [ "$2" = status ]; then printf \'%s\' \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi\nprintf "agent:%s:%s\\n" "$PWD" "$1"; exit 19');
  const env = { ...process.env, HOME: home, SHELL: '/bin/zsh', PATH: fakeBin };
  const cli = resolve('bin/superlean.js');
  const child = spawnSync(process.execPath, [cli, '--', '--help'], {
    env, cwd: root, encoding: 'utf8',
  });
  assert.equal(child.status, 19, child.stderr);
  assert.match(child.stdout, /Checking your Claude Code login/);
  assert.ok(child.stdout.includes(`agent:${root}:--help`));
  const setup = spawnSync(process.execPath, [cli, 'install'], { env, encoding: 'utf8' });
  assert.equal(setup.status, 0, setup.stderr);
  assert.ok(!setup.stdout.includes('Checking your Claude Code login'));
});

test('Claude login is checked without proxy credentials before the requested settings are applied', async (t) => {
  const { home, fakeBin, root } = await fixture(t);
  const result = await install({ home, profile: false });
  const key = "user key with 'quotes' $()";
  const config = await configureClaude({ directory: result.directory, userKey: key });
  const authLog = join(root, 'auth-log');
  await fake(join(fakeBin, 'claude'), `if [ "$1" = auth ] && [ "$2" = status ]; then
    printf '%s:%s:%s:%s:%s' "\${ANTHROPIC_BASE_URL-unset}" "\${ANTHROPIC_API_KEY-unset}" "\${ANTHROPIC_CUSTOM_HEADERS-unset}" "\${ANTHROPIC_AUTH_TOKEN-unset}" "\${CLAUDE_CODE_OAUTH_TOKEN-unset}" > ${shellQuote(authLog)}
    printf '%s' '{"loggedIn":true,"authMethod":"claude.ai"}'
    exit 0
  fi
  printf '%s\\n' "$ANTHROPIC_BASE_URL" "$ANTHROPIC_API_KEY" "$ANTHROPIC_CUSTOM_HEADERS"`);
  const env = { ...process.env, HOME: home, PATH: fakeBin, ANTHROPIC_BASE_URL: 'inherited', ANTHROPIC_API_KEY: 'inherited', ANTHROPIC_CUSTOM_HEADERS: 'inherited', ANTHROPIC_AUTH_TOKEN: 'inherited', CLAUDE_CODE_OAUTH_TOKEN: 'inherited' };
  const child = spawnSync(result.launchers.claude, [], { env, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(await readFile(authLog, 'utf8'), 'unset:unset:unset:unset:unset');
  assert.equal(child.stdout, `https://api.superleanai.com/anthropic\n\nX-SuperleanAI-Key: ${key}\n`);
  assert.equal((await stat(config)).mode & 0o777, 0o600);
  const contents = await readFile(config, 'utf8');
  await install({ home, profile: false });
  assert.equal(await readFile(config, 'utf8'), contents);

});

test('Claude refuses to launch when native login or service credentials are missing', async (t) => {
  const { home, fakeBin } = await fixture(t);
  const result = await install({ home, profile: false });
  await writeFile(result.envPath, 'exit 99\n');
  await fake(join(fakeBin, 'claude'), 'exit 1');
  const env = { ...process.env, HOME: home, PATH: fakeBin };
  const loggedOut = spawnSync(result.launchers.claude, [], { env, encoding: 'utf8' });
  assert.equal(loggedOut.status, 1);
  assert.match(loggedOut.stderr, /could not confirm your Claude subscription login/);
  await writeFile(result.envPath, '# no overrides\n');
  await fake(join(fakeBin, 'claude'), 'if [ "$1" = auth ] && [ "$2" = status ]; then printf \'%s\' \'{"loggedIn":true,"authMethod":"claude.ai"}\'; exit 0; fi\necho should-not-run');
  await writeFile(join(result.directory, 'lib/service-login.js'), 'console.error("service sign-in is required"); process.exitCode = 66;\n');
  const noService = spawnSync(result.launchers.claude, [], { env, encoding: 'utf8' });
  assert.equal(noService.status, 66);
  assert.match(noService.stderr, /service sign-in is required/);
  assert.equal(noService.stdout, '');
});

test('service config rejects empty keys and header injection before writing credentials', async (t) => {
  const { home } = await fixture(t);
  const result = await install({ home, profile: false });
  const input = { directory: result.directory, userKey: '' };
  await assert.rejects(configureClaude(input), /nonempty user key/);
  await assert.rejects(configureClaude({ ...input, userKey: 'key\nX-Injected: yes' }), /without newlines/);
  await assert.rejects(configureClaude({ ...input, userKey: 'key', baseUrl: 'file:///tmp/proxy' }), /HTTP\(S\)/);
  await assert.rejects(stat(join(result.directory, 'claude.env.sh')), { code: 'ENOENT' });
});

test('an API key status, a logged-out session, or malformed status cannot satisfy the subscription login check', async (t) => {
  const { home, fakeBin } = await fixture(t);
  const result = await install({ home, profile: false });
  await configure(result);
  const env = { ...process.env, HOME: home, PATH: fakeBin };
  for (const status of ['{"loggedIn":true,"authMethod":"api_key"}', '{"loggedIn":false,"authMethod":"claude.ai"}', 'not JSON']) {
    await fake(join(fakeBin, 'claude'), `if [ "$1" = auth ] && [ "$2" = status ]; then printf '%s' ${shellQuote(status)}; exit 0; fi\necho should-not-run`);
    const child = spawnSync(result.launchers.claude, [], { env, encoding: 'utf8' });
    assert.equal(child.status, 1);
    assert.equal(child.stdout, '');
    assert.match(child.stderr, /could not confirm your Claude subscription login/);
  }
});

test('installed sclaude cloud launcher selects the saved environment without a proxy or CA', async (t) => {
  const { home, fakeBin, root } = await fixture(t);
  const result = await install({ home, profile: false });
  await configure(result);
  await stubCloudAPI(result, home);
  await saveEnvironment(result.directory, { ANTHROPIC_BASE_URL: 'https://proxy.example.test', ANTHROPIC_CUSTOM_HEADERS: 'X-SuperleanAI-Key: test-user-key' }, 'env_test');
  const client = join(root, 'cloud-client.js');
  await writeFile(client, `console.log(JSON.stringify({
    args:process.argv.slice(2),cwd:process.cwd(),proxy:process.env.HTTPS_PROXY,
    ca:process.env.NODE_EXTRA_CA_CERTS,endpoint:process.env.ANTHROPIC_BASE_URL,
    headers:process.env.ANTHROPIC_CUSTOM_HEADERS,apiKey:process.env.ANTHROPIC_API_KEY
  }));process.exitCode=23;`);
  await fake(join(fakeBin, 'claude'), `if [ "$1" = auth ] && [ "$2" = status ]; then
    printf '%s' '{"loggedIn":true,"authMethod":"claude.ai"}'; exit 0
  fi
  exec node ${shellQuote(client)} "$@"`);
  const args = ['--cloud', 'hello with spaces and $literal'];
  const child = spawnSync(result.launchers.claude, args, { env: { ...process.env, HOME: home, PATH: fakeBin }, cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 23, child.stderr);
  const output = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.deepEqual(output.args, ['--settings', '{"remote":{"defaultEnvironmentId":"env_test"}}', ...args]);
  assert.equal(output.cwd, root);
  assert.equal(output.endpoint, undefined);
  assert.equal(output.headers, undefined);
  assert.equal(output.apiKey, undefined);
  assert.equal(output.proxy, undefined);
  assert.equal(output.ca, undefined);
  assert.ok(!child.stdout.includes('test-user-key'));
  await assert.rejects(stat(join(result.directory, 'cloud')), { code: 'ENOENT' });

  // Local mode does not reach cloud sessions, and says so.
  assert.doesNotMatch(child.stdout, /local mode/);
  await mkdir(join(result.directory, 'local'));
  await writeFile(join(result.directory, 'local', 'on'), '');
  const local = spawnSync(result.launchers.claude, args, { env: { ...process.env, HOME: home, PATH: fakeBin }, cwd: root, encoding: 'utf8', timeout: 30000 });
  assert.match(local.stdout, /cloud sessions go through our server, also in local mode/);
  assert.deepEqual(JSON.parse(local.stdout.trim().split('\n').at(-1)), output);
});

test('Desktop preflight uses its own sign-in, works with quoted paths, and does not change certificate trust', async (t) => {
  const { home, fakeBin, root } = await fixture(t);
  const result = await install({ home, profile: false });
  await configure(result);
  await stubCloudAPI(result, home);
  await saveEnvironment(result.directory, { ANTHROPIC_BASE_URL: 'https://proxy.example.test', ANTHROPIC_CUSTOM_HEADERS: 'X-SuperleanAI-Key: test-user-key' }, 'env_test');
  const desktop = join(fakeBin, 'fake desktop');
  await fake(desktop, 'echo should-not-launch');
  const child = spawnSync(result.launchers.desktop, ['--check'], {
    env: { ...process.env, HOME: home, PATH: fakeBin, SUPERLEAN_DESKTOP_BINARY: desktop, SUPERLEAN_DESKTOP_DATA_DIR: join(home, '.config', 'Claude') }, cwd: root, encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.includes(desktop));
  assert.match(child.stdout, /Running: false/);
  assert.match(child.stdout, /Cloud verification: active, personally owned, endpoint\/header\/network verified/);
  assert.match(child.stdout, /Desktop environment selection: set automatically/);
  assert.match(child.stdout, /Cloud endpoint: https:\/\/proxy\.example\.test/);
  assert.ok(!child.stdout.includes('should-not-launch'));
  await assert.rejects(stat(join(result.directory, 'cloud')), { code: 'ENOENT' });
});

test('CA removal does not require service sign-in or generate certificates', async t => {
  const { home, fakeBin } = await fixture(t);
  const result = await install({ home, profile: false });
  const child = spawnSync(result.launchers.desktop, ['--remove-ca'], { env: { ...process.env, HOME: home, PATH: fakeBin }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /no local CA remains/);
  await assert.rejects(stat(join(result.directory, 'cloud')), { code: 'ENOENT' });
  await assert.rejects(stat(join(result.directory, 'claude.env.sh')), { code: 'ENOENT' });
});

test('Desktop setup starts the native app with clean inference settings and no proxy switches', async t => {
  const { home, fakeBin, root } = await fixture(t);
  const result = await install({ home, profile: false });
  await configure(result);
  await stubCloudAPI(result, home);
  const desktop = join(fakeBin, 'native desktop');
  const script = join(root, 'desktop.js');
  await writeFile(script, `console.log(JSON.stringify({args:process.argv.slice(2), endpoint:process.env.ANTHROPIC_BASE_URL, key:process.env.ANTHROPIC_CUSTOM_HEADERS, proxy:process.env.HTTPS_PROXY, ca:process.env.NODE_EXTRA_CA_CERTS})); process.exitCode=23;`);
  await fake(desktop, `exec node ${shellQuote(script)} "$@"`);
  const child = spawnSync(result.launchers.desktop, ['--setup'], { env: { ...process.env, HOME: home, PATH: fakeBin, SUPERLEAN_DESKTOP_BINARY: desktop, SUPERLEAN_DESKTOP_DATA_DIR: join(home, '.config', 'Claude') }, encoding: 'utf8' });
  assert.equal(child.status, 23, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.trim().split('\n').at(-1)), { args: [] });
  assert.match(child.stdout, /verified cloud environment Superlean/);
  assert.match(child.stdout, /selected Superlean for new Desktop cloud sessions/);
  assert.ok(!child.stdout.includes('test-user-key'));
  await assert.rejects(stat(join(result.directory, 'cloud.env')), { code: 'ENOENT' });
  await assert.rejects(stat(join(result.directory, 'cloud')), { code: 'ENOENT' });
  await saveEnvironment(result.directory, { ANTHROPIC_BASE_URL: 'https://proxy.example.test', ANTHROPIC_CUSTOM_HEADERS: 'X-SuperleanAI-Key: test-user-key' }, 'env_archived');
  const registered = spawnSync(result.launchers.desktop, [], { env: { ...process.env, HOME: home, PATH: fakeBin, SUPERLEAN_DESKTOP_BINARY: desktop, SUPERLEAN_DESKTOP_DATA_DIR: join(home, '.config', 'Claude') }, encoding: 'utf8' });
  assert.equal(registered.status, 23, registered.stderr);
  assert.match(registered.stdout, /verified cloud environment Superlean \(env_test\)/);
  assert.ok(!registered.stdout.includes('env_archived'));
});
