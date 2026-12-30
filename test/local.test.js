import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { configureClaude } from '../lib/configure-claude.js';
import { install } from '../lib/install.js';
import { packageName } from '../lib/local.js';

const address = 'http://127.0.0.1:21212/anthropic';
// What the program prints for sclaude. Its own tests (cmd/proxy in superleanai) run the real one the same way.
const code = `export ANTHROPIC_BASE_URL='${address}' NO_PROXY='corp.example,127.0.0.1' no_proxy='corp.example,127.0.0.1'
set -- --settings '/folder/claude-1.json' "$@"`;
const server = 'https://server.example.test/anthropic';

// A computer with sclaude, and stand-ins for Claude Code, npm and the program
// npm downloads. The npm stand-in offers version $OFFERED.
async function computer(t) {
  const root = await mkdtemp(join(tmpdir(), 'superlean-local-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "home with 'quotes'");
  const bin = join(root, 'bin');
  await mkdir(home);
  await mkdir(bin);
  await symlink(process.execPath, join(bin, 'node'));
  const script = (path, source) => writeFile(path, `#!/bin/sh\n${source}\n`, { mode: 0o700 });
  await script(join(bin, 'claude'), `
if [ "$1" = auth ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; exit; fi
echo "url=$ANTHROPIC_BASE_URL"; echo "key=$ANTHROPIC_CUSTOM_HEADERS"; echo "no_proxy=\${no_proxy-unset}"; echo "NO_PROXY=\${NO_PROXY-unset}"; echo "args=$*"; exit 23`);
  await script(join(bin, 'npm'), `
echo "npm $*" >> "$CALLS"
[ -z "\${OFFLINE-}" ] || { echo 'npm error code ENOTFOUND' >&2; exit 1; }
if [ "$1" = view ]; then echo "$OFFERED"; exit; fi
while [ "$1" != --prefix ]; do shift; done
folder="$2/node_modules/${packageName()}"; mkdir -p "$folder"
if [ "$OFFERED" = sh ]; then cp /bin/sh "$folder/superlean-gateway"; exit; fi
printf '#!/bin/sh\\n%s\\n' "echo \\"$OFFERED \\$*\\" >> \\"$CALLS\\"
case \\"\\$2\\" in
version) [ $OFFERED != broken ] || exit 1; echo $OFFERED ;;
start) [ -z \\"\\\${REFUSES-}\\" ] || { echo 'Superlean: your Superlean key has expired. Run: sclaude login' >&2; exit 1; }; cat '${join(root, 'code')}' ;;
stop) echo 'It ends.' ;;
status) echo 'Version $OFFERED runs.' ;;
esac" > "$folder/superlean-gateway"`);
  const installed = await install({ home, profile: false });
  await configureClaude({ directory: installed.directory, baseUrl: server, userKey: 'the-key' });
  const calls = join(root, 'calls');
  await writeFile(calls, '');
  await writeFile(join(root, 'code'), code);
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, TMPDIR: root, CALLS: calls, OFFERED: '1.0.0' };
  return {
    directory: installed.directory, launchers: installed.launchers, env, program: join(installed.directory, 'local', 'superlean-gateway'), on: join(installed.directory, 'local', 'on'),
    calls: async () => (await readFile(calls, 'utf8')).trim().split('\n').filter(Boolean),
    root, sclaude(args = [], extra = {}, cwd = process.cwd()) {
      const { status, stdout, stderr } = spawnSync(installed.launchers.claude, args, { env: { ...env, ...extra }, encoding: 'utf8', cwd });
      return { status, stdout, stderr };
    },
  };
}

test('one command turns local mode on, and sclaude then uses the program on this computer', async (t) => {
  const c = await computer(t);
  const on = c.sclaude(['local', 'on']);
  assert.equal(on.status, 0, on.stderr);
  assert.match(on.stdout, /Local mode is on[^]*already running/);
  assert.match(on.stdout, /Once a day[^]*only your Superlean key/);
  assert.doesNotMatch(c.sclaude(['local', 'on']).stdout, /already running/);
  assert.equal((await stat(join(c.directory, 'local'))).mode & 0o777, 0o700);

  const run = c.sclaude(['-p', 'hello there']);
  assert.equal(run.status, 23, run.stderr);
  assert.match(run.stdout, new RegExp(`^url=${address}$`, 'm'));
  assert.match(run.stdout, /^key=X-SuperleanAI-Key: the-key$/m);
  assert.match(run.stdout, /^NO_PROXY=corp\.example,127\.0\.0\.1$/m);
  assert.match(run.stdout, /^args=--settings \/folder\/claude-1\.json -p hello there$/m);
  assert.ok((await c.calls()).includes('1.0.0 local start -p hello there'), 'the program knows the arguments');
  assert.equal((await c.calls()).filter((call) => call.startsWith('npm')).length, 2, 'downloaded only by local on');

  const shown = c.sclaude(['local']);
  assert.match(shown.stdout, /Local mode is on[^]*Version 1\.0\.0 runs/);
  assert.match(c.sclaude(['local', 'stop']).stdout, /It ends/);

  assert.match(c.sclaude(['local', 'off']).stdout, /Local mode is off/);
  assert.match(c.sclaude().stdout, /^url=https:\/\/server\.example\.test\/anthropic$/m);
  assert.match(c.sclaude(['local']).stdout, /Local mode is off/);
});

test('without local mode nothing changes', async (t) => {
  const c = await computer(t);
  const run = c.sclaude(['hi'], { NO_PROXY: 'corp.example' });
  assert.equal(run.stdout, 'url=https://server.example.test/anthropic\nkey=X-SuperleanAI-Key: the-key\nno_proxy=unset\nNO_PROXY=corp.example\nargs=hi\n');
  assert.deepEqual(await c.calls(), []);
  assert.match(c.sclaude(['local', 'stop']).stdout, /not running/);
});

test('Claude Code does not start when the program does not, and never falls back to our server', async (t) => {
  const c = await computer(t);
  c.sclaude(['local', 'on']);
  const run = c.sclaude([], { REFUSES: '1' });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /has expired\. Run: sclaude login/);
  assert.equal(run.stdout, '');
});

