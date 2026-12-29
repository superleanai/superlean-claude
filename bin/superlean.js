#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { install, shellQuote } from '../lib/install.js';

const help = `Usage:
  npx superlean-claude@latest                  Set up and launch Claude Code
  npx superlean-claude@latest install          Set up without launching
  npx superlean-claude@latest login            Sign in to Superlean again
  npx superlean-claude@latest desktop          Set up and launch Claude Desktop
  npx superlean-claude@latest local on         Send requests from this computer
                                               straight to Anthropic
  npx superlean-claude@latest --no-profile     Leave shell profiles unchanged
  npx superlean-claude@latest -- [args]       Pass arguments to Claude Code

After setup, use sclaude or sclaude-desktop in a new terminal.
Personal environment overrides live in ~/.superlean/env.sh.
Requires macOS, Linux, or WSL and Node.js 22+ with npm.`;

async function main() {
  const args = process.argv.slice(2);
  let launch = true;
  let profile = true;
  let target = 'claude';
  while (args.length) {
    const arg = args[0];
    if (arg === '--') { args.shift(); break; }
    if (arg === '--help' || arg === '-h') { console.log(help); return; }
    if (arg === '--no-profile') { profile = false; args.shift(); continue; }
    if (arg === 'install') { launch = false; args.shift(); continue; }
    if (arg === 'desktop') { target = 'desktop'; args.shift(); continue; }
    break;
  }
  if (process.platform === 'win32') throw new Error('Use WSL for the Superlean shell launcher.');
  const result = await install({ home: homedir(), shell: process.env.SHELL, profile });
  console.log(`Superlean installed. Environment: ${result.envPath}`);
  if (result.profiles.length) {
    console.log('Next time, open a new terminal and run sclaude or sclaude-desktop.');
  } else {
    console.log(`Add the launcher to this shell: export PATH=${shellQuote(result.binDir)}:"$PATH"`);
  }
  if (!launch) return;
  if (args[0] !== 'local') console.log(target === 'claude' ? 'Checking your Claude Code login before applying Superlean proxy settings.' : 'Starting Claude Desktop with Superlean cloud-session configuration.');
  const child = spawn(result.launchers[target], args, { stdio: 'inherit' });
  // Both processes share the terminal process group; the child receives Ctrl-C too.
  const onInterrupt = () => {};
  const onTerminate = () => child.kill('SIGTERM');
  process.on('SIGINT', onInterrupt);
  process.on('SIGTERM', onTerminate);
  const { code, signal } = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  process.removeListener('SIGINT', onInterrupt);
  process.removeListener('SIGTERM', onTerminate);
  process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 143);
}

main().catch((error) => {
  console.error(`Superlean: ${error.message}`);
  process.exitCode = 1;
});
