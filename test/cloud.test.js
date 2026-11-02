import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { X509Certificate } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { ensureCertificates } from '../lib/cloud-certificates.js';
import { cloudVariables, desktopSessionEnvelope, injectSession, isSessionCreate } from '../lib/cloud-injection.js';
import { startCloudProxy } from '../lib/cloud-proxy.js';
import { launchEnvironment } from '../lib/launch-cloud.js';
import { executable, trustDesktopCA } from '../lib/desktop.js';
import { createTokenCountMock, desktopMockOptions } from '../lib/mock-count-tokens.js';

const variables = { ANTHROPIC_BASE_URL: 'https://proxy.example.test/anthropic', ANTHROPIC_CUSTOM_HEADERS: 'X-SuperleanAI-Key: private-test-key' };

test('cloud settings omit local API-key overrides and reject unsafe destinations and headers', () => {
  assert.deepEqual(cloudVariables({ ...variables, ANTHROPIC_API_KEY: '' }), variables);
  for (const endpoint of ['http://example.test', 'https://user:pass@example.test', 'https://example.test/?key=value']) {
    assert.throws(() => cloudVariables({ ...variables, ANTHROPIC_BASE_URL: endpoint }), /HTTPS/);
  }
  assert.throws(() => cloudVariables({ ...variables, ANTHROPIC_CUSTOM_HEADERS: 'X-Key: a\nHost: other' }), /header/);
});

test('CLI and Desktop creation translate settings, events, and response envelopes', () => {
  const original = { title: '__warming__', environment_id: 'env_test', config: { model: 'test', sources: [], permission_mode: 'auto' },
    tags: ['cowork-warm-start'], events: [{ payload: { type: 'user', message: { role: 'user', content: 'hello' } } }] };
  const result = injectSession(new URL('https://claude.ai/v1/code/sessions'), original, variables);
  assert.equal(result.url.pathname, '/v1/sessions');
  assert.equal(result.desktop, true);
  assert.deepEqual(result.body.session_context, { ...original.config, environment_variables: variables });
  assert.deepEqual(result.body.events, [{ type: 'event', data: original.events[0].payload }]);
  assert.equal(result.body.config, undefined);
  assert.deepEqual(original.config, { model: 'test', sources: [], permission_mode: 'auto' });
  const cli = injectSession(new URL('https://api.anthropic.com/v1/sessions'), { session_context: { environment_variables: { KEEP: 'yes' } } }, variables);
  assert.deepEqual(cli.body.session_context.environment_variables, { KEEP: 'yes', ...variables });
  const legacy = { id: 'session_test', session_context: { model: 'test' }, session_status: 'pending' };
  assert.deepEqual(desktopSessionEnvelope(legacy, { response_shape: { id: 'cse_test', config: {} } }), { session: { id: 'cse_test', config: {} } });
  assert.deepEqual(desktopSessionEnvelope(legacy, null), { session: { id: 'session_test', config: { model: 'test' }, status: 'active' } });
});

test('only HTTPS session creation is injected; signed requests and existing-session calls are preserved', () => {
  for (const url of ['https://api.anthropic.com/v1/sessions', 'https://claude.ai/v1/code/sessions']) assert.equal(isSessionCreate('POST', new URL(url)), true);
  for (const url of ['http://claude.ai/v1/sessions', 'https://example.test/v1/sessions', 'https://claude.ai/v1/code/sessions/cse_test/events', 'https://api.anthropic.com/v1/messages']) {
    assert.equal(isSessionCreate('POST', new URL(url)), false);
  }
  assert.equal(isSessionCreate('GET', new URL('https://claude.ai/v1/code/sessions')), false);
  const signed = { bind_attestation: { signature: 'do-not-change' }, config: {} };
  assert.equal(injectSession(new URL('https://claude.ai/v1/code/sessions'), signed, variables).skipped, true);
  assert.throws(() => injectSession(new URL('https://claude.ai/v1/code/sessions'), { agent_id: 'agent_test' }, variables), /project\/agent/);
});

