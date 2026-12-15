import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { install } from '../lib/install.js';
import { configureClaude } from '../lib/configure-claude.js';
import { mcpConfig, routerLaunch, shellCode } from '../lib/router-mode.js';
import { PassThrough } from 'node:stream';
import { answer, serve } from '../lib/router-errors.js';

const routerArgs = (directory) => ['--tools=Read,Grep,Bash,Edit,Write', `--mcp-config=${mcpConfig({ node: process.execPath, directory })}`,
  '--strict-mcp-config', '--allowedTools=mcp__debloat__router_error'];
const loggedIn = (plan = 'max') => `if [ "$1" = auth ] && [ "$2" = status ]; then printf '%s' '{"loggedIn":true,"authMethod":"claude.ai","subscriptionType":"${plan}","email":"x@example.test"}'; exit 0; fi\n`;
const report = 'printf "%s\\n" "BASE=$ANTHROPIC_BASE_URL" "ETS=${ENABLE_TOOL_SEARCH-unset}" "$#" "$@"; exit 23';

async function fixture(t, { plan } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'superlean-router-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home with 'quotes' and $dollars");
  const fakeBin = join(root, 'fake-bin');
  const project = join(root, 'project');
  await mkdir(home);
  await mkdir(fakeBin);
  await mkdir(project);
  await symlink(process.execPath, join(fakeBin, 'node'));
  await writeFile(join(fakeBin, 'claude'), `#!/bin/sh\n${loggedIn(plan)}${report}\n`, { mode: 0o700 });
  const result = await install({ home, profile: false });
  await configureClaude({ directory: result.directory, baseUrl: 'https://proxy.example.test/anthropic', userKey: 'test-user-key' });
  const run = (args, { env = {}, input } = {}) => {
    const child = spawnSync(result.launchers.claude, args, {
      env: { ...process.env, HOME: home, PATH: fakeBin, SUPERLEAN_ROUTER: '', ANTHROPIC_MODEL: '', CLAUDE_CONFIG_DIR: '',
        ENABLE_TOOL_SEARCH: undefined, SUPERLEAN_ROUTED: undefined, SUPERLEAN_ETS_BEFORE: undefined, ...env },
      cwd: project, encoding: 'utf8', input,
    });
    assert.equal(child.status, 23, child.stderr);
    const [base, ets, count, ...rest] = child.stdout.split('\n').slice(0, -1);
    assert.equal(Number(count), rest.length, child.stdout);
    return { base: base.slice(5), ets: ets.slice(4), args: rest };
  };
  return { root, home, project, fakeBin, result, run };
}

test('sclaude -p runs in router mode: router address, five tools, the error server, tool search off', async (t) => {
  const { result, run } = await fixture(t);
  const prompt = ["fix it: literal ' $(touch nope) `command` \"quoted\"", ''];
  const routed = run(['-p', ...prompt]);
  assert.equal(routed.base, 'https://proxy.example.test/anthropic-router');
  assert.equal(routed.ets, 'false');
  assert.deepEqual(routed.args, [...routerArgs(result.directory), '-p', ...prompt]);
  for (const args of [['--print', 'fix the bug now'], ['-p'], ['-p', '--model', 'opus', 'fix it now'], ['-p', '--model=claude-opus-5-5', '--output-format', 'json', 'go on now'],
    ['--dangerously-skip-permissions', '-p', '--add-dir', '../a', '../b', '--verbose', 'Fix the bug'], ['-p', '--', '--tools', 'x']]) {
    const r = run(args);
    assert.equal(r.base, 'https://proxy.example.test/anthropic-router', args.join(' '));
    assert.deepEqual(r.args, [...routerArgs(result.directory), ...args]);
  }
});

