import { chmod, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { shellQuote } from './shell-quote.js';
export { shellQuote } from './shell-quote.js';

const marker = '# >>> Superlean >>>';
const endMarker = '# <<< Superlean <<<';

async function copyRuntimeDependencies(directory) {
  const visited = new Set();
  async function copyPackage(name, requireFrom) {
    let entry;
    try { entry = requireFrom.resolve(name + '/package.json'); }
    catch { entry = requireFrom.resolve(name); }
    let folder = dirname(entry), manifest;
    for (;;) {
      try { const value = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')); if (value.name === name) { manifest = value; break; } } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const parent = dirname(folder);
      if (parent === folder) throw new Error(`Could not locate runtime dependency ${name}.`);
      folder = parent;
    }
    if (visited.has(name)) return;
    visited.add(name);
    const target = join(directory, 'node_modules', name);
    const installed = await readOptional(join(target, 'package.json'));
    const complete = await readOptional(join(target, '.superlean-complete'));
    if (!installed || JSON.parse(installed).version !== manifest.version || complete !== manifest.version) {
      // Unlink instead of truncating a native addon that another launcher may
      // still have mapped. An unchanged dependency is reused on reinstall.
      await rm(target, { recursive: true, force: true });
      await cp(folder, target, { recursive: true, force: true });
      await writeFile(join(target, '.superlean-complete'), manifest.version, { mode: 0o600 });
    }
    const nested = createRequire(join(folder, 'package.json'));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) await copyPackage(dependency, nested);
  }
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  for (const name of Object.keys(manifest.dependencies ?? {})) await copyPackage(name, createRequire(import.meta.url));
}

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
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error('Install with Node.js 22.13+ or 24+, then retry.');
  if (!home || /[\r\n]/.test(home)) throw new Error('A home directory without newlines is required.');
  const directory = join(home, '.superlean');
  if (process.getuid() === 0) {
    // On a Mac, sudo keeps the home folder, and sclaude cannot read what root leaves there.
    for (const path of process.env.SUDO_UID ? [home, directory] : [directory]) {
      const { uid } = await stat(path).catch(() => ({ uid: 0 }));
      if (uid !== 0) throw new Error(`${path} belongs to another user. Run this command without sudo.`);
    }
  }
  const binDir = join(directory, 'bin');
  await mkdir(binDir, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  await mkdir(join(directory, 'lib'), { recursive: true, mode: 0o700 });
  await copyRuntimeDependencies(directory);
  const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  await writeFile(join(directory, 'installation.json'), JSON.stringify({ version, cloudRouting: 'saved-environment' }) + '\n', { mode: 0o600 });
  await writeFile(join(directory, 'lib', 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
  for (const name of ['service-login.js', 'configure-claude.js', 'shell-quote.js', 'check-claude-auth.js',
    'cloud-injection.js', 'cloud-certificates.js', 'cloud-environment.js', 'cloud-network.js', 'claude-cloud-auth.js', 'desktop-cloud-auth.js', 'desktop-cookie-reader.js', 'desktop-selection.js', 'provision-cloud.js', 'remove-cloud-certificates.js', 'launch-cloud.js', 'desktop.js', 'macos-trust.js', 'local.js']) {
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
  const script = template.replace('__SUPERLEAN_DIR__', shellQuote(directory)).replace('__SUPERLEAN_NODE__', shellQuote(process.execPath));
  await writeFile(launcherPath, script, { mode: 0o700 });
  await chmod(launcherPath, 0o700);
  const desktopPath = join(binDir, 'sclaude-desktop');
  const desktopTemplate = await readFile(new URL('../shell/desktop-launcher.sh', import.meta.url), 'utf8');
  await writeFile(desktopPath, desktopTemplate.replace('__SUPERLEAN_DIR__', shellQuote(directory)).replace('__SUPERLEAN_NODE__', shellQuote(process.execPath)), { mode: 0o700 });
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