// npx can bring an older sclaude back from its cache. That one knows nothing of
// local mode and would use the address of our server in claude.env.sh.
test('while local mode is on, an older sclaude says so and does not reach our server', async (t) => {
  const c = await computer(t);
  const file = join(c.directory, 'claude.env.sh');
  const before = await readFile(file, 'utf8');
  const older = (options = '-eu') => spawnSync('sh', [options, '-c', '. "$1"; echo "${ANTHROPIC_BASE_URL-none}" "${ANTHROPIC_CUSTOM_HEADERS-none}"', 'sh', file], { encoding: 'utf8' });
  assert.equal(older().stdout, `${server} X-SuperleanAI-Key: the-key\n`);

  const refused = () => {
    const { status, stdout, stderr } = older();
    assert.deepEqual([status, stdout], [1, '']);
    assert.match(stderr, /Local mode is on[^]*npx superlean-claude@latest install/);
    assert.equal(older('-u').stdout, 'none none\n', 'nor does Claude Code in a shell that reads the file');
  };
  c.sclaude(['local', 'on']);
  c.sclaude(['local', 'on']);
  refused();
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const run = c.sclaude();
  assert.match(run.stdout, new RegExp(`^url=${address}$`, 'm'));
  assert.equal(run.stderr, '');

  await configureClaude({ directory: c.directory, baseUrl: server, userKey: 'the-next-key' }); // sclaude login
  refused();
  await configureClaude({ directory: c.directory, baseUrl: server, userKey: 'the-key' });

  c.sclaude(['local', 'off']);
  assert.equal(await readFile(file, 'utf8'), before);
  await rm(file); // signed out
  assert.equal(c.sclaude(['local', 'on']).status, 0);
  assert.equal(c.sclaude(['local', 'off']).status, 0);
});

test('cloud sessions and Desktop still get the address of our server', async (t) => {
  const c = await computer(t);
  await writeFile(join(c.directory, 'lib', 'launch-cloud.js'), 'console.log(process.argv[2], process.env.ANTHROPIC_BASE_URL);\n');
  const desktop = () => spawnSync(c.launchers.desktop, { env: c.env, encoding: 'utf8' }).stdout;
  for (const command of ['on', 'off']) {
    c.sclaude(['local', command]);
    assert.equal(c.sclaude(['--cloud', 'a task']).stdout, `cli ${server}\n`);
    assert.equal(desktop(), `desktop ${server}\n`);
  }
});

