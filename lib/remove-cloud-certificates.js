import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { access, readFile, readdir, rmdir, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { executable } from './desktop.js';
import { trustMacCA } from './macos-trust.js';

const run = promisify(execFile);
const nickname = 'Superlean cloud session configuration';

// Read existing public certificates only. Removal must never generate a new CA.
export async function removeCloudCertificates(directory, { home = homedir(), platform = process.platform, runCommand = run, findExecutable = executable } = {}) {
  const folder = join(directory, 'cloud');
  let names;
  try { names = await readdir(folder); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const authorities = [];
  for (const name of names.filter(name => name === 'ca.pem' || /^retired-ca-[A-F0-9]{64}\.pem$/.test(name))) {
    const caPath = join(folder, name), ca = await readFile(caPath), cert = new X509Certificate(ca);
    if (!cert.ca || cert.subject !== 'CN=Superlean local cloud configuration') throw new Error('Unrecognized CA in Superlean cloud directory; certificate removal stopped.');
    if (name.startsWith('retired-') && name !== `retired-ca-${cert.fingerprint256.replaceAll(':', '')}.pem`) throw new Error('Retired CA fingerprint mismatch; certificate removal stopped.');
    authorities.push({ ca, caPath, cert });
  }
  if (authorities.length && platform === 'linux') {
    const databases = [];
    for (const relative of ['.pki/nssdb', '.local/share/pki/nssdb']) {
      const database = join(home, relative);
      try { await access(join(database, 'cert9.db')); databases.push(database); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if (databases.length) {
      const certutil = await findExecutable('certutil');
      if (!certutil) throw new Error('Install libnss3-tools to remove the old Superlean CA, then retry. No new certificate was installed.');
      for (const database of databases) {
        let pem;
        try { pem = (await runCommand(certutil, ['-L', '-d', `sql:${database}`, '-n', nickname, '-a'])).stdout; }
        catch (error) {
          if (typeof error.code === 'number' && /SEC_ERROR_UNKNOWN_CERT|Could not find cert/i.test(error.stderr ?? '')) continue;
          throw error;
        }
        const fingerprint = new X509Certificate(pem).fingerprint256;
        if (!authorities.some(({ cert }) => cert.fingerprint256 === fingerprint)) throw new Error('The Superlean certificate nickname belongs to another CA; it was left unchanged.');
        await runCommand(certutil, ['-D', '-d', `sql:${database}`, '-n', nickname]);
      }
    }
  } else if (authorities.length && platform === 'darwin') {
    await trustMacCA({ folder, ...authorities[0], retired: authorities.slice(1) }, { remove: true, home, run: runCommand });
  } else if (authorities.length) throw new Error('Remove the old Superlean CA on macOS or Linux before continuing.');
  // Keep unrelated files. Remove signing keys only after trust removal succeeds.
  const artifacts = /^(?:ca(?:\.next)?\.(?:key|pem)|server(?:\.next)?\.(?:key|pem)|ca\.cnf|server\.(?:cnf|csr)|authority-policy(?:\.next)?\.json|retired-ca-[A-F0-9]{64}\.pem)$/;
  for (const name of names.filter(name => artifacts.test(name))) await rm(join(folder, name), { force: true });
  try { await rmdir(folder); } catch (error) { if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error; }
  return authorities.length > 0;
}
