// Local mode: a program on this computer shortens the requests of Claude Code
// and sends them straight to Anthropic instead of through our server. It is on
// while ~/.superlean/local/on exists; shell/launcher.sh starts the program.
import { execFile } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, open, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { guardServer } from './configure-claude.js';

const run = promisify(execFile);
const systems = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'];

export function packageName(system = `${process.platform}-${process.arch}`) {
  if (!systems.includes(system)) throw new Error(`Local mode is not available for ${system}.`);
  return `superlean-gateway-${system}`;
}

async function npm(args, cwd) {
  try {
    return (await run('npm', args, { cwd })).stdout.trim();
  } catch (error) {
    throw new Error(`The local program could not be downloaded.\n${(error.stderr || error.message).trim()}`);
  }
}

// download puts the newest program in place. A program that does not run here
// never replaces one that does.
async function download(program) {
  const name = packageName();
  const temporary = await mkdtemp(`${program}-`);
  try {
    const file = process.env.SUPERLEAN_GATEWAY_PACKAGE; // to try a build before it is published
    await npm(['install', file ? resolve(file) : `${name}@latest`, '--prefix', temporary,
      '--no-save', '--no-package-lock', '--no-audit', '--no-fund', '--ignore-scripts'], temporary);
    // A copy has today's date, not npm's: the running program notices updates by it.
    const next = join(temporary, 'superlean-gateway');
    await copyFile(join(temporary, 'node_modules', name, 'superlean-gateway'), next);
    await chmod(next, 0o700);
    const written = await open(next, 'r+');
    await written.sync(); // whole on the disk before it counts, even if the power fails
    await written.close(); // before it runs: afterwards the system can still refuse writers
    await run(next, ['local', 'version']).catch((error) => {
      throw new Error(`The downloaded program does not run on this computer.\n${(error.stderr || error.message).trim()}`);
    });
    await rename(next, program); // the next sclaude replaces the running program
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export async function local(command, directory) {
  const folder = join(directory, 'local');
  const program = join(folder, 'superlean-gateway');
  const marker = join(folder, 'on');
  const exists = (path) => stat(path).then(() => true, () => false);
  switch (command) {
    case 'on': {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await download(program);
      const before = await exists(marker);
      await guardServer(directory, true);
      await writeFile(marker, '');
      console.log('Local mode is on. sclaude now sends your requests from this computer straight to Anthropic.');
      console.log(`Cloud sessions still go through our server${before ? '' : ', and so do sessions that are already running, also in the background'}.`);
      console.log('Once a day the program asks our server whether your account is paid. It sends only your Superlean key.');
      return;
    }
    case 'off':
      await rm(marker, { force: true });
      await guardServer(directory, false);
      console.log('Local mode is off. From the next start, sclaude goes through our server again.');
      return;
    case 'update': { // started by shell/launcher.sh once a day
      const now = new Date();
      await utimes(marker, now, now);
      const [installed, newest] = await Promise.all([
        run(program, ['local', 'version']).then(({ stdout }) => stdout.trim()),
        npm(['view', `${packageName()}@latest`, 'version'], folder),
      ]);
      if (installed !== newest) await download(program);
      return;
    }
    case 'stop':
      console.log(await exists(program) ? (await run(program, ['local', 'stop'])).stdout.trim() : 'The local program is not running.');
      return;
    case undefined:
      console.log(await exists(marker) ? 'Local mode is on.' : 'Local mode is off. Turn it on with: sclaude local on');
      if (await exists(program)) console.log((await run(program, ['local', 'status'])).stdout.trim());
      return;
    default:
      throw new Error('Usage: sclaude local on|off|stop, or sclaude local to see what it does now');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.umask(0o077);
  local(process.argv[3] || undefined, process.argv[2]).catch((error) => {
    console.error(`Superlean: ${error.message}`);
    process.exitCode = 1;
  });
}
