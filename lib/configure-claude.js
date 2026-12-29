import { access, chmod, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { shellQuote } from './shell-quote.js';

// In local mode requests must not go through our server. shell/launcher.sh sees
// to that, but npx can bring an older one back from its cache. That one reads
// this and ends.
const guard = `# Local mode is on, which an older sclaude does not know.
if [ "\${superlean_local_mode-}" != known ]; then
  unset ANTHROPIC_BASE_URL ANTHROPIC_CUSTOM_HEADERS
  echo 'Superlean: Local mode is on, but this sclaude is too old for it. Run: npx superlean-claude@latest install' >&2
  return 1
fi
`;

// guardServer puts the guard into claude.env.sh when local mode is turned on,
// and takes it out again.
export async function guardServer(directory, on) {
  const path = join(directory, 'claude.env.sh');
  const script = await readFile(path, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (script === undefined) return; // signed out; configureClaude does it at the next sign-in
  await writeFile(path, script.replace(guard, '') + (on ? guard : ''));
}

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
    + `export ANTHROPIC_CUSTOM_HEADERS=${shellQuote(`X-SuperleanAI-Key: ${userKey}`)}\n`
    + await access(join(directory, 'local', 'on')).then(() => guard, () => '');
  const path = join(directory, 'claude.env.sh');
  await writeFile(path, script, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}
