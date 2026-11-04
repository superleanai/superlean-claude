import { createHash } from 'node:crypto';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export function configurationDigest(variables) {
  return createHash('sha256').update(JSON.stringify(variables)).digest('hex');
}

export async function environmentState(directory, variables) {
  try {
    const state = JSON.parse(await readFile(join(directory, 'cloud-environment.json'), 'utf8'));
    if (![1, 2].includes(state.version) || !/^env_[A-Za-z0-9_]+$/.test(state.environmentId ?? '')) {
      throw new Error('Invalid saved cloud environment. Run sclaude-desktop --setup to configure it again.');
    }
    return { ...state, configurationMatches: state.configurationDigest === configurationDigest(variables) };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

export async function forgetEnvironment(directory) {
  await rm(join(directory, 'cloud-environment.json'), { force: true });
  await rm(join(directory, 'cloud.env'), { force: true });
}

export async function saveEnvironment(directory, variables, environmentId, identity) {
  if (!/^env_[A-Za-z0-9_]+$/.test(environmentId ?? '')) throw new Error('Use an Anthropic-hosted environment ID beginning with env_.');
  const state = { version: identity ? 2 : 1, name: 'Superlean', environmentId, configurationDigest: configurationDigest(variables),
    ...(identity ? { organizationId: identity.organizationId, accountHash: identity.accountHash, verifiedAt: new Date().toISOString() } : {}) };
  const path = join(directory, 'cloud-environment.json');
  const pending = path + '.next';
  await writeFile(pending, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  await chmod(pending, 0o600);
  await rename(pending, path);
  await rm(join(directory, 'cloud.env'), { force: true });
  return state;
}

export function nativeEnvironment(env, directory) {
  const result = { ...env };
  for (const name of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_CUSTOM_HEADERS']) delete result[name];
  // Remove only our old extra CA. Preserve the user's unrelated trust/proxy settings.
  if (result.NODE_EXTRA_CA_CERTS?.startsWith(join(directory, 'cloud') + '/')) delete result.NODE_EXTRA_CA_CERTS;
  return result;
}

export async function cloudArguments(args, environmentId) {
  if (args.some(arg => arg === '--environment' || arg.startsWith('--environment='))) {
    throw new Error('Superlean cloud sessions use the saved personal environment; --environment targets self-hosted runners.');
  }
  const result = [...args];
  let settings = {}, index = -1, inline = false;
  for (let i = 0; i < result.length; i++) {
    if (result[i] === '--') break;
    if (result[i] === '--settings') { index = i; inline = false; i++; }
    else if (result[i].startsWith('--settings=')) { index = i; inline = true; }
  }
  if (index !== -1) {
    const value = inline ? result[index].slice('--settings='.length) : result[index + 1];
    if (!value) throw new Error('--settings requires a JSON object or settings file.');
    try { settings = JSON.parse(value.trimStart().startsWith('{') ? value : await readFile(value, 'utf8')); }
    catch { throw new Error('Could not read --settings as a JSON settings object.'); }
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('--settings must contain a JSON object.');
  }
  const value = JSON.stringify({ ...settings, remote: { ...settings.remote, defaultEnvironmentId: environmentId } });
  if (index === -1) result.unshift('--settings', value);
  else if (inline) result[index] = '--settings=' + value;
  else result[index + 1] = value;
  return result;
}
