import { join } from 'node:path';
import { allowsHost } from './cloud-network.js';
import { environmentState, saveEnvironment } from './cloud-environment.js';
import { withDirectoryLock } from './claude-cloud-auth.js';

export const managedDescription = 'Managed by Superlean Claude (personal cloud inference).';
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validId = value => typeof value === 'string' && /^env_[A-Za-z0-9_]+$/.test(value);
const personal = (environment, identity) => environment.owner_account_uuid === identity.accountId && environment.scope !== 'organization';
const active = environment => environment?.state === 'active' && environment.kind === 'anthropic_cloud';
const fail = (action, status) => new Error(`Claude cloud environment ${action} failed (HTTP ${status}). No client was launched.`);

async function readEnvironment(client, id, listed) {
  if (!validId(id)) throw new Error('Claude returned an invalid cloud environment ID.');
  const metadata = listed.find(environment => environment.environment_id === id);
  if (!metadata || !active(metadata)) return null;
  const result = await client.request('/v1/environment_providers/' + id);
  if ([404, 410].includes(result.status)) return null;
  if (result.status !== 200) throw fail('read', result.status);
  if (result.body?.environment_id !== id) throw new Error('Claude returned a different cloud environment than requested.');
  // The legacy detail DTO reports a null owner even for personal environments.
  // The authenticated Desktop list supplies the actual visibility/ownership.
  if (result.body.owner_account_uuid && result.body.owner_account_uuid !== metadata.owner_account_uuid) throw new Error('Claude returned inconsistent environment ownership.');
  return { ...result.body, owner_account_uuid: metadata.owner_account_uuid, scope: metadata.scope ?? result.body.scope, etag: result.etag };
}

async function listEnvironments(client) {
  const result = [], cursors = new Set();
  let cursor;
  for (let page = 0; page < 50; page++) {
    const query = new URLSearchParams({ limit: '1000', ...(cursor ? { after_id: cursor } : {}) });
    const response = await client.request('/v1/environment_providers?' + query);
    if (response.status !== 200) throw fail('list', response.status);
    if (!Array.isArray(response.body?.environments) || typeof response.body.has_more !== 'boolean') throw new Error('Claude returned an unrecognized environment list.');
    result.push(...response.body.environments);
    if (!response.body.has_more) return result;
    const next = response.body.last_id;
    if (!validId(next) || cursors.has(next)) throw new Error('Claude environment pagination could not be completed safely.');
    cursors.add(next); cursor = next;
  }
  throw new Error('Claude environment list exceeded the supported page limit.');
}

export function environmentUpdate(environment, identity, variables) {
  if (!active(environment) || !personal(environment, identity)) throw new Error('Refused to save your Superlean key in an inactive, shared, or different account\'s environment.');
  if (!object(environment.config) || !object(environment.config.environment)) throw new Error('Claude cloud environment variables have an unrecognized format.');
  const network = environment.config.network_config;
  if (!object(network) || !Array.isArray(network.allowed_hosts) || !network.allowed_hosts.every(host => typeof host === 'string')
      || typeof network.allow_default_hosts !== 'boolean') throw new Error('Claude cloud network settings have an unrecognized format.');
  const host = new URL(variables.ANTHROPIC_BASE_URL).hostname;
  const sameVariables = Object.entries(variables).every(([name, value]) => environment.config.environment[name] === value);
  const sameNetwork = allowsHost(network, host);
  if (sameVariables && sameNetwork) return null;
  return { name: environment.name, description: environment.description,
    config: { ...environment.config, environment: { ...environment.config.environment, ...variables },
      network_config: sameNetwork ? network : { ...network, allowed_hosts: [...network.allowed_hosts, host] } } };
}

function sameIdentity(state, identity) {
  return state && (!state.organizationId || state.organizationId === identity.organizationId)
    && (!state.accountHash || state.accountHash === identity.accountHash);
}

