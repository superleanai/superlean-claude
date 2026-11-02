import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { shellQuote } from './shell-quote.js';
export { shellQuote } from './shell-quote.js';

const marker = '# >>> Superlean >>>';
const endMarker = '# <<< Superlean <<<';

async function readOptional(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function updateProfile(path, binDir) {
  const current = (await readOptional(path)) ?? '';
  const block = `${marker}\ncase ":$PATH:" in\n  *:${shellQuote(binDir)}:*) ;;\n  *) export PATH=${shellQuote(binDir)}:"$PATH" ;;\nesac\n${endMarker}`;
  const start = current.indexOf(marker);
  let updated;
  if (start === -1) {
    updated = `${current}${current.endsWith('\n') || !current ? '' : '\n'}\n${block}\n`;
  } else {
    const end = current.indexOf(endMarker, start);
    if (end === -1) throw new Error(`Incomplete Superlean block in ${path}; repair it and retry.`);
    updated = current.slice(0, start) + block + current.slice(end + endMarker.length);
  }
  if (updated !== current) await writeFile(path, updated, { mode: 0o600 });
}

export async function install({ home, shell = '', profile = true }) {
  if (!home || /[\r\n]/.test(home)) throw new Error('A home directory without newlines is required.');
  const directory = join(home, '.superlean');
  const binDir = join(directory, 'bin');
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  await mkdir(join(directory, 'lib'), { recursive: true, mode: 0o700 });
  await writeFile(join(directory, 'lib', 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
  for (const name of ['service-login.js', 'configure-claude.js', 'shell-quote.js', 'check-claude-auth.js',
    'cloud-injection.js', 'cloud-certificates.js', 'cloud-proxy.js', 'launch-cloud.js', 'desktop.js', 'mock-count-tokens.js']) {
    const source = await readFile(new URL(name, import.meta.url), 'utf8');
    await writeFile(join(directory, 'lib', name), source, { mode: 0o600 });
  }
  const defaults = await readFile(new URL('../shell/env.sh', import.meta.url), 'utf8');
  const template = await readFile(new URL('../shell/launcher.sh', import.meta.url), 'utf8');
  await writeFile(join(directory, 'defaults.sh'), defaults, { mode: 0o600 });
  const envPath = join(directory, 'env.sh');
  try {
    await writeFile(envPath, '# Personal overrides. Preserved when Superlean is reinstalled.\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const launcherPath = join(binDir, 'sclaude');
  const script = template.replace('__SUPERLEAN_DIR__', shellQuote(directory));
  await writeFile(launcherPath, script, { mode: 0o700 });
  await chmod(launcherPath, 0o700);
  const desktopPath = join(binDir, 'sclaude-desktop');
  const desktopTemplate = await readFile(new URL('../shell/desktop-launcher.sh', import.meta.url), 'utf8');
  await writeFile(desktopPath, desktopTemplate.replace('__SUPERLEAN_DIR__', shellQuote(directory)), { mode: 0o700 });
  await chmod(desktopPath, 0o700);
  try {
    await writeFile(join(directory, 'mock-count-tokens.json'),
      await readFile(new URL('../docs/mock-count-tokens.json', import.meta.url)), { flag: 'wx', mode: 0o600 });
  } catch (error) { if (error.code !== 'EEXIST') throw error; }
  const launchers = { claude: launcherPath, desktop: desktopPath };
  const profiles = [];
  if (profile) {
    switch (basename(shell)) {
      case 'zsh': profiles.push(join(home, '.zshrc')); break;
      case 'bash': {
        profiles.push(join(home, '.bashrc'));
        // Bash login shells read the first existing file in this order.
        const loginFiles = ['.bash_profile', '.bash_login', '.profile'];
        let loginFile = '.profile';
        for (const file of loginFiles) {
          if (await readOptional(join(home, file)) !== null) { loginFile = file; break; }
        }
        profiles.push(join(home, loginFile));
        break;
      }
      case 'sh': case 'dash': case '': profiles.push(join(home, '.profile')); break;
      default: break;
    }
    for (const path of profiles) await updateProfile(path, binDir);
  }
  return { directory, binDir, envPath, launchers, profiles };
}