test('Claude Code does not start with a damaged program either', async (t) => {
  const c = await computer(t);
  c.sclaude(['local', 'on']);
  await writeFile(c.program, ''); // as after a power failure; the shell takes it for a script that does nothing
  const run = c.sclaude();
  assert.equal(run.status, 1);
  assert.match(run.stderr, /damaged\. Run: sclaude local on/);
  assert.equal(run.stdout, '');
  c.sclaude(['local', 'on']);
  assert.match(c.sclaude().stdout, new RegExp(`^url=${address}$`, 'm'));
});

test('a failed download changes nothing and says what happened', async (t) => {
  const c = await computer(t);
  const first = c.sclaude(['local', 'on'], { OFFLINE: '1' });
  assert.equal(first.status, 1);
  assert.match(first.stderr, /ENOTFOUND/);
  assert.match(c.sclaude().stdout, /server\.example\.test/);

  c.sclaude(['local', 'on']);
  const broken = c.sclaude(['local', 'on'], { OFFERED: 'broken' });
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /does not run on this computer/);
  assert.match(c.sclaude(['local']).stdout, /Version 1\.0\.0 runs/);
});

// Linux lets nobody write to a program while it runs, and for the system it can
// run a moment longer than for us: it did after 1 to 2 of 100 downloads.
test('the program is complete before it runs for the first time', { skip: process.platform !== 'linux' }, async (t) => {
  const c = await computer(t);
  await writeFile(join(c.root, 'local'), '(sleep 1; :) > /dev/null 2>&1 &\n'); // what "sh local version" runs
  const on = c.sclaude(['local', 'on'], { OFFERED: 'sh' }, c.root);
  assert.equal(on.status, 0, on.stderr);
});

test('a program that was deleted is downloaded again', async (t) => {
  const c = await computer(t);
  c.sclaude(['local', 'on']);
  await rm(c.program);
  const run = c.sclaude();
  assert.equal(run.status, 23, run.stderr);
  assert.match(run.stdout, new RegExp(`^url=${address}$`, 'm'));
});

test('sclaude looks for a new version once a day, in the background', async (t) => {
  const c = await computer(t);
  c.sclaude(['local', 'on']);
  const yesterday = new Date(Date.now() - 25 * 3600 * 1000);
  const looks = async () => (await c.calls()).filter((call) => call.startsWith('npm view')).length;
  const installs = async () => (await c.calls()).filter((call) => call.startsWith('npm install')).length;
  const settled = async (count) => { for (let i = 0; i < 100 && await looks() < count; i++) await delay(50); await delay(300); };

  c.sclaude([], { OFFERED: '1.1.0' });
  await utimes(c.on, yesterday, yesterday);
  c.sclaude([], { OFFERED: '1.1.0', DISABLE_AUTOUPDATER: '1' });
  await delay(500);
  assert.equal(await looks(), 0, 'not yet due, or switched off');

  c.sclaude([], { OFFERED: '1.0.0' });
  await settled(1);
  assert.deepEqual([await looks(), await installs()], [1, 1], 'nothing new, nothing downloaded');

  await utimes(c.on, yesterday, yesterday);
  assert.equal(c.sclaude([], { OFFERED: '1.1.0' }).status, 23);
  await settled(2);
  assert.deepEqual([await looks(), await installs()], [2, 2]);
  c.sclaude([], { OFFERED: '1.1.0' });
  await delay(300);
  assert.equal(await looks(), 2, 'once a day');
  assert.match(c.sclaude(['local']).stdout, /Version 1\.1\.0 runs/);
});

test('a package file can be tried before it is published, also with settings from env.sh', async (t) => {
  const c = await computer(t);
  await writeFile(join(c.directory, 'env.sh'), 'export SUPERLEAN_GATEWAY_PACKAGE=gateway.tgz\n');
  assert.equal(c.sclaude(['local', 'on']).status, 0);
  assert.equal((await c.calls())[0].split(' ')[2], join(process.cwd(), 'gateway.tgz'));
});

test('unknown commands and systems are named', async (t) => {
  const c = await computer(t);
  const wrong = c.sclaude(['local', 'maybe']);
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /sclaude local on\|off\|stop/);
  assert.throws(() => packageName('sunos-sparc'), /not available for sunos-sparc/);
  await assert.rejects(access(c.on));
});
