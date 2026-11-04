import assert from 'node:assert/strict';
import test from 'node:test';
import { allowsHost, createCloudNetworkPreflight, environmentNetworkUpdate } from '../lib/cloud-network.js';

const host = 'api.superleanai.com';
const environment = (network) => ({ environment_id: 'env_test', kind: 'anthropic_cloud', name: 'Personal', config: {
  init_script: 'echo keep', environment: { KEEP: 'yes' }, network_config: network,
} });

test('network matching handles full access, exact hosts and subdomain wildcards without matching other domains', () => {
  for (const network of [{ network_access: 'unrestricted' }, { allowed_hosts: ['*'] },
    { allowed_hosts: ['API.SUPERLEANAI.COM.'] }, { allowed_hosts: ['*.superleanai.com'] }]) {
    assert.equal(allowsHost(network, host), true);
  }
  for (const allowed_hosts of [[], ['superleanai.com'], ['*.api.superleanai.com'], ['api.superleanai.com.attacker.test']]) {
    assert.equal(allowsHost({ allowed_hosts }, host), false);
  }
});

test('adding the inference host preserves restrictive settings, custom fields and the original object', () => {
  const original = environment({ allowed_hosts: ['github.com'], allow_default_hosts: false,
    allow_mcp_servers: false, network_access: 'limited', future_option: 'keep' });
  const snapshot = structuredClone(original);
  const update = environmentNetworkUpdate(original, host);
  assert.deepEqual(original, snapshot);
  assert.deepEqual(update.config, { ...snapshot.config, network_config: {
    ...snapshot.config.network_config, allowed_hosts: ['github.com', host],
  } });
  assert.equal(environmentNetworkUpdate(environment({ allowed_hosts: ['*'], allow_default_hosts: true }), host), null);
});

test('unknown environment shapes are rejected instead of replacing settings with defaults', () => {
  for (const value of [null, {}, { kind: 'bridge', config: {} }, environment(null),
    environment({ allowed_hosts: [], allow_default_hosts: 'yes' }),
    environment({ allowed_hosts: [123], allow_default_hosts: true })]) {
    assert.throws(() => environmentNetworkUpdate(value, host), /not recognized/);
  }
});

test('preflight validates environment identity and organization before making authenticated API calls', async () => {
  let calls = 0;
  const ensure = createCloudNetworkPreflight({ hostname: host, requestJSON: () => { calls++; } });
  const url = new URL('https://claude.ai/v1/code/sessions');
  for (const id of [undefined, 'env_../../other', 'env_test?redirect=other']) {
    await assert.rejects(ensure(url, {}, { environment_id: id }), /did not identify a cloud environment/);
  }
  await assert.rejects(ensure(url, {}, { environment_id: 'env_test' }), /did not identify an organization/);
  await ensure(url, {}, { environment_id: 'ccpool_selfhosted' });
  assert.equal(calls, 0);
});

test('preflight rechecks later creations and keeps different authenticated clients separate', async () => {
  let calls = 0;
  const ensure = createCloudNetworkPreflight({ hostname: host, requestJSON: async () => {
    calls++;
    await new Promise(resolve => setTimeout(resolve, 10));
    return { status: 200, body: environment({ allowed_hosts: ['*'], allow_default_hosts: true }) };
  } });
  const url = new URL('https://api.anthropic.com/v1/sessions');
  const headers = { 'x-organization-uuid': '11111111-2222-3333-4444-555555555555', authorization: 'Bearer test-a' };
  const session = { environment_id: 'env_test' };
  await Promise.all([ensure(url, headers, session), ensure(url, { ...headers, authorization: 'Bearer test-b' }, session)]);
  assert.equal(calls, 2);
  await ensure(url, headers, session);
  assert.equal(calls, 3, 'a prior success does not hide subsequent policy or permission changes');
});
