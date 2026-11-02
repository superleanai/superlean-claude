import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export function desktopMockOptions(args, directory) {
  let responsePath;
  const forwardedArgs = [];
  for (const arg of args) {
    if (arg === '--mock-count-tokens') responsePath = join(directory, 'mock-count-tokens.json');
    else if (arg.startsWith('--mock-count-tokens=')) {
      if (!arg.slice('--mock-count-tokens='.length)) throw new Error('Supply a JSON response file after --mock-count-tokens=.');
      responsePath = resolve(arg.slice('--mock-count-tokens='.length));
    } else forwardedArgs.push(arg);
  }
  return { args: forwardedArgs, responsePath };
}

async function readResponse(path) {
  const bytes = await readFile(path);
  if (bytes.length > 65536) throw new Error('Mock token-count response must be at most 64 KiB.');
  const response = JSON.parse(bytes.toString('utf8'));
  if (!response || Array.isArray(response) || !Number.isSafeInteger(response.input_tokens) || response.input_tokens < 0) {
    throw new Error('Mock response must contain a nonnegative integer input_tokens.');
  }
  return response;
}

export async function createTokenCountMock({ responsePath, baseUrl, onHit = () => {} }) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' || base.username || base.password) throw new Error('Token-count mock requires an HTTPS gateway URL.');
  const pathname = `${base.pathname.replace(/\/$/, '')}/v1/messages/count_tokens`;
  await readResponse(responsePath);
  return {
    hostname: base.hostname,
    async responseFor(method, url) {
      if (method !== 'POST' || url.protocol !== 'https:' || url.origin !== base.origin || url.pathname !== pathname) return null;
      // Reload on each request so editing the fixture does not require restarting Desktop.
      const response = await readResponse(responsePath);
      onHit({ inputTokens: response.input_tokens });
      return response;
    },
  };
}