test('everything else runs exactly as without router mode', async (t) => {
  const { home, project, run } = await fixture(t);
  const plain = (args, options) => {
    const r = run(args, options);
    assert.equal(r.base, 'https://proxy.example.test/anthropic', args.join(' '));
    assert.equal(r.ets, 'unset', args.join(' '));
    assert.deepEqual(r.args, args);
  };
  plain([]);                                     // interactive
  plain(['fix the bug please']);                 // interactive with a prompt
  plain(['-p', 'fix the bug please'], { env: { SUPERLEAN_ROUTER: '0' } });
  plain(['-p', 'fix the bug please'], { env: { SUPERLEAN_ROUTER: 'off' } });
  plain(['-p', '--tools', 'Bash', 'fix the bug please']);
  plain(['-p', '--tools=default', 'fix the bug please']);
  plain(['-p', '--allowedTools', 'Bash(git *)', 'fix the bug please']);
  plain(['-p', '--disallowed-tools=Write', 'fix the bug please']);
  plain(['-p', '--mcp-config', 'servers.json', 'fix the bug please']);
  plain(['-p', '--resume', 'abc', 'fix the bug please']);
  plain(['-p', '-r', 'abc', 'fix the bug please']);
  plain(['-c', '-p', 'fix the bug please']);
  plain(['-pc', 'fix the bug please']);
  plain(['-p', '--continue', '--fork-session', 'fix the bug please']);
  plain(['-p', '--session-id', '67d877d6-7f84-4d83-a272-a99f01acb115', 'fix the bug please']);
  plain(['-p', '--model', 'sonnet', 'fix the bug please']);
  plain(['-p', '--model=fable', 'fix the bug please']);
  plain(['-p', 'fix the bug please'], { env: { ANTHROPIC_MODEL: 'claude-sonnet-5-5' } });
  plain(['-p', 'fix the bug please'], { env: { CLAUDE_CODE_USE_BEDROCK: '1' } });
  plain(['-p', '--agents', '{}', 'fix the bug please']);
  plain(['-p', '--input-format', 'stream-json']);
  plain(['-p', '--permission-prompt-tool', 'x', 'fix the bug please']);
  plain(['-p', '--bare', 'fix the bug please']);
  plain(['-p', '--model']);
  plain(['mcp', 'list', '-p']);
  plain(['-p', 'review']);                       // one bare word may be a command
  plain(['--append-system-prompt', '-p', 'fix the bug please']); // -p is a value here
  plain(['--add-dir', '-p', 'fix the bug please']);              // --add-dir takes -p as a directory
  plain(['-p', '--json-schema', '{}', 'fix the bug please']);   // adds a tool the router cannot map
  plain(['-p', '--model', 'opusplan', 'fix the bug please']);   // runs Sonnet outside plan mode
  plain(['-p', '--fallback-model', 'sonnet', 'fix the bug please']);
  plain(['-p', '--settings', '{"model":"sonnet"}', 'fix the bug please']);
  plain(['-p', '--settings', '{"env":{"ANTHROPIC_BASE_URL":"https://example.test"}}', 'fix the bug please']);
  plain(['-p', '--settings', '{not json', 'fix the bug please']);
  plain(['-p', 'fix the bug please'], { env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-sonnet-5-5' } });

  // Settings files that name another model or provider.
  await mkdir(join(project, '.claude'));
  await writeFile(join(project, '.claude', 'settings.json'), JSON.stringify({ model: 'sonnet' }));
  plain(['-p', 'fix the bug please']);
  await writeFile(join(project, '.claude', 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: '1' } }));
  plain(['-p', 'fix the bug please']);
  await rm(join(project, '.claude'), { recursive: true });
  await mkdir(join(home, '.claude'));
  await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'claude-sonnet-5-5' }));
  plain(['-p', 'fix the bug please']);
  await writeFile(join(home, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }));
  assert.equal(run(['-p', 'fix the bug please']).base, 'https://proxy.example.test/anthropic-router');

  // MCP servers the user configured would be unreachable through the router.
  await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: { github: { command: 'gh-mcp' } } }));
  plain(['-p', 'fix the bug please']);
  await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: {}, projects: { [project]: { mcpServers: { db: { command: 'db' } } } } }));
  plain(['-p', 'fix the bug please']);
  await writeFile(join(home, '.claude.json'), '{not json');
  plain(['-p', 'fix the bug please']);
  await writeFile(join(home, '.claude.json'), JSON.stringify({ mcpServers: {}, projects: { [project]: { mcpServers: {} } } }));
  await writeFile(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'x' } } }));
  plain(['-p', 'fix the bug please']);
  await rm(join(project, '.mcp.json'));
  assert.equal(run(['-p', 'fix the bug please']).base, 'https://proxy.example.test/anthropic-router');
});