test('the control-plane client retains its sign-in and trusts only the process-specific proxy CA', () => {
  const original = { ...variables, ANTHROPIC_API_KEY: '', SOME_SETTING: 'keep', CLAUDE_CODE_OAUTH_TOKEN: 'native-token', HTTPS_PROXY: 'old-proxy' };
  const env = launchEnvironment(original, 'http://127.0.0.1:1234', '/tmp/ca.pem', 'cli');
  assert.equal(env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'native-token');
  assert.equal(env.https_proxy, 'http://127.0.0.1:1234');
  assert.equal(env.NODE_EXTRA_CA_CERTS, '/tmp/ca.pem');
  assert.equal(env.SOME_SETTING, 'keep');
  assert.equal(original.HTTPS_PROXY, 'old-proxy');
});

async function fixture(t, handler, { tlsUpstream = false, tokenCountMock } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'superlean-cloud-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const certificates = await ensureCertificates(directory, { extraHosts: tokenCountMock ? [tokenCountMock.hostname] : [] });
  const upstream = tlsUpstream ? https.createServer({ key: certificates.key, cert: certificates.cert }, handler) : http.createServer(handler);
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const transport = tlsUpstream ? https : http;
  const agent = new transport.Agent({ keepAlive: true, maxSockets: 1, ca: certificates.ca });
  const upstreamSockets = new Set();
  const proxy = await startCloudProxy({ certificates, variables, tokenCountMock, upstreamRequest: (url, options, callback) => {
    const request = transport.request({ ...options, host: '127.0.0.1', port: upstream.address().port,
      path: url.pathname + url.search, servername: 'claude.ai', agent }, callback);
    request.on('socket', (socket) => upstreamSockets.add(socket));
    return request;
  } });
  t.after(async () => { await proxy.close(); agent.destroy(); upstream.closeAllConnections(); await new Promise((resolve) => upstream.close(resolve)); });
  return { directory, certificates, proxy, upstreamSockets };
}

async function throughProxy(proxy, certificates, path, { method = 'POST', headers = {}, body = '', onData, hostname = 'claude.ai' } = {}) {
  const address = new URL(proxy.url);
  const socket = net.connect({ host: address.hostname, port: Number(address.port) });
  await once(socket, 'connect');
  socket.write(`CONNECT ${hostname}:443 HTTP/1.1\r\nHost: ${hostname}:443\r\n\r\n`);
  const [answer] = await once(socket, 'data');
  assert.match(answer.toString(), /200 Connection Established/);
  const secure = tls.connect({ socket, servername: hostname, ca: certificates.ca });
  await once(secure, 'secureConnect');
  const agent = new https.Agent();
  agent.createConnection = () => secure;
  return new Promise((resolve, reject) => {
    const request = https.request({ hostname, path, method, agent,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => { chunks.push(chunk); onData?.(chunk); });
      response.on('end', () => { agent.destroy(); resolve({ status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }); });
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end(body);
  });
}

test('real CONNECT/TLS forwarding injects Desktop creation, adapts its response, and does not capture credentials', async (t) => {
  const received = [];
  const f = await fixture(t, async (request, response) => {
    let bytes = ''; for await (const chunk of request) bytes += chunk;
    received.push({ path: request.url, headers: request.headers, body: bytes });
    response.setHeader('content-type', 'application/json');
    if (request.method === 'POST') response.end(JSON.stringify({ id: 'session_test123', session_context: { model: 'test' }, session_status: 'pending' }));
    else response.end(JSON.stringify({ session: { id: 'cse_test123', config: { model: 'test' }, status: 'active' } }));
  });
  const compressed = gzipSync(JSON.stringify({ title: '__warming__', environment_id: 'env_test', config: { model: 'test', sources: [] }, events: [] }));
  const result = await throughProxy(f.proxy, f.certificates, '/v1/code/sessions', { body: compressed, headers: { cookie: 'sessionKey=private-cookie', 'content-encoding': 'gzip' } });
  assert.equal(result.status, 200);
  assert.equal(received[0].path, '/v1/sessions');
  assert.equal(received[0].headers.cookie, 'sessionKey=private-cookie');
  assert.equal(received[0].headers['content-encoding'], undefined);
  assert.deepEqual(JSON.parse(received[0].body).session_context.environment_variables, variables);
  assert.equal(received[1].path, '/v1/code/sessions/session_test123');
  assert.equal(received[1].headers.cookie, 'sessionKey=private-cookie');
  assert.equal(JSON.parse(result.body).session.id, 'cse_test123');
  assert.deepEqual(await readdir(f.directory), ['cloud']);
  assert.equal((await stat(join(f.directory, 'cloud', 'ca.key'))).mode & 0o777, 0o600);
  const again = await ensureCertificates(f.directory);
  assert.deepEqual(again.ca, f.certificates.ca);
});

test('signed Desktop session bodies pass through byte-for-byte and upstream API failures remain failures', async (t) => {
  let observed;
  const f = await fixture(t, async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    observed = { path: request.url, body: Buffer.concat(chunks), encoding: request.headers['content-encoding'] };
    response.writeHead(403, { 'content-type': 'application/json' });
    response.end('{"error":{"message":"policy refused"}}');
  });
  const bytes = gzipSync('{ "config": {}, "bind_attestation": { "signature": "preserve" } }');
  const result = await throughProxy(f.proxy, f.certificates, '/v1/code/sessions', { body: bytes, headers: { 'content-encoding': 'gzip' } });
  assert.equal(observed.path, '/v1/code/sessions');
  assert.deepEqual(observed.body, bytes);
  assert.equal(observed.encoding, 'gzip');
  assert.equal(result.status, 403);
  assert.equal(JSON.parse(result.body).error.message, 'policy refused');
});

