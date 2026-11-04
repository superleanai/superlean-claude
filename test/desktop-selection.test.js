import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClassicLevel } from 'classic-level';
import test from 'node:test';
import { decodeChromiumString, selectedEnvironmentPreference, selectDesktopEnvironment } from '../lib/desktop-selection.js';

test('Desktop selection preserves existing preferences and rejects unknown schema versions', () => {
  const original = { state: { worker: { type: 'environment', id: 'env_old' }, workerFollowsRepos: true, selectedRepos: [{ key: 'repo' }], modelId: 'custom', selectedFolder: '/project' }, version: 5 };
  for (const format of [0, 1]) {
    const data = Buffer.concat([Buffer.from([format]), Buffer.from(JSON.stringify(original), format === 0 ? 'utf16le' : 'latin1')]);
    const result = JSON.parse(decodeChromiumString(selectedEnvironmentPreference(data, 'env_new')));
    assert.deepEqual(result, { ...original, state: { ...original.state, worker: { type: 'environment', id: 'env_new' }, workerFollowsRepos: false } });
  }
  assert.throws(() => selectedEnvironmentPreference(Buffer.concat([Buffer.from([1]), Buffer.from('{"state":{},"version":6}')]), 'env_new'), /changed format/);
});

test('Desktop selection changes only its cloud worker key and respects an open database lock', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'superlean-desktop-selection-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const location = join(directory, 'Local Storage', 'leveldb');
  let db = new ClassicLevel(location, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  await db.put(Buffer.from('unrelated'), Buffer.from('preserve'));
  await assert.rejects(selectDesktopEnvironment('env_new', { env: { SUPERLEAN_DESKTOP_DATA_DIR: directory } }), /Fully quit/);
  await db.close();
  await selectDesktopEnvironment('env_new', { env: { SUPERLEAN_DESKTOP_DATA_DIR: directory } });
  db = new ClassicLevel(location, { keyEncoding: 'buffer', valueEncoding: 'buffer' });
  try {
    assert.equal((await db.get(Buffer.from('unrelated'))).toString(), 'preserve');
    const key = Buffer.from('_https://claude.ai\0\x01ccd-session-store');
    assert.equal(JSON.parse(decodeChromiumString(await db.get(key))).state.worker.id, 'env_new');
  } finally { await db.close(); }
});
