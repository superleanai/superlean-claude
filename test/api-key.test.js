import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { install } from '../lib/install.js';
import { configureClaude } from '../lib/configure-claude.js';

const key = 'sk-ant-api03-made-up-for-a-test';

// A customer with sclaude, signed in to Superlean, and a stand-in for Claude
// Code. Like the real one it says that it uses ANTHROPIC_API_KEY when that is
// set, then a CLAUDE_CODE_OAUTH_TOKEN from the shell or from its settings
// (planToken), and otherwise the sign-in named by signIn. When it is started, it
// prints what it was given.
async function customer(t, { signIn, planToken = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'superlean-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home with 'quotes' and $dollars");
  const bin = join(root, 'bin');
  await mkdir(home);
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  const installed = await install({ home, profile: false });
  await configureClaude({ directory: installed.directory, userKey: 'superlean-key' });
  await writeFile(join(bin, 'claude'), `#!/bin/sh
planToken=\${CLAUDE_CODE_OAUTH_TOKEN-}${planToken ? 'settings' : ''}
if [ "$*" = '--settings {"env":{"CLAUDE_CODE_OAUTH_TOKEN":""}} auth status' ]; then planToken=; shift 2; fi
if [ "$*" = 'auth status' ]; then
  if [ -n "\${ANTHROPIC_API_KEY-}" ]; then echo '{"loggedIn":true,"authMethod":"api_key"}'; exit 0; fi
  if [ -n "$planToken" ]; then echo '{"loggedIn":true,"authMethod":"oauth_token"}'; exit 0; fi
  echo '${JSON.stringify({ loggedIn: Boolean(signIn), authMethod: signIn ?? 'none' })}'; exit ${signIn ? 0 : 1}
fi
printf '%s\\n' "key: \${ANTHROPIC_API_KEY-unset}" "bearer: \${ANTHROPIC_AUTH_TOKEN-unset}" "address: $ANTHROPIC_BASE_URL" "$ANTHROPIC_CUSTOM_HEADERS" "$@"
`, { mode: 0o700 });
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin` };
  return {
    ...installed, home,
    sclaude: (args, extra) => spawnSync(installed.launchers.claude, args, { env: { ...env, ...extra }, encoding: 'utf8' }),
  };
}

// started returns the lines Claude Code printed, and fails when sclaude did not
// start it.
function started({ status, stdout, stderr }) {
  assert.equal(status, 0, stderr);
  return stdout.trimEnd().split('\n');
}

test('after sclaude api-key on, Claude Code gets the key from the shell', async (t) => {
  const { sclaude } = await customer(t);
  const on = sclaude(['api-key', 'on'], { ANTHROPIC_API_KEY: key });
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /sclaude uses your Anthropic API key/);
  assert.match(on.stdout, /choose Yes/);
  assert.deepEqual(started(sclaude(['-p', 'two words'], { ANTHROPIC_API_KEY: key, ANTHROPIC_AUTH_TOKEN: 'inherited' })), [
    `key: ${key}`, 'bearer: unset', 'address: https://api.superleanai.com/anthropic',
    'X-SuperleanAI-Key: superlean-key', 'X-SuperleanAI-Sign-In: api-key', '-p', 'two words',
  ]);
});

test('the plan is used until the key is turned on, and again after it is turned off', async (t) => {
  const { sclaude } = await customer(t, { signIn: 'claude.ai' });
  const env = { ANTHROPIC_API_KEY: key };
  const withPlan = ['key: ', 'bearer: unset', 'address: https://api.superleanai.com/anthropic', 'X-SuperleanAI-Key: superlean-key'];
  assert.deepEqual(started(sclaude([], env)), withPlan);
  assert.match(sclaude(['api-key'], env).stdout, /sclaude uses your Claude plan/);
  sclaude(['api-key', 'on'], env);
  assert.equal(started(sclaude([], env))[0], `key: ${key}`);
  assert.match(sclaude(['api-key'], env).stdout, /sclaude uses your Anthropic API key/);
  assert.match(sclaude(['api-key', 'off'], env).stdout, /sclaude uses your Claude plan/);
  assert.deepEqual(started(sclaude([], env)), withPlan);
});

// Claude Code's background service gives new sessions the environment it was
// itself started with.
test('turning the key on or off says how to end sessions that keep the old choice', async (t) => {
  const { sclaude } = await customer(t, { signIn: 'claude.ai' });
  for (const [args, told] of [[['api-key', 'on'], true], [['api-key'], false], [['api-key', 'off'], true], [['api-key'], false]]) {
    const { status, stdout } = sclaude(args, { ANTHROPIC_API_KEY: key });
    assert.equal(status, 0);
    assert.equal(/claude daemon stop --any/.test(stdout), told, args.join(' '));
  }
});

test('with the key turned on and no key there, sclaude never falls back to the plan', async (t) => {
  const { sclaude } = await customer(t, { signIn: 'claude.ai', planToken: true });
  for (const args of [['api-key', 'on'], ['api-key'], ['-p', 'hi']]) {
    const { status, stdout, stderr } = sclaude(args, { CLAUDE_CODE_OAUTH_TOKEN: 'a plan token' });
    assert.equal(status, 1);
    assert.equal(stdout, '');
    assert.match(stderr, /Claude Code has none\. Set ANTHROPIC_API_KEY or run claude auth login --console.*sclaude api-key off/);
  }
});

test('with the key turned off and no plan there, sclaude does not use the key by itself', async (t) => {
  const { sclaude } = await customer(t);
  const { status, stdout, stderr } = sclaude(['-p', 'hi'], { ANTHROPIC_API_KEY: key });
  assert.equal(status, 1);
  assert.equal(stdout, '');
  assert.match(stderr, /could not confirm your Claude subscription login.*sclaude api-key on/);
});

// Without a key in the shell the variable has to be unset, not empty: an empty
// one is how sclaude tells local mode to use the plan.
for (const signIn of ['api_key', 'api_key_helper', 'oauth_token']) {
  test(`a key that only Claude Code knows works too (${signIn})`, async (t) => {
    const { sclaude } = await customer(t, { signIn });
    const on = sclaude(['api-key', 'on']);
    assert.equal(on.status, 0, on.stderr);
    assert.doesNotMatch(on.stdout, /choose Yes/);
    assert.equal(started(sclaude([]))[0], 'key: unset');
  });
}

// The file may ask a password manager for the key, so it is read once per start.
test('a key in ~/.superlean/env.sh works too', async (t) => {
  const { sclaude, envPath, home } = await customer(t);
  await writeFile(envPath, `export ANTHROPIC_API_KEY=${key}\necho read >> "$HOME/reads"\n`);
  assert.equal(sclaude(['api-key', 'on']).status, 0);
  assert.equal(started(sclaude([]))[0], `key: ${key}`);
  assert.equal(await readFile(join(home, 'reads'), 'utf8'), 'read\nread\n');
});

test('cloud sessions use the plan, whether the key is turned on or not', async (t) => {
  const { sclaude, directory } = await customer(t, { signIn: 'claude.ai' });
  await writeFile(join(directory, 'lib', 'launch-cloud.js'),
    "console.log([...process.argv.slice(2), `key: ${process.env.ANTHROPIC_API_KEY}`, process.env.ANTHROPIC_CUSTOM_HEADERS].join('\\n'));\n");
  const env = { ANTHROPIC_API_KEY: key };
  sclaude(['api-key', 'on'], env);
  for (const args of [['--cloud', 'a task'], ['--cloud=a task']]) {
    assert.deepEqual(started(sclaude(args, env)), ['cli', ...args, 'key: ', 'X-SuperleanAI-Key: superlean-key']);
  }
  const { status, stderr } = sclaude(['-p', '--', '--cloud']);
  assert.equal(status, 1);
  assert.match(stderr, /Claude Code has none/);
});

test('sclaude keeps the choice through an update and never writes the key down', async (t) => {
  const { sclaude, home, directory } = await customer(t);
  const env = { ANTHROPIC_API_KEY: key };
  sclaude(['api-key', 'on'], env);
  await install({ home, profile: false });
  assert.equal(started(sclaude([], env))[0], `key: ${key}`);
  const files = (await readdir(directory, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile());
  assert.ok(files.length > 20);
  for (const { parentPath, name } of files) {
    assert.ok(!(await readFile(join(parentPath, name), 'utf8')).includes(key), name);
  }
});

test('sclaude api-key explains itself when it is given something else', async (t) => {
  const { sclaude } = await customer(t, { signIn: 'claude.ai' });
  for (const args of [[key], ['on', '--cloud'], ['']]) {
    const { status, stdout, stderr } = sclaude(['api-key', ...args]);
    assert.equal(status, 2);
    assert.equal(stdout, '');
    assert.equal(stderr, 'Usage: sclaude api-key [on|off]\n');
  }
  assert.match(sclaude(['api-key']).stdout, /sclaude uses your Claude plan/);
});
