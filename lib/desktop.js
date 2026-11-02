import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { access, mkdir, readdir, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const nickname = 'Superlean cloud session configuration';

export async function executable(name, env = process.env) {
  for (const directory of (env.PATH ?? '').split(delimiter)) {
    const path = join(directory, name);
    try { await access(path, 1); return path; } catch { /* try the next PATH entry */ }
  }
  return null;
}

export async function desktopBinary(env = process.env, platform = process.platform) {
  if (env.SUPERLEAN_DESKTOP_BINARY) {
    await access(env.SUPERLEAN_DESKTOP_BINARY, 1);
    return resolve(env.SUPERLEAN_DESKTOP_BINARY);
  }
  const candidates = platform === 'darwin'
    ? ['/Applications/Claude.app/Contents/MacOS/Claude', join(homedir(), 'Applications/Claude.app/Contents/MacOS/Claude')]
    : [await executable('claude-desktop', env), '/usr/lib/claude-desktop/claude-desktop'];
  for (const path of candidates.filter(Boolean)) {
    try { await access(path, 1); return path; } catch { /* try the next installation */ }
  }
  throw new Error('Install Claude Desktop first, or set SUPERLEAN_DESKTOP_BINARY to its executable.');
}

export async function desktopRunning(binary, platform = process.platform) {
  if (platform === 'linux') {
    // Match executable paths rather than argv: Desktop may scrub its command line.
    const actual = await realpath(binary);
    for (const pid of await readdir('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      try {
        if ((await stat(`/proc/${pid}`)).uid === process.getuid() && await readlink(`/proc/${pid}/exe`) === actual) return true;
      } catch { /* process exited or belongs to another user */ }
    }
    return false;
  }
  if (platform === 'darwin') {
    try { await run('pgrep', ['-x', 'Claude']); return true; } catch (error) { if (error.code === 1) return false; throw error; }
  }
  throw new Error('The Desktop launcher supports macOS and Linux. Use sclaude for CLI sessions in WSL.');
}

function sameCertificate(pem, expected) {
  return new X509Certificate(pem).fingerprint256 === new X509Certificate(expected).fingerprint256;
}

export async function trustDesktopCA(certificates, { remove = false, platform = process.platform, home = homedir() } = {}) {
  if (platform === 'linux') {
    const certutil = await executable('certutil');
    if (!certutil) throw new Error('Desktop proxy trust requires certutil. Install libnss3-tools, then retry.');
    const old = join(home, '.pki', 'nssdb');
    let database = join(home, '.local', 'share', 'pki', 'nssdb');
    try { await access(old); database = old; } catch { /* newer Chromium location */ }
    let trusted = false;
    try {
      const { stdout } = await run(certutil, ['-L', '-d', `sql:${database}`, '-n', nickname, '-a']);
      if (!sameCertificate(stdout, certificates.ca)) throw new Error('The Superlean CA nickname already refers to a different certificate. Remove that certificate explicitly before retrying.');
      trusted = true;
    } catch (error) { if (typeof error.code !== 'number') throw error; }
    if (remove) {
      if (trusted) await run(certutil, ['-D', '-d', `sql:${database}`, '-n', nickname]);
      return;
    }
    if (trusted) return;
    await mkdir(database, { recursive: true, mode: 0o700 });
    try { await access(join(database, 'cert9.db')); } catch {
      await run(certutil, ['-N', '--empty-password', '-d', `sql:${database}`]);
    }
    await run(certutil, ['-A', '-d', `sql:${database}`, '-n', nickname, '-t', 'C,,', '-i', certificates.caPath]);
    return;
  }
  if (platform === 'darwin') {
    const keychain = join(home, 'Library', 'Keychains', 'login.keychain-db');
    let installed;
    try { installed = (await run('security', ['find-certificate', '-c', 'Superlean local cloud configuration', '-p', keychain])).stdout; }
    catch (error) { if (typeof error.code !== 'number') throw error; }
    if (installed && !sameCertificate(installed, certificates.ca)) throw new Error('A different Superlean CA is already installed. Remove it from Keychain Access before retrying.');
    if (remove) {
      if (installed) await run('security', ['remove-trusted-cert', certificates.caPath]);
      if (installed) await run('security', ['delete-certificate', '-Z', new X509Certificate(certificates.ca).fingerprint256.replaceAll(':', ''), keychain]);
    } else if (!installed) {
      await run('security', ['add-trusted-cert', '-r', 'trustRoot', '-k', keychain, certificates.caPath]);
    }
    return;
  }
  throw new Error('Desktop certificate setup supports macOS and Linux.');
}