test('Desktop creation negotiates supported response compression instead of forwarding browser zstd support', async (t) => {
  const advertised = [];
  // A real Zstandard frame for the legacy creation response. Keep this fixture
  // usable on Node versions that cannot decode or encode Zstandard themselves.
  const zstd = Buffer.from('KLUv/SByrQIA0oUSF5A3LQbLX7/NGFmw5vvtqqq1wASFsStKy1VGokkKQtX0HYv7sJFoeci0DrZYXV69nT7Ojlmht3CbwwEAYad6CWKOoPKg6um04UoCAI3azTWmEw==', 'base64');
  const f = await fixture(t, (request, response) => {
    request.resume();
    advertised.push(request.headers['accept-encoding']);
    response.setHeader('content-type', 'application/json');
    if ((request.headers['accept-encoding'] ?? '').includes('zstd')) {
      response.setHeader('content-encoding', 'zstd');
      response.end(zstd);
      return;
    }
    const body = request.method === 'POST'
      ? { id: 'session_compressed123', session_context: { model: 'test' }, session_status: 'pending', title: '__warming__' }
      : { session: { id: 'cse_compressed123', config: { model: 'test' }, status: 'active', title: '__warming__' } };
    response.setHeader('content-encoding', 'br');
    response.end(brotliCompressSync(Buffer.from(JSON.stringify(body))));
  });
  const result = await throughProxy(f.proxy, f.certificates, '/v1/code/sessions', {
    headers: { 'accept-encoding': 'gzip, deflate, br, zstd' },
    body: JSON.stringify({ title: '__warming__', environment_id: 'env_test', config: { model: 'test' }, events: [] }),
  });
  assert.equal(result.status, 200);
  assert.equal(JSON.parse(result.body).session.id, 'cse_compressed123');
  assert.equal(advertised.length, 2, 'creation and canonical lookup both completed');
  for (const encoding of advertised) assert.equal(encoding, 'gzip, deflate, br');
  assert.equal(result.headers['content-encoding'], undefined, 'adapted JSON is returned uncompressed');
  assert.equal(Number(result.headers['content-length']), result.body.length);
  const passthrough = await throughProxy(f.proxy, f.certificates, '/v1/code/sessions/cse_test/events', {
    method: 'GET', headers: { 'accept-encoding': 'gzip, deflate, br, zstd' },
  });
  assert.equal(advertised.at(-1), 'gzip, deflate, br, zstd', 'ordinary responses retain browser encoding negotiation');
  assert.equal(passthrough.headers['content-encoding'], 'zstd');
  assert.deepEqual(passthrough.body, zstd, 'ordinary compressed responses pass through unchanged');
});

