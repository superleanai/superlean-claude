import { ClassicLevel } from 'classic-level';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function desktopStorageDirectory(env = process.env, home = homedir(), platform = process.platform) {
  return env.SUPERLEAN_DESKTOP_DATA_DIR ?? (platform === 'darwin'
    ? join(home, 'Library', 'Application Support', 'Claude') : join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'Claude'));
}

export function decodeChromiumString(value) {
  if (!value?.length || ![0, 1].includes(value[0])) throw new Error('Desktop saved preferences use an unrecognized encoding.');
  return Buffer.from(value).subarray(1).toString(value[0] === 0 ? 'utf16le' : 'latin1');
}

export function selectedEnvironmentPreference(previous, environmentId) {
  if (!/^env_[A-Za-z0-9_]+$/.test(environmentId)) throw new Error('Invalid Desktop cloud environment ID.');
  let record;
  try { record = previous === undefined ? { state: {}, version: 5 } : JSON.parse(decodeChromiumString(previous)); }
  catch { throw new Error('Could not read Desktop saved environment preferences. No preferences were overwritten.'); }
  if (!record?.state || typeof record.state !== 'object' || Array.isArray(record.state) || !Number.isInteger(record.version) || record.version > 5) {
    throw new Error('Desktop saved environment preferences have changed format. No preferences were overwritten.');
  }
  const updated = { ...record, state: { ...record.state, worker: { type: 'environment', id: environmentId }, workerFollowsRepos: false } };
  return Buffer.concat([Buffer.from([0]), Buffer.from(JSON.stringify(updated), 'utf16le')]);
}

export async function selectDesktopEnvironment(environmentId, { env = process.env, home = homedir(), platform = process.platform, Database = ClassicLevel } = {}) {
  const folder = join(desktopStorageDirectory(env, home, platform), 'Local Storage', 'leveldb');
  const database = new Database(folder, { createIfMissing: false, keyEncoding: 'buffer', valueEncoding: 'buffer' });
  try {
    await database.open();
    const prefix = Buffer.from('_https://claude.ai\0', 'utf8');
    let key = Buffer.concat([prefix, Buffer.from([1]), Buffer.from('ccd-session-store', 'latin1')]);
    let previous = await database.get(key);
    if (previous === undefined) {
      const alternative = Buffer.concat([prefix, Buffer.from([0]), Buffer.from('ccd-session-store', 'utf16le')]);
      previous = await database.get(alternative);
      if (previous !== undefined) key = alternative;
    }
    const updated = selectedEnvironmentPreference(previous, environmentId);
    await database.put(key, updated, { sync: true });
    const verified = JSON.parse(decodeChromiumString(await database.get(key)));
    if (verified.state.worker.id !== environmentId) throw new Error('Desktop did not retain the Superlean environment selection.');
  } catch (error) {
    if (error.code === 'LEVEL_LOCKED' || error.cause?.code === 'LEVEL_LOCKED') throw new Error('Fully quit Claude Desktop, including its tray icon, before launching sclaude-desktop.');
    throw error;
  } finally { await database.close(); }
}
