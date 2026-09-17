import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { shellQuote } from './shell-quote.js';

// The /anthropic profile forwards Claude's own subscription credential upstream.
export async function configureClaude({ directory, baseUrl = 'https://api.superleanai.com/anthropic', apiKey = '', userKey }) {
  for (const [name, value] of Object.entries({ baseUrl, apiKey, userKey })) {
    if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
      throw new Error(`${name} must be a string without newlines or null bytes.`);
    }
  }
  if (!userKey.trim()) throw new Error('Superlean login must return a nonempty user key.');
  const url = new URL(baseUrl);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('The proxy base URL must be an HTTP(S) URL without embedded credentials.');
  }
  const script = '# Generated after Superlean sign-in. Do not share this file.\n'
    + 'unset ANTHROPIC_AUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN\n'
    + `export ANTHROPIC_BASE_URL=${shellQuote(baseUrl)}\n`
    + `export ANTHROPIC_API_KEY=${shellQuote(apiKey)}\n`
    + `export ANTHROPIC_CUSTOM_HEADERS=${shellQuote(`X-SuperleanAI-Key: ${userKey}`)}\n`;
  const path = join(directory, 'claude.env.sh');
  await writeFile(path, script, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}
