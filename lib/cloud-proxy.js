import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { desktopSessionEnvelope, injectSession, isSessionCreate, sessionHosts } from './cloud-injection.js';
import { CloudNetworkError, createCloudNetworkPreflight } from './cloud-network.js';

const maxBody = 2 * 1024 * 1024;
const supportedResponseEncodings = 'gzip, deflate, br';
const hopHeaders = new Set(['connection', 'proxy-connection', 'proxy-authorization', 'keep-alive', 'transfer-encoding']);
function headersFor(headers) {
  return Object.fromEntries(Object.entries(headers).filter(([key]) => !hopHeaders.has(key.toLowerCase())));
}
async function collect(stream) {
  const chunks = []; let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > maxBody) throw new Error('Session creation body is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
function jsonBody(bytes, encoding) {
  if (encoding === 'gzip') bytes = gunzipSync(bytes, { maxOutputLength: maxBody });
  else if (encoding === 'br') bytes = brotliDecompressSync(bytes, { maxOutputLength: maxBody });
  else if (encoding === 'deflate') bytes = inflateSync(bytes, { maxOutputLength: maxBody });
  else if (encoding && encoding !== 'identity') throw new Error('Unsupported session request encoding.');
  return JSON.parse(bytes.toString('utf8'));
}

export async function startCloudProxy({ certificates, variables, upstreamRequest = https.request, tokenCountMock, onNetworkUpdate, onNetworkError = () => {} }) {
  const sockets = new Set();
  const interceptHosts = new Set([...sessionHosts, ...(tokenCountMock ? [tokenCountMock.hostname] : [])]);
  function track(socket) {
    // The HTTP agent emits 'socket' for every request, including reuse of an
    // existing keep-alive connection. Register cleanup once per live socket.
    if (socket.destroyed || sockets.has(socket)) return;
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  }
  function fail(response, error) {
    const network = error instanceof CloudNetworkError;
    if (network) onNetworkError(error.message);
    if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ type: 'error', error: {
      type: network ? 'superlean_cloud_network_error' : 'superlean_proxy_error',
      message: network ? error.message : 'Superlean could not forward the cloud-session request.',
    } }));
  }
  function requestJSON(url, originalHeaders, { method = 'GET', body, etag } = {}) {
    const headers = Object.fromEntries(Object.entries(originalHeaders).filter(([key]) =>
      ['cookie', 'authorization', 'anthropic-version', 'anthropic-beta', 'anthropic-client-platform',
        'x-organization-uuid', 'user-agent', 'origin', 'referer', 'x-csrf-token'].includes(key.toLowerCase())));
    headers['accept-encoding'] = supportedResponseEncodings;
    headers.accept = 'application/json';
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    if (bytes) {
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(bytes.length);
      if (etag) headers['if-match'] = etag;
    }
    return new Promise((resolve, reject) => {
      const upstream = upstreamRequest(url, { method, headers }, async (incoming) => {
        try {
          const result = await collect(incoming);
          resolve({ status: incoming.statusCode, etag: incoming.headers.etag,
            body: incoming.statusCode === 200 ? jsonBody(result, incoming.headers['content-encoding']) : undefined });
        } catch (error) { reject(error); }
      });
      const timer = setTimeout(() => upstream.destroy(new Error('Environment API request timed out.')), 15000);
      upstream.once('close', () => clearTimeout(timer));
      upstream.on('socket', track);
      upstream.once('error', reject);
      upstream.end(bytes);
    });
  }
  const ensureNetwork = createCloudNetworkPreflight({
    hostname: new URL(variables.ANTHROPIC_BASE_URL).hostname, requestJSON, onUpdate: onNetworkUpdate,
  });
  async function canonicalSession(url, requestHeaders, id) {
    if (!/^(?:session|cse)_[A-Za-z0-9]+$/.test(id)) return null;
    const target = new URL(`/v1/code/sessions/${id}`, url);
    const headers = Object.fromEntries(Object.entries(requestHeaders).filter(([key]) =>
      ['cookie', 'authorization', 'anthropic-version', 'anthropic-beta', 'anthropic-client-platform', 'x-organization-uuid', 'user-agent'].includes(key.toLowerCase())));
    headers['accept-encoding'] = supportedResponseEncodings;
    return new Promise((resolve) => {
      const upstream = upstreamRequest(target, { method: 'GET', headers }, async (response) => {
        try { resolve(response.statusCode === 200 ? jsonBody(await collect(response), response.headers['content-encoding']) : null); }
        catch { resolve(null); }
        response.resume();
      });
      upstream.on('socket', track);
      upstream.on('error', () => resolve(null));
      upstream.setTimeout(10000, () => upstream.destroy());
      upstream.end();
    });
  }
  async function handle(request, response) {
    try {
      let url = new URL(request.url, `${request.socket.encrypted ? 'https' : 'http'}://${request.headers.host}`);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid proxy destination.');
      const mocked = await tokenCountMock?.responseFor(request.method, url);
      if (mocked) {
        request.resume();
        const result = Buffer.from(JSON.stringify(mocked));
        response.writeHead(200, { 'content-type': 'application/json', 'content-length': String(result.length),
          'cache-control': 'no-store', 'x-superlean-mock': 'count-tokens' });
        response.end(result);
        return;
      }
      let body;
      let desktop = false;
      const headers = headersFor(request.headers);
      if (isSessionCreate(request.method, url)) {
        const original = await collect(request);
        const translated = injectSession(url, jsonBody(original, headers['content-encoding']), variables);
        ({ url, desktop } = translated);
        if (!translated.skipped) await ensureNetwork(url, headers, translated.body);
        // Desktop can abandon a warm start while the environment API is in
        // flight. Do not create an orphan session after its client disconnects.
        if (response.destroyed) return;
        body = translated.skipped ? original : Buffer.from(JSON.stringify(translated.body));
        if (!translated.skipped) {
          delete headers['content-encoding'];
          headers['content-length'] = String(body.length);
          headers['content-type'] = 'application/json';
          headers.host = url.host;
        }
        // Desktop advertises zstd, which the browser supports but this helper
        // cannot decode on all supported Node versions. We parse this response
        // to adapt its schema, so negotiate only encodings jsonBody supports.
        if (desktop) headers['accept-encoding'] = supportedResponseEncodings;
      }
      const transport = url.protocol === 'https:' ? upstreamRequest : http.request;
      const upstream = transport(url, { method: request.method, headers }, async (incoming) => {
        try {
          if (desktop && [200, 201].includes(incoming.statusCode)) {
            const legacy = jsonBody(await collect(incoming), incoming.headers['content-encoding']);
            const canonical = typeof legacy.id === 'string' ? await canonicalSession(url, headers, legacy.id) : null;
            const result = Buffer.from(JSON.stringify(desktopSessionEnvelope(legacy, canonical)));
            const out = headersFor(incoming.headers);
            delete out['content-encoding'];
            out['content-type'] = 'application/json';
            out['content-length'] = String(result.length);
            response.writeHead(incoming.statusCode, out);
            response.end(result);
          } else {
            response.writeHead(incoming.statusCode, headersFor(incoming.headers));
            incoming.on('error', () => response.destroy());
            incoming.pipe(response);
          }
        } catch { fail(response); }
      });
      upstream.on('socket', track);
      upstream.on('error', () => fail(response));
      upstream.setTimeout(120000, () => upstream.destroy());
      response.once('close', () => { if (!response.writableFinished) upstream.destroy(); });
      if (body) upstream.end(body);
      else request.pipe(upstream);
    } catch (error) { fail(response, error); }
  }
  function upgrade(request, socket, head) {
    // WebSockets are forwarded without inspecting their messages.
    try {
      const url = new URL(request.url, `https://${request.headers.host}`);
      if (!interceptHosts.has(url.hostname) || (url.port && url.port !== '443')) throw new Error('Invalid WebSocket destination.');
      const upstream = tls.connect({ host: url.hostname, port: 443, servername: url.hostname }, () => {
        upstream.write(`${request.method} ${url.pathname}${url.search} HTTP/1.1\r\n`);
        for (const [key, value] of Object.entries(request.headers)) if (!key.startsWith('proxy-')) upstream.write(`${key}: ${value}\r\n`);
        upstream.write('\r\n');
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      track(upstream);
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
      socket.on('close', () => upstream.destroy());
    } catch { socket.destroy(); }
  }
  const secure = https.createServer({ key: certificates.key, cert: certificates.cert }, handle);
  secure.on('connection', track);
  secure.on('tlsClientError', () => {});
  secure.on('upgrade', upgrade);
  const proxy = http.createServer(handle);
  proxy.on('connection', track);
  proxy.on('clientError', (_error, socket) => socket.destroy());
  proxy.on('connect', (request, socket, head) => {
    try {
      const target = new URL(`http://${request.url}`);
      const port = Number(target.port || 443);
      if (!target.hostname || target.username || target.password || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid CONNECT destination.');
      if (interceptHosts.has(target.hostname) && port === 443) {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) socket.unshift(head);
        secure.emit('connection', socket);
      } else {
        // All other TLS connections pass through as opaque bytes.
        const upstream = net.connect({ host: target.hostname.replace(/^\[|\]$/g, ''), port }, () => {
          socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          socket.pipe(upstream).pipe(socket);
        });
        track(upstream);
        upstream.on('error', () => socket.destroy());
        socket.on('error', () => upstream.destroy());
        socket.on('close', () => upstream.destroy());
      }
    } catch { socket.destroy(); }
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${proxy.address().port}`,
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => proxy.close(resolve));
      secure.close();
    },
  };
}