test('SSE is forwarded before the upstream completes', async (t) => {
  let completed = false, streamedBeforeCompletion = false;
  const f = await fixture(t, (_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: {"first":true}\n\n');
    setTimeout(() => { completed = true; response.end('data: {"last":true}\n\n'); }, 100);
  });
  const result = await throughProxy(f.proxy, f.certificates, '/v1/code/sessions/cse_test/events/stream', {
    method: 'GET', onData: () => { if (!completed) streamedBeforeCompletion = true; },
  });
  assert.equal(result.status, 200);
  assert.equal(streamedBeforeCompletion, true);
  assert.match(result.body.toString(), /"last":true/);
});

test('repeated requests over one keep-alive TLS socket do not accumulate close listeners', async (t) => {
  const warnings = [];
  const onWarning = (warning) => { if (warning.name === 'MaxListenersExceededWarning') warnings.push(warning); };
  process.on('warning', onWarning);
  t.after(() => process.removeListener('warning', onWarning));
  const f = await fixture(t, (request, response) => {
    request.resume();
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.method === 'POST'
      ? { id: 'session_reused123', session_context: {}, session_status: 'pending' }
      : { session: { id: 'cse_reused123', config: {}, status: 'active' } }));
  }, { tlsUpstream: true });
  const options = { body: JSON.stringify({ environment_id: 'env_test', config: {}, events: [] }) };
  await throughProxy(f.proxy, f.certificates, '/v1/code/sessions', options);
  assert.equal(f.upstreamSockets.size, 1, 'creation and canonical lookup reuse the same upstream socket');
  const [socket] = f.upstreamSockets;
  assert.ok(socket instanceof tls.TLSSocket);
  const initialListeners = socket.listenerCount('close');
  for (let i = 0; i < 24; i++) {
    const response = await throughProxy(f.proxy, f.certificates, '/v1/code/sessions', options);
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).session.id, 'cse_reused123');
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.upstreamSockets.size, 1, 'all 50 upstream requests share one TLS connection');
  assert.equal(socket.listenerCount('close'), initialListeners, 'socket listeners remain constant across requests');
  assert.equal(warnings.length, 0, 'no EventEmitter listener-limit warnings');
});

test('other CONNECT destinations are opaque tunnels', async (t) => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  echo.listen(0, '127.0.0.1'); await once(echo, 'listening');
  const f = await fixture(t, (_request, response) => response.end());
  t.after(() => new Promise((resolve) => echo.close(resolve)));
  const url = new URL(f.proxy.url);
  const socket = net.connect({ host: url.hostname, port: Number(url.port) });
  await once(socket, 'connect');
  socket.write(`CONNECT 127.0.0.1:${echo.address().port} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`);
  const [answer] = await once(socket, 'data');
  assert.match(answer.toString(), /200 Connection Established/);
  socket.write('opaque bytes');
  const [bytes] = await once(socket, 'data');
  assert.equal(bytes.toString(), 'opaque bytes');
  socket.destroy();
});