test('a failing router check or a missing error server leaves the run plain', async (t) => {
  const { result, run } = await fixture(t);
  await writeFile(join(result.directory, 'lib', 'router-mode.js'), 'console.error("boom"); process.stdout.write("set -- broken"); process.exit(3);\n');
  let r = run(['-p', 'fix the bug please']);
  assert.equal(r.base, 'https://proxy.example.test/anthropic');
  assert.deepEqual(r.args, ['-p', 'fix the bug please']);
  await install({ home: join(result.directory, '..'), profile: false });
  await rm(join(result.directory, 'lib', 'router-errors.js'));
  r = run(['-p', 'fix the bug please']);
  assert.deepEqual(r.args, ['-p', 'fix the bug please']);
});

test('SUPERLEAN_ROUTER=0 in env.sh turns router mode off, exported or not', async (t) => {
  const { result, run } = await fixture(t);
  for (const line of ['SUPERLEAN_ROUTER=0\n', 'export SUPERLEAN_ROUTER=off\n']) {
    await writeFile(result.envPath, line);
    assert.equal(run(['-p', 'fix the bug please']).base, 'https://proxy.example.test/anthropic', line);
  }
});

for (const plan of ['pro', 'enterprise', 'free', '']) {
  test(`on plan "${plan}", router mode needs an Opus model named`, async (t) => {
    const { run } = await fixture(t, { plan });
    assert.equal(run(['-p', 'fix the bug please']).base, 'https://proxy.example.test/anthropic');
    assert.equal(run(['-p', '--model', 'opus', 'fix the bug please']).base, 'https://proxy.example.test/anthropic-router');
    assert.equal(run(['-p', 'fix the bug please'], { env: { ANTHROPIC_MODEL: 'claude-opus-5-5' } }).base, 'https://proxy.example.test/anthropic-router');
  });
}

test('on Max and Team plans the default model is routed', async (t) => {
  for (const plan of ['max', 'team']) {
    const { run } = await fixture(t, { plan });
    assert.equal(run(['-p', 'fix the bug please']).base, 'https://proxy.example.test/anthropic-router', plan);
  }
});

test('a launch inside a routed run gets back the settings the router replaced', async (t) => {
  const { run } = await fixture(t);
  let r = run([], { env: { SUPERLEAN_ROUTED: '1', SUPERLEAN_ETS_BEFORE: 'unset', ENABLE_TOOL_SEARCH: 'false' } });
  assert.equal(r.ets, 'unset');
  r = run([], { env: { SUPERLEAN_ROUTED: '1', SUPERLEAN_ETS_BEFORE: 'true', ENABLE_TOOL_SEARCH: 'false' } });
  assert.equal(r.ets, 'true');
  r = run(['-p', 'fix the bug please'], { env: { ENABLE_TOOL_SEARCH: 'auto' } });
  assert.equal(r.ets, 'false');
});

