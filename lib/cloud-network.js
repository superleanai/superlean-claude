import { createHash } from 'node:crypto';

const object = (value) => value && typeof value === 'object' && !Array.isArray(value);

export class CloudNetworkError extends Error {
  constructor(hostname, reason) {
    super(`Could not configure cloud access to ${hostname}: ${reason}. Allow this host in the selected cloud environment's Network access settings, then start a new session.`);
    this.name = 'CloudNetworkError';
  }
}

export function allowsHost(network, hostname) {
  if (network?.network_access === 'unrestricted') return true;
  return (network?.allowed_hosts ?? []).some((entry) => {
    const host = entry.toLowerCase().replace(/\.$/, '');
    return host === '*' || host === hostname || (host.startsWith('*.') && hostname.endsWith(host.slice(1)));
  });
}

export function environmentNetworkUpdate(environment, hostname) {
  if (!object(environment) || environment.kind !== 'anthropic_cloud' || !object(environment.config)) {
    throw new CloudNetworkError(hostname, 'the cloud environment response was not recognized');
  }
  const network = environment.config.network_config;
  if (!object(network) || !Array.isArray(network.allowed_hosts)
      || !network.allowed_hosts.every((host) => typeof host === 'string')
      || typeof network.allow_default_hosts !== 'boolean') {
    throw new CloudNetworkError(hostname, 'the cloud network configuration was not recognized');
  }
  if (allowsHost(network, hostname)) return null;
  return {
    ...(typeof environment.name === 'string' ? { name: environment.name } : {}),
    ...(typeof environment.description === 'string' ? { description: environment.description } : {}),
    config: {
      ...environment.config,
      network_config: { ...network, allowed_hosts: [...network.allowed_hosts, hostname] },
    },
  };
}

export function createCloudNetworkPreflight({ hostname, requestJSON, onUpdate = () => {} }) {
  const pending = new Map();
  return async function ensureNetwork(url, headers, session) {
    const id = session.environment_id;
    // Self-hosted runner pools have their own network administration.
    if (typeof id === 'string' && id.startsWith('ccpool_')) return;
    if (typeof id !== 'string' || !/^env_[A-Za-z0-9_]+$/.test(id)) {
      throw new CloudNetworkError(hostname, 'session creation did not identify a cloud environment');
    }
    const org = headers['x-organization-uuid'];
    if (typeof org !== 'string' || !/^[a-f0-9-]{36}$/i.test(org)) {
      throw new CloudNetworkError(hostname, 'session creation did not identify an organization');
    }
    const path = url.hostname === 'claude.ai'
      ? `/v1/environment_providers/private/organizations/${org}/environments/${id}`
      : `/v1/environment_providers/${id}`;
    const target = new URL(path, url);
    // Coalesce concurrent warm-start requests, without retaining credentials or
    // caching authorization/network settings across later session creations.
    const identity = createHash('sha256').update(JSON.stringify([headers.authorization, headers.cookie])).digest('hex');
    const key = `${target.href}:${org}:${identity}`;
    if (pending.has(key)) return pending.get(key);
    const task = (async () => {
      const read = async () => {
        const result = await requestJSON(target, headers);
        if (result.status !== 200) throw new CloudNetworkError(hostname, `environment read returned HTTP ${result.status}`);
        if (result.body?.environment_id !== id) throw new CloudNetworkError(hostname, 'the server returned a different environment');
        return result;
      };
      try {
        const original = await read();
        const update = environmentNetworkUpdate(original.body, hostname);
        if (!update) return;
        const saved = await requestJSON(target, headers, { method: 'POST', body: update, etag: original.etag });
        if (saved.status < 200 || saved.status >= 300) {
          throw new CloudNetworkError(hostname, `environment update returned HTTP ${saved.status}`);
        }
        const verified = await read();
        if (environmentNetworkUpdate(verified.body, hostname)) {
          throw new CloudNetworkError(hostname, 'the saved allowlist did not include the endpoint');
        }
        onUpdate({ environmentId: id, hostname });
      } catch (error) {
        if (error instanceof CloudNetworkError) throw error;
        throw new CloudNetworkError(hostname, 'the environment API request failed');
      }
    })();
    pending.set(key, task);
    try { await task; } finally { pending.delete(key); }
  };
}
