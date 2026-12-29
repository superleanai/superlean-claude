import { spawn } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { cloudVariables } from './cloud-injection.js';
import { desktopBinary, desktopRunning, executable } from './desktop.js';
import { cloudArguments, environmentState, forgetEnvironment, nativeEnvironment } from './cloud-environment.js';
import { createClaudeCloudClient } from './claude-cloud-auth.js';
import { createDesktopCloudClient } from './desktop-cloud-auth.js';
import { selectDesktopEnvironment } from './desktop-selection.js';
import { ensureCloudEnvironment, inspectCloudEnvironment } from './provision-cloud.js';
import { removeCloudCertificates } from './remove-cloud-certificates.js';

export async function launchCloud({ mode, args, directory, env = process.env }) {
  if (!['cli', 'desktop'].includes(mode)) throw new Error('Invalid cloud launcher mode.');
  if (args.includes('--remove-ca')) {
    const removed = await removeCloudCertificates(directory);
    console.log(removed ? 'Superlean: old CA trust, certificates, and private keys removed.' : 'Superlean: no local CA remains.');
    return 0;
  }
  if (args.includes('--forget-environment')) {
    if (args.length !== 1) throw new Error('Usage: sclaude-desktop --forget-environment');
    await forgetEnvironment(directory);
    console.log('Superlean: local environment registration cleared. The next launch will look up or create the Superlean environment.');
    return 0;
  }
  if (args.includes('--check-ca')) throw new Error('The CA-free launcher does not install certificates. Use --check or --remove-ca.');
  if (args.some(arg => arg.startsWith('--mock-count-tokens'))) throw new Error('Local response interception is unavailable in the CA-free launcher.');
  if (mode === 'desktop' && args.some(arg => arg.startsWith('--proxy-server') || arg.startsWith('--proxy-bypass-list'))) throw new Error('The CA-free launcher does not accept local proxy switches.');
  const variables = cloudVariables(env);
  const setting = args.indexOf('--set-environment');
  if (setting !== -1 && (setting !== 0 || args.length !== 2)) throw new Error('Usage: sclaude-desktop --set-environment env_ID');
  const environmentId = setting !== -1 ? args[1] : undefined;
  if (environmentId && !/^env_[A-Za-z0-9_]+$/.test(environmentId)) throw new Error('Use an Anthropic-hosted environment ID beginning with env_.');
  let binary, commandArgs = args.filter(arg => arg !== '--setup');
  if (mode === 'desktop' && setting === -1) binary = await desktopBinary(env);
  const client = await createDesktopCloudClient({ env });
  if (mode === 'cli') {
    const cli = await createClaudeCloudClient({ directory, env });
    const matches = cli.identity.accountId === client.identity.accountId && cli.identity.organizationId === client.identity.organizationId;
    cli.dispose?.();
    if (!matches) throw new Error('Claude Code and Desktop are signed in to different accounts or organizations. Use the same account before provisioning a cloud environment.');
  }
  if (mode === 'desktop' && args.includes('--check')) {
    try {
      const { version } = JSON.parse(await readFile(join(directory, 'installation.json'), 'utf8'));
      console.log(`Superlean launcher: ${version}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const state = await environmentState(directory, variables);
    const result = await inspectCloudEnvironment({ directory, variables, client });
    client.dispose?.();
    console.log(`Claude Desktop: ${binary}\nRunning: ${await desktopRunning(binary)}\nCloud endpoint: ${variables.ANTHROPIC_BASE_URL}\nCloud environment: ${result.environmentId ?? state?.environmentId ?? 'not registered locally'}\nCloud verification: ${result.ready ? 'active, personally owned, endpoint/header/network verified' : result.reason}\nDesktop environment selection: set automatically when Desktop starts`);
    return result.ready ? 0 : 1;
  }
  const removed = await removeCloudCertificates(directory);
  if (removed) console.log('Superlean: old local CA and signing keys removed.');
  if (removed && mode === 'desktop' && binary && await desktopRunning(binary)) throw new Error('Fully quit the previous Claude Desktop instance, including its tray icon, then retry. Its old proxy CA has been removed.');
  const provisioned = await ensureCloudEnvironment({ directory, variables, client, environmentId });
  client.dispose?.();
  console.log(`Superlean: ${provisioned.created ? 'created' : provisioned.updated ? 'updated' : 'verified'} cloud environment ${provisioned.name} (${provisioned.environmentId}).`);
  if (setting !== -1) return 0;
  if (await access(join(directory, 'local', 'on')).then(() => true, () => false)) console.log('Superlean: cloud sessions go through our server, also in local mode.');
  if (mode === 'desktop') {
    if (await desktopRunning(binary)) {
      throw new Error('The cloud environment is configured. Fully quit Claude Desktop, including its tray icon, then rerun sclaude-desktop to select it automatically.');
    }
    await selectDesktopEnvironment(provisioned.environmentId, { env });
    console.log('Superlean: selected Superlean for new Desktop cloud sessions.');
  } else {
    commandArgs = await cloudArguments(commandArgs, provisioned.environmentId);
    binary = await executable('claude', env);
    if (!binary) {
      binary = await executable('npx', env);
      if (!binary) throw new Error('Install Claude Code or npm before launching a cloud session.');
      commandArgs = ['--yes', '--package=@anthropic-ai/claude-code@latest', '--', 'claude', ...commandArgs];
    }
  }
  const child = spawn(binary, commandArgs, { env: nativeEnvironment(env, directory), stdio: 'inherit' });
  const onInterrupt = () => {};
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  launchCloud({ mode: process.argv[2], args: process.argv.slice(3), directory: dirname(dirname(process.argv[1])) })
    .then(code => { process.exitCode = code; })
    .catch(error => { console.error(`Superlean: ${error.message}`); process.exitCode = 1; });
}