test('local MCP servers of a worktree main checkout keep the run plain', async (t) => {
  const { home, root, run } = await fixture(t);
  const main = join(root, 'main');
  const tree = join(root, 'tree');
  await mkdir(join(main, '.git', 'worktrees', 'tree'), { recursive: true });
  await mkdir(tree);
  await writeFile(join(tree, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'tree')}\n`);
  await writeFile(join(home, '.claude.json'), JSON.stringify({ projects: { [main]: { mcpServers: { db: { command: 'db' } } } } }));
  const launch = (cwd) => routerLaunch({ args: ['-p', 'fix it now'], env: { ANTHROPIC_BASE_URL: 'https://x.test/anthropic', SUPERLEAN_PLAN: 'max' }, directory: '/d', cwd, home });
  assert.equal(launch(tree), null);
  await writeFile(join(home, '.claude.json'), JSON.stringify({ projects: { [main]: { mcpServers: {} } } }));
  assert.notEqual(launch(tree), null);
  assert.ok(run);
});

test('router mode works through a symlinked install directory', async (t) => {
  const { result, root } = await fixture(t);
  const link = join(root, 'linked');
  await symlink(result.directory, link);
  const routed = spawnSync(process.execPath, [join(link, 'lib', 'router-mode.js'), link, '-p', 'fix the bug please'], {
    env: { PATH: process.env.PATH, HOME: join(root, 'nohome'), ANTHROPIC_BASE_URL: 'https://x.test/anthropic', SUPERLEAN_PLAN: 'team' }, encoding: 'utf8', cwd: root,
  });
  assert.match(routed.stdout, /anthropic-router/);
  const bridge = spawnSync(process.execPath, [join(link, 'lib', 'router-errors.js')], { input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\n', encoding: 'utf8' });
  assert.equal(bridge.stdout, '{"id":1,"jsonrpc":"2.0","result":{}}\n');
});

test('router mode needs the standard /anthropic address', () => {
  const env = (base) => ({ ANTHROPIC_BASE_URL: base, SUPERLEAN_PLAN: 'max' });
  const launch = (base) => routerLaunch({ args: ['-p', 'fix it now'], env: env(base), directory: '/d', cwd: '/nonexistent', home: '/nonexistent' });
  assert.equal(launch('https://api.superleanai.com/anthropic').env.ANTHROPIC_BASE_URL, 'https://api.superleanai.com/anthropic-router');
  assert.equal(launch('https://api.superleanai.com/anthropic/').env.ANTHROPIC_BASE_URL, 'https://api.superleanai.com/anthropic-router');
  for (const base of ['https://api.superleanai.com', 'https://api.superleanai.com/kimi', 'https://api.superleanai.com/anthropic-router',
    'https://api.superleanai.com/anthropic?x=1', 'not a url', undefined]) {
    assert.equal(launch(base), null, String(base));
  }
  assert.equal(shellCode(null), '');
});

test('the error server configuration a routed run gets starts the error server', async (t) => {
  const { result, run } = await fixture(t);
  const config = run(['-p', 'fix the bug please']).args.find((a) => a.startsWith('--mcp-config=')).slice('--mcp-config='.length);
  const { mcpServers } = JSON.parse(config);
  assert.deepEqual(Object.keys(mcpServers), ['debloat']);
  const { command, args, type } = mcpServers.debloat;
  assert.equal(type, 'stdio');
  const child = spawnSync(command, args, {
    input: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n', encoding: 'utf8', cwd: tmpdir(),
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).result.tools[0].name, 'router_error');
});

test('the error server answers as the Go router-errors binary does', async () => {
  const fixture = JSON.parse(await readFile(new URL('fixtures/router-errors-go.json', import.meta.url), 'utf8'));
  const replies = fixture.requests.map((request) => answer(JSON.stringify(request))).filter(Boolean).map((line) => JSON.parse(line));
  assert.deepEqual(replies, fixture.replies);
  // The same through the process, CRLF and a null line included.
  const input = fixture.requests.map((r) => JSON.stringify(r)).join('\r\n') + '\r\nnull\n';
  const child = spawnSync(process.execPath, [new URL('../lib/router-errors.js', import.meta.url).pathname], { input, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(child.stdout.trimEnd().split('\n').map((line) => JSON.parse(line)), fixture.replies);
});

test('the error server splits lines on newlines only, and keeps characters split across chunks', async () => {
  const message = 'line\u2028and\u2029paragraph \u00fc';
  const request = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'router_error', arguments: { message } } });
  assert.ok(request.includes('\u2028'), 'JSON.stringify leaves U+2028 unescaped');
  const input = new PassThrough();
  const output = new PassThrough();
  let written = '';
  output.on('data', (chunk) => { written += chunk; });
  serve(input, output);
  const bytes = Buffer.from(request + '\r\n' + '{"jsonrpc":"2.0","id":8,"method":"ping"}', 'utf8');
  const cut = bytes.indexOf(Buffer.from('\u00fc', 'utf8')) + 1;
  input.write(bytes.subarray(0, cut));
  input.end(bytes.subarray(cut));
  await new Promise((resolve) => input.on('end', resolve));
  const replies = written.trimEnd().split('\n').map((line) => JSON.parse(line));
  assert.equal(replies.length, 2);
  assert.equal(replies[0].result.content[0].text, `Tool routing failed: ${message}. tool_router remains available; clarify or retry the action.`);
  assert.deepEqual(replies[1], { id: 8, jsonrpc: '2.0', result: {} });
});

test('the error server stops with an error on a line that is not JSON, as the Go binary does', () => {
  const child = spawnSync(process.execPath, [new URL('../lib/router-errors.js', import.meta.url).pathname], {
    input: '{"jsonrpc":"2.0","id":1,"method":"ping"}\nnot json\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n', encoding: 'utf8',
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '{"id":1,"jsonrpc":"2.0","result":{}}\n');
  assert.match(child.stderr, /invalid MCP request/);
});
