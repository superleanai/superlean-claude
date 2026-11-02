import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureCertificates } from './cloud-certificates.js';
import { cloudVariables } from './cloud-injection.js';
import { startCloudProxy } from './cloud-proxy.js';
import { desktopBinary, desktopRunning, executable, trustDesktopCA } from './desktop.js';
import { createTokenCountMock, desktopMockOptions } from './mock-count-tokens.js';

export function launchEnvironment(env, proxyUrl, caPath, mode) {
  const result = { ...env };
  // The parent retains these only to configure remote sessions. The client
  // authenticates to Anthropic using its own sign-in when creating the session.
  for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS']) delete result[name];
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) result[name] = proxyUrl;
  result.NO_PROXY = result.no_proxy = mode === 'desktop' ? 'localhost,127.0.0.1,::1' : '';
  result.NODE_EXTRA_CA_CERTS = caPath;
  return result;
}

export async function launchCloud({ mode, args, directory, env = process.env }) {
  if (!['cli', 'desktop'].includes(mode)) throw new Error('Invalid cloud launcher mode.');
  const variables = cloudVariables(env);
  let tokenCountMock, mockPath;
  let binary, commandArgs;
  if (mode === 'desktop') {
    const options = desktopMockOptions(args, directory);
    args = options.args;
    mockPath = options.responsePath;
    if (mockPath) tokenCountMock = await createTokenCountMock({ responsePath: mockPath,
      baseUrl: variables.ANTHROPIC_BASE_URL,
      onHit: ({ inputTokens }) => console.log(`Superlean MOCK count_tokens matched: input_tokens=${inputTokens} (synthetic).`),
    });
    binary = await desktopBinary(env);
    const running = await desktopRunning(binary);
    if (args.includes('--check')) {
      console.log(`Claude Desktop: ${binary}\nRunning: ${running}\nCloud endpoint: ${variables.ANTHROPIC_BASE_URL}\nRequires OpenSSL and a trusted local CA (certutil on Linux).`);
      if (mockPath) console.log(`Synthetic count_tokens response: ${mockPath}`);
      return 0;
    }
    if (running && !args.includes('--remove-ca')) throw new Error('Fully quit Claude Desktop, including its tray icon, then run sclaude-desktop again.');
  } else {
    binary = await executable('claude', env);
    commandArgs = args;
    if (!binary) {
      binary = await executable('npx', env);
      if (!binary) throw new Error('Install Claude Code or npm before launching a cloud session.');
      commandArgs = ['--yes', '--package=@anthropic-ai/claude-code@latest', '--', 'claude', ...args];
    }
  }
  const certificates = await ensureCertificates(directory, { extraHosts: tokenCountMock ? [tokenCountMock.hostname] : [] });
  if (mode === 'desktop') {
    await trustDesktopCA(certificates, { remove: args.includes('--remove-ca') });
    if (args.includes('--remove-ca')) { console.log('Superlean Desktop CA trust removed.'); return 0; }
    console.log('Superlean: the local cloud proxy CA is trusted in your user certificate store.');
  }
  const temporary = await mkdtemp(join(certificates.folder, 'launch-'));
  let proxy;
  try {
    let caPath = certificates.caPath;
    if (env.NODE_EXTRA_CA_CERTS && env.NODE_EXTRA_CA_CERTS !== caPath) {
      const original = await readFile(env.NODE_EXTRA_CA_CERTS);
      caPath = join(temporary, 'ca-bundle.pem');
      await writeFile(caPath, Buffer.concat([original, Buffer.from('\n'), certificates.ca]), { mode: 0o600 });
    }
    proxy = await startCloudProxy({ certificates, variables, tokenCountMock });
    if (mode === 'desktop') commandArgs = [`--proxy-server=${proxy.url}`, '--proxy-bypass-list=localhost;127.0.0.1;[::1]', ...args];
    console.log('Superlean: cloud-session configuration enabled.');
    if (mockPath) console.log(`Superlean MOCK: local gateway count_tokens calls will use ${mockPath}. These are synthetic counts, not measured savings. Cloud-worker calls bypass this local mock.`);
    const child = spawn(binary, commandArgs, { env: launchEnvironment(env, proxy.url, caPath, mode), stdio: 'inherit' });
    const onInterrupt = () => {}; // Foreground child receives the terminal's SIGINT too.
    const onTerminate = () => child.kill('SIGTERM');
    process.on('SIGINT', onInterrupt);
    process.on('SIGTERM', onTerminate);
    try {
      const { code, signal } = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      return code ?? (signal === 'SIGINT' ? 130 : 143);
    } finally {
      process.removeListener('SIGINT', onInterrupt);
      process.removeListener('SIGTERM', onTerminate);
    }
  } finally {
    if (proxy) await proxy.close();
    await rm(temporary, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  launchCloud({ mode: process.argv[2], args: process.argv.slice(3), directory: dirname(dirname(process.argv[1])) })
    .then((code) => { process.exitCode = code; })
    .catch((error) => { console.error(`Superlean: ${error.message}`); process.exitCode = 1; });
}
