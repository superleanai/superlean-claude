import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { serviceLogin } from '../lib/service-login.js';

const flowId = Buffer.alloc(32, 13).toString('base64url');
const flow = { flow_id: flowId, verification_uri: `/cli/authorize?flow=${flowId}`, expires_in: 600, interval: 2 };
const reply = (status, data) => ({ status, json: async () => data });

test('browser approval polls privately, binds the verifier, and returns the service key without printing it', async () => {
  const requests = [], messages = [], opened = [];
  let polls = 0;
  const userKey = 'private-test-service-key';
  const key = await serviceLogin({
    fetchFn: async (url, options) => {
      assert.equal(url.origin, 'https://dashboard.superleanai.com');
      assert.equal(options.redirect, 'error');
      const body = JSON.parse(options.body);
      requests.push({ url, body });
      if (url.pathname === '/api/cli/login') return reply(201, flow);
      return ++polls === 1 ? reply(202, { error: 'authorization_pending' }) : reply(200, { user_key: userKey });
    },
    wait: async (ms) => assert.equal(ms, 2000),
    openUrl: async (url) => opened.push(url), output: (message) => messages.push(message),
  });
  assert.equal(key, userKey);
  assert.equal(requests.length, 3);
  assert.equal(requests[0].body.code_challenge, createHash('sha256').update(requests[1].body.code_verifier).digest('base64url'));
  assert.deepEqual(requests[1].body, requests[2].body);
  assert.ok(!opened[0].includes(requests[1].body.code_verifier));
  assert.ok(!messages.join('').includes(userKey));
  assert.ok(!messages.join('').includes(requests[1].body.code_verifier));
});

test('a missing browser leaves the URL usable; payment failures explain the next step', async () => {
  let calls = 0;
  await assert.rejects(serviceLogin({
    fetchFn: async () => ++calls === 1 ? reply(201, flow) : reply(402, { error: 'subscription_required' }),
    wait: async () => {}, openUrl: async () => { throw new Error('no browser'); }, output: () => {},
  }), /active Superlean subscription/);
  assert.equal(calls, 2);
});

test('expiry and consumed login flows terminate polling', async () => {
  let calls = 0;
  await assert.rejects(serviceLogin({
    fetchFn: async () => ++calls === 1 ? reply(201, flow) : reply(410, { error: 'expired_token' }),
    wait: async () => {}, openUrl: async () => {}, output: () => {},
  }), /expired or was already used/);
  assert.equal(calls, 2);
});

test('foreign browser approval URLs and invalid service responses are rejected', async () => {
  let opened = false;
  await assert.rejects(serviceLogin({
    fetchFn: async () => reply(201, { ...flow, verification_uri: `https://example.test/cli/authorize?flow=${flowId}` }),
    openUrl: async () => { opened = true; }, output: () => {},
  }), /invalid sign-in URL/);
  assert.equal(opened, false);
  await assert.rejects(serviceLogin({ fetchFn: async () => ({ status: 404, json: async () => { throw new Error('HTML'); } }) }), /dashboard must include/);
});

test('cancellation stops polling without exchanging or printing credentials', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(serviceLogin({
    signal: controller.signal,
    fetchFn: async () => { calls++; return reply(201, flow); },
    openUrl: async () => { controller.abort(); }, output: () => {},
  }), { name: 'AbortError' });
  assert.equal(calls, 1);
});
