import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ensureCloudEnvironment, inspectCloudEnvironment, managedDescription } from '../lib/provision-cloud.js';
import { environmentState, saveEnvironment } from '../lib/cloud-environment.js';

const variables = { ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic', ANTHROPIC_CUSTOM_HEADERS: 'X-Key: private-test-key' };
const identity = { accountId: 'account-test', organizationId: 'organization-test', accountHash: 'account-hash' };
async function fixture(t, { sharedCreation = false, discardUpdates = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'superlean-provision-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const environments = new Map(), calls = [];
  let serial = 0;
  const client = { identity, async request(path, options = {}) {
    calls.push(structuredClone({ path, options }));
    if (path.startsWith('/v1/environment_providers?')) return { status: 200, body: { environments: [...environments.values()].filter(e => e.state === 'active').map(e => ({ ...e, config: {} })), has_more: false } };
    if (path.endsWith('/cloud/create')) {
      const id = 'env_' + ++serial;
      const environment = { ...structuredClone(options.body), environment_id: id, state: 'active', owner_account_uuid: sharedCreation ? null : identity.accountId, created_at: String(serial) };
      environments.set(id, environment);
      return { status: 200, body: { ...environment, owner_account_uuid: null } };
    }
    const id = path.split('/').at(-1), environment = environments.get(id);
    if (!environment) return { status: 404, body: {} };
    if (options.method === 'POST' && !discardUpdates) Object.assign(environment, structuredClone(options.body));
    // Reproduce the real legacy detail DTO's omitted ownership metadata.
    return { status: 200, body: { ...structuredClone(environment), owner_account_uuid: null } };
  } };
  return { directory, environments, calls, client, ensure: () => ensureCloudEnvironment({ directory, variables, client }) };
}

test('automatic startup creates empty, verifies ownership, saves settings, and reuses without another write', async t => {
  const f = await fixture(t), first = await f.ensure();
  assert.equal(first.created, true);
  const create = f.calls.find(c => c.path.endsWith('/cloud/create'));
  assert.deepEqual(create.options.body.config.environment, {});
  assert.equal(f.environments.get(first.environmentId).config.environment.ANTHROPIC_CUSTOM_HEADERS, variables.ANTHROPIC_CUSTOM_HEADERS);
  assert.ok(f.environments.get(first.environmentId).config.network_config.allowed_hosts.includes('gateway.example'));
  const persisted = await readFile(join(f.directory, 'cloud-environment.json'), 'utf8');
  assert.ok(!persisted.includes('private-test-key'));
  assert.equal(JSON.parse(persisted).version, 2);
  const writes = f.calls.filter(c => c.options.method === 'POST').length;
  const second = await f.ensure();
  assert.equal(second.environmentId, first.environmentId);
  assert.equal(second.created, false);
  assert.equal(second.updated, false);
  assert.equal(f.calls.filter(c => c.options.method === 'POST').length, writes);
});

test('archiving the live environment is detected and creates exactly one replacement', async t => {
  const f = await fixture(t), first = await f.ensure();
  f.environments.get(first.environmentId).state = 'archived';
  const check = await inspectCloudEnvironment({ directory: f.directory, variables, client: f.client });
  assert.equal(check.ready, false);
  assert.equal(check.reason, 'archived or missing');
  const replacement = await f.ensure();
  assert.notEqual(replacement.environmentId, first.environmentId);
  assert.equal(replacement.created, true);
  assert.equal((await f.ensure()).environmentId, replacement.environmentId);
  assert.equal(f.calls.filter(c => c.path.endsWith('/cloud/create')).length, 2);
});

test('changed configuration is repaired while preserving setup scripts, variables, and network restrictions', async t => {
  const f = await fixture(t), first = await f.ensure(), environment = f.environments.get(first.environmentId);
  environment.config.environment.KEEP = 'custom';
  environment.config.environment.ANTHROPIC_CUSTOM_HEADERS = 'old-key';
  environment.config.init_script = 'echo setup';
  environment.config.network_config = { allowed_hosts: ['custom.example'], allow_default_hosts: false, allow_mcp_servers: false, network_access: 'restricted' };
  const result = await f.ensure();
  assert.equal(result.updated, true);
  assert.equal(environment.config.init_script, 'echo setup');
  assert.equal(environment.config.environment.KEEP, 'custom');
  assert.equal(environment.config.environment.ANTHROPIC_CUSTOM_HEADERS, variables.ANTHROPIC_CUSTOM_HEADERS);
  assert.deepEqual(environment.config.network_config, { allowed_hosts: ['custom.example', 'gateway.example'], allow_default_hosts: false, allow_mcp_servers: false, network_access: 'restricted' });
});

test('a backend that creates a shared environment never receives the Superlean key', async t => {
  const f = await fixture(t, { sharedCreation: true });
  await assert.rejects(f.ensure(), /personal ownership/);
  assert.ok(!JSON.stringify(f.calls).includes('private-test-key'));
  assert.equal(await environmentState(f.directory, variables), null);
});

test('a successful HTTP update that did not persist fails verification and is not registered', async t => {
  const f = await fixture(t, { discardUpdates: true });
  await assert.rejects(f.ensure(), /did not retain/);
  assert.equal(await environmentState(f.directory, variables), null);
});

test('concurrent starts share a verified environment instead of creating duplicates', async t => {
  const f = await fixture(t);
  const results = await Promise.all([f.ensure(), f.ensure(), f.ensure()]);
  assert.equal(new Set(results.map(r => r.environmentId)).size, 1);
  assert.equal(f.calls.filter(c => c.path.endsWith('/cloud/create')).length, 1);
});

test('a stale lock left by an interrupted launcher is recovered automatically', async t => {
  const f = await fixture(t), lock = join(f.directory, 'cloud-environment.lock');
  await mkdir(lock);
  const previous = new Date(Date.now() - 60000);
  await utimes(lock, previous, previous);
  assert.equal((await f.ensure()).created, true);
});

test('shared registration and failed list reads stop before saving a key', async t => {
  const f = await fixture(t);
  f.environments.set('env_shared', { environment_id: 'env_shared', kind: 'anthropic_cloud', name: 'Superlean', description: managedDescription, state: 'active', owner_account_uuid: null, config: { environment: {}, network_config: { allowed_hosts: [], allow_default_hosts: true } } });
  await saveEnvironment(f.directory, variables, 'env_shared', identity);
  await assert.rejects(f.ensure(), /shared or belongs to another account/);
  assert.ok(!JSON.stringify(f.calls).includes('private-test-key'));
  f.client.request = async () => ({ status: 503, body: { error: 'backend secret that must not be printed' } });
  await assert.rejects(f.ensure(), e => /HTTP 503/.test(e.message) && !e.message.includes('backend secret'));
});