export async function inspectCloudEnvironment({ directory, variables, client, environmentId }) {
  const state = await environmentState(directory, variables);
  const listed = await listEnvironments(client);
  const id = environmentId ?? (sameIdentity(state, client.identity) ? state?.environmentId : undefined)
    ?? listed.find(value => active(value) && personal(value, client.identity) && value.description === managedDescription)?.environment_id;
  if (!id) return { ready: false, reason: 'no active personal Superlean environment exists' };
  const environment = await readEnvironment(client, id, listed);
  if (!environment || !active(environment)) return { ready: false, environmentId: id, reason: 'archived or missing' };
  if (!personal(environment, client.identity)) return { ready: false, environmentId: id, reason: 'not owned personally by the signed-in Claude account' };
  return { ready: !environmentUpdate(environment, client.identity, variables), environmentId: id, reason: 'configuration differs from local settings' };
}

export async function ensureCloudEnvironment({ directory, variables, client, environmentId }) {
  return withDirectoryLock(join(directory, 'cloud-environment.lock'), async () => {
    const state = await environmentState(directory, variables);
    const cachedId = environmentId ?? (sameIdentity(state, client.identity) ? state?.environmentId : undefined);
    let listed = await listEnvironments(client);
    let environment, created = false, updated = false;
    if (cachedId) {
      const cached = await readEnvironment(client, cachedId, listed);
      if (cached && active(cached)) {
        if (!personal(cached, client.identity)) throw new Error('The registered environment is shared or belongs to another account. Your Superlean key was not saved.');
        environment = cached;
      }
      if (environmentId && !environment) throw new Error('The requested environment is archived or missing.');
    }
    if (!environment) {
      const candidates = listed.filter(value => active(value) && personal(value, client.identity) && value.description === managedDescription)
        .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || a.environment_id.localeCompare(b.environment_id));
      for (const candidate of candidates) {
        const loaded = await readEnvironment(client, candidate.environment_id, listed);
        if (loaded && active(loaded) && personal(loaded, client.identity)) { environment = loaded; break; }
      }
    }
    if (!environment) {
      const hostname = new URL(variables.ANTHROPIC_BASE_URL).hostname;
      // Create empty, verify personal ownership, then save the authentication
      // header. A backend that ignores personal scope never receives the key.
      const response = await client.request('/v1/environment_providers/cloud/create', { method: 'POST', body: {
        name: 'Superlean', description: managedDescription, kind: 'anthropic_cloud',
        config: { environment_type: 'anthropic', cwd: '/home/user', init_script: null, environment: {}, languages: [],
          network_config: { allowed_hosts: [hostname], allow_default_hosts: true, allow_mcp_servers: true, network_access: 'restricted' } },
      } });
      if (response.status < 200 || response.status >= 300) throw fail('creation', response.status);
      if (!validId(response.body?.environment_id)) throw new Error('Claude did not confirm the new environment ID. Retry to reconcile its live environment list.');
      listed = await listEnvironments(client);
      environment = await readEnvironment(client, response.body.environment_id, listed);
      created = true;
      if (!environment || !active(environment) || !personal(environment, client.identity)) throw new Error('Claude did not confirm personal ownership of the new environment. Your Superlean key was not saved.');
    }
    const update = environmentUpdate(environment, client.identity, variables);
    if (update) {
      const response = await client.request('/v1/environment_providers/' + environment.environment_id,
        { method: 'POST', body: update, etag: environment.etag });
      if (response.status < 200 || response.status >= 300) throw fail('update', response.status);
      updated = true;
      const verified = await readEnvironment(client, environment.environment_id, await listEnvironments(client));
      if (!verified || environmentUpdate(verified, client.identity, variables)) throw new Error('Claude did not retain the Superlean environment settings. No client was launched.');
      environment = verified;
    }
    await saveEnvironment(directory, variables, environment.environment_id, client.identity);
    return { environmentId: environment.environment_id, name: environment.name, created, updated };
  });
}