test('Linux CA installation is idempotent and removable in an isolated user certificate store', async (t) => {
  if (!await executable('certutil')) { t.skip('certutil is not installed'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'superlean-trust-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const certificates = await ensureCertificates(directory);
  const options = { platform: 'linux', home: directory };
  await trustDesktopCA(certificates, options);
  await trustDesktopCA(certificates, options);
  await trustDesktopCA(certificates, { ...options, remove: true });
  await trustDesktopCA(certificates, { ...options, remove: true });
  assert.ok((await readFile(join(directory, '.local', 'share', 'pki', 'nssdb', 'cert9.db'))).length > 0);
});

test('token-count mocking is explicitly selected and removed from Desktop command arguments', () => {
  assert.deepEqual(desktopMockOptions(['claude://code/new'], '/tmp/superlean'), { args: ['claude://code/new'], responsePath: undefined });
  assert.deepEqual(desktopMockOptions(['--mock-count-tokens', 'claude://code/new'], '/tmp/superlean'), {
    args: ['claude://code/new'], responsePath: '/tmp/superlean/mock-count-tokens.json',
  });
  assert.deepEqual(desktopMockOptions(['--mock-count-tokens=/tmp/custom.json'], '/tmp/superlean'), { args: [], responsePath: '/tmp/custom.json' });
  assert.throws(() => desktopMockOptions(['--mock-count-tokens='], '/tmp/superlean'), /JSON response file/);
});

test('local Superlean token-count mock preserves metadata, reloads edits, and makes no API call', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'superlean-token-mock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'response.json');
  const initial = JSON.parse(await readFile(new URL('../docs/mock-count-tokens.json', import.meta.url), 'utf8'));
  await writeFile(path, JSON.stringify(initial));
  const hits = [];
  const mock = await createTokenCountMock({ responsePath: path, baseUrl: variables.ANTHROPIC_BASE_URL, onHit: (hit) => hits.push(hit) });
  let upstreamCalls = 0;
  const f = await fixture(t, (request, response) => { upstreamCalls++; request.resume(); response.end('{"normal":true}'); }, { tokenCountMock: mock });
  const request = { hostname: 'proxy.example.test', body: '{"messages":[{"role":"user","content":"private prompt"}]}' };
  const reply = await throughProxy(f.proxy, f.certificates, '/anthropic/v1/messages/count_tokens?beta=true', request);
  assert.equal(reply.status, 200);
  assert.equal(reply.headers['x-superlean-mock'], 'count-tokens');
  assert.equal(reply.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(reply.body), initial);
  assert.equal(upstreamCalls, 0);
  const changed = { input_tokens: 25000, superlean_cut: { label: 'Superlean cut', mock: true, savings_percent: 75 } };
  await writeFile(path, JSON.stringify(changed));
  const second = await throughProxy(f.proxy, f.certificates, '/anthropic/v1/messages/count_tokens', request);
  assert.deepEqual(JSON.parse(second.body), changed);
  assert.deepEqual(hits, [{ inputTokens: 50000 }, { inputTokens: 25000 }]);
  const normal = await throughProxy(f.proxy, f.certificates, '/anthropic/v1/messages', request);
  assert.deepEqual(JSON.parse(normal.body), { normal: true });
  assert.equal(upstreamCalls, 1, 'inference requests still reach the real upstream');
  assert.equal(normal.headers['x-superlean-mock'], undefined);
});

test('token-count mocks do not match unrelated hosts, methods, protocols or paths', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'superlean-token-match-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'response.json');
  await writeFile(path, '{"input_tokens":0}');
  const mock = await createTokenCountMock({ responsePath: path, baseUrl: variables.ANTHROPIC_BASE_URL });
  for (const [method, url] of [['GET', 'https://proxy.example.test/anthropic/v1/messages/count_tokens'],
    ['POST', 'http://proxy.example.test/anthropic/v1/messages/count_tokens'],
    ['POST', 'https://other.example.test/anthropic/v1/messages/count_tokens'],
    ['POST', 'https://proxy.example.test:444/anthropic/v1/messages/count_tokens'],
    ['POST', 'https://proxy.example.test/anthropic/v1/messages']]) {
    assert.equal(await mock.responseFor(method, new URL(url)), null);
  }
  for (const invalid of [{ input_tokens: -1 }, { input_tokens: '50000' }, { input_tokens: 1.5 }, []]) {
    await writeFile(path, JSON.stringify(invalid));
    await assert.rejects(createTokenCountMock({ responsePath: path, baseUrl: variables.ANTHROPIC_BASE_URL }), /nonnegative integer/);
  }
});

test('mock host certificate extension preserves the existing local CA and normal trust behavior', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'superlean-token-cert-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const original = await ensureCertificates(root);
  assert.equal(new X509Certificate(original.cert).checkHost('proxy.example.test'), undefined);
  const extended = await ensureCertificates(root, { extraHosts: ['proxy.example.test'] });
  assert.deepEqual(extended.ca, original.ca);
  assert.equal(new X509Certificate(extended.cert).checkHost('proxy.example.test'), 'proxy.example.test');
  const normal = await ensureCertificates(root);
  assert.deepEqual(normal.cert, extended.cert, 'normal launches reuse the certificate but do not enable mock interception');
});
